// The operator's read-only view of the running platform (docs/platform/PILOT_RUNBOOK.md, "Operating it"): what the worker is doing,
// what is stuck, what one inbound email or WhatsApp message led to, and the state of one agent. `npm run platform:ops` prints it and the
// ops HTTP routes (app/api/ops/**) serve it; both call these functions and nothing else.
//
// Every function takes a Queryable and only reads. What it returns is metadata by construction: each query names its columns, and no
// column that holds content is ever selected (mail, mail subjects, memory text, the owner's words and the agent's replies, summaries,
// notice subjects and bodies, reminder notes, classifier output, stage inputs and results, audit details, payload text). Free-text
// columns that are meant to hold a code (a job's last error, a decision's reason, a notice's reason) are passed on only when they look
// like a code; anything else is shown as `(text)`. Email addresses and phone numbers are masked (`f…@example.com`, `+97…3321`), owner
// ids are cut to 8 characters, skill titles and agent names are not shown at all. `redactOpsOutput` then applies the log redaction
// (lib/redact.ts) to the whole result, as a second line of defence, before anything prints or leaves the process.
//
// A trace (`opsTrace`) is every row that carries the trace id (migration 007), merged with what the foreign keys reach from them, so rows
// written before trace ids existed (null trace_id) still join the story: an inbound event, its decision, the decision's effect and the
// effect's send attempts; a job and its stage attempts; a turn and the memory, reminder and review job it led to; a notice and its send job.
// A job with no trace id ran under its own id (the worker's fallback), so that id is followed as a trace too.
import { isTraceId, maskContacts } from "../log";
import { isRedactedEntry, safeString } from "../redact";
import { isUuid, JobKind, JobStatus } from "./contracts";
import type { Queryable } from "./db";
import { OVERDUE_SCHEDULE_MS, readWorkerHealth, type WorkerHealth } from "./health";
import { migrations } from "./migrations";
import { noticeReasonCode } from "./owner/updates-view";

export { OVERDUE_SCHEDULE_MS };
/** The migration that added the trace_id columns. Until it is applied (a worker that failed to start never ran it), status and jobs show no traces. */
export const TRACE_MIGRATION = "007_trace_ids";
/** The most rows one trace gathers (with every foreign-key round), so one id can never make the tool read the database. */
export const MAX_TRACE_ROWS = 400;
const MAX_ROWS_PER_QUERY = 200;
const MAX_FK_ROUNDS = 6;
const MAX_QUERY_LENGTH = 300;
const DEFAULT_JOBS_LIMIT = 50;
export const MAX_JOBS_LIMIT = 500;
const RECENT_TRACES = 10;
const MAX_LINE_STEPS = 6;

export type Counts = Record<string, number>;

// ---------------------------------------------------------------------------------------------------------------
// Masking and codes

/** An owner id as ops shows it: its first 8 characters. Owner ids are opaque, but nothing here needs more than enough to tell two apart. */
export function maskOwner(ownerId: string): string {
  return ownerId.length <= 8 ? "…" : `${ownerId.slice(0, 8)}…`;
}

/** An address or phone number masked: `f…@example.com`, `+97…3321`. A phone is recognised with or without its `+`. */
export function maskHandle(value: string | null): string | null {
  if (value === null) return null;
  if (value.includes("@")) return maskContacts(value);
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7 ? `+${digits.slice(0, 2)}…${digits.slice(-4)}` : maskContacts(value);
}

/** An audit actor (`owner:<id>`, `operator:<id>`, `worker`, `operator`) with the person's id cut like an owner id. */
export function maskActor(actor: string): string {
  const match = /^([a-z_]+):(.+)$/.exec(actor);
  if (match === null) return maskContacts(actor);
  return `${match[1]}:${maskOwner(match[2]!)}`;
}

const CODE = /^[A-Za-z0-9_.:,/-]{1,80}$/;
/** What a free-text value that should hold a code is shown as when it does not look like one. */
export const NOT_A_CODE = "(text)";

/** A value meant to be a code (`no_rule`, `matched:invoice-to-finance`, `live_check:paused`), or `(text)` when it is anything else. */
export function codeOf(value: string | null): string | null {
  if (value === null || value === "") return null;
  return CODE.test(value) ? maskContacts(value) : NOT_A_CODE;
}

const KNOWN_JOB_ERRORS: Readonly<Record<string, string>> = {
  "Lease expired on the final attempt.": "lease_expired_final",
  "Lease expired; leased again.": "lease_expired",
};

/**
 * A job's `last_error` as ops shows it. The worker stores an error's class and SQLSTATE (`DatabaseError 23505`) and never its message,
 * but a transport's rejection and a permanent error keep their own words, which are not shown: only a class name or a code survives.
 */
export function jobErrorOf(text: string | null): string | null {
  if (text === null || text === "") return null;
  const known = KNOWN_JOB_ERRORS[text];
  if (known !== undefined) return known;
  if (CODE.test(text)) return maskContacts(text);
  const pair = /^([A-Za-z][A-Za-z0-9_$]{0,59}) ([A-Za-z0-9_]{1,40})$/.exec(text);
  if (pair !== null) return `${pair[1]} ${pair[2]}`;
  const errorClass = /^([A-Z][A-Za-z0-9_$]{0,59}(?:Error|Exception))\b/.exec(text);
  return errorClass !== null ? errorClass[1]! : NOT_A_CODE;
}

/** A stage attempt's `error` (`model_error: <detail>`): the reason code before the colon. */
export function stageErrorOf(text: string | null): string | null {
  if (text === null || text === "") return null;
  const reason = /^([a-z_]{1,40}):/.exec(text);
  return reason !== null ? reason[1]! : codeOf(text);
}

/**
 * The log redaction (lib/redact.ts) over a whole ops result: properties whose name holds content or a secret are dropped and every string is
 * masked and cut, at any depth. Unlike the log sink it keeps every array entry (the lists here are already bounded by their queries).
 * What ops prints or serves has been through this, so a field added later with a content name cannot leak.
 */
export function redactOpsOutput<T>(value: T): T {
  return walk(value, 0) as T;
}

function walk(value: unknown, depth: number): unknown {
  if (typeof value === "string") return safeString(value);
  if (value === null || typeof value !== "object") return typeof value === "function" || typeof value === "symbol" ? undefined : value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth > 12) return "[depth]";
  if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1) ?? null);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || isRedactedEntry(key, item)) continue;
    const safe = walk(item, depth + 1);
    if (safe !== undefined) out[maskContacts(key)] = safe;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers

