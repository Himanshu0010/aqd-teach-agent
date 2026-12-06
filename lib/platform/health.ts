// The platform's health reading (docs/platform/ARCHITECTURE.md, "Worker", Health): the queue, sends and notices nobody has
// settled, recent failures, and the alerts that follow. The worker logs it once a minute as `worker.health`; the operator's tool
// (lib/platform/ops.ts, `npm run platform:ops -- status`) and the ops HTTP routes read the same numbers. It lives in its own module
// so the app and the tool can read it without loading the worker (and the Flue runtime and stage runner it brings).
import type { Queryable } from "./db";

export type WorkerHealth = {
  /** Jobs waiting to run (queued, whether or not due). */
  queued: number;
  /** How long the oldest due job has been waiting, or null when none is due. */
  oldestQueuedAgeMs: number | null;
  /** Effects whose send outcome is unknown and needs an operator. */
  unknownEffects: number;
  /**
   * Notices to an owner (a digest, a reminder, a verification code) that became unknown in the last 24 hours: sent for all anyone can tell,
   * or not. They are never sent again by themselves, so someone has to look at the channel. Only the last day counts, as for failed jobs:
   * a notice has no operator route that settles it (only a late answer from the bot can), and one that is unknown stays in the ledger for
   * 90 days, so counting it for as long would keep the alert on every line of the health output for three months about something nobody can act on.
   */
  unknownNotices: number;
  /** Jobs that failed for good in the last 24 hours. */
  failedJobs: number;
  /**
   * Handlers running right now. The worker reports its own; a reader in another process (the operator's tool) reports the jobs whose
   * lease is still live, across every worker.
   */
  inFlight: number;
  /** What is over its target right now, in a sentence each (see healthAlerts). Empty when nothing is. */
  alerts: string[];
};

/** A due job that has waited this long means the worker is behind (the plan's target: 60 seconds from accepted event to decision). */
export const QUEUE_WAIT_ALERT_MS = 60_000;

/** The alert sentences for a health reading. Pure. */
export function healthAlerts(health: Omit<WorkerHealth, "alerts">): string[] {
  const alerts: string[] = [];
  if (health.oldestQueuedAgeMs !== null && health.oldestQueuedAgeMs > QUEUE_WAIT_ALERT_MS) {
    alerts.push(`the oldest due job has waited ${Math.round(health.oldestQueuedAgeMs / 1000)} s`);
  }
  if (health.unknownEffects > 0) alerts.push(`${health.unknownEffects} send(s) with an unknown outcome need a person`);
  if (health.unknownNotices > 0) alerts.push(`${health.unknownNotices} notice(s) to an owner with an unknown outcome in the last 24 hours need a person`);
  if (health.failedJobs > 0) alerts.push(`${health.failedJobs} job(s) failed for good in the last 24 hours`);
  return alerts;
}

/** The health reading from the database, with `inFlight` supplied by the caller (see WorkerHealth). One read-only query. */
export async function readWorkerHealth(db: Queryable, inFlight: number): Promise<WorkerHealth> {
  const { rows } = await db.query<{ queued: number; oldest_ms: number | null; unknown_effects: number; unknown_notices: number; failed_jobs: number }>(
    `select
       (select count(*) from jobs where status = 'queued')::int as queued,
       (select (extract(epoch from (now() - min(run_after))) * 1000)::float8 from jobs where status = 'queued' and run_after <= now()) as oldest_ms,
       (select count(*) from outbox_effects where status = 'unknown')::int as unknown_effects,
       (select count(*) from owner_notices where status = 'unknown' and updated_at > now() - interval '24 hours')::int as unknown_notices,
       (select count(*) from jobs where status = 'failed' and updated_at > now() - interval '24 hours')::int as failed_jobs`,
  );
  const row = rows[0]!;
  const reading = {
    queued: row.queued,
    oldestQueuedAgeMs: row.oldest_ms === null ? null : Math.max(0, Math.round(row.oldest_ms)),
    unknownEffects: row.unknown_effects,
    unknownNotices: row.unknown_notices,
    failedJobs: row.failed_jobs,
    inFlight,
  };
  return { ...reading, alerts: healthAlerts(reading) };
}
