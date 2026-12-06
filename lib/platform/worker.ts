// The platform worker: one loop that leases jobs from PostgreSQL and runs them (docs/platform/ARCHITECTURE.md, "Processes"
// and "Jobs"). It wires every handler the other modules export: the four research handlers, the mail decision, the outbox
// send, the fresh replay of an approved version, and the personal layer's memory review, rolling summaries, schedule runs
// and email notices.
//
// Per job the worker does what the queue contract asks of a handler's caller and nothing else:
// - It heartbeats the lease every third of its length while the handler runs. A heartbeat that finds the lease gone (the
//   job was cancelled, or leased again) marks the job lost: the handler's result is ignored and the job is neither
//   completed nor failed, because the lease no longer belongs to this run (jobs.ts identifies a lease by job, owner,
//   and attempt number).
// - A handler's `done` completes the job; `retry` fails it as retryable with an exponential backoff; a thrown error does
//   the same, except that a validation error (a payload or input that can never be valid) fails it for good.
// - A research job that fails for good takes its run with it (failRunOfFailedJob), so the owner reads why research
//   stopped instead of watching a spinner that never ends.
// - Nothing here logs or stores mail content. A failure is described by its class and database code, never its message,
//   since a database error can quote the row it refused, and the row can be mail.
// - Each job runs inside a log context ({ traceId, jobId, kind, agentId, attempt }, lib/log.ts): every line its handler logs carries
//   them, and every row it writes, the jobs it queues included, carries its trace id. The trace is the one the job was queued with
//   (the ingress request, the WhatsApp turn, the job before it), or the job's own id for a job queued before traces existed.
//
// Between jobs, each tick sweeps: due schedules are queued as `schedule.run` jobs (sweepDueSchedules, owner/schedules.ts) and
// unanswered notices are made `unknown` (sweepNotices), stalled sends are made `unknown` (reconcileStalledEffects), research runs whose Gmail
// connection was revoked are failed (settleRevokedRuns, for a revocation whose caller died before settling them), research
// runs that nothing will move on any more are failed (failStalledRuns, for a job whose lease ran out on its last attempt),
// owners who have stopped talking to their agent get a rolling summary queued (once a minute, owner/summary.ts), and, at most
// hourly, expired evidence and old mail text are purged (retention.ts) and the Flue journal is rotated once it is a day old
// (flue-store.ts).
//
// Concurrency: at most `concurrency` handlers run at once; research and replay (minutes of model time, for people who are
// onboarding) together never take the slots reserved for sends and decisions (for people whose agent is already live); a
// few kinds have their own cap; and research.evidence runs at most EVIDENCE_CONCURRENCY batches of one research run at a
// time (research.ts already queues no more than that, so this is the belt to its braces).
//
// Mail decisions are not leased while the shared agent address is unusable: a decision cannot tell the agent's own mail from
// other mail without it, and a job that burned its attempts waiting would never be decided at all.
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { ValiError } from "valibot";
import { log, withLogContext } from "../log";
import { agentEmailAddress, ConfigError } from "./config";
import type { Connection } from "./connections";
import { parseJobPayload, type JobKind } from "./contracts";
import { CohortsNotAssignedError, EvidenceSourceNotFoundError } from "./evidence";
import { stopPlatformFlue } from "./flue";
import { completeJob, failJob, heartbeat, leaseJobs, type Job } from "./jobs";
import { handleMailDecide, recordFailedDecisions } from "./decide";
import { handleNoticeSend, sweepNotices } from "./owner/notices";
import { purgeSpentReminders } from "./owner/reminders";
import { ensureDefaultSchedulesForAll, handleScheduleRun, sweepDueSchedules } from "./owner/schedules";
import { DEFAULT_SEND_DEADLINE_MS, handleOutboxSend, reconcileStalledEffects } from "./outbox";
import { handleMemoryReview } from "./owner/review";
import { enqueueIdleSummaries, handleSummaryRoll, SUMMARY_SWEEP_INTERVAL_MS } from "./owner/summary";
import { createResearchHandlers, EVIDENCE_CONCURRENCY, failRunOfFailedJob, failStalledRuns, settleRevokedRuns } from "./research";
import { freshSimulation, ReplayError, ReplayInterruptedError } from "./replay";
import type { FlueStoreState } from "./flue-store";
import { purgeExpiredEvidence, purgeExpiredOwnerData } from "./retention";
import type { PlatformStages } from "./stage-io";
import { attachmentCheckerFor, setAttachmentChecker, StageInputError } from "./stages";
import type { GmailEvidenceSource } from "./sources/gmail";
import type { MailTransport } from "./transport/types";