const iso = (value: Date | string | null | undefined): string | null => (value === null || value === undefined ? null : new Date(value).toISOString());
const ms = (value: number | string | null): number | null => (value === null ? null : Math.round(Number(value)));
const toCounts = (rows: readonly { key: string | null; n: number }[]): Counts => Object.fromEntries(rows.map((row) => [row.key ?? "none", row.n]));
const short = (id: string | null): string => (id === null ? "-" : id.slice(0, 8));
/** The trace a job runs under, the one its log lines carry: its trace id, or its own id for a job queued before trace ids (`traceIdOf` in lib/platform/worker.ts). */
const jobTrace = (row: { id: string; trace_id: string | null }): string => row.trace_id ?? row.id;

// ---------------------------------------------------------------------------------------------------------------
// Status

export type RunningJob = {
  id: string;
  kind: string;
  agentId: string;
  attempt: number;
  maxAttempts: number;
  leaseOwner: string | null;
  /** Since the job was queued. */
  ageMs: number;
  /** Until its lease runs out; negative when it ran out (the worker holding it is gone, or stuck). */
  leaseExpiresInMs: number | null;
  /** The trace its log lines are under (`jobTrace`). */
  traceId: string | null;
};

export type FailedJob = {
  id: string;
  kind: string;
  agentId: string;
  /** `failed`: failed for good. `dead`: still leased, but its lease ran out on its last attempt (the queue fails it at the next lease). */
  state: "failed" | "dead";
  attempts: number;
  maxAttempts: number;
  error: string | null;
  at: string;
  /** The trace its log lines are under (`jobTrace`). */
  traceId: string | null;
};

export type OverdueSchedule = { id: string; agentId: string; kind: string; nextRunAt: string; lateMs: number };

export type OpsStatus = {
  /** The database's clock when the status was read. */
  at: string;
  health: WorkerHealth;
  jobs: {
    /** By kind, then status: queued and leased as they are now; done, failed and cancelled over the last 24 hours. */
    byKind: Record<string, Counts>;
    /** Leased, with a live lease. */
    running: RunningJob[];
    /** Leased with attempts left, but the lease ran out: the worker holding it is gone or stuck (a worker takes it back at its next lease). */
    stalled: RunningJob[];
    /** Failed for good in the last 24 hours, and dead (see FailedJob), newest first. */
    failed: FailedJob[];
  };
  /** Outbox effects (forwards) by status, `unknown` included: every one there is. */
  effects: Counts;
  /** Owner notices by status (the ledger keeps 90 days). */
  notices: Counts;
  schedules: { active: number; paused: number; due: number; overdue: number; overdueList: OverdueSchedule[] };
  agents: number;
  skills: { byKind: Counts; byState: Counts; byMode: Counts };
  inbound: { lastReceivedAt: string | null; last24h: Counts };
  migrations: { applied: { name: string; appliedAt: string }[]; pending: string[] };
};

/** Whether migration 007 (the trace_id columns) is applied, so a query may select `trace_id`. */
async function hasTraceIds(db: Queryable): Promise<boolean> {
  const { rows } = await db.query<{ applied: boolean }>("select exists (select 1 from platform_migrations where name = $1) as applied", [TRACE_MIGRATION]);
  return rows[0]!.applied;
}

/**
 * The whole platform at a glance: worker health, the queue, sends, notices, schedules, agents, skills, inbound mail and migrations. It reads
 * a schema whose migrations are not all applied too (new code, a worker that failed before it migrated): the jobs then show no trace, and
 * the migrations line says what is pending.
 */
