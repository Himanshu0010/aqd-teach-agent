// Seeds and drivers for the research tests: example CSVs, owners with skills and Gmail connections, runs in chosen
// states, and a loop that runs queued research jobs through the handlers the way the worker will.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonalAgent } from "../../lib/platform/agents";
import { activateConnection, createConnection, type Connection } from "../../lib/platform/connections";
import { type JobKind } from "../../lib/platform/contracts";
import { completeJob, failJob, leaseJobs, type Job } from "../../lib/platform/jobs";
import { createEmailSkill, transitionAuthoring, type Skill } from "../../lib/platform/skills";
import type { ResearchHandlers } from "../../lib/platform/research";
import type { FetchedGmailMessage } from "../../lib/platform/sources/gmail";
import { newAgent } from "../helpers/platform-fixtures";

export const ACTOR = "owner:test";
export const RESEARCH_KINDS: readonly JobKind[] = ["research.interpret", "research.acquire", "research.evidence", "research.synthesize"];

export async function newSkill(pool: pg.Pool, agent: PersonalAgent, title = "Invoice triage"): Promise<Skill> {
  return createEmailSkill(pool, agent.id, { title, goal: "Forward vendor invoices to Finance and hold anything about bank details." }, ACTOR);
}

/**
 * An example CSV of `count` single-message threads, one a day from 2026-01-01 (from day `start` on, so a second file can
 * add messages the first did not have). Thread i is one of four kinds: i % 4 = 0 and 1 vendor invoices (labelled forward
 * to finance@example.com), 2 a bank-details change from the same vendor domain (labelled review), 3 a newsletter
 * (labelled skip).
 */
