// The durable job queue in PostgreSQL. Workers lease jobs with FOR UPDATE SKIP LOCKED, keep a lease alive with a
// heartbeat, and settle each job exactly once while they still hold the lease. A lease is identified by the job id, the
// owner, and the attempt number, so a handler left over from an earlier attempt can never act for a later one.
//
// Every job carries a trace id (docs/platform/ARCHITECTURE.md, "Logs and traces"): the one of the request or job that queued it,
// so the worker can run it, and the rows it writes, under the trace of the inbound event it serves.
import { currentTraceId, isTraceId, log, newTraceId } from "../log";
import { JobKind, parseJobPayload, type JobPayloads, type JobStatus } from "./contracts";
import type { Queryable } from "./db";

const DEFAULT_MAX_ATTEMPTS = 5;
const MAX_LEASE_BATCH = 100;
const MAX_LEASE_MS = 60 * 60 * 1000;
const MAX_ERROR_LENGTH = 2000;

/** A job with the same kind and reference already exists for a different agent. */
export class JobConflictError extends Error {
  override name = "JobConflictError";
  constructor() {
    super("A job with this kind and reference already exists.");
  }
}

export type Job = {
  id: string;
  kind: JobKind;
  agentId: string;
  /** Names the unit of work. At most one job exists per (kind, refId); null opts out of that. */
  refId: string | null;
  /** Ids and bounds only. A handler validates it with parseJobPayload(kind, payload). */
  payload: unknown;
  status: JobStatus;
  /** Counts leases, including the current one. */
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  runAfter: Date;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** The trace this job belongs to. Null only for a job queued before trace ids existed; the worker then uses the job id. */
  traceId: string | null;
};

type JobRow = {
  id: string;
  kind: JobKind;
  agent_id: string;
  ref_id: string | null;
  payload: unknown;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_until: Date | null;
  run_after: Date;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
  trace_id: string | null;
};

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    kind: row.kind,
    agentId: row.agent_id,
    refId: row.ref_id,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    runAfter: row.run_after,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    traceId: row.trace_id,
  };
}

export type EnqueueJobInput<K extends JobKind> = {
  kind: K;
  agentId: string;
  refId: string | null;
  payload: JobPayloads[K];
  /** Not leased before this time. Defaults to now. */
  runAfter?: Date;
  maxAttempts?: number;
  /**
   * The trace the job belongs to. Defaults to the active log context's trace (the request or job doing the queueing), and to a new
   * trace when there is none, so every job has one. A value that is not a valid trace id is ignored.
   */
  traceId?: string;
};

/**
 * Enqueues a job, or returns the job that already holds this (kind, refId) in whatever state it is in, so a retried
 * step never duplicates work (the existing job keeps its own trace id). The payload is validated for its kind first.
 */
export async function enqueueJob<K extends JobKind>(db: Queryable, input: EnqueueJobInput<K>): Promise<Job> {
  const payload = parseJobPayload(input.kind, input.payload);
  if (input.maxAttempts !== undefined) assertPositiveInteger("maxAttempts", input.maxAttempts);
  const { rows } = await db.query<JobRow>(
    `insert into jobs (kind, agent_id, ref_id, payload, run_after, max_attempts, trace_id)
     values ($1, $2, $3, $4::jsonb, coalesce($5::timestamptz, now()), $6, $7)
     on conflict (kind, ref_id) do nothing
     returning *`,
    [
      input.kind,
      input.agentId,
      input.refId,
      JSON.stringify(payload),
      input.runAfter ?? null,
      input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      isTraceId(input.traceId) ? input.traceId : (currentTraceId() ?? newTraceId()),
    ],
  );
  if (rows[0]) {
    const job = toJob(rows[0]);
    logEnqueued(job, true);
    return job;
  }
  const existing = await db.query<JobRow>("select * from jobs where kind = $1 and ref_id = $2", [input.kind, input.refId]);
  if (!existing.rows[0] || existing.rows[0].agent_id !== input.agentId) throw new JobConflictError();
  const job = toJob(existing.rows[0]);
  logEnqueued(job, false);
  return job;
}

