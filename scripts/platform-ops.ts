// `npm run platform:ops -- <command>`: the operator's view and two controls for the running platform, locally or on the VM
// (docs/platform/PILOT_RUNBOOK.md, "Operating it").
//
//   status                     worker health, the queue, sends, notices, schedules, agents, skills, inbound mail, migrations
//   trace <id>                 what a trace id, row id, Message-ID, job reference or agent id led to, as one timeline
//   agents                     every agent: owner masked, skills by mode, last activity
//   agent <id>                 one agent (by its id or its owner's id): skills, schedules, memory counts, notices, recent traces
//   jobs [--status s] [--kind k] [--agent id] [--limit n]
//   retry <jobId>              puts a failed or dead job back in the queue (audited, actor `operator`)
//   schedule-now <scheduleId>  makes an active system schedule due now (audited, actor `operator`)
//   logs [--trace id] [--service app|worker|whatsapp] [--level warn] [--since 30m] [--file path]
//   tail [same filters]        as logs, following stdin (`journalctl -f -u aqd-platform-worker -o cat | npm run platform:ops -- tail`)
//
// On the pilot VM the logs are in journald only (no Cloud Logging), under the units aqd-teach-agent (the app), aqd-platform-worker and
// aqd-teach-whatsapp; from the operator's machine `deploy/vm/ops.sh logs [--trace id]` and `deploy/vm/ops.sh ops <command>` run these.
//
// Every read command takes `--json`. `status`, `trace` and `agent` also take `--url <origin>` to read a deployed instance through its ops
// HTTP routes, with the bearer token from AQD_OPS_TOKEN (never printed). The database commands use AQD_PLATFORM_DATABASE_URL.
//
// It shows metadata only: everything it prints comes from lib/platform/ops.ts (which never selects a content column) and has been through
// the log redaction (`redactOpsOutput`). The two controls (lib/platform/ops-actions.ts) are the only writes; no command writes memory,
// forwards mail, approves a version, changes a mode or reads content.
import { createReadStream } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { newTraceId, withLogContext, type LogLevel } from "../lib/log";
import { parseSince, renderLogLine, type LogFilter } from "../lib/log-view";
import { platformDatabaseUrl } from "../lib/platform/config";
import { JobKind } from "../lib/platform/contracts";
import { closePlatformPool, getPlatformPool } from "../lib/platform/db";
import {
  MAX_JOBS_LIMIT,
  OPS_JOB_STATUSES,
  opsAgent,
  opsAgents,
  opsJobs,
  opsStatus,
  opsTrace,
  redactOpsOutput,
  type AgentTraceLine,
  type Counts,
  type OpsAgent,
  type OpsAgentListItem,
  type OpsJob,
  type OpsJobsFilter,
  type OpsJobStatus,
  type OpsStatus,
  type OpsTrace,
} from "../lib/platform/ops";
import { OpsActionError, retryJob, scheduleNow, type RetryResult, type ScheduleNowResult } from "../lib/platform/ops-actions";

// ---------------------------------------------------------------------------------------------------------------
// Arguments

export type OpsCommand =
  | { name: "help" }
  | { name: "status"; json: boolean; url?: string }
  | { name: "trace"; id: string; json: boolean; url?: string }
  | { name: "agents"; json: boolean }
  | { name: "agent"; id: string; json: boolean; url?: string }
  | { name: "jobs"; filter: OpsJobsFilter; json: boolean }
  | { name: "retry"; jobId: string; json: boolean }
  | { name: "schedule-now"; scheduleId: string; json: boolean }
  | { name: "logs"; filter: LogFilter; file?: string; json: boolean }
  | { name: "tail"; filter: LogFilter; json: boolean };

/** A command line that cannot be run as given. The message says what to type instead. */
export class UsageError extends Error {
  override name = "UsageError";
}

/** A deployed instance's ops routes did not answer with a view. The message says why (never the token). */
export class RemoteError extends Error {
  override name = "RemoteError";
}

