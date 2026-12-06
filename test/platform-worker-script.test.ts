// scripts/platform-worker.ts: the process that runs the worker. Its start-up checks, its wiring to the real handlers, its
// health event, and its graceful stop on a signal (in a child process, as an operator runs it).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { after, test } from "node:test";
import pg from "pg";
import { closePlatformPool } from "../lib/platform/db";
import { enqueueJob } from "../lib/platform/jobs";
import { migrations } from "../lib/platform/migrations";
import { stopPlatformFlue } from "../lib/platform/flue";
import type { Connection } from "../lib/platform/connections";
import { ComposioGmailSource, GmailConnectionError } from "../lib/platform/sources/gmail";
import { failureOf, gmailFor, logHealth, startWorkerProcess } from "../scripts/platform-worker";
import { recordingLogger, waitFor } from "./fixtures/platform-inbox/worker-harness";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

process.env.PLATFORM_FLUE_DB = ":memory:";
after(async () => {
  await stopPlatformFlue();
  await closePlatformPool();
});

const skip = !testDatabaseUrl();
const SCRIPT = path.join(import.meta.dirname, "..", "scripts", "platform-worker.ts");

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    await closePlatformPool();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const urlFor = (schema: string) => {
  const url = new URL(testDatabaseUrl()!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
};

const CLEAN_ENV = { COMPOSIO_API_KEY: undefined, COMPOSION_API_KEY: undefined, AQD_MAIL_TRANSPORT: undefined, AQD_AGENT_EMAIL_ADDRESS: "agent@agents.example.org", AQD_OUTBOUND_DISABLED: undefined };

// ---------------------------------------------------------------------------------------------------------------
// Pieces

test("the health event carries the reading's numbers and its alerts, and is a warning only while there is an alert", () => {
  const quiet = recordingLogger();
  logHealth(quiet.logger, { queued: 3, oldestQueuedAgeMs: 12_400, unknownEffects: 0, unknownNotices: 0, failedJobs: 0, inFlight: 1, overdueSchedules: 0, stalledJobs: 0, deadJobs: 0, alerts: [] });
  logHealth(quiet.logger, { queued: 9, oldestQueuedAgeMs: 90_000, unknownEffects: 1, unknownNotices: 0, failedJobs: 2, inFlight: 4, overdueSchedules: 0, stalledJobs: 0, deadJobs: 0, alerts: ["the oldest due job has waited 90 s"] });
  assert.deepEqual(quiet.events, [
    { level: "info", event: "worker.health", fields: { queued: 3, oldestQueuedAgeMs: 12_400, unknownEffects: 0, unknownNotices: 0, failedJobs: 0, inFlight: 1, overdueSchedules: 0, stalledJobs: 0, deadJobs: 0, alerts: [] } },
    { level: "warn", event: "worker.health", fields: { queued: 9, oldestQueuedAgeMs: 90_000, unknownEffects: 1, unknownNotices: 0, failedJobs: 2, inFlight: 4, overdueSchedules: 0, stalledJobs: 0, deadJobs: 0, alerts: ["the oldest due job has waited 90 s"] } },
  ]);
});

test("start and shutdown failures are logged by class, code and the setting or migration they name, never by message", () => {
  const database = Object.assign(new Error('column "x" of relation "jobs" already exists near "SECRET-ROW"'), { code: "42701" });
  const migration = new Error(`Platform migration 007_trace_ids failed: ${database.message}`, { cause: database });
  assert.deepEqual(failureOf(migration), { migration: "007_trace_ids", errorName: "Error", errorCode: "42701" });
  assert.deepEqual(failureOf(new Error("AQD_AGENT_EMAIL_ADDRESS is not set; the platform worker needs the shared agent address to decide mail.")), { errorName: "Error", variable: "AQD_AGENT_EMAIL_ADDRESS", problem: "not_set" });
  assert.deepEqual(failureOf(Object.assign(new Error('invalid input "hunter2"'), { code: "22P02" })), { errorName: "Error", errorCode: "22P02" });
});

test("research reads Gmail through Composio Connect, one reader per call, and only for an active connection with an approved mailbox", () => {
  const connection: Connection = {
    id: randomUUID(),
    agentId: randomUUID(),
    vendor: "composio_connect",
    accountLabel: "Work Gmail",
    mailbox: "owner@example.com",
    status: "active",
    scope: {},
    secretRef: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    revokedAt: null,
  };
  const first = gmailFor(connection);
  assert.ok(first instanceof ComposioGmailSource);
  assert.notEqual(gmailFor(connection), first, "each call builds its own reader, so no session outlives its acquisition");

  const refuses = (changed: Partial<Connection>, code: string) =>
    assert.throws(() => gmailFor({ ...connection, ...changed }), (error) => error instanceof GmailConnectionError && error.code === code, code);
  refuses({ vendor: "import" }, "wrong_vendor");
  refuses({ status: "pending" }, "not_active");
  refuses({ status: "revoked" }, "revoked");
  refuses({ mailbox: null }, "no_mailbox");
});

// ---------------------------------------------------------------------------------------------------------------
// Starting

test("the process refuses to start on a configuration it cannot use, before it leases any job", async () => {
  const quiet = recordingLogger();
  await withEnv({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: undefined }, async () => {
    await assert.rejects(() => startWorkerProcess(quiet.logger), /AQD_PLATFORM_DATABASE_URL is not set/);
  });
  await withEnv({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: "postgresql://postgres:unused@127.0.0.1:1/none", COMPOSIO_API_KEY: "ck_one_1234567890", COMPOSION_API_KEY: "ck_two_1234567890" }, async () => {
    await assert.rejects(
      () => startWorkerProcess(quiet.logger),
      (error: Error) => /COMPOSIO_API_KEY and COMPOSION_API_KEY are both set/.test(error.message) && !error.message.includes("ck_one") && !error.message.includes("ck_two"),
    );
  });
  await withEnv({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: "postgresql://postgres:unused@127.0.0.1:1/none", AQD_MAIL_TRANSPORT: "carrier-pigeon" }, async () => {
    await assert.rejects(() => startWorkerProcess(quiet.logger), /AQD_MAIL_TRANSPORT must be one of/);
  });
  await withEnv({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: "postgresql://postgres:unused@127.0.0.1:1/none", AQD_MAIL_TRANSPORT: "cloudflare-worker" }, async () => {
    await assert.rejects(() => startWorkerProcess(quiet.logger), /AQD_EMAIL_SEND_URL is not set/);
  });
  // Without the shared address the worker could not decide the mail the app admits, so it does not start at all.
  const unreachable = "postgresql://postgres:unused@127.0.0.1:1/none";
  await withEnv({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: unreachable, AQD_AGENT_EMAIL_ADDRESS: undefined }, async () => {
    await assert.rejects(() => startWorkerProcess(quiet.logger), /AQD_AGENT_EMAIL_ADDRESS is not set/);
  });
  await withEnv({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: unreachable, AQD_AGENT_EMAIL_ADDRESS: "not an address" }, async () => {
    await assert.rejects(() => startWorkerProcess(quiet.logger), /AQD_AGENT_EMAIL_ADDRESS must be an email address/);
  });
  assert.deepEqual(quiet.events, [], "nothing was started or logged");
});

test("the health reading is logged only as the worker.health event: no plain health line reaches stdout", { skip }, async () => {
  const admin = new pg.Pool({ connectionString: testDatabaseUrl()!, max: 1 });
  const schema = `t_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create schema ${schema}`);
  const log = recordingLogger();
  // Everything still reaches stdout (the test runner reports through it); what was written is only looked at.
  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    await withEnv({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: urlFor(schema) }, async () => {
      const running = await startWorkerProcess(log.logger, { healthIntervalMs: 50 });
      try {
        await waitFor(async () => log.named("worker.health").length >= 2, 10_000, "two health readings");
      } finally {
        await running.shutdown();
      }
    });
    const [health] = log.named("worker.health");
    assert.deepEqual(Object.keys(health!.fields), ["queued", "oldestQueuedAgeMs", "unknownEffects", "unknownNotices", "failedJobs", "inFlight", "overdueSchedules", "stalledJobs", "deadJobs", "alerts"]);
    assert.ok(!written.some((chunk) => /(^|\n)health queued=|oldest_queued_age=/.test(chunk)), written.join(""));
  } finally {
    process.stdout.write = write;
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  }
});

