// The platform worker process: `npm run platform:worker` (docs/platform/ARCHITECTURE.md, "Processes").
//
// It applies pending migrations (idempotent), boots the platform's own Flue runtime, and runs the job loop: research stages,
// mail decisions, outbox sends, and replay. SIGINT and SIGTERM stop it gracefully (no new jobs, running ones finish within a
// deadline of 60 s by default, so give the process at least that much before it is killed), and a second signal exits at
// once. Once a minute it logs a `worker.health` event (a warning while anything is over its target).
//
// Everything it prints is a structured log line (lib/log.ts) with the service `worker`; AQD_LOG_LEVEL and AQD_LOG_FORMAT apply.
//
// Environment (see .env.example): AQD_PLATFORM_DATABASE_URL and AQD_AGENT_EMAIL_ADDRESS (both required), PLATFORM_MODEL and its
// overrides, PLATFORM_FLUE_DB, COMPOSIO_API_KEY, AQD_MAIL_TRANSPORT and the credentials of the chosen transport,
// AQD_OUTBOUND_DISABLED.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentEmailAddress, composioApiKey, defaultTimezone, mailTransportKind, memoryReviewEnabled, ownerTurnRetentionDays, platformDatabaseUrl, platformFlueDb } from "../lib/platform/config";
import type { Connection } from "../lib/platform/connections";
import { closePlatformPool, getPlatformPool, migrate } from "../lib/platform/db";
import { rotatePlatformFlue, startPlatformFlue } from "../lib/platform/flue";
import { flueStoreState, markFlueStore, removeFlueStore, restrictFlueStore } from "../lib/platform/flue-store";
import { ComposioConnectClient } from "../lib/platform/sources/composio-connect";
import { ComposioGmailSource, GmailConnectionError, type GmailEvidenceSource } from "../lib/platform/sources/gmail";
import { createPlatformStages } from "../lib/platform/stages";
import { createTransport } from "../lib/platform/transport";
import { createPlatformWorker, type PlatformWorker, type WorkerHealth, type WorkerLogger } from "../lib/platform/worker";
import { configErrorFields, errorFields, log, setLogService, type LogFields } from "../lib/log";

const HEALTH_INTERVAL_MS = 60_000;

/**
 * The Gmail reader for a connection research may read: Composio Connect, through the one consumer key. Only an active
 * `composio_connect` connection with an approved mailbox gets one. The research handlers have already checked ownership and
 * the single-user rule (resolveGmailConnection), and the reader checks that Gmail reports the approved mailbox before it reads.
 */
export function gmailFor(connection: Connection): GmailEvidenceSource {
  if (connection.vendor !== "composio_connect") throw new GmailConnectionError("wrong_vendor", "That connection is not a Gmail connection.");
  if (connection.status !== "active") throw new GmailConnectionError(connection.status === "revoked" ? "revoked" : "not_active", "This Gmail connection is not active.");
  if (connection.mailbox === null) throw new GmailConnectionError("no_mailbox", "This Gmail connection has no approved mailbox on record.");
  return new ComposioGmailSource(new ComposioConnectClient());
}

/**
 * The health reading as one human line: the queue, the oldest due job, sends and notices nobody has settled, recent failures, and
 * what is running. The process logs the structured `worker.health` event instead; this is for a person reading a terminal.
 */
export function formatHealthLine(health: WorkerHealth): string {
  const oldest = health.oldestQueuedAgeMs === null ? "none" : `${Math.round(health.oldestQueuedAgeMs / 1000)}s`;
  const line = `health queued=${health.queued} oldest_queued_age=${oldest} unknown_effects=${health.unknownEffects} unknown_notices=${health.unknownNotices} failed_jobs_24h=${health.failedJobs} in_flight=${health.inFlight} overdue_schedules=${health.overdueSchedules} stalled_jobs=${health.stalledJobs} dead_jobs=${health.deadJobs}`;
  return health.alerts.length === 0 ? line : `${line} ALERT: ${health.alerts.join("; ")}`;
}

export type WorkerProcess = {
  worker: PlatformWorker;
  /** Stops the worker and closes the database pool. Safe to call more than once. */
  shutdown(): Promise<void>;
};

/**
 * Starts everything the worker process needs and returns it running. Throws, naming the variable and never its value, when
 * the configuration is not usable, before any job is leased (and before anything is logged).
 */