export const USAGE = `Usage: npm run platform:ops -- <command> [options]

  status                         the platform at a glance
  trace <id>                     a trace id (or its first 8+ characters), job/event/effect/notice/turn id, Message-ID, job reference, or agent id
  agents                         every agent, most recently active first
  agent <id>                     one agent, by its id or its owner's id
  jobs [--status s] [--kind k] [--agent id] [--limit n]
                                 status: ${OPS_JOB_STATUSES.join(", ")}
  retry <jobId>                  put a failed or dead job back in the queue (audited)
  schedule-now <scheduleId>      make an active system schedule due now (audited)
  logs [--trace id] [--service app|worker|whatsapp] [--level debug|info|warn|error] [--since 30m] [--file path]
                                 filter JSON log lines from a file or stdin and print them readably
                                 --since: an age (90s, 30m, 2h, 7d) or an ISO time, read as UTC unless it names an offset
  tail [same filters as logs]    follow stdin

  --json                         machine-readable output (every read command); for logs and tail one JSON object per line,
                                 a line that is not a log record as {"raw": "..."}
  --url <origin>                 read status, trace or agent from a deployed instance's ops routes (token from AQD_OPS_TOKEN)`;

const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];
const SERVICE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

/** Parses the arguments after `npm run platform:ops --`. Throws UsageError with what was wrong. */
export function parseOpsArgs(argv: readonly string[], now: Date = new Date()): OpsCommand {
  const [name, ...rest] = argv;
  if (name === undefined || name === "help" || name === "--help" || name === "-h") return { name: "help" };
  const positional: string[] = [];
  const options = new Map<string, string | true>();
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (key === "json") {
      options.set(key, true);
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`--${key} needs a value.`);
    options.set(key, value);
    index++;
  }
  const json = options.has("json");
  const allow = (...keys: string[]) => {
    for (const key of options.keys()) if (key !== "json" && !keys.includes(key)) throw new UsageError(`${name} does not take --${key}.`);
  };
  const one = (what: string): string => {
    if (positional.length !== 1) throw new UsageError(`${name} takes exactly one ${what}.`);
    return positional[0]!;
  };
  const none = () => {
    if (positional.length > 0) throw new UsageError(`${name} takes no argument "${positional[0]}".`);
  };
  const text = (key: string) => (options.get(key) as string | undefined) ?? undefined;
  const url = (): { url?: string } => {
    const value = text("url");
    if (value === undefined) return {};
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new UsageError("--url must be an origin such as https://agent.example.com.");
    }
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["127.0.0.1", "localhost"].includes(parsed.hostname))) {
      throw new UsageError("--url must be https (or http on 127.0.0.1), since the request carries the ops token.");
    }
    if (parsed.username !== "" || parsed.password !== "") throw new UsageError("--url must not carry credentials.");
    return { url: parsed.origin };
  };

  switch (name) {
    case "status":
      allow("url");
      none();
      return { name, json, ...url() };
    case "trace":
      allow("url");
      return { name, id: one("id"), json, ...url() };
    case "agents":
      allow();
      none();
      return { name, json };
    case "agent":
      allow("url");
      return { name, id: one("agent id or owner id"), json, ...url() };
    case "jobs": {
      allow("status", "kind", "agent", "limit");
      none();
      const filter: OpsJobsFilter = {};
      const status = text("status");
      if (status !== undefined) {
        if (!(OPS_JOB_STATUSES as readonly string[]).includes(status)) throw new UsageError(`--status must be one of ${OPS_JOB_STATUSES.join(", ")}.`);
        filter.status = status as OpsJobStatus;
      }
      const kind = text("kind");
      if (kind !== undefined) {
        if (!(JobKind.options as readonly string[]).includes(kind)) throw new UsageError(`--kind must be one of ${JobKind.options.join(", ")}.`);
        filter.kind = kind as JobKind;
      }
      const agent = text("agent");
      if (agent !== undefined) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(agent)) throw new UsageError("--agent must be an agent id (a uuid).");
        filter.agentId = agent.toLowerCase();
      }
      const limit = text("limit");
      if (limit !== undefined) {
        const value = Number(limit);
        if (!Number.isInteger(value) || value < 1 || value > MAX_JOBS_LIMIT) throw new UsageError(`--limit must be a whole number from 1 to ${MAX_JOBS_LIMIT}.`);
        filter.limit = value;
      }
      return { name, filter, json };
    }
    case "retry":
      allow();
      return { name, jobId: one("job id"), json };
    case "schedule-now":
      allow();
      return { name, scheduleId: one("schedule id"), json };
    case "logs":
    case "tail": {
      if (name === "logs") allow("trace", "service", "level", "since", "file");
      else allow("trace", "service", "level", "since");
      none();
      const filter: LogFilter = {};
      const trace = text("trace");
      if (trace !== undefined) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(trace)) throw new UsageError("--trace must be a trace id (letters, digits, _ and -).");
        filter.traceId = trace;
      }
      const service = text("service");
      if (service !== undefined) {
        if (!SERVICE.test(service)) throw new UsageError("--service must be a service name such as app, worker or whatsapp.");
        filter.service = service;
      }
      const level = text("level");
      if (level !== undefined) {
        const normal = level.toLowerCase() === "warning" ? "warn" : level.toLowerCase();
        if (!(LEVELS as readonly string[]).includes(normal)) throw new UsageError(`--level must be one of ${LEVELS.join(", ")}.`);
        filter.level = normal as LogLevel;
      }
      const since = text("since");
      if (since !== undefined) {
        const at = parseSince(since, now);
        if (at === null) throw new UsageError("--since must be an age such as 90s, 30m, 2h or 7d, or an ISO date and time.");
        filter.since = at;
      }
      const file = text("file");
      return name === "logs" ? { name, filter, json, ...(file === undefined ? {} : { file }) } : { name, filter, json };
    }
    default:
      throw new UsageError(`Unknown command "${name}".\n\n${USAGE}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Formatting

/** `41ms`, `3.2s`, `4m12s`, `2h05m`, `3d4h`; `-` for nothing. */
export function duration(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs < 1000) return `${sign}${Math.round(abs)}ms`;
  const seconds = abs / 1000;
  if (seconds < 60) return `${sign}${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${sign}${minutes}m${String(Math.floor(seconds % 60)).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${sign}${hours}h${String(minutes % 60).padStart(2, "0")}m`;
  return `${sign}${Math.floor(hours / 24)}d${hours % 24}h`;
}

/** An ISO time as `12-06 10:04:05` (UTC); `-` for nothing. */
export function when(value: string | null | undefined): string {
  if (!value) return "-";
  return `${value.slice(5, 10)} ${value.slice(11, 19)}`;
}

type Cell = string | number | null | undefined;

/** Rows as aligned columns under their headers; numbers right-aligned, nothing as `-`. */
export function table(headers: readonly string[], rows: readonly (readonly Cell[])[]): string {
  const text = (cell: Cell) => (cell === null || cell === undefined || cell === "" ? "-" : String(cell));
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => text(row[column]).length)));
  const line = (cells: readonly Cell[], header: boolean) =>
    cells
      .map((cell, column) => {
        const value = text(cell);
        if (!header && typeof cell === "number") return value.padStart(widths[column]!);
        return column === cells.length - 1 ? value : value.padEnd(widths[column]!);
      })
      .join("  ")
      .trimEnd();
  return [line(headers, true), ...rows.map((row) => line(row, false))].join("\n");
}

const counts = (values: Counts | undefined, empty = "none"): string => {
  const entries = Object.entries(values ?? {});
  return entries.length === 0 ? empty : entries.map(([key, n]) => `${key} ${n}`).join(" · ");
};
const label = (name: string) => name.padEnd(12);
const short = (id: string | null | undefined) => (id ? id.slice(0, 8) : "-");

export function formatStatus(status: OpsStatus): string {
  const health = status.health;
  const statuses = ["queued", "leased", "done", "failed", "cancelled"];
  const kinds = Object.keys(status.jobs.byKind).sort();
  const stalled = status.jobs.stalled ?? [];
  const pending = status.migrations.pending;
  const lines = [
    `Platform status, ${status.at.slice(0, 19).replace("T", " ")} UTC`,
    `${label("Health")}queued ${health.queued} · oldest due ${duration(health.oldestQueuedAgeMs)} · in flight ${health.inFlight} · unknown sends ${health.unknownEffects} · unknown notices (24h) ${health.unknownNotices} · failed jobs (24h) ${health.failedJobs}`,
    `${label("Alerts")}${health.alerts.length === 0 ? "none" : health.alerts.join("; ")}`,
    "",
    "Jobs: queued and leased now; done, failed and cancelled in the last 24 h",
    kinds.length === 0 ? "  none" : table(["KIND", ...statuses.map((s) => s.toUpperCase())], kinds.map((kind) => [kind, ...statuses.map((s) => status.jobs.byKind[kind]![s] ?? 0)])),
    "",
    `Running (${status.jobs.running.length})`,
    status.jobs.running.length === 0
      ? "  none"
      : table(
          ["JOB", "KIND", "ATTEMPT", "LEASE OWNER", "AGE", "LEASE LEFT"],
          status.jobs.running.map((job) => [job.id, job.kind, `${job.attempt}/${job.maxAttempts}`, job.leaseOwner, duration(job.ageMs), duration(job.leaseExpiresInMs)]),
        ),
    // An instance on an older version answers --url without this list.
    ...(stalled.length === 0
      ? []
      : [
          "",
          `Stalled: lease ran out, the worker holding it is gone or stuck (${stalled.length})`,
          table(
            ["JOB", "KIND", "ATTEMPT", "LEASE OWNER", "AGE", "LEASE RAN OUT"],
            stalled.map((job) => [job.id, job.kind, `${job.attempt}/${job.maxAttempts}`, job.leaseOwner, duration(job.ageMs), job.leaseExpiresInMs === null ? "-" : `${duration(-job.leaseExpiresInMs)} ago`]),
          ),
        ]),
    "",
    `Failed or dead in the last 24 h (${status.jobs.failed.length})`,
    status.jobs.failed.length === 0
      ? "  none"
      : table(["JOB", "KIND", "STATE", "ATTEMPTS", "ERROR", "AT (UTC)"], status.jobs.failed.map((job) => [job.id, job.kind, job.state, `${job.attempts}/${job.maxAttempts}`, job.error, when(job.at)])),
    "",
    `${label("Sends")}${counts(status.effects)}`,
    `${label("Notices")}${counts(status.notices)}`,
    `${label("Schedules")}active ${status.schedules.active} · paused ${status.schedules.paused} · due ${status.schedules.due} · overdue ${status.schedules.overdue}`,
    ...status.schedules.overdueList.map((schedule) => `${label("")}overdue ${schedule.id} ${schedule.kind}, due ${when(schedule.nextRunAt)} (${duration(schedule.lateMs)} late)`),
    `${label("Agents")}${status.agents}`,
    `${label("Skills")}${counts(status.skills.byKind)}; email by state: ${counts(status.skills.byState)}; by mode: ${counts(status.skills.byMode)}`,
    `${label("Inbound")}last ${status.inbound.lastReceivedAt === null ? "never" : `${when(status.inbound.lastReceivedAt)} UTC (${duration(Date.parse(status.at) - Date.parse(status.inbound.lastReceivedAt))} ago)`}; last 24 h: ${counts(status.inbound.last24h)}`,
    `${label("Migrations")}${status.migrations.applied.length} applied${status.migrations.applied.length === 0 ? "" : ` (last ${status.migrations.applied.at(-1)!.name})`}; pending ${pending.length === 0 ? "none" : pending.join(", ")}`,
    // The worker applies migrations when it starts: one pending means it has not started since this code was deployed, or failed before.
    ...(pending.length === 0 ? [] : [`${label("")}run npm run platform:migrate, or read the worker's worker.start_failed line (it migrates when it starts)`]),
  ];
  return lines.join("\n");
}

function traceTable(rows: readonly AgentTraceLine[]): string {
  return rows.length === 0 ? "  none" : table(["LAST (UTC)", "TRACE", "ROWS", "!", "STEPS"], rows.map((row) => [when(row.endedAt), row.traceId, row.rows, row.problem ? "!" : " ", row.line]));
}

export function formatTrace(trace: OpsTrace): string {
  if (trace.kind === "not_found") return `Nothing found for ${trace.query}.`;
  if (trace.kind === "ambiguous") return `More than one trace starts with ${trace.query}: ${trace.traceIds.join(", ")}. Give more of the id.`;
  if (trace.kind === "agent") return [`Agent ${trace.agentId}: recent traces (! marks a failure or an unknown outcome)`, traceTable(trace.traces)].join("\n");
  const heading = `Trace for ${trace.query}: ${trace.entries.length} row(s)${trace.traceIds.length === 0 ? ", no trace id (joined by keys)" : `, trace ${trace.traceIds.join(", ")}`}${trace.truncated ? " (cut short: more rows were reachable)" : ""}`;
  return [
    heading,
    table(
      ["AT (UTC)", "SOURCE", "ID", "TRACE", "WHAT", "STATUS", "DETAIL"],
      trace.entries.map((entry) => [`${when(entry.at)}.${entry.at.slice(20, 23)}`, entry.source, entry.id, short(entry.traceId), entry.label, entry.status, entry.detail]),
    ),
  ].join("\n");
}

export function formatAgents(agents: readonly OpsAgentListItem[]): string {
  if (agents.length === 0) return "No agents.";
  return table(
    ["AGENT", "OWNER", "SKILLS", "EMAIL SKILLS BY MODE", "LAST ACTIVITY (UTC)", "CREATED"],
    agents.map((agent) => [agent.id, agent.owner, agent.skills, counts(agent.modes, "-"), when(agent.lastActivityAt), when(agent.createdAt)]),
  );
}

export function formatAgent(agent: OpsAgent): string {
  return [
    `Agent ${agent.id} · owner ${agent.owner} · revision ${agent.revision} · created ${when(agent.createdAt)} · last activity ${when(agent.lastActivityAt)}${agent.forgotAt === null ? "" : ` · forgot ${when(agent.forgotAt)}`}`,
    "",
    `Skills (${agent.skills.length})`,
    agent.skills.length === 0
      ? "  none"
      : table(
          ["SKILL", "KIND", "STATE", "MODE", "VERSION", "GEN", "CAP", "RECIPIENTS", "FEEDS"],
          agent.skills.map((skill) => [skill.id, skill.kind, skill.authoringState, skill.mode, skill.version, skill.generation, skill.dailyCap, skill.allowedRecipients, skill.feeds]),
        ),
    "",
    `Schedules (${agent.schedules.length})`,
    agent.schedules.length === 0
      ? "  none"
      : table(
          ["SCHEDULE", "KIND", "STATUS", "BY", "REPEAT", "NEXT RUN (UTC)", "LAST RUN", "RUNS"],
          agent.schedules.map((schedule) => [schedule.id, schedule.kind, schedule.status, schedule.createdBy, schedule.repeat ?? "once", when(schedule.nextRunAt), when(schedule.lastRunAt), schedule.runs]),
        ),
    "",
    `${label("Memory")}${counts(agent.memoryCounts)} · profile fields ${agent.profileFields}`,
    `${label("Notices")}pending ${agent.notices.pending} · ${counts(agent.notices.byStatus)}`,
    `${label("Turns")}${agent.turns.total} in all, ${agent.turns.last24h} in the last 24 h`,
    `${label("Connections")}${counts(agent.connections)}`,
    `${label("Open jobs")}${counts(agent.openJobs)}`,
    "",
    "Recent traces (! marks a failure or an unknown outcome)",
    traceTable(agent.recentTraces),
  ].join("\n");
}

export function formatJobs(jobs: readonly OpsJob[]): string {
  if (jobs.length === 0) return "No jobs match.";
  return table(
    ["JOB", "KIND", "STATUS", "ATTEMPTS", "AGENT", "UPDATED (UTC)", "ERROR", "TRACE"],
    jobs.map((job) => [job.id, job.kind, job.status, `${job.attempts}/${job.maxAttempts}`, short(job.agentId), when(job.updatedAt), job.error, short(job.traceId)]),
  );
}

export const formatRetry = (result: RetryResult): string =>
  `Re-queued ${result.kind} job ${result.jobId} (it was ${result.previousStatus}): due now, attempt ${result.attempts + 1} of at most ${result.maxAttempts}. Audited as ops.job_retry under trace ${result.traceId}.`;

export const formatScheduleNow = (result: ScheduleNowResult): string =>
  `Schedule ${result.scheduleId} (${result.kind}) is due now (it was due ${when(result.previousNextRunAt)} UTC); the worker's next sweep queues it. Audited as ops.schedule_now.`;

// ---------------------------------------------------------------------------------------------------------------
// Running

export type OpsIo = {
  /** Where output goes, one call per block. `false` means the reader is behind: `logs` and `tail` then wait for `drained`. */
  write(text: string): unknown;
  /** Resolves when the reader has caught up after a `write` returned false (stdout's 'drain'). */
  drained?(): Promise<void>;
  /** The platform database; default the pool for AQD_PLATFORM_DATABASE_URL. */
  pool?: pg.Pool;
  /** Where `logs` (without --file) and `tail` read. Default process.stdin. */
  stdin?: NodeJS.ReadableStream;
  /** For `--url`. Default the global fetch. */
  fetch?: typeof fetch;
  /** For `--url`: AQD_OPS_TOKEN is read from here. Default process.env. */
  env?: Readonly<Record<string, string | undefined>>;
};

const REMOTE_TIMEOUT_MS = 15_000;

const CODE_LIKE = /^[A-Za-z0-9_.-]{1,40}$/;

/** Why a request never got an answer, as a code: `ECONNREFUSED`, `ENOTFOUND`, `TimeoutError`. Never the error's message. */
function unreachable(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown; name?: unknown } } | null)?.cause;
  for (const candidate of [cause?.code, (error as { code?: unknown } | null)?.code, cause?.name, (error as { name?: unknown } | null)?.name]) {
    if (typeof candidate === "string" && CODE_LIKE.test(candidate) && candidate !== "Error" && candidate !== "TypeError") return candidate;
  }
  return "no answer";
}