/**
 * `job.enqueued`, under the trace of whatever queued it. The job's own fields are `queuedJobId` and `queuedKind`, because `jobId` and
 * `kind` are the context's: the job being run when one job queues the next. The trace is the job's, which is the queuer's unless it
 * already existed. Written when the insert ran; in a transaction that later rolls back, the job never existed.
 */
function logEnqueued(job: Job, created: boolean): void {
  log.info("job.enqueued", {
    queuedJobId: job.id,
    queuedKind: job.kind,
    agentId: job.agentId,
    created,
    status: job.status,
    ...(job.traceId !== null && job.traceId !== currentTraceId() ? { queuedTraceId: job.traceId } : {}),
  });
}

/**
 * Identifies one lease: the job exactly as leaseJobs returned it. Each lease increments `attempts`, so an attempt number
 * that is no longer the job's current one means the lease was lost, even when the same owner has leased the job again.
 */
export type JobLease = Pick<Job, "id" | "leaseOwner" | "attempts">;

export type LeaseJobsInput = {
  /** Identifies the leasing worker; it is recorded on every job it leases. */
  owner: string;
  /** Only these kinds. Omit for every kind; an empty list leases nothing. */
  kinds?: readonly JobKind[];
  limit: number;
  leaseMs: number;
};

/**
 * Leases up to `limit` due jobs: queued jobs whose run_after has passed, and leased jobs whose lease expired (their
 * worker is presumed dead). Concurrent leasers never receive the same job. Each lease increments `attempts`, and the
 * returned job is the token heartbeat, completeJob, and failJob require. A job that expired on its final attempt is failed instead of leased again. Handlers of work that is not safe to
 * repeat, such as sends, must reconcile their own state when they receive a job whose earlier lease expired.
 */
export async function leaseJobs(db: Queryable, input: LeaseJobsInput): Promise<Job[]> {
  if (!input.owner.trim()) throw new Error("A lease needs an owner.");
  assertPositiveInteger("limit", input.limit);
  if (input.limit > MAX_LEASE_BATCH) throw new RangeError(`limit must be at most ${MAX_LEASE_BATCH}.`);
  assertPositiveInteger("leaseMs", input.leaseMs);
  if (input.leaseMs > MAX_LEASE_MS) throw new RangeError(`leaseMs must be at most ${MAX_LEASE_MS}.`);
  const kinds = input.kinds === undefined ? null : [...new Set(input.kinds.map((kind) => parseKind(kind)))];
  if (kinds?.length === 0) return [];

  await db.query(
    `update jobs set status = 'failed', lease_owner = null, lease_until = null, last_error = 'Lease expired on the final attempt.', updated_at = now()
     where status = 'leased' and lease_until <= now() and attempts >= max_attempts and ($1::text[] is null or kind = any($1))`,
    [kinds],
  );
  const { rows } = await db.query<JobRow>(
    `with due as (
       select id from jobs
       where attempts < max_attempts
         and ($4::text[] is null or kind = any($4))
         and ((status = 'queued' and run_after <= now()) or (status = 'leased' and lease_until <= now()))
       order by run_after, created_at, id
       limit $3
       for update skip locked
     ), leased as (
       update jobs set
         status = 'leased', lease_owner = $1, lease_until = now() + $2 * interval '1 millisecond', attempts = jobs.attempts + 1,
         last_error = case when jobs.status = 'leased' then 'Lease expired; leased again.' else jobs.last_error end,
         updated_at = now()
       from due where jobs.id = due.id
       returning jobs.*
     )
     select * from leased order by run_after, created_at, id`,
    [input.owner, input.leaseMs, input.limit, kinds],
  );
  return rows.map(toJob);
}

/** Extends a held lease. False when the lease was lost (the job was cancelled, or leased again, even by the same worker). */
export async function heartbeat(db: Queryable, lease: JobLease, leaseMs: number): Promise<boolean> {
  assertPositiveInteger("leaseMs", leaseMs);
  const { rowCount } = await db.query(
    `update jobs set lease_until = now() + $4 * interval '1 millisecond', updated_at = now()
     where id = $1 and status = 'leased' and lease_owner = $2 and attempts = $3`,
    [lease.id, lease.leaseOwner, lease.attempts, leaseMs],
  );
  return rowCount === 1;
}

