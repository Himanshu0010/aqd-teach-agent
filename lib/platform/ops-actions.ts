// The only two things the operator's tool may change (docs/platform/PILOT_RUNBOOK.md, "Operating it"): put a failed job back in the queue,
// and make an active system schedule due now. Each is one transaction that locks its row, checks it may act, changes one row and records
// an audit event (actor `operator`) in the same transaction. Nothing here writes memory, sends or forwards mail, approves a version,
// changes a mode or reads content; what the re-queued job or the due schedule then does goes through the handler's own checks (the pinned
// version, live mode and generation, the outbound stop and the caps, the owner's forget, quiet hours and daily limit), as on any retry.
//
// Refused, with the reason in the error:
// - a job that is queued, running (leased with a live lease), done, cancelled, or leased with attempts left (the queue leases it again by
//   itself); and two kinds whatever their state: `outbox.send` (a forward leaves the platform; an unsettled send is resolved from its
//   effect, never re-run from here) and `memory.review` (memory is written only from what the owner says, and a review that could not
//   finish is dropped by design: PERSONAL_LAYER.md, "The review").
// - a schedule that is not active, and a reminder the owner asked for (it is said when they asked, not when an operator chooses).
import type pg from "pg";
import { withLogContext } from "../log";
import { audit } from "./audit";
import { isUuid, type JobKind } from "./contracts";
import { withTransaction } from "./db";
import { jobErrorOf } from "./ops";

/** Who ops actions are recorded as. */
export const OPERATOR_ACTOR = "operator";

/** Kinds `retryJob` never re-queues, and why. */
export const NEVER_RETRIED: Readonly<Partial<Record<JobKind, string>>> = Object.freeze({
  "outbox.send": "a forward is never re-run from the ops tool; settle an unknown send from its effect (the owner's Activity tab, or resolveUnknownEffect)",
  "memory.review": "memory is written only from what the owner says, and a review that could not finish is dropped by design",
});

export type OpsActionErrorCode = "not_found" | "not_retryable" | "not_allowed" | "not_active";

