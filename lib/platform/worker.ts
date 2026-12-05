// The platform worker: one loop that leases jobs from PostgreSQL and runs them (docs/platform/ARCHITECTURE.md, "Processes"
// and "Jobs"). It wires every handler the other modules export: the four research handlers, the mail decision, the outbox
// send, and the fresh replay of an approved version.
//
// Per job the worker does what the queue contract asks of a handler's caller and nothing else:
// - It heartbeats the lease every third of its length while the handler runs. A heartbeat that finds the lease gone (the
//   job was cancelled, or leased again) marks the job lost: the handler's result is ignored and the job is neither
//   completed nor failed, because the lease no longer belongs to this run (jobs.ts identifies a lease by job, owner,
//   and attempt number).
// - A handler's `done` completes the job; `retry` fails it as retryable with an exponential backoff; a thrown error does
//   the same, except that a validation error (a payload or input that can never be valid) fails it for good.
// - Nothing here logs or stores mail content. A failure is described by its class and database code, never its message,
//   since a database error can quote the row it refused, and the row can be mail.
//
// Between jobs, each tick sweeps: stalled sends are made `unknown` (reconcileStalledEffects), research runs whose Gmail
// connection was revoked are failed (settleRevokedRuns, for a revocation whose caller died before settling them), and, at
// most hourly, expired evidence and old mail text are purged (retention.ts).
//
// Concurrency: at most `concurrency` handlers run at once, a few kinds have their own cap, and research.evidence runs at
// most EVIDENCE_CONCURRENCY batches of one research run at a time (research.ts already queues no more than that, so this
// is the belt to its braces).
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { ValiError } from "valibot";
import { agentEmailAddress } from "./config";
import type { Connection } from "./connections";
import { parseJobPayload, type JobKind } from "./contracts";
import { CohortsNotAssignedError, EvidenceSourceNotFoundError } from "./evidence";
import { stopPlatformFlue } from "./flue";
import { completeJob, failJob, heartbeat, leaseJobs, type Job } from "./jobs";
import { handleMailDecide } from "./decide";
import { DEFAULT_SEND_DEADLINE_MS, handleOutboxSend, reconcileStalledEffects } from "./outbox";
import { createResearchHandlers, EVIDENCE_CONCURRENCY, settleRevokedRuns } from "./research";
import { freshSimulation, ReplayError, ReplayInterruptedError } from "./replay";
import { purgeExpiredEvidence } from "./retention";
import type { PlatformStages } from "./stage-io";
import { attachmentCheckerFor, setAttachmentChecker, StageInputError } from "./stages";
import type { GmailEvidenceSource } from "./sources/gmail";
import type { MailTransport } from "./transport/types";

const DEFAULT_POLL_MS = 1_000;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_STOP_DEADLINE_MS = 30_000;
const DEFAULT_RETENTION_INTERVAL_MS = 60 * 60 * 1000;
/** After a failed purge, try again sooner than the normal interval. */
const RETENTION_RETRY_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const BASE_BACKOFF_MS = 5_000;
const MAX_REVOKED_PER_SWEEP = 100;

/** Kinds in the order they are leased: sends and decisions are short and time-sensitive, research is long. */
const LEASE_ORDER: readonly JobKind[] = [
  "outbox.send",
  "mail.decide",
  "research.interpret",
  "research.acquire",
  "research.evidence",
  "research.synthesize",
  "replay.fresh",
];

/** Kinds that hold a model for minutes get their own cap, so a burst of them cannot take every slot. */
const DEFAULT_KIND_LIMITS: Readonly<Partial<Record<JobKind, number>>> = Object.freeze({
  "research.interpret": 2,
  "research.synthesize": 2,
  "replay.fresh": 1,
});

// ---------------------------------------------------------------------------------------------------------------
// Public surface

/** A job failed for a reason that retrying cannot change (a payload that is not valid for its kind, an unknown kind). */
export class PermanentJobError extends Error {
  override name = "PermanentJobError";
}