/** Marks a leased job done. False when the lease was lost; the caller must not treat the work as committed then. */
export async function completeJob(db: Queryable, lease: JobLease): Promise<boolean> {
  const { rowCount } = await db.query(
    `update jobs set status = 'done', lease_owner = null, lease_until = null, updated_at = now()
     where id = $1 and status = 'leased' and lease_owner = $2 and attempts = $3`,
    [lease.id, lease.leaseOwner, lease.attempts],
  );
  return rowCount === 1;
}

export type FailJobInput = {
  error: string;
  /** Requeue while attempts remain; otherwise the job fails for good. */
  retryable: boolean;
  /** How long a requeued job waits before it is due again. */
  backoffMs: number;
};

/**
 * Settles a leased job as failed. A retryable failure with attempts left requeues it after the backoff; anything else
 * fails it permanently. Returns the resulting status, or null when the lease was lost.
 */
export async function failJob(db: Queryable, lease: JobLease, input: FailJobInput): Promise<"queued" | "failed" | null> {
  if (!Number.isInteger(input.backoffMs) || input.backoffMs < 0) throw new RangeError("backoffMs must be a non-negative integer.");
  const { rows } = await db.query<{ status: "queued" | "failed" }>(
    `update jobs set
       status = case when $3 and attempts < max_attempts then 'queued' else 'failed' end,
       run_after = case when $3 and attempts < max_attempts then now() + $4 * interval '1 millisecond' else run_after end,
       last_error = $5, lease_owner = null, lease_until = null, updated_at = now()
     where id = $1 and status = 'leased' and lease_owner = $2 and attempts = $6
     returning status`,
    [lease.id, lease.leaseOwner, input.retryable, input.backoffMs, input.error.slice(0, MAX_ERROR_LENGTH), lease.attempts],
  );
  return rows[0]?.status ?? null;
}

/**
 * Hands a leased job back to the queue, due at `runAfter`, without counting the lease as an attempt. For work that is not
 * ready yet and is not failing (an occurrence held until quiet hours end, an email notice held by the outbound stop): a
 * retry through `failJob` would spend attempts on what is only waiting, and a few of them would fail the job for good. False
 * when the lease was lost, in which case nothing changes. The caller then returns `done`: its `completeJob` finds the lease
 * gone and leaves the job queued.
 */
export async function deferJob(db: Queryable, lease: JobLease, runAfter: Date): Promise<boolean> {
  if (Number.isNaN(runAfter.getTime())) throw new RangeError("runAfter must be a valid date.");
  const { rowCount } = await db.query(
    `update jobs set status = 'queued', run_after = $4, attempts = greatest(attempts - 1, 0), lease_owner = null, lease_until = null, updated_at = now()
     where id = $1 and status = 'leased' and lease_owner = $2 and attempts = $3`,
    [lease.id, lease.leaseOwner, lease.attempts, runAfter],
  );
  return rowCount === 1;
}

export type CancelJobsFilter = { kind?: JobKind; refId?: string; agentId?: string; jobIds?: readonly string[] };

/**
 * Cancels queued and leased jobs that match every given filter and returns them. At least one filter is required, so a
 * call can never cancel the whole queue by accident. A worker holding a cancelled job finds its lease lost.
 */
export async function cancelJobs(db: Queryable, filter: CancelJobsFilter): Promise<Job[]> {
  if (filter.kind === undefined && filter.refId === undefined && filter.agentId === undefined && filter.jobIds === undefined) {
    throw new Error("cancelJobs needs at least one filter.");
  }
  const kind = filter.kind === undefined ? null : parseKind(filter.kind);
  const { rows } = await db.query<JobRow>(
    `update jobs set status = 'cancelled', lease_owner = null, lease_until = null, updated_at = now()
     where status in ('queued', 'leased')
       and ($1::text is null or kind = $1)
       and ($2::text is null or ref_id = $2)
       and ($3::uuid is null or agent_id = $3)
       and ($4::uuid[] is null or id = any($4))
     returning *`,
    [kind, filter.refId ?? null, filter.agentId ?? null, filter.jobIds === undefined ? null : [...filter.jobIds]],
  );
  return rows.map(toJob);
}

function parseKind(kind: string): JobKind {
  if (!(JobKind.options as readonly string[]).includes(kind)) throw new Error(`Unknown job kind "${kind}".`);
  return kind as JobKind;
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer.`);
}