/** One read from a deployed instance's ops routes, or null when the instance found nothing (`nothing_found`). Throws RemoteError saying what failed. */
async function remote(io: OpsIo, origin: string, route: string): Promise<unknown | null> {
  const token = (io.env ?? process.env).AQD_OPS_TOKEN?.trim();
  if (!token) throw new UsageError("--url needs the instance's ops token in AQD_OPS_TOKEN.");
  let response: Response;
  try {
    response = await (io.fetch ?? fetch)(new URL(route, origin), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS) });
  } catch (error) {
    throw new RemoteError(`Could not reach ${origin}: ${unreachable(error)}.`);
  }
  // Only a JSON answer can be the ops routes': anything else is a page in front of them or another app at that address.
  const json = /^application\/json\b/i.test(response.headers.get("content-type") ?? "");
  const body = json ? ((await response.json().catch(() => null)) as { error?: unknown } | null) : null;
  if (response.status === 404 && body?.error === "nothing_found") return null;
  if (response.status === 404) throw new RemoteError("The ops routes answered 404: they are off on that instance (AQD_OPS_TOKEN unset or shorter than 32 characters), or the URL is wrong.");
  if (response.status === 401 && body !== null) throw new RemoteError("The ops routes refused the token (401): AQD_OPS_TOKEN here differs from the instance's.");
  if (body === null || typeof body !== "object") {
    throw new RemoteError(`${origin} answered ${response.status} with something that is not the ops routes (an Access or WAF page in front of them, or another app?).`);
  }
  if (response.status === 503 && body.error === "not_configured") throw new RemoteError("The ops routes answered 503 not_configured: the instance has no platform database (AQD_PLATFORM_DATABASE_URL is not set there).");
  if (!response.ok) throw new RemoteError(`The ops routes answered ${response.status}${typeof body.error === "string" && CODE_LIKE.test(body.error) ? ` (${body.error})` : ""}.`);
  return body;
}