/** What the handler of a job needs besides the job: a signal that aborts when the worker no longer owns the lease. */
export type HandlerContext = { signal: AbortSignal };

/** `done` completes the job, `retry` asks for another attempt after a backoff. A thrown error is settled like `retry`, or permanently for a validation error. */
export type JobHandler = (job: Job, context: HandlerContext) => Promise<"done" | "retry">;

export type LogFields = Record<string, string | number | boolean | null>;

/** Receives structured events. Fields are ids, counts, and codes; never mail content or secrets. */
export type WorkerLogger = {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
};

export type PlatformWorkerOptions = {
  pool: pg.Pool;
  stages: PlatformStages;
  transport: MailTransport;
  /** The Gmail reader for a connection that research may read (the platform wires Composio here; tests pass a fake). */
  gmailFor: (connection: Connection) => GmailEvidenceSource;
  /** A label for this worker, kept in the lease owner (`<owner>:<pid>:<random>`). Default `platform-worker`. */
  owner?: string;
  /** How long the loop sleeps when it has nothing to do. A finished job wakes it at once. Default 1 s. */
  pollMs?: number;
  /** Handlers running at once. Default 4. */
  concurrency?: number;
  /** Job lease length; heartbeats come every third of it. Default 60 s. */
  leaseMs?: number;
  logger?: WorkerLogger;
  /** The shared agent address (mail from it is a loop). Default AQD_AGENT_EMAIL_ADDRESS, read when a decision runs. */
  sharedAddress?: string;
  /** The longest one transport call may take. Default DEFAULT_SEND_DEADLINE_MS (45 s). */
  sendDeadlineMs?: number;
  /** How long `stop()` waits for running handlers before it gives up on them. Default 30 s. */
  stopDeadlineMs?: number;
  /** How long a failed or retried job waits before it is due again, by lease attempt. Default 5 s doubling to 5 min. */
  backoffMs?: (attempt: number) => number;
  /** The least time between retention purges. Default one hour. */
  retentionIntervalMs?: number;
  /** The clock for the retention schedule and the purge. Default the current time. */
  now?: () => Date;
  /** Caps per kind on top of `concurrency`. Defaults: research.interpret 2, research.synthesize 2, replay.fresh 1. */
  kindLimits?: Partial<Record<JobKind, number>>;
  /** Replaces the handler of a kind. A seam for tests of the loop itself; production wiring leaves it out. */
  handlers?: Partial<Record<JobKind, JobHandler>>;
};

export type TickResult = {
  /** Jobs this tick leased and ran. */
  leased: number;
  done: number;
  /** Asked to run again later (a `retry` result, or an error that may pass). */
  retried: number;
  /** Failed for good. */
  failed: number;
  /** The lease was no longer this run's, so nothing was settled. */
  lost: number;
  /** The handler had already handed the job back itself (an outbox send rejected before acceptance), so the job stays queued. */
  released: number;
};

export type WorkerHealth = {
  /** Jobs waiting to run (queued, whether or not due). */
  queued: number;
  /** How long the oldest due job has been waiting, or null when none is due. */
  oldestQueuedAgeMs: number | null;
  /** Effects whose send outcome is unknown and needs an operator. */
  unknownEffects: number;
  /** Jobs that failed for good in the last 24 hours. */
  failedJobs: number;
  /** Handlers running in this process right now. */
  inFlight: number;
};

export interface PlatformWorker {
  /** The lease owner this worker records on every job it leases. */
  readonly owner: string;
  /** Starts the loop and returns. Throws when the worker was already stopped. */
  start(): Promise<void>;
  /**
   * Stops leasing, waits for running handlers up to the stop deadline (after that their results are ignored and their
   * leases left to expire, so another worker takes the jobs over), and shuts the platform Flue runtime down.
   */
  stop(): Promise<void>;
  /** One pass: the sweeps, then lease what fits and run it. Resolves when every job it started has settled. */
  tickOnce(): Promise<TickResult>;
  health(): Promise<WorkerHealth>;
}