test("the process migrates an empty database, runs the real handlers, and stops cleanly, twice over", { skip }, async () => {
  const admin = new pg.Pool({ connectionString: testDatabaseUrl()!, max: 1 });
  const schema = `t_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create schema ${schema}`);
  const log = recordingLogger();
  try {
    await withEnv({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: urlFor(schema) }, async () => {
      const running = await startWorkerProcess(log.logger);
      assert.deepEqual(log.named("worker.migrated").map((event) => event.fields.migrations), [migrations.map((migration) => migration.name)]);
      const [ready] = log.named("worker.ready");
      assert.match(String(ready?.fields.owner), /^platform-worker:\d+:[0-9a-f]{12}$/);
      assert.equal(ready?.fields.transport, "fake");

      // A job the real handlers know how to finish (a decision for a message that does not exist has nothing to decide).
      const pool = new pg.Pool({ connectionString: urlFor(schema), max: 2 });
      try {
        const agent = await newAgent(pool);
        const job = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "probe", payload: { eventId: randomUUID() } });
        await waitFor(async () => (await pool.query("select 1 from jobs where id = $1 and status = 'done'", [job.id])).rowCount === 1, 10_000, "the worker to run the job");
        assert.equal((await running.worker.health()).queued, 0);
        assert.ok(log.named("job.settled").some((event) => event.fields.jobId === job.id && event.fields.outcome === "done"));
      } finally {
        await pool.end();
      }

      await running.shutdown();
      await running.shutdown();
      assert.equal(log.named("worker.stopped").length, 1);
    });
  } finally {
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// As an operator runs it

function run(env: Record<string, string | undefined>) {
  const child = spawn(process.execPath, ["--import", "tsx", SCRIPT], { env: { ...process.env, ...env } as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, output: () => output, exited };
}

test("as a process it starts, runs a job, and on SIGTERM stops gracefully and exits 0", { skip, timeout: 60_000 }, async () => {
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const worker = run({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: urlFor(schema), PLATFORM_FLUE_DB: ":memory:", NODE_NO_WARNINGS: "1" });
    try {
      await waitFor(() => /"service":"worker","event":"worker\.ready"/.test(worker.output()) || (worker.child.exitCode !== null ? Promise.reject(new Error(`The worker exited early:\n${worker.output()}`)) : false), 30_000, "the worker to start");
      // It runs a job while it is up.
      const agent = await newAgent(pool);
      const job = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "child", payload: { eventId: randomUUID() } });
      await waitFor(async () => (await pool.query("select 1 from jobs where id = $1 and status = 'done'", [job.id])).rowCount === 1, 15_000, "the child worker to run the job");

      worker.child.kill("SIGTERM");
      const { code, signal } = await worker.exited;
      assert.deepEqual([code, signal], [0, null], worker.output());
      assert.match(worker.output(), /"event":"worker\.signal".*"signal":"SIGTERM","action":"finish_running_jobs_then_stop"/);
      assert.match(worker.output(), /"event":"worker\.stopped"/);
      // Every line the process wrote is one structured event of the worker service.
      for (const line of worker.output().trim().split("\n")) assert.equal(JSON.parse(line).service, "worker", line);
      // The job it ran was logged under its trace id, the one the job row carries.
      const traceId = (await pool.query<{ trace_id: string }>("select trace_id from jobs where id = $1", [job.id])).rows[0]!.trace_id;
      const settled = worker.output().split("\n").filter((line) => line.includes('"event":"job.settled"')).map((line) => JSON.parse(line));
      assert.ok(settled.some((event) => event.jobId === job.id && event.traceId === traceId && event.outcome === "done"), worker.output());
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
    }
  });
});