const DEFAULT_POLL_MS = 1_000;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_LEASE_MS = 60_000;
const MIN_STOP_DEADLINE_MS = 30_000;
/** What `stop()` allows beyond a send's own deadline: the transaction that records its outcome, and the other handlers' settling. */
const STOP_SETTLE_MARGIN_MS = 15_000;
const DEFAULT_RETENTION_INTERVAL_MS = 60 * 60 * 1000;
/** After a failed purge, try again sooner than the normal interval. */
const RETENTION_RETRY_MS = 5 * 60 * 1000;
/** How often the worker looks for messages whose decision job failed for good. */
const FAILED_DECISIONS_INTERVAL_MS = 30 * 1000;
/** How soon the worker looks again for an idle moment to rotate the Flue journal. */
const FLUE_BUSY_RETRY_MS = 60 * 1000;
/** How often the worker settles notices whose send went unanswered (personal layer). */
const NOTICES_INTERVAL_MS = 15 * 1000;
/** How often the worker gives agents that were already running before schedules existed their default schedules. */
const DEFAULT_SCHEDULES_INTERVAL_MS = 10 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const BASE_BACKOFF_MS = 5_000;
const MAX_REVOKED_PER_SWEEP = 100;
const MAX_STALLED_PER_SWEEP = 100;
/** At most this many slots are kept free of research and replay by default (fewer when `concurrency` is small). */
const MAX_DEFAULT_RESERVED_SLOTS = 2;

/**
 * Kinds in the order they are leased: sends and decisions are short and time-sensitive, research is long. The personal
 * layer's kinds (docs/platform/PERSONAL_LAYER.md) come last: notices and schedules are short, memory review and summaries
 * hold a model. A kind is leased only when the worker has a handler for it (see `leaseAndLaunch`), so listing one here before
 * its handler exists leaves its jobs queued.
 */
const LEASE_ORDER: readonly JobKind[] = [
  "outbox.send",
  "mail.decide",
  "research.interpret",
  "research.acquire",
  "research.evidence",
  "research.synthesize",
  "replay.fresh",
  "notice.send",
  "schedule.run",
  "memory.review",
  "summary.roll",
];

/**
 * Kinds that run for minutes on behalf of someone still setting up, or hold a model for the owner's housekeeping (memory
 * review, summaries); together they never take the slots reserved for sends and decisions.
 */
const BACKGROUND_KINDS: ReadonlySet<JobKind> = new Set<JobKind>([
  "research.interpret",
  "research.acquire",
  "research.evidence",
  "research.synthesize",
  "replay.fresh",
  "memory.review",
  "summary.roll",
]);

/** Kinds that hold a model for minutes get their own cap, so a burst of them cannot take every slot. */
const DEFAULT_KIND_LIMITS: Readonly<Partial<Record<JobKind, number>>> = Object.freeze({
  "research.interpret": 2,
  "research.synthesize": 2,
  "replay.fresh": 1,
  "memory.review": 2,
  "summary.roll": 1,
});

/** Kinds whose handler may queue its own job again and then return `done`: the worker finds the lease gone and leaves the job as the handler set it. */
const HANDS_BACK_JOBS: ReadonlySet<JobKind> = new Set<JobKind>(["outbox.send", "schedule.run", "notice.send"]);

/** What runs each kind. A kind with no entry is never leased: its jobs wait in the queue until a worker that has a handler runs. */
type HandlerMap = Partial<Record<JobKind, JobHandler>>;

// ---------------------------------------------------------------------------------------------------------------
// Public surface

/** A job failed for a reason that retrying cannot change (a payload that is not valid for its kind, an unknown kind). */
export class PermanentJobError extends Error {
  override name = "PermanentJobError";
}

/**
 * What the handler of a job needs besides the job: a signal that aborts when the worker no longer owns the lease, and, for
 * a mail decision, the shared agent address as it was when the job was leased.
 */
export type HandlerContext = { signal: AbortSignal; sharedAddress?: string };

/** `done` completes the job, `retry` asks for another attempt after a backoff. A thrown error is settled like `retry`, or permanently for a validation error. */
export type JobHandler = (job: Job, context: HandlerContext) => Promise<"done" | "retry">;

export type LogFields = Record<string, string | number | boolean | null | readonly string[]>;