/** An ops action that was refused. The message says why, for the operator; it names ids and states, never content. */
export class OpsActionError extends Error {
  override name = "OpsActionError";
  constructor(
    readonly code: OpsActionErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type RetryResult = {
  jobId: string;
  kind: string;
  agentId: string;
  previousStatus: "failed" | "dead";
  /** Leases so far; the next lease is attempt `attempts + 1`. */
  attempts: number;
  maxAttempts: number;
  traceId: string;
};

/**
 * Puts a job that failed for good (`failed`), or whose lease ran out on its last attempt (`dead`), back in the queue, due now, with at least
 * one attempt left. Attempts keep counting up (a lease is identified by its attempt number, so it never goes back), `max_attempts` grows to
 * make room, and the last error is cleared (the audit event keeps its code). Recorded as `ops.job_retry` under the job's own trace, so it
 * shows in `opsTrace` with the rest of the job's story.
 */
export async function retryJob(pool: pg.Pool, jobId: string): Promise<RetryResult> {
  if (!isUuid(jobId)) throw new OpsActionError("not_found", "No job has that id.");
  return withTransaction(pool, async (tx) => {
    const { rows } = await tx.query<{ id: string; kind: JobKind; agent_id: string; status: string; attempts: number; max_attempts: number; lease_live: boolean | null; last_error: string | null; trace_id: string | null }>(
      "select id, kind, agent_id, status, attempts, max_attempts, lease_until > now() as lease_live, last_error, trace_id from jobs where id = $1 for update",
      [jobId],
    );
    const job = rows[0];
    if (job === undefined) throw new OpsActionError("not_found", "No job has that id.");
    const refused = NEVER_RETRIED[job.kind];
    if (refused !== undefined) throw new OpsActionError("not_allowed", `A ${job.kind} job is not retried: ${refused}.`);
    const dead = job.status === "leased" && job.lease_live === false && job.attempts >= job.max_attempts;
    if (job.status !== "failed" && !dead) {
      const why =
        job.status === "leased"
          ? job.lease_live
            ? "it is running (its lease is live)"
            : "its lease ran out with attempts left, so the worker leases it again by itself"
          : job.status === "done"
            ? "it is done"
            : job.status === "cancelled"
              ? "it was cancelled (by its owner or the platform)"
              : "it is already queued";
      throw new OpsActionError("not_retryable", `Only a failed or dead job is retried, and this one is not: ${why}.`);
    }
    const updated = await tx.query<{ attempts: number; max_attempts: number }>(
      `update jobs set status = 'queued', run_after = now(), max_attempts = greatest(max_attempts, attempts + 1),
              lease_owner = null, lease_until = null, last_error = null, updated_at = now()
       where id = $1 returning attempts, max_attempts`,
      [job.id],
    );
    const traceId = job.trace_id ?? job.id;
    const previousStatus = dead ? "dead" : "failed";
    await withLogContext({ traceId }, () =>
      audit(tx, {
        agentId: job.agent_id,
        actor: OPERATOR_ACTOR,
        operation: "ops.job_retry",
        target: job.id,
        detail: { kind: job.kind, previousStatus, attempts: job.attempts, maxAttempts: updated.rows[0]!.max_attempts, errorCode: jobErrorOf(job.last_error) },
      }),
    );
    return { jobId: job.id, kind: job.kind, agentId: job.agent_id, previousStatus, attempts: updated.rows[0]!.attempts, maxAttempts: updated.rows[0]!.max_attempts, traceId };
  });
}

export type ScheduleNowResult = { scheduleId: string; agentId: string; kind: string; previousNextRunAt: string | null; nextRunAt: string };

/**
 * Makes an active system schedule (a digest, the weekly review, the held-mail reminder, the shadow check) due now: the worker's next sweep
 * queues its occurrence, and the schedule then moves on to its usual next time. What the occurrence says, and whether it goes now or after
 * the owner's quiet hours or not at all (nothing to say, the daily limit), is the schedule handler's, unchanged. Recorded as `ops.schedule_now`.
 */
export async function scheduleNow(pool: pg.Pool, scheduleId: string): Promise<ScheduleNowResult> {
  if (!isUuid(scheduleId)) throw new OpsActionError("not_found", "No schedule has that id.");
  return withTransaction(pool, async (tx) => {
    const { rows } = await tx.query<{ id: string; agent_id: string; kind: string; status: string; created_by: string; next_run_at: Date | null }>(
      "select id, agent_id, kind, status, created_by, next_run_at from agent_schedules where id = $1 for update",
      [scheduleId],
    );
    const schedule = rows[0];
    if (schedule === undefined) throw new OpsActionError("not_found", "No schedule has that id.");
    if (schedule.created_by !== "system") {
      throw new OpsActionError("not_allowed", "A reminder the owner asked for is said at the time they chose; only the agent's own schedules can be run now.");
    }
    if (schedule.status !== "active") throw new OpsActionError("not_active", `Only an active schedule can be run now, and this one is ${schedule.status}.`);
    const updated = await tx.query<{ next_run_at: Date }>("update agent_schedules set next_run_at = now(), updated_at = now() where id = $1 returning next_run_at", [schedule.id]);
    const previousNextRunAt = schedule.next_run_at === null ? null : schedule.next_run_at.toISOString();
    await audit(tx, {
      agentId: schedule.agent_id,
      actor: OPERATOR_ACTOR,
      operation: "ops.schedule_now",
      target: schedule.id,
      detail: { kind: schedule.kind, previousNextRunAt },
    });
    return { scheduleId: schedule.id, agentId: schedule.agent_id, kind: schedule.kind, previousNextRunAt, nextRunAt: updated.rows[0]!.next_run_at.toISOString() };
  });
}