async function streamLogs(io: OpsIo, input: NodeJS.ReadableStream, filter: LogFilter, json: boolean): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    const out = renderLogLine(line, filter, { json });
    // A slow reader (a pager, `head` before it exits) gets the lines as fast as it reads them, not a whole file buffered in memory.
    if (out !== null && io.write(out) === false && io.drained !== undefined) await io.drained();
  }
}

/**
 * What a database failure means for the operator, by its code alone (a database error's message can quote a row): the connection, the
 * credentials, a database that is not there, or a schema behind this code. Null for anything that is not a database failure.
 */
export function databaseProblem(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return null;
  if (["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EAI_AGAIN", "ECONNRESET", "EHOSTUNREACH"].includes(code)) {
    return `database: could not connect (${code}). Is PostgreSQL running, and is AQD_PLATFORM_DATABASE_URL right?`;
  }
  if (!(error instanceof pg.DatabaseError) || !/^[0-9A-Z]{5}$/.test(code)) return null;
  if (code === "28P01" || code === "28000") return `database: the user or password was refused (${code}). Check AQD_PLATFORM_DATABASE_URL.`;
  if (code === "3D000") return `database: that database does not exist (${code}). Check AQD_PLATFORM_DATABASE_URL.`;
  if (code === "42703" || code === "42P01") {
    return `database: the schema is behind this code (${code}: a column or table it reads is missing). Run npm run platform:migrate, or read the worker's worker.start_failed line (it migrates when it starts).`;
  }
  if (code === "57P01" || code === "57P03" || code.startsWith("08")) return `database: the connection was lost or refused (${code}). Try again in a moment.`;
  return `database: error ${code}.`;
}