export async function opsStatus(db: Queryable): Promise<OpsStatus> {
  const applied = await db.query<{ name: string; applied_at: Date }>("select name, applied_at from platform_migrations order by name");
  const traceColumn = applied.rows.some((row) => row.name === TRACE_MIGRATION) ? "trace_id" : "null::text as trace_id";
  const clock = await db.query<{ now: Date; live: number }>("select now() as now, (select count(*) from jobs where status = 'leased' and lease_until > now())::int as live");
  const health = await readWorkerHealth(db, clock.rows[0]!.live);
  const byKind = await db.query<{ kind: string; status: string; n: number }>(
    `select kind, status, count(*)::int as n from jobs
     where status in ('queued', 'leased') or updated_at > now() - interval '24 hours'
     group by kind, status order by kind, status`,
  );
  const leased = await db.query<{ id: string; kind: string; agent_id: string; attempts: number; max_attempts: number; lease_owner: string | null; age_ms: number; lease_ms: number | null; trace_id: string | null }>(
    `select id, kind, agent_id, attempts, max_attempts, lease_owner, ${traceColumn},
            (extract(epoch from (now() - created_at)) * 1000)::float8 as age_ms,
            (extract(epoch from (lease_until - now())) * 1000)::float8 as lease_ms
     from jobs where status = 'leased' and (lease_until > now() or attempts < max_attempts) order by created_at, id limit 100`,
  );
  const failed = await db.query<{ id: string; kind: string; agent_id: string; state: "failed" | "dead"; attempts: number; max_attempts: number; last_error: string | null; updated_at: Date; trace_id: string | null }>(
    `select id, kind, agent_id, attempts, max_attempts, last_error, updated_at, ${traceColumn},
            case when status = 'failed' then 'failed' else 'dead' end as state
     from jobs
     where (status = 'failed' and updated_at > now() - interval '24 hours')
        or (status = 'leased' and lease_until <= now() and attempts >= max_attempts)
     order by updated_at desc, id limit 50`,
  );
  const effects = await db.query<{ key: string; n: number }>("select status as key, count(*)::int as n from outbox_effects group by status order by status");
  const notices = await db.query<{ key: string; n: number }>("select status as key, count(*)::int as n from owner_notices group by status order by status");
  const schedules = await db.query<{ active: number; paused: number; due: number; overdue: number }>(
    `select count(*) filter (where status = 'active')::int as active,
            count(*) filter (where status = 'paused')::int as paused,
            count(*) filter (where status = 'active' and next_run_at <= now())::int as due,
            count(*) filter (where status = 'active' and next_run_at <= now() - $1 * interval '1 millisecond')::int as overdue
     from agent_schedules`,
    [OVERDUE_SCHEDULE_MS],
  );
  const overdue = await db.query<{ id: string; agent_id: string; kind: string; next_run_at: Date; late_ms: number }>(
    `select id, agent_id, kind, next_run_at, (extract(epoch from (now() - next_run_at)) * 1000)::float8 as late_ms
     from agent_schedules where status = 'active' and next_run_at <= now() - $1 * interval '1 millisecond'
     order by next_run_at, id limit 10`,
    [OVERDUE_SCHEDULE_MS],
  );
  const agents = await db.query<{ n: number }>("select count(*)::int as n from personal_agents");
  const skillKinds = await db.query<{ key: string; n: number }>("select kind as key, count(*)::int as n from skills group by kind order by kind");
  const skillStates = await db.query<{ key: string; n: number }>("select authoring_state as key, count(*)::int as n from skills where kind = 'email_triage' group by authoring_state order by authoring_state");
  const skillModes = await db.query<{ key: string; n: number }>("select mode as key, count(*)::int as n from activations group by mode order by mode");
  const inboundLast = await db.query<{ last: Date | null }>("select max(received_at) as last from inbound_events");
  const inbound24h = await db.query<{ key: string; n: number }>("select status as key, count(*)::int as n from inbound_events where received_at > now() - interval '24 hours' group by status order by status");

  const kinds: Record<string, Counts> = {};
  for (const row of byKind.rows) (kinds[row.kind] ??= {})[row.status] = row.n;
  const appliedNames = new Set(applied.rows.map((row) => row.name));
  const runningJob = (row: (typeof leased.rows)[number]): RunningJob => ({
    id: row.id, kind: row.kind, agentId: row.agent_id, attempt: row.attempts, maxAttempts: row.max_attempts, leaseOwner: row.lease_owner,
    ageMs: ms(row.age_ms)!, leaseExpiresInMs: ms(row.lease_ms), traceId: jobTrace(row),
  });
  const live = (row: (typeof leased.rows)[number]) => row.lease_ms !== null && row.lease_ms > 0;
  return {
    at: iso(clock.rows[0]!.now)!,
    health,
    jobs: {
      byKind: kinds,
      running: leased.rows.filter(live).slice(0, 50).map(runningJob),
      stalled: leased.rows.filter((row) => !live(row)).slice(0, 50).map(runningJob),
      failed: failed.rows.map((row) => ({
        id: row.id, kind: row.kind, agentId: row.agent_id, state: row.state, attempts: row.attempts, maxAttempts: row.max_attempts,
        error: jobErrorOf(row.last_error), at: iso(row.updated_at)!, traceId: jobTrace(row),
      })),
    },
    effects: toCounts(effects.rows),
    notices: toCounts(notices.rows),
    schedules: {
      ...schedules.rows[0]!,
      overdueList: overdue.rows.map((row) => ({ id: row.id, agentId: row.agent_id, kind: row.kind, nextRunAt: iso(row.next_run_at)!, lateMs: ms(row.late_ms)! })),
    },
    agents: agents.rows[0]!.n,
    skills: { byKind: toCounts(skillKinds.rows), byState: toCounts(skillStates.rows), byMode: toCounts(skillModes.rows) },
    inbound: { lastReceivedAt: iso(inboundLast.rows[0]!.last), last24h: toCounts(inbound24h.rows) },
    migrations: {
      applied: applied.rows.map((row) => ({ name: row.name, appliedAt: iso(row.applied_at)! })),
      pending: migrations.map((migration) => migration.name).filter((name) => !appliedNames.has(name)),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Jobs

/** `dead` is a pseudo-status: still `leased`, with its lease run out on its last attempt. */
export type OpsJobStatus = JobStatus | "dead";
export const OPS_JOB_STATUSES: readonly OpsJobStatus[] = [...JobStatus.options, "dead"];

export type OpsJobsFilter = { status?: OpsJobStatus; kind?: JobKind; agentId?: string; limit?: number };

export type OpsJob = {
  id: string;
  kind: string;
  status: OpsJobStatus;
  agentId: string;
  /** The unit of work the job names: an event, effect, notice or turn id, `runId:batch`, `scheduleId:occurrence`. */
  refId: string | null;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresInMs: number | null;
  runAfter: string;
  createdAt: string;
  updatedAt: string;
  error: string | null;
  traceId: string | null;
};

/** The jobs that match every given filter, most recently changed first (at most 500, default 50). Throws RangeError on a bad filter. */
export async function opsJobs(db: Queryable, filter: OpsJobsFilter = {}): Promise<OpsJob[]> {
  const limit = filter.limit ?? DEFAULT_JOBS_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_JOBS_LIMIT) throw new RangeError(`limit must be a whole number from 1 to ${MAX_JOBS_LIMIT}.`);
  if (filter.status !== undefined && !OPS_JOB_STATUSES.includes(filter.status)) throw new RangeError(`status must be one of ${OPS_JOB_STATUSES.join(", ")}.`);
  if (filter.kind !== undefined && !(JobKind.options as readonly string[]).includes(filter.kind)) throw new RangeError(`kind must be one of ${JobKind.options.join(", ")}.`);
  if (filter.agentId !== undefined && !isUuid(filter.agentId)) throw new RangeError("agent must be an agent id (a uuid).");
  const dead = "(status = 'leased' and lease_until <= now() and attempts >= max_attempts)";
  const where: string[] = [];
  const params: unknown[] = [];
  const param = (value: unknown, cast: string) => `$${params.push(value)}::${cast}`;
  if (filter.status === "dead") where.push(dead);
  else if (filter.status === "leased") where.push(`status = 'leased' and not ${dead}`);
  else if (filter.status !== undefined) where.push(`status = ${param(filter.status, "text")}`);
  if (filter.kind !== undefined) where.push(`kind = ${param(filter.kind, "text")}`);
  if (filter.agentId !== undefined) where.push(`agent_id = ${param(filter.agentId, "uuid")}`);
  // Before migration 007 there is no trace_id column: each job is then shown under its own id, the trace the worker logged it under.
  const traceColumn = (await hasTraceIds(db)) ? "trace_id" : "null::text as trace_id";
  const { rows } = await db.query<{
    id: string; kind: string; status: JobStatus; agent_id: string; ref_id: string | null; attempts: number; max_attempts: number; lease_owner: string | null;
    lease_ms: number | null; run_after: Date; created_at: Date; updated_at: Date; last_error: string | null; trace_id: string | null; is_dead: boolean;
  }>(
    `select id, kind, status, agent_id, ref_id, attempts, max_attempts, lease_owner, run_after, created_at, updated_at, last_error, ${traceColumn},
            (extract(epoch from (lease_until - now())) * 1000)::float8 as lease_ms, ${dead} as is_dead
     from jobs
     where ${where.length === 0 ? "true" : where.join(" and ")}
     order by updated_at desc, id limit ${param(limit, "int")}`,
    params,
  );
  return rows.map((row) => ({
    id: row.id, kind: row.kind, status: row.is_dead ? "dead" : row.status, agentId: row.agent_id, refId: row.ref_id === null ? null : maskContacts(row.ref_id),
    attempts: row.attempts, maxAttempts: row.max_attempts, leaseOwner: row.lease_owner, leaseExpiresInMs: row.status === "leased" ? ms(row.lease_ms) : null,
    runAfter: iso(row.run_after)!, createdAt: iso(row.created_at)!, updatedAt: iso(row.updated_at)!, error: jobErrorOf(row.last_error), traceId: jobTrace(row),
  }));
}

// ---------------------------------------------------------------------------------------------------------------
// Traces

/** The tables migration 007 gave a trace id, in the order work flows through them. */
export const TRACE_SOURCES = [
  "inbound_events", "jobs", "stage_attempts", "decisions", "outbox_effects", "effect_attempts",
  "owner_turns", "agent_memories", "agent_schedules", "owner_notices", "audit_events",
] as const;
export type TraceSource = (typeof TRACE_SOURCES)[number];

export type TraceEntry = {
  /** When the row was written (for an attempt, when it started). */
  at: string;
  source: TraceSource;
  id: string;
  /** What the row is, in a word or two: `mail.decide`, `classify`, `forward`, `whatsapp message`. */
  label: string;
  status: string | null;
  /** Content-free particulars: attempts, durations, rule ids and reason codes, masked addresses, lengths. */
  detail: string;
  traceId: string | null;
  agentId: string | null;
};

export type AgentTraceLine = {
  traceId: string;
  startedAt: string;
  endedAt: string;
  rows: number;
  /** The first steps of the trace, `inbound admitted → mail.decide done → review no_rule`. */
  line: string;
  /** Something in it failed, is unknown, or is dead. */
  problem: boolean;
};

export type OpsTrace =
  | {
      kind: "trace";
      query: string;
      /** The rows the id named directly (by id, message id or job reference); empty when it was only a trace id. */
      matched: { source: TraceSource; id: string }[];
      /** The trace ids the rows carry, to look up in the logs (`logs --trace`); a job queued before trace ids existed ran under its own id. */
      traceIds: string[];
      entries: TraceEntry[];
      /** More rows were reachable than MAX_TRACE_ROWS. */
      truncated: boolean;
    }
  | { kind: "agent"; query: string; agentId: string; traces: AgentTraceLine[] }
  /** A trace prefix that more than one trace id starts with: the first few, so the operator can give more characters. */
  | { kind: "ambiguous"; query: string; traceIds: string[] }
  | { kind: "not_found"; query: string };

type Row = Record<string, any>;

/** The columns each table is read with. None of them holds content (see the header of this file). */
const COLUMNS: Readonly<Record<TraceSource, string>> = {
  inbound_events: "id, agent_id, trace_id, received_at as at, status, mode, skill_id, review_reason, source_identity",
  jobs: `id, agent_id, trace_id, created_at as at, updated_at, kind, status, attempts, max_attempts, ref_id, payload, lease_owner, lease_until, last_error,
         (status = 'leased' and lease_until <= now() and attempts >= max_attempts) as is_dead,
         (status = 'leased' and lease_until <= now() and attempts < max_attempts) as is_stalled`,
  stage_attempts: "id, agent_id, trace_id, created_at as at, updated_at, job_id, stage, status, error, (usage ->> 'totalTokens') as tokens",
  decisions: "id, agent_id, trace_id, created_at as at, event_id, stage_attempt_id, mode, action, rule_id, recipient, reason",
  outbox_effects: "id, agent_id, trace_id, created_at as at, updated_at, decision_id, recipient, status",
  effect_attempts: "id, null::uuid as agent_id, trace_id, started_at as at, finished_at, effect_id, attempt, status, (provider_message_id is not null) as has_provider_id",
  owner_turns: "id, agent_id, trace_id, created_at as at, channel, kind, skill_id, char_length(owner_text) as owner_length, (reply_text is not null) as replied",
  agent_memories: "id, agent_id, trace_id, created_at as at, target, state, source, source_turn_id",
  agent_schedules: "id, agent_id, trace_id, created_at as at, kind, status, repeat, exact, created_by, source_turn_id, next_run_at, runs",
  owner_notices: "id, agent_id, trace_id, created_at as at, schedule_id, kind, channel, destination, status, attempts, last_error, sent_at",
  audit_events: "id, agent_id, trace_id, created_at as at, actor, operation, target",
};

async function select(db: Queryable, source: TraceSource, where: string, params: unknown[]): Promise<Row[]> {
  const { rows } = await db.query<Row>(`select ${COLUMNS[source]} from ${source} where ${where} order by at, id limit ${MAX_ROWS_PER_QUERY}`, params);
  return rows;
}

/** A row's place in the timeline. Every string in it comes from a code, a number, an id or a masked address. */
function entryOf(source: TraceSource, row: Row): TraceEntry {
  const base = { at: iso(row.at)!, source, id: String(row.id), traceId: row.trace_id ?? null, agentId: row.agent_id ?? null };
  const seconds = (from: unknown, to: unknown) => (to ? `${Math.max(0, Math.round((new Date(to as string).getTime() - new Date(from as string).getTime()) / 100) / 10)} s` : null);
  const parts = (...items: (string | null | false | undefined)[]) => items.filter((item): item is string => typeof item === "string" && item !== "").join(" · ");
  switch (source) {
    case "inbound_events":
      return { ...base, label: "inbound", status: row.status, detail: parts(row.mode && `mode ${row.mode}`, row.skill_id && `skill ${short(row.skill_id)}`, row.review_reason && `review ${codeOf(row.review_reason)}`, row.source_identity && `from ${maskContacts(row.source_identity)}`) };
    case "jobs": {
      const settled = row.status === "done" || row.status === "failed" || row.status === "cancelled";
      const error = jobErrorOf(row.last_error);
      // `dead` and `stalled` as `jobs` and `status` name them: a lease that ran out on the last attempt, or with attempts left.
      const status = row.is_dead === true ? "dead" : row.is_stalled === true ? "stalled" : row.status;
      const leased = row.status === "leased" && row.lease_owner && (status === "leased" ? `lease ${row.lease_owner}` : `lease ${row.lease_owner} ran out`);
      // A job without a trace id ran under its own id (the worker's fallback): that is the trace its log lines carry.
      return { ...base, traceId: jobTrace(row as { id: string; trace_id: string | null }), label: row.kind, status, detail: parts(`attempt ${row.attempts}/${row.max_attempts}`, settled && seconds(row.at, row.updated_at), leased, error && `error ${error}`) };
    }
    case "stage_attempts":
      return { ...base, label: row.stage, status: row.status, detail: parts(`job ${short(row.job_id)}`, row.status !== "frozen" && row.status !== "dispatched" && seconds(row.at, row.updated_at), row.tokens !== null && row.tokens !== undefined && `${Math.round(Number(row.tokens))} tokens`, stageErrorOf(row.error) && `error ${stageErrorOf(row.error)}`) };
    case "decisions":
      return { ...base, label: "decision", status: row.action, detail: parts(`mode ${row.mode}`, row.rule_id && `rule ${codeOf(row.rule_id)}`, `reason ${codeOf(row.reason)}`, row.recipient && `to ${maskHandle(row.recipient)}`) };
    case "outbox_effects":
      return { ...base, label: "forward", status: row.status, detail: parts(`to ${maskHandle(row.recipient)}`, `decision ${short(row.decision_id)}`) };
    case "effect_attempts":
      return { ...base, label: "send attempt", status: row.status, detail: parts(`attempt ${row.attempt}`, seconds(row.at, row.finished_at), row.has_provider_id && "provider id recorded", `effect ${short(row.effect_id)}`) };
    case "owner_turns":
      return { ...base, label: `${row.channel} ${row.kind}`, status: null, detail: parts(`${row.owner_length} chars`, row.replied ? "replied" : "no reply", row.skill_id && `skill ${short(row.skill_id)}`) };
    case "agent_memories":
      return { ...base, label: `memory ${row.target}`, status: row.state, detail: parts(`source ${row.source}`, row.source_turn_id && `turn ${short(row.source_turn_id)}`) };
    case "agent_schedules":
      return { ...base, label: `schedule ${row.kind}`, status: row.status, detail: parts(`by ${row.created_by}`, row.repeat ? `repeats ${row.repeat}` : "once", row.exact && "exact", row.next_run_at && `next ${iso(row.next_run_at)}`, `runs ${row.runs}`) };
    case "owner_notices":
      return { ...base, label: `notice ${row.kind}`, status: row.status, detail: parts(`${row.channel}`, row.channel !== "none" && row.destination && `to ${maskHandle(row.destination)}`, `attempts ${row.attempts}`, noticeReasonCode(row.last_error) && `reason ${noticeReasonCode(row.last_error)}`) };
    case "audit_events":
      return { ...base, label: codeOf(row.operation) ?? "audit", status: null, detail: parts(`by ${maskActor(row.actor)}`, row.target && `target ${short(row.target)}`) };
  }
}

/**
 * Which of two rows stamped with the same instant comes first. The rows one transaction writes share its start time (`now()`), so the
 * time cannot say which came first; this puts the causal order back: what a job is queued for (the event, the turn, the decision and
 * its forward, the schedule, the notice) before the job, and a send attempt and the audit row of what happened after it. A decision's
 * transaction writes the decision, its forward and the `outbox.send` job in that order.
 */
const TIE_ORDER: readonly TraceSource[] = [
  "inbound_events", "owner_turns", "stage_attempts", "decisions", "outbox_effects", "agent_memories", "agent_schedules", "owner_notices",
  "jobs", "effect_attempts", "audit_events",
];
const SOURCE_ORDER = new Map<TraceSource, number>(TIE_ORDER.map((source, index) => [source, index]));
const byTime = (a: TraceEntry, b: TraceEntry) => a.at.localeCompare(b.at) || SOURCE_ORDER.get(a.source)! - SOURCE_ORDER.get(b.source)! || a.id.localeCompare(b.id);

/** Collects rows by `${source}:${id}`, up to the cap. */
class Gathered {
  readonly rows = new Map<string, { source: TraceSource; row: Row }>();
  truncated = false;

  /** Adds what is new and returns it. */
  add(source: TraceSource, rows: readonly Row[]): Row[] {
    const added: Row[] = [];
    for (const row of rows) {
      const key = `${source}:${row.id}`;
      if (this.rows.has(key)) continue;
      if (this.rows.size >= MAX_TRACE_ROWS) {
        this.truncated = true;
        break;
      }
      this.rows.set(key, { source, row });
      added.push(row);
    }
    if (rows.length >= MAX_ROWS_PER_QUERY) this.truncated = true;
    return added;
  }

  entries(): TraceEntry[] {
    return [...this.rows.values()].map(({ source, row }) => entryOf(source, row)).sort(byTime);
  }
}

const ids = (rows: readonly Row[], column = "id"): string[] => [...new Set(rows.map((row) => row[column]).filter((value): value is string => typeof value === "string"))];
const payloadIds = (rows: readonly Row[], kind: string, field: string): string[] =>
  ids(rows.filter((row) => row.kind === kind).map((row) => ({ id: (row.payload as Record<string, unknown> | null)?.[field] })).filter((row) => isUuid(row.id)));

/**
 * One round of following foreign keys from the rows found last round (`frontier`), in both directions where the link is one to one or one to
 * a few. Links that fan out to an agent's whole history are not followed: a repeating schedule leads to its own row, never to every notice it
 * ever produced, and a job's agent is not a link.
 */
async function followKeys(db: Queryable, frontier: Map<TraceSource, Row[]>): Promise<[TraceSource, Row[]][]> {
  const found: [TraceSource, Row[]][] = [];
  const add = async (source: TraceSource, where: string, values: string[]) => {
    if (values.length > 0) found.push([source, await select(db, source, where, [values])]);
  };
  const of = (source: TraceSource) => frontier.get(source) ?? [];

  const events = of("inbound_events");
  await add("decisions", "event_id = any($1::uuid[])", ids(events));
  await add("jobs", "kind = 'mail.decide' and ref_id = any($1::text[])", ids(events));

  const decisions = of("decisions");
  await add("inbound_events", "id = any($1::uuid[])", ids(decisions, "event_id"));
  await add("outbox_effects", "decision_id = any($1::uuid[])", ids(decisions));
  await add("stage_attempts", "id = any($1::uuid[])", ids(decisions, "stage_attempt_id"));

  const effects = of("outbox_effects");
  await add("decisions", "id = any($1::uuid[])", ids(effects, "decision_id"));
  await add("effect_attempts", "effect_id = any($1::uuid[])", ids(effects));
  await add("jobs", "kind = 'outbox.send' and ref_id = any($1::text[])", ids(effects));

  await add("outbox_effects", "id = any($1::uuid[])", ids(of("effect_attempts"), "effect_id"));

  const jobs = of("jobs");
  await add("stage_attempts", "job_id = any($1::uuid[])", ids(jobs));
  await add("inbound_events", "id = any($1::uuid[])", payloadIds(jobs, "mail.decide", "eventId"));
  await add("outbox_effects", "id = any($1::uuid[])", payloadIds(jobs, "outbox.send", "effectId"));
  await add("owner_notices", "id = any($1::uuid[])", payloadIds(jobs, "notice.send", "noticeId"));
  await add("owner_turns", "id = any($1::uuid[])", payloadIds(jobs, "memory.review", "turnId"));
  await add("agent_schedules", "id = any($1::uuid[])", payloadIds(jobs, "schedule.run", "scheduleId"));
  // The notices one occurrence produced: their dedupe key starts with `scheduleId:occurrence` (schedules.ts).
  const occurrences = jobs.filter((row) => row.kind === "schedule.run" && typeof row.ref_id === "string").map((row) => `${row.ref_id}%`);
  await add("owner_notices", "dedupe_key like any($1::text[])", occurrences);

  await add("jobs", "id = any($1::uuid[])", ids(of("stage_attempts"), "job_id"));

  const turns = of("owner_turns");
  await add("jobs", "kind = 'memory.review' and ref_id = any($1::text[])", ids(turns));
  await add("agent_memories", "source_turn_id = any($1::uuid[])", ids(turns));
  await add("agent_schedules", "source_turn_id = any($1::uuid[])", ids(turns));

  await add("owner_turns", "id = any($1::uuid[])", ids(of("agent_memories"), "source_turn_id"));

  const schedules = of("agent_schedules");
  await add("owner_turns", "id = any($1::uuid[])", ids(schedules, "source_turn_id"));
  // Only a one-off has one story; a repeating schedule's occurrences are separate traces.
  const oneOffs = ids(schedules.filter((row) => row.repeat === null));
  await add("jobs", "kind = 'schedule.run' and split_part(ref_id, ':', 1) = any($1::text[])", oneOffs);
  await add("owner_notices", "schedule_id = any($1::uuid[])", oneOffs);

  const notices = of("owner_notices");
  await add("jobs", "kind = 'notice.send' and ref_id = any($1::text[])", ids(notices));
  await add("agent_schedules", "id = any($1::uuid[])", ids(notices, "schedule_id"));

  // Audit events about anything found (an approval, an operator's resolution of an unknown send, a retry from this tool).
  const targets = [...frontier.values()].flatMap((rows) => ids(rows));
  await add("audit_events", "target = any($1::text[])", targets);
  return found;
}

/**
 * The trace a job without a trace id ran under: the worker uses the job's own id (`traceIdOf` in lib/platform/worker.ts), so the rows its
 * handler wrote, the jobs it queued and its log lines all carry that id.
 */
const jobTraces = (jobs: readonly Row[] = []): string[] => ids(jobs.filter((row) => row.trace_id === null || row.trace_id === undefined));

/**
 * Everything a set of trace ids and starting rows lead to (see followKeys), as a timeline, and the ids of the jobs in it that have no
 * trace id (queued before trace ids existed): each ran under its own id, which its handler's rows and its log lines carry.
 */
async function gather(db: Queryable, traceIds: readonly string[], seeds: readonly { source: TraceSource; row: Row }[]): Promise<{ gathered: Gathered; jobTraceIds: string[] }> {
  const gathered = new Gathered();
  const searched = new Set<string>();
  const jobTraceIds: string[] = [];
  let frontier = new Map<TraceSource, Row[]>();
  const push = (source: TraceSource, rows: readonly Row[]) => {
    const added = gathered.add(source, rows);
    if (added.length > 0) frontier.set(source, [...(frontier.get(source) ?? []), ...added]);
  };
  const byTrace = async (wanted: readonly string[]): Promise<Set<string>> => {
    const fresh = wanted.filter((traceId) => !searched.has(traceId));
    const matched = new Set<string>();
    if (fresh.length === 0) return matched;
    for (const traceId of fresh) searched.add(traceId);
    for (const source of TRACE_SOURCES) {
      const rows = await select(db, source, "trace_id = any($1::text[])", [fresh]);
      for (const row of rows) matched.add(row.trace_id);
      push(source, rows);
    }
    return matched;
  };
  for (const seed of seeds) push(seed.source, [seed.row]);
  await byTrace(traceIds);
  for (let round = 0; round < MAX_FK_ROUNDS && frontier.size > 0 && !gathered.truncated; round++) {
    const current = frontier;
    frontier = new Map();
    await byTrace(jobTraces(current.get("jobs")));
    for (const [source, rows] of await followKeys(db, current)) push(source, rows);
  }
  // Every job without a trace id ran under its own id, which its log lines carry (job.started, job.failed) whether or not its handler
  // wrote any row under it: `logs --trace` needs that id even for a job that failed before it wrote anything.
  const gatheredJobs = [...gathered.rows.values()].filter((entry) => entry.source === "jobs").map((entry) => entry.row);
  for (const traceId of jobTraces(gatheredJobs)) jobTraceIds.push(traceId);
  return { gathered, jobTraceIds };
}

/** The shortest trace prefix looked up: what the pretty log lines and the tables show. */
export const MIN_TRACE_PREFIX = 8;
const TRACE_PREFIX = /^[A-Za-z0-9_-]+$/;
const MAX_PREFIX_CANDIDATES = 5;

const isTracePrefix = (query: string): boolean => query.length >= MIN_TRACE_PREFIX && query.length < 64 && TRACE_PREFIX.test(query);

/**
 * The traces whose id starts with `prefix` (at most a few, enough to say it is ambiguous): trace ids in any traced table, and the ids of
 * jobs without one (each ran under its own id). Each query stops at its first few matches.
 */
async function tracesByPrefix(db: Queryable, prefix: string): Promise<{ traceId: string; job?: Row }[]> {
  const pattern = `${prefix.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const found = new Map<string, { traceId: string; job?: Row }>();
  for (const source of TRACE_SOURCES) {
    const { rows } = await db.query<{ trace_id: string }>(`select distinct trace_id from ${source} where trace_id like $1 limit ${MAX_PREFIX_CANDIDATES}`, [pattern]);
    for (const row of rows) found.set(row.trace_id, { traceId: row.trace_id });
    if (found.size > MAX_PREFIX_CANDIDATES) break;
  }
  for (const job of await select(db, "jobs", "trace_id is null and id::text like $1", [pattern])) {
    if (found.size > MAX_PREFIX_CANDIDATES) break;
    found.set(job.id, { traceId: job.id, job });
  }
  return [...found.values()].sort((a, b) => a.traceId.localeCompare(b.traceId)).slice(0, MAX_PREFIX_CANDIDATES);
}

/**
 * What one id leads to. The id may be a trace id or its first 8 or more characters (what the pretty log lines and the tables show), the id
 * of a job, inbound event, stage attempt, decision, outbox effect, send attempt, turn, memory, schedule, notice or audit event, an inbound
 * message's Message-ID, a job's reference (`<scheduleId>:<occurrence>`), or an agent id (then the agent's most recent traces, one line each).
 * A prefix more than one trace starts with is `ambiguous`. Read-only; at most MAX_TRACE_ROWS rows.
 */
export async function opsTrace(db: Queryable, rawQuery: string): Promise<OpsTrace> {
  const query = String(rawQuery ?? "").trim();
  if (query === "" || query.length > MAX_QUERY_LENGTH || /[\u0000-\u001f\u007f]/.test(query)) return { kind: "not_found", query: query.slice(0, MAX_QUERY_LENGTH) };

  const seeds: { source: TraceSource; row: Row }[] = [];
  const traceIds = new Set<string>();
  const named: boolean = isUuid(query); // a boolean, so the else branch keeps `query` a string
  if (named) {
    const agent = await db.query("select 1 from personal_agents where id = $1", [query]);
    if (agent.rowCount === 1) return { kind: "agent", query, agentId: query, traces: await agentTraces(db, query, RECENT_TRACES) };
    for (const source of TRACE_SOURCES) for (const row of await select(db, source, "id = $1", [query])) seeds.push({ source, row });
  } else {
    const bare = query.replace(/^<|>$/g, "");
    for (const row of await select(db, "inbound_events", "message_id = any($1::text[])", [[query, bare, `<${bare}>`]])) seeds.push({ source: "inbound_events", row });
    // `kind = any(...)` lets the (kind, ref_id) unique index answer.
    for (const row of await select(db, "jobs", "kind = any($2::text[]) and ref_id = $1", [query, JobKind.options])) seeds.push({ source: "jobs", row });
  }
  if (isTraceId(query)) {
    const { rows } = await db.query<{ found: boolean }>(`select (${TRACE_SOURCES.map((source) => `exists (select 1 from ${source} where trace_id = $1)`).join(" or ")}) as found`, [query]);
    if (rows[0]!.found) traceIds.add(query);
  }
  if (seeds.length === 0 && traceIds.size === 0 && isTracePrefix(query)) {
    // The pretty log lines and the tables show a trace by its first 8 characters: that is enough to look it up.
    const candidates = await tracesByPrefix(db, query);
    if (candidates.length > 1) return { kind: "ambiguous", query, traceIds: candidates.map((candidate) => candidate.traceId) };
    const [only] = candidates;
    if (only?.job !== undefined) seeds.push({ source: "jobs", row: only.job });
    else if (only !== undefined) traceIds.add(only.traceId);
  }
  for (const seed of seeds) if (typeof seed.row.trace_id === "string") traceIds.add(seed.row.trace_id);
  if (seeds.length === 0 && traceIds.size === 0) return { kind: "not_found", query };

  const { gathered, jobTraceIds } = await gather(db, [...traceIds], seeds);
  return {
    kind: "trace",
    query,
    matched: seeds.slice(0, 20).map((seed) => ({ source: seed.source, id: String(seed.row.id) })),
    traceIds: [...new Set([...traceIds, ...jobTraceIds])],
    entries: gathered.entries(),
    truncated: gathered.truncated,
  };
}

/** A trace's first steps as one line (`inbound admitted → mail.decide done → decision review`), and whether anything in it went wrong. */
export function traceLine(entries: readonly TraceEntry[]): { line: string; problem: boolean } {
  const steps = entries.slice(0, MAX_LINE_STEPS).map((entry) => (entry.status === null ? entry.label : `${entry.label} ${entry.status}`));
  const more = entries.length > MAX_LINE_STEPS ? ` → … (+${entries.length - MAX_LINE_STEPS})` : "";
  const problem = entries.some((entry) => entry.status === "failed" || entry.status === "unknown" || entry.status === "dead" || entry.status === "stalled");
  return { line: `${steps.join(" → ")}${more}`, problem };
}

/** The agent's most recent traces (by their latest row), one line each. */
export async function agentTraces(db: Queryable, agentId: string, limit = RECENT_TRACES): Promise<AgentTraceLine[]> {
  const withAgent = TRACE_SOURCES.filter((source) => source !== "effect_attempts");
  const time = (source: TraceSource) => (source === "inbound_events" ? "received_at" : "created_at");
  const { rows } = await db.query<{ trace_id: string; started_at: Date; ended_at: Date }>(
    `select trace_id, min(at) as started_at, max(at) as ended_at from (
       ${withAgent.map((source) => `(select trace_id, ${time(source)} as at from ${source} where agent_id = $1 and trace_id is not null order by ${time(source)} desc limit 200)`).join(" union all ")}
     ) recent group by trace_id order by max(at) desc, trace_id limit $2`,
    [agentId, limit],
  );
  if (rows.length === 0) return [];
  const gathered = new Gathered();
  const traceIds = rows.map((row) => row.trace_id);
  for (const source of TRACE_SOURCES) gathered.add(source, await select(db, source, "trace_id = any($1::text[])", [traceIds]));
  const entries = gathered.entries();
  return rows.map((row) => {
    const own = entries.filter((entry) => entry.traceId === row.trace_id);
    return { traceId: row.trace_id, startedAt: iso(row.started_at)!, endedAt: iso(row.ended_at)!, rows: own.length, ...traceLine(own) };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Agents

export type OpsAgentListItem = {
  id: string;
  owner: string;
  createdAt: string;
  forgotAt: string | null;
  skills: number;
  /** Email skills by activation mode (`none` without an activation). */
  modes: Counts;
  lastActivityAt: string | null;
};

const LAST_ACTIVITY = `greatest(
  (select max(created_at) from owner_turns t where t.agent_id = a.id),
  (select max(received_at) from inbound_events e where e.agent_id = a.id),
  (select max(created_at) from decisions d where d.agent_id = a.id),
  (select max(updated_at) from jobs j where j.agent_id = a.id),
  (select max(created_at) from owner_notices n where n.agent_id = a.id))`;

/** Every agent (at most 500), most recently active first: owner masked, skill counts by mode, last activity. No names, no titles. */
export async function opsAgents(db: Queryable): Promise<OpsAgentListItem[]> {
  const { rows } = await db.query<{ id: string; owner_id: string; created_at: Date; forgot_at: Date | null; skills: number; modes: Counts | null; last_activity: Date | null }>(
    `select a.id, a.owner_id, a.created_at, a.forgot_at,
            (select count(*) from skills s where s.agent_id = a.id)::int as skills,
            (select jsonb_object_agg(mode, n) from (
               select coalesce(v.mode, 'none') as mode, count(*)::int as n from skills s left join activations v on v.skill_id = s.id
               where s.agent_id = a.id and s.kind = 'email_triage' group by 1) m) as modes,
            ${LAST_ACTIVITY} as last_activity
     from personal_agents a
     order by last_activity desc nulls last, a.created_at desc, a.id limit 500`,
  );
  return rows.map((row) => ({
    id: row.id, owner: maskOwner(row.owner_id), createdAt: iso(row.created_at)!, forgotAt: iso(row.forgot_at), skills: row.skills, modes: row.modes ?? {}, lastActivityAt: iso(row.last_activity),
  }));
}

export type OpsAgent = {
  id: string;
  owner: string;
  createdAt: string;
  forgotAt: string | null;
  revision: number;
  skills: {
    id: string;
    kind: string;
    authoringState: string;
    mode: string | null;
    version: number | null;
    generation: number | null;
    dailyCap: number | null;
    allowedRecipients: number;
    feeds: number;
    updatedAt: string;
  }[];
  schedules: { id: string; kind: string; status: string; repeat: string | null; createdBy: string; exact: boolean; nextRunAt: string | null; lastRunAt: string | null; runs: number }[];
  /** Memory entries by state (`active`, `pending`); never their text. */
  memoryCounts: Counts;
  profileFields: number;
  notices: { pending: number; byStatus: Counts };
  turns: { total: number; last24h: number };
  connections: Counts;
  /** Open jobs by status. */
  openJobs: Counts;
  lastActivityAt: string | null;
  recentTraces: AgentTraceLine[];
};

/** One agent by its id or its owner's id, or null. Read-only and content-free (see the header of this file). */
export async function opsAgent(db: Queryable, idOrOwner: string): Promise<OpsAgent | null> {
  const key = String(idOrOwner ?? "").trim();
  if (key === "" || key.length > MAX_QUERY_LENGTH) return null;
  const found = await db.query<{ id: string; owner_id: string; created_at: Date; forgot_at: Date | null; revision: number; last_activity: Date | null }>(
    `select a.id, a.owner_id, a.created_at, a.forgot_at, a.revision, ${LAST_ACTIVITY} as last_activity
     from personal_agents a where ($1::uuid is not null and a.id = $1::uuid) or a.owner_id = $2 limit 1`,
    [isUuid(key) ? key : null, key],
  );
  const agent = found.rows[0];
  if (agent === undefined) return null;
  const id = agent.id;
  const skills = await db.query<{ id: string; kind: string; authoring_state: string; mode: string | null; version: number | null; generation: number | null; daily_cap: number | null; allowed: number | null; feeds: number; updated_at: Date }>(
    `select s.id, s.kind, s.authoring_state, v.mode, sv.version, v.generation, v.daily_cap, cardinality(v.allowed_recipients) as allowed,
            (select count(*) from trigger_bindings b where b.skill_id = s.id and b.enabled)::int as feeds, greatest(s.updated_at, v.updated_at) as updated_at
     from skills s left join activations v on v.skill_id = s.id left join skill_versions sv on sv.id = v.version_id
     where s.agent_id = $1 order by s.created_at, s.id`,
    [id],
  );
  const schedules = await db.query<{ id: string; kind: string; status: string; repeat: string | null; created_by: string; exact: boolean; next_run_at: Date | null; last_run_at: Date | null; runs: number }>(
    `select id, kind, status, repeat, created_by, exact, next_run_at, last_run_at, runs from agent_schedules
     where agent_id = $1 and (created_by = 'system' or status = 'active') order by created_by desc, next_run_at nulls last, id`,
    [id],
  );
  const memory = await db.query<{ key: string; n: number }>("select state as key, count(*)::int as n from agent_memories where agent_id = $1 group by state order by state", [id]);
  const profile = await db.query<{ n: number }>("select count(*)::int as n from owner_profile_fields where agent_id = $1", [id]);
  const notices = await db.query<{ key: string; n: number }>("select status as key, count(*)::int as n from owner_notices where agent_id = $1 group by status order by status", [id]);
  const turns = await db.query<{ total: number; recent: number }>(
    "select count(*)::int as total, count(*) filter (where created_at > now() - interval '24 hours')::int as recent from owner_turns where agent_id = $1",
    [id],
  );
  const connections = await db.query<{ key: string; n: number }>("select status as key, count(*)::int as n from connections where agent_id = $1 group by status order by status", [id]);
  const jobs = await db.query<{ key: string; n: number }>("select status as key, count(*)::int as n from jobs where agent_id = $1 and status in ('queued', 'leased') group by status order by status", [id]);
  const noticeCounts = toCounts(notices.rows);
  return {
    id,
    owner: maskOwner(agent.owner_id),
    createdAt: iso(agent.created_at)!,
    forgotAt: iso(agent.forgot_at),
    revision: agent.revision,
    skills: skills.rows.map((row) => ({
      id: row.id, kind: row.kind, authoringState: row.authoring_state, mode: row.mode, version: row.version, generation: row.generation,
      dailyCap: row.daily_cap, allowedRecipients: row.allowed ?? 0, feeds: row.feeds, updatedAt: iso(row.updated_at)!,
    })),
    schedules: schedules.rows.map((row) => ({
      id: row.id, kind: row.kind, status: row.status, repeat: row.repeat, createdBy: row.created_by, exact: row.exact,
      nextRunAt: iso(row.next_run_at), lastRunAt: iso(row.last_run_at), runs: row.runs,
    })),
    memoryCounts: toCounts(memory.rows),
    profileFields: profile.rows[0]!.n,
    notices: { pending: (noticeCounts.queued ?? 0) + (noticeCounts.sending ?? 0), byStatus: noticeCounts },
    turns: { total: turns.rows[0]!.total, last24h: turns.rows[0]!.recent },
    connections: toCounts(connections.rows),
    openJobs: toCounts(jobs.rows),
    lastActivityAt: iso(agent.last_activity),
    recentTraces: await agentTraces(db, id, RECENT_TRACES),
  };
}