/** Logs one JSON line per event to the console. */
export function consoleLogger(): WorkerLogger {
  const write = (level: "info" | "warn" | "error") => (event: string, fields: LogFields = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
    (level === "info" ? console.log : level === "warn" ? console.warn : console.error)(line);
  };
  return { info: write("info"), warn: write("warn"), error: write("error") };
}

/** Drops every event. */
export const silentLogger: WorkerLogger = { info() {}, warn() {}, error() {} };

/** The default backoff: 5 s, doubling with each attempt, at most 5 minutes. */
export function defaultBackoffMs(attempt: number): number {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
}

export function createPlatformWorker(options: PlatformWorkerOptions): PlatformWorker {
  return new Worker(options);
}

// ---------------------------------------------------------------------------------------------------------------
// Implementation

type Running = {
  job: Job;
  runId: string | null;
  abort: AbortController;
  /** The heartbeat found the lease gone. */
  lost: boolean;
  /** The worker stopped waiting for this job. */
  abandoned: boolean;
  beating: boolean;
  timer: NodeJS.Timeout | undefined;
  promise: Promise<Outcome>;
};

type Outcome = "done" | "retried" | "failed" | "lost" | "released";

function positive(name: string, value: number | undefined, fallback: number): number {
  const chosen = value ?? fallback;
  if (!Number.isInteger(chosen) || chosen < 1) throw new RangeError(`${name} must be a positive integer.`);
  return chosen;
}

class Worker implements PlatformWorker {
  readonly owner: string;
  private readonly pool: pg.Pool;
  private readonly logger: WorkerLogger;
  private readonly pollMs: number;
  private readonly concurrency: number;
  private readonly leaseMs: number;
  private readonly sendDeadlineMs: number;
  private readonly stopDeadlineMs: number;
  private readonly retentionIntervalMs: number;
  private readonly backoff: (attempt: number) => number;
  private readonly now: () => Date;
  private readonly kindLimits: Partial<Record<JobKind, number>>;
  private readonly handlers: Record<JobKind, JobHandler>;
  private readonly running = new Map<string, Running>();
  private readonly evidenceGates = new Map<string, Gate>();

  private loop: Promise<void> | undefined;
  /** Ends the loop's current sleep; set only while it sleeps. */
  private wake: (() => void) | undefined;
  /** A handler finished while the loop was busy, so its next sleep is skipped. */
  private wakeRequested = false;
  private started = false;
  private stopping = false;
  private stopped: Promise<void> | undefined;
  private nextRetentionAt = 0;

  constructor(private readonly options: PlatformWorkerOptions) {
    this.pool = options.pool;
    this.logger = options.logger ?? consoleLogger();
    this.pollMs = positive("pollMs", options.pollMs, DEFAULT_POLL_MS);
    this.concurrency = positive("concurrency", options.concurrency, DEFAULT_CONCURRENCY);
    this.leaseMs = positive("leaseMs", options.leaseMs, DEFAULT_LEASE_MS);
    this.sendDeadlineMs = positive("sendDeadlineMs", options.sendDeadlineMs, DEFAULT_SEND_DEADLINE_MS);
    this.stopDeadlineMs = positive("stopDeadlineMs", options.stopDeadlineMs, DEFAULT_STOP_DEADLINE_MS);
    this.retentionIntervalMs = positive("retentionIntervalMs", options.retentionIntervalMs, DEFAULT_RETENTION_INTERVAL_MS);
    this.backoff = options.backoffMs ?? defaultBackoffMs;
    this.now = options.now ?? (() => new Date());
    this.kindLimits = { ...DEFAULT_KIND_LIMITS, ...options.kindLimits };
    for (const [kind, limit] of Object.entries(this.kindLimits)) positive(`kindLimits.${kind}`, limit, 1);
    this.owner = `${options.owner?.trim() || "platform-worker"}:${process.pid}:${randomBytes(6).toString("hex")}`;
    this.handlers = this.buildHandlers();
  }