/** Runs one command and returns the process's exit code: 0 done, 1 refused or nothing found, 2 a usage error. */
export async function runOps(command: OpsCommand, io: OpsIo): Promise<number> {
  const pool = () => io.pool ?? getPlatformPool();
  const show = <T>(value: T, format: (safe: T) => string, json: boolean) => {
    const safe = redactOpsOutput(value);
    io.write(json ? JSON.stringify(safe, null, 2) : format(safe));
  };
  try {
    switch (command.name) {
      case "help":
        io.write(USAGE);
        return 0;
      case "status": {
        const status = command.url ? ((await remote(io, command.url, "/api/ops/status")) as OpsStatus) : await opsStatus(pool());
        show(status, formatStatus, command.json);
        return 0;
      }
      case "trace": {
        const trace: OpsTrace = command.url
          ? (((await remote(io, command.url, `/api/ops/trace/${encodeURIComponent(command.id)}`)) as OpsTrace | null) ?? { kind: "not_found", query: command.id })
          : await opsTrace(pool(), command.id);
        show(trace, formatTrace, command.json);
        return trace.kind === "not_found" || trace.kind === "ambiguous" ? 1 : 0;
      }
      case "agents":
        show(await opsAgents(pool()), formatAgents, command.json);
        return 0;
      case "agent": {
        const agent = command.url ? ((await remote(io, command.url, `/api/ops/agents/${encodeURIComponent(command.id)}`)) as OpsAgent | null) : await opsAgent(pool(), command.id);
        if (agent === null) {
          io.write(command.json ? JSON.stringify({ error: "not_found" }) : `No agent has the id or owner id ${command.id}.`);
          return 1;
        }
        show(agent, formatAgent, command.json);
        return 0;
      }
      case "jobs":
        show(await opsJobs(pool(), command.filter), formatJobs, command.json);
        return 0;
      case "retry":
        show(await retryJob(pool(), command.jobId), formatRetry, command.json);
        return 0;
      case "schedule-now":
        show(await scheduleNow(pool(), command.scheduleId), formatScheduleNow, command.json);
        return 0;
      case "logs":
      case "tail": {
        const file = command.name === "logs" ? command.file : undefined;
        if (file === undefined && io.stdin === undefined && process.stdin.isTTY) throw new UsageError(`${command.name} reads log lines from stdin: pipe them in${command.name === "logs" ? " or name a file with --file" : ""}.`);
        const input = file !== undefined ? createReadStream(file, { encoding: "utf8" }) : (io.stdin ?? process.stdin);
        try {
          await streamLogs(io, input, command.filter, command.json);
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          if (file !== undefined && (code === "ENOENT" || code === "EACCES" || code === "EISDIR")) throw new UsageError(`--file ${file} cannot be read (${code}).`);
          throw error;
        }
        return 0;
      }
    }
  } catch (error) {
    const json = command.name !== "help" && "json" in command && command.json;
    if (error instanceof UsageError) {
      io.write(error.message);
      return 2;
    }
    if (error instanceof RemoteError) {
      io.write(json ? JSON.stringify({ error: "remote", reason: error.message }) : error.message);
      return 1;
    }
    if (error instanceof OpsActionError) {
      io.write(json ? JSON.stringify({ error: error.code, reason: error.message }) : `Refused: ${error.message}`);
      return 1;
    }
    const problem = databaseProblem(error);
    if (problem !== null) {
      io.write(json ? JSON.stringify({ error: "database", code: (error as { code: string }).code, reason: problem }) : problem);
      return 1;
    }
    throw error;
  }
}