export async function startWorkerProcess(logger: WorkerLogger = log): Promise<WorkerProcess> {
  if (!platformDatabaseUrl()) throw new Error("AQD_PLATFORM_DATABASE_URL is not set; the platform worker needs its PostgreSQL database.");
  // Fail now, not at the first job, on settings the loop would otherwise only trip over later. Three of them are the personal layer's:
  // a bad AQD_OWNER_TURN_RETENTION_DAYS would stop the owner-data purge every hour with a log line, a bad AQD_MEMORY_REVIEW would stop
  // every memory review from being queued, and a bad AQD_DEFAULT_TIMEZONE would make every schedule and every digest fall back to Dubai.
  ownerTurnRetentionDays();
  memoryReviewEnabled();
  defaultTimezone();
  composioApiKey();
  const kind = mailTransportKind();
  const transport = createTransport();
  // The ingress route and the activation flow need the shared address too; without it here, mail they admit would never be decided.
  const sharedAddress = agentEmailAddress();
  if (sharedAddress === undefined) throw new Error("AQD_AGENT_EMAIL_ADDRESS is not set; the platform worker needs the shared agent address to decide mail.");

  const pool = getPlatformPool();
  const applied = await migrate(pool);
  if (applied.length > 0) logger.info("worker.migrated", { migrations: applied });
  // Nothing is running yet, so a journal past its age (or of unknown age, such as one from before rotation existed) is
  // deleted before Flue opens it. Stage attempts it held fail once and are retried (see rotatePlatformFlue).
  const flueDb = platformFlueDb();
  const stale = await flueStoreState(flueDb, new Date());
  if (stale === "due" || stale === "overdue") {
    const removed = await removeFlueStore(flueDb);
    logger.info("flue.rotated", { reason: stale, filesRemoved: removed.length, atStart: true });
  }
  await markFlueStore(flueDb, new Date(), { replace: stale !== "fresh" });
  await startPlatformFlue();
  await restrictFlueStore(flueDb);

  const worker = createPlatformWorker({
    flueStore: { state: (now) => flueStoreState(flueDb, now), rotate: (now) => rotatePlatformFlue(now) },
    pool,
    // The runner logs `stage.started` and `stage.finished` itself (model, tokens, cost, duration), under each job's trace.
    stages: createPlatformStages({ db: pool }),
    transport,
    gmailFor,
    owner: "platform-worker",
    logger,
    sharedAddress,
  });
  await worker.start();
  logger.info("worker.ready", { owner: worker.owner, transport: kind });

  const timer = setInterval(() => {
    worker
      .health()
      .then((health) => logHealth(logger, health))
      .catch((error: unknown) => logger.error("health.failed", { error: error instanceof Error ? error.name : "Error" }));
  }, HEALTH_INTERVAL_MS);

  let shutdown: Promise<void> | undefined;
  return {
    worker,
    shutdown: () =>
      (shutdown ??= (async () => {
        clearInterval(timer);
        await worker.stop();
        await closePlatformPool();
      })()),
  };
}

/** The minute's `worker.health` event: the reading's numbers and its alerts, as a warning while there is any alert. */
export function logHealth(logger: WorkerLogger, health: WorkerHealth): void {
  const fields = {
    queued: health.queued,
    oldestQueuedAgeMs: health.oldestQueuedAgeMs,
    unknownEffects: health.unknownEffects,
    unknownNotices: health.unknownNotices,
    failedJobs: health.failedJobs,
    inFlight: health.inFlight,
    overdueSchedules: health.overdueSchedules,
    stalledJobs: health.stalledJobs,
    deadJobs: health.deadJobs,
    alerts: health.alerts,
  };
  if (health.alerts.length > 0) logger.warn("worker.health", fields);
  else logger.info("worker.health", fields);
}

async function main(): Promise<void> {
  setLogService("worker");
  const running = await startWorkerProcess();
  let stopping = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) {
      log.warn("worker.signal", { signal, action: "exit_now" });
      process.exit(1);
    }
    stopping = true;
    log.info("worker.signal", { signal, action: "finish_running_jobs_then_stop" });
    running.shutdown().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error("worker.shutdown_failed", failureOf(error));
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

const MIGRATION_FAILED = /^Platform migration (\d{3}_[a-z0-9_]+) failed:/;

/**
 * What `worker.start_failed` and `worker.shutdown_failed` say about an error: its class and code, the variable a configuration error names
 * and whether it was unset or invalid (`configErrorFields`), and for a migration that failed, its name and the database's class and code.
 * Never the message, which for a database error can quote what it refused.
 */
export function failureOf(error: unknown): LogFields {
  const message = (error as { message?: unknown } | null)?.message;
  const migration = typeof message === "string" ? MIGRATION_FAILED.exec(message)?.[1] : undefined;
  if (migration !== undefined) return { migration, ...errorFields((error as { cause?: unknown }).cause ?? error) };
  return configErrorFields(error);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    log.error("worker.start_failed", failureOf(error));
    process.exit(1);
  });
}