/**
 * Receives structured events. Fields are ids, counts, and codes; never mail content or secrets. The default is the process logger
 * (`log` from lib/log.ts), which adds the job's log context to every line; tests inject their own.
 */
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
  /** Where events go. Default the process logger (lib/log.ts). */
  logger?: WorkerLogger;
  /**
   * The shared agent address (mail from it is a loop). Default AQD_AGENT_EMAIL_ADDRESS, read each time mail decisions are
   * leased; while it is unset or not an address, no decision is leased and the jobs wait, with every attempt left.
   */
  sharedAddress?: string;
  /** The longest one transport call may take. Default DEFAULT_SEND_DEADLINE_MS (45 s). */
  sendDeadlineMs?: number;
  /** How long `stop()` waits for running handlers before it gives up on them. Default defaultStopDeadlineMs(sendDeadlineMs): 60 s. */
  stopDeadlineMs?: number;
  /** How long a failed or retried job waits before it is due again, by lease attempt. Default 5 s doubling to 5 min. */
  backoffMs?: (attempt: number) => number;
  /** The least time between retention purges. Default one hour. */
  retentionIntervalMs?: number;
  /** The clock for the retention schedule and the purge. Default the current time. */
  now?: () => Date;
  /** Caps per kind on top of `concurrency`. Defaults: research.interpret 2, research.synthesize 2, replay.fresh 1, memory.review 2, summary.roll 1. */
  kindLimits?: Partial<Record<JobKind, number>>;
  /**
   * Slots that research and replay jobs never take, so a send or a decision always finds one free. From 0 to
   * `concurrency - 1`. Default half of `concurrency`, at most 2 (so 2 of the default 4).
   */
  reservedSlots?: number;
  /**
   * Retention for the Flue journal (flue-store.ts): how old it is, and how to replace it with an empty one. The worker
   * rotates it when it is past its age and no handler is running, or without waiting once it is twice that age. Left out,
   * the worker never rotates (tests, or a journal that lives in memory).
   */
  flueStore?: FlueStoreRotation;
  /**
   * Replaces the handler of a kind, or supplies one for a kind that has none by default (the personal layer's kinds until
   * their handlers land). A seam for tests of the loop itself; production wiring leaves it out.
   */
  handlers?: HandlerMap;
};