async function main(): Promise<void> {
  let command: OpsCommand;
  try {
    command = parseOpsArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  const needsDatabase = !(command.name === "help" || command.name === "logs" || command.name === "tail" || ("url" in command && command.url !== undefined));
  if (needsDatabase && !platformDatabaseUrl()) {
    console.error("AQD_PLATFORM_DATABASE_URL is not set (or use --url <origin> for status, trace and agent).");
    process.exitCode = 2;
    return;
  }
  // A reader that stops early (`| head`, a pager closed) is not a failure: the output it wanted is out, so the command ends quietly.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(0);
    throw error;
  });
  const io: OpsIo = {
    write: (text) => process.stdout.write(`${text}\n`),
    drained: () => new Promise((resolve) => process.stdout.once("drain", () => resolve())),
  };
  try {
    // One trace for the command, so the audit event of a retry or schedule-now names it.
    process.exitCode = await withLogContext({ traceId: newTraceId() }, () => runOps(command, io));
  } finally {
    if (needsDatabase) await closePlatformPool();
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    // Only the error's class and code: a database error's message can quote a row.
    const failure = error as { name?: unknown; code?: unknown };
    console.error(databaseProblem(error) ?? `platform:ops failed: ${typeof failure.name === "string" ? failure.name : "Error"}${typeof failure.code === "string" ? ` ${failure.code}` : ""}`);
    process.exitCode = 1;
  });
}
