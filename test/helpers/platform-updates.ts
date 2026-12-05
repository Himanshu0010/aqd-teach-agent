// Helpers for the tests of schedules, notices, reminders and email verification (docs/platform/PERSONAL_LAYER.md, PR D): a second
// connection to the same throwaway schema (two workers), schedules and notices inserted in a chosen state, and one occurrence run
// through the real job queue and the real handler.
import assert from "node:assert/strict";
import pg from "pg";
import type { PersonalAgent } from "../../lib/platform/agents";
import { enqueueJob, leaseJobs, type Job } from "../../lib/platform/jobs";
import { handleScheduleRun, type ScheduleRepeat } from "../../lib/platform/owner/schedules";
import { testDatabaseUrl } from "./platform-db";

/** A second pool on the schema `pool` is bound to: another process, as far as the database can tell. The caller ends it. */
export async function otherPool(pool: pg.Pool): Promise<pg.Pool> {
  const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
  return new pg.Pool({ connectionString: testDatabaseUrl()!, options: `-c search_path=${schema}`, max: 4 });
}

export type ScheduleFields = {
  kind?: "daily_digest" | "weekly_review" | "review_reminder" | "shadow_check" | "reminder";
  status?: "active" | "paused" | "done" | "cancelled";
  repeat?: ScheduleRepeat | null;
  localTime?: number | null;
  weekday?: number | null;
  exact?: boolean;
  note?: string | null;
  next: Date | null;
  createdBy?: "system" | "owner";
};

/** A schedule row in exactly the state asked for (the repository functions would work out the next time themselves). */
export async function insertSchedule(pool: pg.Pool, agentId: string, fields: ScheduleFields): Promise<{ id: string; agentId: string }> {
  const kind = fields.kind ?? "reminder";
  const { rows } = await pool.query<{ id: string }>(
    `insert into agent_schedules (agent_id, kind, status, repeat, local_time, weekday, exact, note, next_run_at, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
    [
      agentId,
      kind,
      fields.status ?? "active",
      fields.repeat ?? null,
      fields.localTime ?? null,
      fields.weekday ?? null,
      fields.exact ?? kind === "reminder",
      fields.note === undefined ? (kind === "reminder" ? "Call Sam" : null) : fields.note,
      fields.next,
      fields.createdBy ?? (kind === "reminder" ? "owner" : "system"),
    ],
  );
  return { id: rows[0]!.id, agentId };
}

export type OccurrenceRun = { job: Job; after: { status: string; run_after: Date; attempts: number } };

/**
 * Queues one occurrence of a schedule the way the sweep does, leases it, and runs the real handler at `now`. Returns the job as it
 * was leased and what became of it (a held occurrence is queued again, later).
 */
export async function runOccurrence(pool: pg.Pool, schedule: { id: string; agentId: string }, occurrence: Date, now: Date): Promise<OccurrenceRun> {
  const iso = occurrence.toISOString();
  await enqueueJob(pool, { kind: "schedule.run", agentId: schedule.agentId, refId: `${schedule.id}:${iso}`, payload: { scheduleId: schedule.id, occurrence: iso } });
  const [job] = await leaseJobs(pool, { owner: "test", kinds: ["schedule.run"], limit: 1, leaseMs: 60_000 });
  assert.ok(job, "the occurrence's job was leased");
  await handleScheduleRun(pool, job, { now: () => now });
  const after = (await pool.query<OccurrenceRun["after"]>("select status, run_after, attempts from jobs where id = $1", [job.id])).rows[0]!;
  return { job, after };
}

export type NoticeRow = {
  id: string;
  agent_id: string;
  schedule_id: string | null;
  kind: string;
  channel: string;
  destination: string | null;
  dedupe_key: string;
  subject: string | null;
  body: string;
  status: string;
  attempts: number;
  lease_until: Date | null;
  provider_message_id: string | null;
  last_error: string | null;
  created_at: Date;
  sent_at: Date | null;
};

export const noticesOf = async (pool: pg.Pool, agentId: string): Promise<NoticeRow[]> =>
  (await pool.query<NoticeRow>("select * from owner_notices where agent_id = $1 order by created_at, id", [agentId])).rows;

/** Leases the next job of a kind, as a worker would. */
export async function leaseNext(pool: pg.Pool, kind: "notice.send" | "schedule.run"): Promise<Job> {
  const [job] = await leaseJobs(pool, { owner: "test", kinds: [kind], limit: 1, leaseMs: 60_000 });
  assert.ok(job, `a ${kind} job was waiting`);
  return job;
}

export type Owner = { agent: PersonalAgent; phone: string };