export type FlueStoreRotation = {
  state(now: Date): Promise<FlueStoreState>;
  /** Stops the Flue runtime, deletes the journal, and starts a fresh one. */
  rotate(now: Date): Promise<string[]>;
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
  /**
   * Notices to an owner (a digest, a reminder, a verification code) that became unknown in the last 24 hours: sent for all anyone can tell,
   * or not. They are never sent again by themselves, so someone has to look at the channel. Only the last day counts, as for failed jobs:
   * a notice has no operator route that settles it (only a late answer from the bot can), and one that is unknown stays in the ledger for
   * 90 days, so counting it for as long would keep the alert on every line of the health output for three months about something nobody can act on.
   */
  unknownNotices: number;
  /** Jobs that failed for good in the last 24 hours. */
  failedJobs: number;
  /** Handlers running in this process right now. */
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

export interface PlatformWorker {
  /** The lease owner this worker records on every job it leases. */
  readonly owner: string;
  /**
   * The job kinds this worker has a handler for, whether its own or one a caller supplied. A kind that is not listed is never leased: its
   * jobs wait in the queue for a worker that runs it. Every kind of `JobKind` is listed for a worker built with no overrides, and a test
   * holds that, because a kind with no handler is a feature that queues work and silently never does it.
   */
  readonly handledKinds: readonly JobKind[];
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

/** Drops every event. */
export const silentLogger: WorkerLogger = { info() {}, warn() {}, error() {} };

/** The default backoff: 5 s, doubling with each attempt, at most 5 minutes. */
export function defaultBackoffMs(attempt: number): number {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
}

/**
 * How long `stop()` waits for running handlers by default: at least 30 s, and always longer than the send deadline, so that a
 * send the provider is still answering when a restart begins is not cut off mid-request (which would leave its effect
 * `authorized` for an operator to resolve). Research stages that run longer than this are not waited for: their leases
 * expire and the next worker resumes them.
 */
export function defaultStopDeadlineMs(sendDeadlineMs: number = DEFAULT_SEND_DEADLINE_MS): number {
  return Math.max(MIN_STOP_DEADLINE_MS, sendDeadlineMs + STOP_SETTLE_MARGIN_MS);
}

export function createPlatformWorker(options: PlatformWorkerOptions): PlatformWorker {
  return new Worker(options);
}

// ---------------------------------------------------------------------------------------------------------------
// Implementation

type Running = {
  job: Job;
  runId: string | null;
  /** The shared agent address this job was leased with (mail decisions only). */
  sharedAddress: string | undefined;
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
  /** The most handlers of the background kinds (research, replay) that run at once. */
  private readonly backgroundCap: number;
  /** Whether the worker itself decides if mail decisions can be leased (no handler of its own was supplied for them). */
  private readonly gatesDecisions: boolean;
  private readonly handlers: HandlerMap;
  get handledKinds(): readonly JobKind[] {
    return (Object.keys(this.handlers) as JobKind[]).filter((kind) => this.handlers[kind] !== undefined);
  }
  /** Every handler this process is running. A set of runs, not a map by job id: a lapsed lease can be leased to this worker again while the first handler still runs. */
  private readonly running = new Set<Running>();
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
  private nextFlueCheckAt = 0;
  private nextFailedDecisionsAt = 0;
  private nextNoticesAt = 0;
  private nextDefaultSchedulesAt = 0;
  private nextSummarySweepAt = 0;
  /** Mail decisions are being held back for want of a usable shared address (logged when it changes). */
  private decisionsWaiting = false;

  constructor(private readonly options: PlatformWorkerOptions) {
    this.pool = options.pool;
    this.logger = options.logger ?? log;
    this.pollMs = positive("pollMs", options.pollMs, DEFAULT_POLL_MS);
    this.concurrency = positive("concurrency", options.concurrency, DEFAULT_CONCURRENCY);
    this.leaseMs = positive("leaseMs", options.leaseMs, DEFAULT_LEASE_MS);
    this.sendDeadlineMs = positive("sendDeadlineMs", options.sendDeadlineMs, DEFAULT_SEND_DEADLINE_MS);
    this.stopDeadlineMs = positive("stopDeadlineMs", options.stopDeadlineMs, defaultStopDeadlineMs(this.sendDeadlineMs));
    this.retentionIntervalMs = positive("retentionIntervalMs", options.retentionIntervalMs, DEFAULT_RETENTION_INTERVAL_MS);
    this.backoff = options.backoffMs ?? defaultBackoffMs;
    this.now = options.now ?? (() => new Date());
    this.kindLimits = { ...DEFAULT_KIND_LIMITS, ...options.kindLimits };
    for (const [kind, limit] of Object.entries(this.kindLimits)) positive(`kindLimits.${kind}`, limit, 1);
    const reserved = options.reservedSlots ?? Math.min(MAX_DEFAULT_RESERVED_SLOTS, Math.floor(this.concurrency / 2));
    if (!Number.isInteger(reserved) || reserved < 0 || reserved >= this.concurrency) throw new RangeError("reservedSlots must be a whole number from 0 to concurrency - 1.");
    this.backgroundCap = this.concurrency - reserved;
    this.gatesDecisions = options.handlers?.["mail.decide"] === undefined;
    this.owner = `${options.owner?.trim() || "platform-worker"}:${process.pid}:${randomBytes(6).toString("hex")}`;
    this.handlers = this.buildHandlers();
  }

  // -- lifecycle ---------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.stopping) throw new Error("This worker was stopped; create another one.");
    if (this.started) return;
    this.started = true;
    this.wire();
    this.logger.info("worker.started", {
      owner: this.owner,
      concurrency: this.concurrency,
      backgroundSlots: this.backgroundCap,
      leaseMs: this.leaseMs,
      pollMs: this.pollMs,
      stopDeadlineMs: this.stopDeadlineMs,
    });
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
      Promise.allSettled([...this.running].map((running) => running.promise)).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), this.stopDeadlineMs);
      }),
    ]);
    clearTimeout(timer);
    if (!settled) {
      // Give up on what is still running: stop its heartbeat so the lease expires and another worker takes the job over,
      // and ignore whatever the handler returns after this point.
      const stuck = [...this.running];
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
      // A kind this worker cannot run is left in the queue untouched: leasing it would burn an attempt and fail the job for good,
      // when the work is only waiting for the code that handles it.
      if (this.handlers[kind] === undefined) continue;
      let room = free;
      const cap = this.kindLimits[kind];
      if (cap !== undefined) room = Math.min(room, cap - this.runningOf((other) => other === kind));
      if (BACKGROUND_KINDS.has(kind)) room = Math.min(room, this.backgroundCap - this.runningOf((other) => BACKGROUND_KINDS.has(other)));
      if (room <= 0) continue;
      let sharedAddress: string | undefined;
      if (kind === "mail.decide" && this.gatesDecisions) {
        sharedAddress = this.usableSharedAddress();
        this.noteDecisionsWaiting(sharedAddress === undefined);
        if (sharedAddress === undefined) continue;
      }
      const jobs = await leaseJobs(this.pool, { owner: this.owner, kinds: [kind], limit: room, leaseMs: this.leaseMs });
      for (const job of jobs) launched.push(this.launch(job, sharedAddress));
    }
    return launched;
  }

  private runningOf(matches: (kind: JobKind) => boolean): number {
    let count = 0;
    for (const running of this.running) if (matches(running.job.kind)) count++;
    return count;
  }

  private launch(job: Job, sharedAddress: string | undefined): Running {
    const running = { job, runId: runIdOf(job), sharedAddress, abort: new AbortController(), lost: false, abandoned: false, beating: false, timer: undefined } as Running;
    // Everything the job does (its handler, its heartbeat, the jobs and rows it writes) runs in its log context and trace.
    const context = { traceId: traceIdOf(job), jobId: job.id, kind: job.kind, agentId: job.agentId, attempt: job.attempts };
    running.promise = withLogContext(context, () => this.execute(running)).finally(() => {
      clearInterval(running.timer);
      this.running.delete(running);
      this.poke();
    });
    this.running.add(running);
    return running;
  }

  // -- running one job ---------------------------------------------------------------------------------------------

  private async execute(running: Running): Promise<Outcome> {
    const { job } = running;
    const started = Date.now();
    this.logger.info("job.started", {
      ...jobFields(job),
      maxAttempts: job.maxAttempts,
      // How long the job was due before this lease took it: the queue's share of the latency.
      waitMs: Math.max(0, started - job.runAfter.getTime()),
    });
    this.startHeartbeat(running);
    let outcome: Outcome;
    try {
      const result = await this.dispatch(running);
      outcome = await this.settle(running, result);
    } catch (error) {
      outcome = await this.settleError(running, error);
    }
    this.logger.info("job.settled", { ...jobFields(job), maxAttempts: job.maxAttempts, outcome, durationMs: Date.now() - started });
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
    const context: HandlerContext = { signal: running.abort.signal, ...(running.sharedAddress === undefined ? {} : { sharedAddress: running.sharedAddress }) };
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
      // A handler that handed the job back itself (an outbox send rejected before acceptance, an occurrence or a notice held until later) leaves it queued.
      return HANDS_BACK_JOBS.has(job.kind) && !running.lost ? "released" : "lost";
    }
    const status = await this.guarded(running, () =>
      failJob(this.pool, job, { error: "The handler asked for another attempt.", retryable: true, backoffMs: this.backoff(job.attempts) }),
    );
    this.noteFailed(job, status, { reason: "retry_requested" });
    return this.afterFailJob(running, status);
  }

  private async settleError(running: Running, error: unknown): Promise<Outcome> {
    const { job } = running;
    const permanent = isPermanent(error);
    const description = describeFailure(error);
    this.logger.error("job.error", { kind: job.kind, jobId: job.id, agentId: job.agentId, attempt: job.attempts, permanent, error: description });
    if (running.lost || running.abandoned) return "lost";
    const status = await this.guarded(running, () => failJob(this.pool, job, { error: description, retryable: !permanent, backoffMs: this.backoff(job.attempts) }));
    this.noteFailed(job, status, { reason: permanent ? "permanent_error" : "error", ...errorFields(error) });
    return this.afterFailJob(running, status);
  }

  /**
   * `job.failed`, once the queue has recorded the failure: whether the job will run again (a warning) or failed for good (an error).
   * Nothing when the lease was lost, since this run did not settle the job.
   */
  private noteFailed(job: Job, status: "queued" | "failed" | null, fields: LogFields): void {
    if (status === null) return;
    const willRetry = status === "queued";
    const event = { ...jobFields(job), maxAttempts: job.maxAttempts, willRetry, ...fields };
    if (willRetry) this.logger.warn("job.failed", event);
    else this.logger.error("job.failed", event);
  }

  /**
   * What a failed settle means for the job and, for a research job that failed for good, for its run: nothing else will
   * move the run on, so it fails too, with a reason the owner can read. If that write cannot be made now, the stalled-run
   * sweep makes it on a later tick.
   */
  private async afterFailJob(running: Running, status: "queued" | "failed" | null): Promise<Outcome> {
    if (status === "failed" && running.runId !== null) {
      const { job } = running;
      try {
        if (await failRunOfFailedJob(this.pool, job)) this.logger.warn("research.run_failed", { kind: job.kind, jobId: job.id, agentId: job.agentId, runId: running.runId });
      } catch (error) {
        this.logger.error("job.run_fail_failed", { kind: job.kind, jobId: job.id, agentId: job.agentId, error: describeFailure(error) });
      }
    }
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
            void this.stopModelWork(running.job);
          }
        })
        .catch((error: unknown) => this.logger.warn("job.heartbeat_failed", { kind: running.job.kind, jobId: running.job.id, error: describeFailure(error) }))
        .finally(() => {
          running.beating = false;
        });
    }, every);
  }

  /**
   * When a job was cancelled (a research run the owner cancelled), stops the model work it had open instead of letting it
   * run to the end for a result nobody wants. A lease that was merely taken over by another worker is left alone: that
   * worker re-attaches to the same attempts.
   */
  private async stopModelWork(job: Job): Promise<void> {
    const cancel = this.options.stages.cancelJobAttempts;
    if (cancel === undefined) return;
    try {
      const { rows } = await this.pool.query<{ status: string }>("select status from jobs where id = $1 and agent_id = $2", [job.id, job.agentId]);
      if (rows[0]?.status !== "cancelled") return;
      const stopped = await cancel.call(this.options.stages, job.id, job.agentId);
      if (stopped > 0) this.logger.info("job.model_work_stopped", { kind: job.kind, jobId: job.id, attempts: stopped });
    } catch (error) {
      this.logger.warn("job.model_work_stop_failed", { kind: job.kind, jobId: job.id, error: describeFailure(error) });
    }
  }

  private abandon(running: Running): void {
    running.abandoned = true;
    clearInterval(running.timer);
    running.abort.abort(new Error("The worker stopped waiting for this job."));
  }

  // -- handlers ----------------------------------------------------------------------------------------------------

  private buildHandlers(): HandlerMap {
    const { pool, stages, transport, gmailFor } = this.options;
    const research = createResearchHandlers({ stages, gmailFor });
    const defaults: HandlerMap = {
      "research.interpret": (job, context) => research["research.interpret"](pool, job, { signal: context.signal }),
      "research.acquire": (job, context) => research["research.acquire"](pool, job, { signal: context.signal }),
      "research.evidence": (job, context) => research["research.evidence"](pool, job, { signal: context.signal }),
      "research.synthesize": (job, context) => research["research.synthesize"](pool, job, { signal: context.signal }),
      "mail.decide": (job, context) => handleMailDecide(pool, job, { stages, sharedAddress: leasedAddress(context) }),
      "outbox.send": (job) =>
        handleOutboxSend(pool, job, {
          transport,
          sendDeadlineMs: this.sendDeadlineMs,
          ...(this.options.backoffMs === undefined ? {} : { backoffMs: this.options.backoffMs }),
        }),
      "replay.fresh": (job, context) => this.replayFresh(job, context.signal),
      // The personal layer's schedules and notices (docs/platform/PERSONAL_LAYER.md, PR D).
      "schedule.run": (job) => handleScheduleRun(pool, job, { now: this.now }),
      "notice.send": (job) => handleNoticeSend(pool, job, { transport, now: this.now, sendDeadlineMs: this.sendDeadlineMs }),
      // The personal layer (docs/platform/PERSONAL_LAYER.md): what is worth remembering from something the owner said.
      "memory.review": (job, context) => handleMemoryReview(pool, job, { stages, log: (event, fields) => this.logger.info(event, fields) }, { signal: context.signal }),
      // The personal layer (docs/platform/PERSONAL_LAYER.md): the rolling summary of the owner's conversation, once they go quiet.
      "summary.roll": (job, context) =>
        handleSummaryRoll(pool, job, {
          stages,
          signal: context.signal,
          // A summary that was not made (the previous one stays) is worth a warning; one that was made is routine.
          log: (event, fields) => (event === "summary.kept" ? this.logger.warn(event, fields) : this.logger.info(event, fields)),
        }),
    };
    return { ...defaults, ...this.options.handlers };
  }

  /** The shared agent address, when there is one the worker can use. A worker without one cannot tell its own mail from other mail. */
  private usableSharedAddress(): string | undefined {
    if (this.options.sharedAddress !== undefined) return this.options.sharedAddress;
    try {
      return agentEmailAddress();
    } catch {
      return undefined; // Set to something that is not an address: as unusable as not set.
    }
  }

  /** Logs when mail decisions start or stop being held back, not on every poll. */
  private noteDecisionsWaiting(waiting: boolean): void {
    if (waiting === this.decisionsWaiting) return;
    this.decisionsWaiting = waiting;
    if (waiting) this.logger.warn("mail.decide_waiting", { variable: "AQD_AGENT_EMAIL_ADDRESS", reason: "not set or not an email address" });
    else this.logger.info("mail.decide_resumed", {});
  }

  private async replayFresh(job: Job, signal?: AbortSignal): Promise<"done" | "retry"> {
    const { versionId } = parseJobPayload("replay.fresh", job.payload);
    try {
      await freshSimulation(this.pool, {
        agentId: job.agentId,
        versionId,
        stages: this.options.stages,
        jobId: job.id,
        ...(signal === undefined ? {} : { signal }),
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
    await this.sweepSchedules();
    await this.sweepNotices();
    await this.sweepOutbox();
    await this.sweepRevokedRuns();
    await this.sweepStalledRuns();
    await this.sweepFailedDecisions();
    await this.sweepSummaries();
    await this.sweepRetention();
    await this.sweepFlueStore();
  }

  /**
   * The personal layer's schedules (owner/schedules.ts): what is due is moved on and queued as `schedule.run` jobs, one per occurrence,
   * every tick (at most 20 a pass), and now and then an agent that was already running gets its default schedules.
   */
  private async sweepSchedules(): Promise<void> {
    const at = this.now();
    try {
      const counts = await sweepDueSchedules(this.pool, { now: at });
      if (counts.enqueued + counts.skipped > 0) this.logger.info("schedules.due", { ...counts });
    } catch (error) {
      this.logger.error("sweep.schedules_failed", { error: describeFailure(error) });
    }
    if (at.getTime() < this.nextDefaultSchedulesAt) return;
    this.nextDefaultSchedulesAt = at.getTime() + DEFAULT_SCHEDULES_INTERVAL_MS;
    try {
      const created = await ensureDefaultSchedulesForAll(this.pool, { now: at });
      if (created > 0) this.logger.info("schedules.defaults_created", { schedules: created });
    } catch (error) {
      this.logger.error("sweep.default_schedules_failed", { error: describeFailure(error) });
    }
    // Reminders that were said or cancelled long ago go with their notices (they hold the owner's words); it shares this slower pace.
    try {
      const removed = await purgeSpentReminders(this.pool, at);
      if (removed > 0) this.logger.info("reminders.purged", { reminders: removed });
    } catch (error) {
      this.logger.error("sweep.reminders_purge_failed", { error: describeFailure(error) });
    }
  }

  /** Notices whose send went unanswered become `unknown` (never sent again), and ones nobody could send in a day fail (owner/notices.ts). */
  private async sweepNotices(): Promise<void> {
    const at = this.now();
    if (at.getTime() < this.nextNoticesAt) return;
    this.nextNoticesAt = at.getTime() + NOTICES_INTERVAL_MS;
    try {
      const counts = await sweepNotices(this.pool, at);
      if (counts.unknown + counts.expired > 0) this.logger.warn("notices.swept", { ...counts });
    } catch (error) {
      this.logger.error("sweep.notices_failed", { error: describeFailure(error) });
    }
  }

  /**
   * Once a minute, queues a rolling summary for every owner who has stopped talking (summary.ts): one job per resting point, none
   * while the owner is mid-conversation. A worker with no handler for the kind queues nothing, since nothing here would run it.
   */
  private async sweepSummaries(): Promise<void> {
    if (this.handlers["summary.roll"] === undefined) return;
    const at = this.now();
    if (at.getTime() < this.nextSummarySweepAt) return;
    this.nextSummarySweepAt = at.getTime() + SUMMARY_SWEEP_INTERVAL_MS;
    try {
      const queued = await enqueueIdleSummaries(this.pool, at);
      if (queued > 0) this.logger.info("summary.queued", { agents: queued });
    } catch (error) {
      this.logger.error("sweep.summaries_failed", { error: describeFailure(error) });
    }
  }

  /** A message whose decision job failed for good gets a visible `review` decision, so it does not vanish (decide.ts). */
  private async sweepFailedDecisions(): Promise<void> {
    const at = this.now();
    if (at.getTime() < this.nextFailedDecisionsAt) return;
    this.nextFailedDecisionsAt = at.getTime() + FAILED_DECISIONS_INTERVAL_MS;
    try {
      const recorded = await recordFailedDecisions(this.pool);
      if (recorded > 0) this.logger.warn("decide.failed_recorded", { messages: recorded });
    } catch (error) {
      this.logger.error("sweep.failed_decisions_failed", { error: describeFailure(error) });
    }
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

  /** Fails research runs that no job will move on (a job lost its last lease, or its run could not be failed when it failed). */
  private async sweepStalledRuns(): Promise<void> {
    try {
      const failed = await failStalledRuns(this.pool, { limit: MAX_STALLED_PER_SWEEP });
      if (failed > 0) this.logger.warn("research.stalled_runs_failed", { runs: failed });
    } catch (error) {
      this.logger.error("sweep.stalled_runs_failed", { error: describeFailure(error) });
    }
  }

  /** Expired evidence and old mail text, at most once per interval. */
  private async sweepRetention(): Promise<void> {
    const at = this.now();
    if (at.getTime() < this.nextRetentionAt) return;
    try {
      const counts = await purgeExpiredEvidence(this.pool, at);
      this.nextRetentionAt = at.getTime() + this.retentionIntervalMs;
      if (Object.values(counts).some((count) => count > 0)) this.logger.info("retention.purged", { ...counts });
    } catch (error) {
      this.nextRetentionAt = at.getTime() + Math.min(this.retentionIntervalMs, RETENTION_RETRY_MS);
      this.logger.error("sweep.retention_failed", { error: describeFailure(error) });
    }
    // The personal layer's housekeeping (old conversation turns and notices, spent email codes) shares the sweep and fails on its own.
    try {
      const counts = await purgeExpiredOwnerData(this.pool, at);
      if (Object.values(counts).some((count) => count > 0)) this.logger.info("retention.owner_purged", { ...counts });
    } catch (error) {
      this.logger.error("sweep.owner_retention_failed", { error: describeFailure(error) });
    }
  }

  /**
   * Replaces the Flue journal once it is past its age, which is what bounds how long the mail a stage saw stays on disk. It
   * waits for an idle moment (checking again a minute later) unless the journal is overdue, when it does not wait: stopping
   * the runtime lets Flue finish what it is running, and an attempt that loses its instance fails once and is retried.
   */
  private async sweepFlueStore(): Promise<void> {
    const store = this.options.flueStore;
    if (store === undefined) return;
    const at = this.now();
    if (at.getTime() < this.nextFlueCheckAt) return;
    try {
      const state = await store.state(at);
      if (state === "none" || state === "fresh") {
        this.nextFlueCheckAt = at.getTime() + this.retentionIntervalMs;
        return;
      }
      if (state === "due" && this.running.size > 0) {
        this.nextFlueCheckAt = at.getTime() + FLUE_BUSY_RETRY_MS;
        return;
      }
      const removed = await store.rotate(at);
      this.nextFlueCheckAt = at.getTime() + this.retentionIntervalMs;
      this.logger.info("flue.rotated", { reason: state, filesRemoved: removed.length, inFlight: this.running.size });
    } catch (error) {
      this.nextFlueCheckAt = at.getTime() + Math.min(this.retentionIntervalMs, RETENTION_RETRY_MS);
      this.logger.error("sweep.flue_rotation_failed", { error: describeFailure(error) });
    }
  }

  // -- health ------------------------------------------------------------------------------------------------------

  async health(): Promise<WorkerHealth> {
    const { rows } = await this.pool.query<{ queued: number; oldest_ms: number | null; unknown_effects: number; unknown_notices: number; failed_jobs: number }>(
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
      inFlight: this.running.size,
    };
    return { ...reading, alerts: healthAlerts(reading) };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

const emptyResult = (): TickResult => ({ leased: 0, done: 0, retried: 0, failed: 0, lost: 0, released: 0 });

/** The shared address a mail decision was leased with. The worker leases decisions only once it has one, so this cannot be missing. */
function leasedAddress(context: HandlerContext): string {
  if (context.sharedAddress === undefined) throw new Error("The mail decision was started without the shared agent address.");
  return context.sharedAddress;
}

/** The trace a job runs under: the one it was queued with, or its own id for a job queued before trace ids existed. */
function traceIdOf(job: Job): string {
  return job.traceId ?? job.id;
}

/** The fields every job event carries, so a logger without the log context (a test's) still sees which job and trace it was. */
function jobFields(job: Job): LogFields {
  return { kind: job.kind, jobId: job.id, agentId: job.agentId, attempt: job.attempts, traceId: traceIdOf(job) };
}

/** An error's class and code, for `job.failed`. Never its message (see describeFailure). */
function errorFields(error: unknown): LogFields {
  const name = error instanceof Error && /^[A-Za-z0-9_.$-]{1,60}$/.test(error.name) ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  return { errorName: name, errorCode: typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : null };
}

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
  // A setting that cannot be used: its message names the variable (never its value), which is what the operator needs to see.
  if (error instanceof ConfigError) return error.message.slice(0, 200);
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