  // -- lifecycle ---------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.stopping) throw new Error("This worker was stopped; create another one.");
    if (this.started) return;
    this.started = true;
    this.wire();
    this.logger.info("worker.started", { owner: this.owner, concurrency: this.concurrency, leaseMs: this.leaseMs, pollMs: this.pollMs });
    this.loop = this.run();
  }

  stop(): Promise<void> {
    this.stopped ??= this.shutdown();
    return this.stopped;
  }

  private async shutdown(): Promise<void> {
    this.stopping = true;
    this.poke();
    await this.loop;
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      Promise.allSettled([...this.running.values()].map((running) => running.promise)).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), this.stopDeadlineMs);
      }),
    ]);
    clearTimeout(timer);
    if (!settled) {
      // Give up on what is still running: stop its heartbeat so the lease expires and another worker takes the job over,
      // and ignore whatever the handler returns after this point.
      const stuck = [...this.running.values()];
      for (const running of stuck) this.abandon(running);
      this.logger.warn("worker.stop_deadline", { abandoned: stuck.length, kinds: [...new Set(stuck.map((running) => running.job.kind))].join(",") });
    }
    setAttachmentChecker(null);
    await stopPlatformFlue();
    this.logger.info("worker.stopped", { owner: this.owner });
  }

  /** Registers the process-level attachment check the stage tools and stage commits ask (stages.ts). */
  private wire(): void {
    setAttachmentChecker(attachmentCheckerFor(this.pool));
  }

  // -- the loop ----------------------------------------------------------------------------------------------------

  private async run(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.sweep();
        if (!this.stopping) await this.leaseAndLaunch();
      } catch (error) {
        this.logger.error("worker.loop_error", { error: describeFailure(error) });
      }
      if (this.stopping) break;
      await this.sleep(this.pollMs);
    }
  }

  /** Sleeps up to `ms`, or until a handler finishes (its follow-up jobs are probably queued) or the worker stops. */
  private sleep(ms: number): Promise<void> {
    if (this.wakeRequested) {
      this.wakeRequested = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        if (this.wake === finish) this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.wake = finish;
    });
  }

  /** Ends the loop's sleep now, or, when it is busy, its next one. */
  private poke(): void {
    if (this.wake) this.wake();
    else this.wakeRequested = true;
  }

  async tickOnce(): Promise<TickResult> {
    if (this.stopping) return emptyResult();
    this.wire();
    await this.sweep();
    const launched = await this.leaseAndLaunch();
    const outcomes = await Promise.all(launched.map((running) => running.promise));
    const result = emptyResult();
    result.leased = launched.length;
    for (const outcome of outcomes) result[outcome]++;
    return result;
  }

  // -- leasing -----------------------------------------------------------------------------------------------------

  /** Leases what fits, kind by kind in priority order, and starts the handlers without waiting for them. */
  private async leaseAndLaunch(): Promise<Running[]> {
    const launched: Running[] = [];
    for (const kind of LEASE_ORDER) {
      if (this.stopping) break;
      const free = this.concurrency - this.running.size;
      if (free <= 0) break;
      const cap = this.kindLimits[kind];
      const room = cap === undefined ? free : Math.min(free, cap - this.runningOf(kind));
      if (room <= 0) continue;
      const jobs = await leaseJobs(this.pool, { owner: this.owner, kinds: [kind], limit: room, leaseMs: this.leaseMs });
      for (const job of jobs) launched.push(this.launch(job));
    }
    return launched;
  }

  private runningOf(kind: JobKind): number {
    let count = 0;
    for (const running of this.running.values()) if (running.job.kind === kind) count++;
    return count;
  }

  private launch(job: Job): Running {
    const running = { job, runId: runIdOf(job), abort: new AbortController(), lost: false, abandoned: false, beating: false, timer: undefined } as Running;
    running.promise = this.execute(running).finally(() => {
      clearInterval(running.timer);
      this.running.delete(job.id);
      this.poke();
    });
    this.running.set(job.id, running);
    return running;
  }

  // -- running one job ---------------------------------------------------------------------------------------------

  private async execute(running: Running): Promise<Outcome> {
    const { job } = running;
    const started = Date.now();
    this.startHeartbeat(running);
    let outcome: Outcome;
    try {
      const result = await this.dispatch(running);
      outcome = await this.settle(running, result);
    } catch (error) {
      outcome = await this.settleError(running, error);
    }
    this.logger.info("job.settled", {
      kind: job.kind,
      jobId: job.id,
      agentId: job.agentId,
      attempt: job.attempts,
      maxAttempts: job.maxAttempts,
      outcome,
      ms: Date.now() - started,
    });
    return outcome;
  }

  private async dispatch(running: Running): Promise<"done" | "retry"> {
    const { job } = running;
    // A payload that is not valid for its kind can never succeed, whatever the handler would have made of it.
    try {
      parseJobPayload(job.kind, job.payload);
    } catch {
      throw new PermanentJobError(`The ${job.kind} job payload is not valid.`);
    }
    const handler = this.handlers[job.kind];
    if (!handler) throw new PermanentJobError(`There is no handler for ${job.kind} jobs.`);
    const context: HandlerContext = { signal: running.abort.signal };
    if (job.kind === "research.evidence" && running.runId !== null) {
      return this.gateFor(running.runId).run(() => (running.abort.signal.aborted ? Promise.resolve("done" as const) : handler(job, context)));
    }
    return handler(job, context);
  }

  private async settle(running: Running, result: "done" | "retry"): Promise<Outcome> {
    const { job } = running;
    if (running.lost || running.abandoned) return "lost";
    if (result === "done") {
      const completed = await this.guarded(running, () => completeJob(this.pool, job));
      if (completed === true) return "done";
      return job.kind === "outbox.send" && !running.lost ? "released" : "lost";
    }
    const status = await this.guarded(running, () =>
      failJob(this.pool, job, { error: "The handler asked for another attempt.", retryable: true, backoffMs: this.backoff(job.attempts) }),
    );
    return status === "queued" ? "retried" : status === "failed" ? "failed" : "lost";
  }

  private async settleError(running: Running, error: unknown): Promise<Outcome> {
    const { job } = running;
    const permanent = isPermanent(error);
    const description = describeFailure(error);
    this.logger.error("job.error", { kind: job.kind, jobId: job.id, agentId: job.agentId, attempt: job.attempts, permanent, error: description });
    if (running.lost || running.abandoned) return "lost";
    const status = await this.guarded(running, () => failJob(this.pool, job, { error: description, retryable: !permanent, backoffMs: this.backoff(job.attempts) }));
    return status === "queued" ? "retried" : status === "failed" ? "failed" : "lost";
  }

  /** Runs a settling query; a database failure here leaves the job to its lease, which expires and hands it to a later lease. */
  private async guarded<T>(running: Running, fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (error) {
      this.logger.error("job.settle_failed", { kind: running.job.kind, jobId: running.job.id, error: describeFailure(error) });
      return null;
    }
  }

  // -- heartbeat ---------------------------------------------------------------------------------------------------

  private startHeartbeat(running: Running): void {
    const every = Math.max(5, Math.floor(this.leaseMs / 3));
    running.timer = setInterval(() => {
      if (running.lost || running.abandoned || running.beating) return;
      running.beating = true;
      heartbeat(this.pool, running.job, this.leaseMs)
        .then((alive) => {
          if (!alive && !running.abandoned) {
            running.lost = true;
            running.abort.abort(new Error("The job lease was lost."));
            this.logger.warn("job.lease_lost", { kind: running.job.kind, jobId: running.job.id, agentId: running.job.agentId, attempt: running.job.attempts });
          }
        })
        .catch((error: unknown) => this.logger.warn("job.heartbeat_failed", { kind: running.job.kind, jobId: running.job.id, error: describeFailure(error) }))
        .finally(() => {
          running.beating = false;
        });
    }, every);
  }

  private abandon(running: Running): void {
    running.abandoned = true;
    clearInterval(running.timer);
    running.abort.abort(new Error("The worker stopped waiting for this job."));
  }

  // -- handlers ----------------------------------------------------------------------------------------------------

  private buildHandlers(): Record<JobKind, JobHandler> {
    const { pool, stages, transport, gmailFor } = this.options;
    const research = createResearchHandlers({ stages, gmailFor });
    const defaults: Record<JobKind, JobHandler> = {
      "research.interpret": (job) => research["research.interpret"](pool, job),
      "research.acquire": (job) => research["research.acquire"](pool, job),
      "research.evidence": (job) => research["research.evidence"](pool, job),
      "research.synthesize": (job) => research["research.synthesize"](pool, job),
      "mail.decide": (job) => handleMailDecide(pool, job, { stages, sharedAddress: this.sharedAddress() }),
      "outbox.send": (job) =>
        handleOutboxSend(pool, job, {
          transport,
          sendDeadlineMs: this.sendDeadlineMs,
          ...(this.options.backoffMs === undefined ? {} : { backoffMs: this.options.backoffMs }),
        }),
      "replay.fresh": (job) => this.replayFresh(job),
    };
    return { ...defaults, ...this.options.handlers };
  }

  /** The shared agent address. A worker without one cannot tell its own mail from other mail, so decisions wait for it. */
  private sharedAddress(): string {
    const address = this.options.sharedAddress ?? agentEmailAddress();
    if (address === undefined) throw new Error("AQD_AGENT_EMAIL_ADDRESS is not set, so mail cannot be decided.");
    return address;
  }

  private async replayFresh(job: Job): Promise<"done" | "retry"> {
    const { versionId } = parseJobPayload("replay.fresh", job.payload);
    try {
      await freshSimulation(this.pool, {
        agentId: job.agentId,
        versionId,
        stages: this.options.stages,
        jobId: job.id,
        ...(this.options.sharedAddress === undefined ? {} : { sharedAddress: this.options.sharedAddress }),
      });
      return "done";
    } catch (error) {
      if (error instanceof ReplayInterruptedError) return "retry";
      throw error;
    }
  }

  private gateFor(runId: string): Gate {
    let gate = this.evidenceGates.get(runId);
    if (gate === undefined) {
      gate = new Gate(EVIDENCE_CONCURRENCY, () => this.evidenceGates.delete(runId));
      this.evidenceGates.set(runId, gate);
    }
    return gate;
  }

  // -- sweeps ------------------------------------------------------------------------------------------------------

  private async sweep(): Promise<void> {
    await this.sweepOutbox();
    await this.sweepRevokedRuns();
    await this.sweepRetention();
  }

  /** A send whose attempt started and whose job will never run again must become `unknown`, so an operator can settle it. */
  private async sweepOutbox(): Promise<void> {
    try {
      const stalled = await reconcileStalledEffects(this.pool, this.leaseMs + this.sendDeadlineMs);
      if (stalled > 0) this.logger.warn("outbox.stalled", { effects: stalled });
    } catch (error) {
      this.logger.error("sweep.outbox_failed", { error: describeFailure(error) });
    }
  }

  /** Fails runs still `acquiring` through a connection that was revoked after their acquire job was cancelled. */
  private async sweepRevokedRuns(): Promise<void> {
    try {
      const { rows } = await this.pool.query<{ agent_id: string; run_id: string }>(
        `select r.agent_id, r.id as run_id
         from research_runs r
         join evidence_sources s on s.id = r.source_id and s.agent_id = r.agent_id
         join connections c on c.id = s.connection_id and c.agent_id = s.agent_id
         where r.status = 'acquiring' and c.status = 'revoked'
           and not exists (
             select 1 from jobs j
             where j.agent_id = r.agent_id and j.kind = 'research.acquire' and j.ref_id = r.id::text and j.status in ('queued', 'leased')
           )
         order by r.updated_at
         limit $1`,
        [MAX_REVOKED_PER_SWEEP],
      );
      if (rows.length === 0) return;
      const byAgent = new Map<string, string[]>();
      for (const row of rows) byAgent.set(row.agent_id, [...(byAgent.get(row.agent_id) ?? []), row.run_id]);
      let settled = 0;
      for (const [agentId, runIds] of byAgent) settled += await settleRevokedRuns(this.pool, agentId, runIds, "worker");
      if (settled > 0) this.logger.warn("research.revoked_runs_settled", { runs: settled });
    } catch (error) {
      this.logger.error("sweep.revoked_runs_failed", { error: describeFailure(error) });
    }
  }

  /** Expired evidence and old mail text, at most once per interval. */
  private async sweepRetention(): Promise<void> {
    const at = this.now();
    if (at.getTime() < this.nextRetentionAt) return;
    try {
      const counts = await purgeExpiredEvidence(this.pool, at);
      this.nextRetentionAt = at.getTime() + this.retentionIntervalMs;
      if (counts.evidenceRefs + counts.replayItems + counts.mailsCleared > 0) this.logger.info("retention.purged", { ...counts });
    } catch (error) {
      this.nextRetentionAt = at.getTime() + Math.min(this.retentionIntervalMs, RETENTION_RETRY_MS);
      this.logger.error("sweep.retention_failed", { error: describeFailure(error) });
    }
  }

  // -- health ------------------------------------------------------------------------------------------------------

  async health(): Promise<WorkerHealth> {
    const { rows } = await this.pool.query<{ queued: number; oldest_ms: number | null; unknown_effects: number; failed_jobs: number }>(
      `select
         (select count(*) from jobs where status = 'queued')::int as queued,
         (select (extract(epoch from (now() - min(run_after))) * 1000)::float8 from jobs where status = 'queued' and run_after <= now()) as oldest_ms,
         (select count(*) from outbox_effects where status = 'unknown')::int as unknown_effects,
         (select count(*) from jobs where status = 'failed' and updated_at > now() - interval '24 hours')::int as failed_jobs`,
    );
    const row = rows[0]!;
    return {
      queued: row.queued,
      oldestQueuedAgeMs: row.oldest_ms === null ? null : Math.max(0, Math.round(row.oldest_ms)),
      unknownEffects: row.unknown_effects,
      failedJobs: row.failed_jobs,
      inFlight: this.running.size,
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

const emptyResult = (): TickResult => ({ leased: 0, done: 0, retried: 0, failed: 0, lost: 0, released: 0 });

/** The research run a job works for, when its payload names one. Used to bound the batches of one run that run together. */
function runIdOf(job: Job): string | null {
  const runId = (job.payload as { runId?: unknown } | null)?.runId;
  return typeof runId === "string" ? runId : null;
}

/** Errors that say the work can never succeed as given, so a retry only repeats the failure. */
function isPermanent(error: unknown): boolean {
  return (
    error instanceof PermanentJobError ||
    error instanceof ValiError ||
    error instanceof StageInputError ||
    error instanceof ReplayError ||
    error instanceof CohortsNotAssignedError ||
    error instanceof EvidenceSourceNotFoundError
  );
}

/**
 * What to keep of a failure: its class and, for a database error, its SQLSTATE code. Never its message: a database error
 * message can quote the values it refused, and those can be mail text.
 */
function describeFailure(error: unknown): string {
  if (error instanceof PermanentJobError) return error.message.slice(0, 200);
  const name = error instanceof Error ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  return (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? `${name} ${code}` : name).slice(0, 200);
}

/** A counting gate: at most `limit` calls run at once, the rest wait in order. */
class Gate {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly limit: number,
    private readonly onIdle: () => void,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else {
        this.active--;
        if (this.active === 0) this.onIdle();
      }
    }
  }
}