export function invoiceCsv(count: number, start = 0): string {
  const lines = ["message_id,thread_id,date,from,to,subject,body,outcome_action,outcome_destination"];
  for (let i = start; i < start + count; i++) {
    const date = new Date(Date.UTC(2026, 0, 1 + i, 9)).toISOString();
    const kind = i % 4;
    const [from, subject, body, action, destination] =
      kind === 2
        ? ["accounts@vendor.example.com", `Updated bank details ${i}`, `Our bank details have changed (notice ${i}). Please update your records.`, "review", ""]
        : kind === 3
          ? ["news@example.net", `Newsletter ${i}`, `Weekly digest number ${i} with product news.`, "skip", ""]
          : ["billing@vendor.example.com", `Invoice INV-${1000 + i}`, `Please find invoice INV-${1000 + i} attached. Amount due: EUR ${100 + i}.`, "forward", "finance@example.com"];
    lines.push([`<m-${i}@example.com>`, `t-${i}`, date, from, "finance-team@example.org", subject, body, action, destination].join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** An agent, its email skill moved to `researching`, and optionally an active Gmail connection for `mailbox`. */
export async function seedOwner(pool: pg.Pool, options: { gmail?: boolean; mailbox?: string | null } = {}) {
  const agent = await newAgent(pool);
  const skill = await newSkill(pool, agent);
  const connection = options.gmail ? await newGmailConnection(pool, agent, options.mailbox === undefined ? "owner@example.com" : options.mailbox) : null;
  return { agent, skill, connection };
}

export async function newGmailConnection(pool: pg.Pool, agent: PersonalAgent, mailbox: string | null = "owner@example.com"): Promise<Connection> {
  const created = await createConnection(pool, agent.id, { vendor: "composio_connect", accountLabel: "Work Gmail" }, ACTOR);
  return activateConnection(pool, agent.id, created.id, { accountLabel: "Work Gmail", mailbox }, ACTOR);
}

/** Moves the skill to `researching` and inserts a Gmail source and a run that is `acquiring` it, as confirmScope leaves them. */
export async function seedGmailRun(
  pool: pg.Pool,
  agent: PersonalAgent,
  skill: Skill,
  connection: Connection,
  bounds: { query?: string; after?: string; before?: string; max_messages?: number } = {},
): Promise<{ runId: string; sourceId: string }> {
  await transitionAuthoring(pool, agent.id, skill.id, "researching").catch(() => undefined);
  const query = { query: "list:finance-team.example.org", after: "2026-01-01", before: "2026-12-31", max_messages: 100, ...bounds };
  const source = await pool.query<{ id: string }>(
    "insert into evidence_sources (agent_id, skill_id, kind, connection_id, query) values ($1, $2, 'gmail', $3, $4::jsonb) returning id",
    [agent.id, skill.id, connection.id, JSON.stringify(query)],
  );
  const run = await pool.query<{ id: string }>(
    "insert into research_runs (agent_id, skill_id, status, source_id) values ($1, $2, 'acquiring', $3) returning id",
    [agent.id, skill.id, source.rows[0]!.id],
  );
  return { runId: run.rows[0]!.id, sourceId: source.rows[0]!.id };
}

/** A Gmail message as the source returns it. */
export function gmailMessage(index: number, overrides: Partial<FetchedGmailMessage> = {}): FetchedGmailMessage {
  const id = `g${String(index).padStart(3, "0")}`;
  return {
    id,
    threadId: `th-${id}`,
    receivedAt: new Date(Date.UTC(2026, 1, 1 + index, 8)).toISOString(),
    from: "billing@vendor.example.com",
    to: ["finance-team@example.org"],
    subject: `Invoice INV-${2000 + index}`,
    text: `Invoice INV-${2000 + index} for services. Amount due EUR ${200 + index}.`,
    labelIds: ["INBOX"],
    hasAttachments: false,
    headers: {},
    ...overrides,
  };
}

/**
 * Runs queued research jobs through the handlers until none is due: 'done' completes the job, 'retry' requeues it with no
 * backoff, as the worker will. Returns what ran, in order.
 */
export async function drainJobs(
  pool: pg.Pool,
  handlers: ResearchHandlers,
  options: { kinds?: readonly JobKind[]; maxRounds?: number; before?: (job: Job) => Promise<void> | void } = {},
): Promise<{ kind: JobKind; result: "done" | "retry"; job: Job }[]> {
  const ran: { kind: JobKind; result: "done" | "retry"; job: Job }[] = [];
  const owner = `test-worker-${randomUUID()}`;
  for (let round = 0; round < (options.maxRounds ?? 200); round++) {
    const jobs = await leaseJobs(pool, { owner, kinds: options.kinds ?? RESEARCH_KINDS, limit: 10, leaseMs: 60_000 });
    if (jobs.length === 0) return ran;
    for (const job of jobs) {
      await options.before?.(job);
      const handler = handlers[job.kind as keyof ResearchHandlers];
      const result = await handler(pool, job);
      ran.push({ kind: job.kind, result, job });
      if (result === "done") await completeJob(pool, job);
      else await failJob(pool, job, { error: "retry requested", retryable: true, backoffMs: 0 });
    }
  }
  throw new Error("drainJobs did not settle.");
}

export async function jobsOf(pool: pg.Pool, kind: JobKind): Promise<{ ref_id: string; status: string; payload: Record<string, unknown> }[]> {
  return (await pool.query("select ref_id, status, payload from jobs where kind = $1 order by ref_id", [kind])).rows;
}

export async function evidenceByCohort(pool: pg.Pool, sourceId: string): Promise<{ train: { id: string; subject: string }[]; holdout: { id: string; subject: string }[] }> {
  const { rows } = await pool.query<{ id: string; subject: string; cohort: string }>("select id, subject, cohort from evidence_refs where source_id = $1 order by received_at", [sourceId]);
  return { train: rows.filter((row) => row.cohort === "train"), holdout: rows.filter((row) => row.cohort === "holdout") };
}

/** A job row as the handlers receive it, for re-delivering a job that already ran (a worker may deliver twice). */
export async function jobById(pool: pg.Pool, kind: JobKind, refId: string, overrides: Partial<Job> = {}): Promise<Job> {
  const { rows } = await pool.query("select * from jobs where kind = $1 and ref_id = $2", [kind, refId]);
  const row = rows[0];
  if (!row) throw new Error(`No ${kind} job for ${refId}.`);
  return {
    id: row.id,
    kind: row.kind,
    agentId: row.agent_id,
    refId: row.ref_id,
    payload: row.payload,
    status: row.status,
    attempts: Math.max(row.attempts, 1),
    maxAttempts: row.max_attempts,
    leaseOwner: "test-worker",
    leaseUntil: new Date(Date.now() + 60_000),
    runAfter: row.run_after,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    traceId: row.trace_id,
    ...overrides,
  };
}