test("as a process it exits 1 with the reason when its configuration is unusable", { skip, timeout: 60_000 }, async () => {
  const worker = run({ ...CLEAN_ENV, AQD_PLATFORM_DATABASE_URL: undefined, NODE_NO_WARNINGS: "1" });
  const { code } = await worker.exited;
  assert.equal(code, 1);
  // The variable and what is wrong with it, as fields: never the error's message (lib/log.ts configErrorFields).
  assert.match(worker.output(), /"event":"worker\.start_failed".*"variable":"AQD_PLATFORM_DATABASE_URL","problem":"not_set"/);
  assert.ok(!worker.output().includes("is not set"), worker.output());
});

test("as a process it exits 1, naming the variable, on a bad personal-layer setting, instead of logging a failure every hour while owner text is kept past its window", { skip, timeout: 120_000 }, async () => {
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const agent = await newAgent(pool);
    const job = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "unattended-settings", payload: { eventId: randomUUID() } });
    const cases: [Record<string, string>, RegExp][] = [
      [{ AQD_OWNER_TURN_RETENTION_DAYS: "6 months" }, /"event":"worker\.start_failed".*"variable":"AQD_OWNER_TURN_RETENTION_DAYS","problem":"invalid"/],
      [{ AQD_MEMORY_REVIEW: "off" }, /"event":"worker\.start_failed".*"variable":"AQD_MEMORY_REVIEW","problem":"invalid"/],
      [{ AQD_DEFAULT_TIMEZONE: "GMT+4" }, /"event":"worker\.start_failed".*"variable":"AQD_DEFAULT_TIMEZONE","problem":"invalid"/],
    ];
    for (const [bad, message] of cases) {
      const worker = run({ ...CLEAN_ENV, ...bad, AQD_PLATFORM_DATABASE_URL: urlFor(schema), PLATFORM_FLUE_DB: ":memory:", NODE_NO_WARNINGS: "1" });
      const { code } = await worker.exited;
      assert.equal(code, 1, worker.output());
      assert.match(worker.output(), message);
      const value = Object.values(bad)[0]!;
      if (value.length > 3) assert.ok(!worker.output().includes(value), "the value is not echoed");
    }
    const left = (await pool.query<{ status: string; attempts: number }>("select status, attempts from jobs where id = $1", [job.id])).rows[0]!;
    assert.deepEqual(left, { status: "queued", attempts: 0 }, "it never leased a job");
  });
});

test("as a process it exits 1, naming the variable, when the shared agent address is not set, instead of starting to lose mail", { skip, timeout: 60_000 }, async () => {
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const agent = await newAgent(pool);
    const job = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "unattended", payload: { eventId: randomUUID() } });
    const worker = run({ ...CLEAN_ENV, AQD_AGENT_EMAIL_ADDRESS: undefined, AQD_PLATFORM_DATABASE_URL: urlFor(schema), PLATFORM_FLUE_DB: ":memory:", NODE_NO_WARNINGS: "1" });
    const { code } = await worker.exited;
    assert.equal(code, 1);
    assert.match(worker.output(), /"event":"worker\.start_failed".*"variable":"AQD_AGENT_EMAIL_ADDRESS","problem":"not_set"/);
    const left = (await pool.query<{ status: string; attempts: number }>("select status, attempts from jobs where id = $1", [job.id])).rows[0]!;
    assert.deepEqual(left, { status: "queued", attempts: 0 }, "it never leased a job");
  });
});
