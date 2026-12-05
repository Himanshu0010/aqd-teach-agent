// The worker loop itself: leasing, dispatch, settling, heartbeats, caps, and the lifecycle. The handlers are replaced by
// recorders here (the `handlers` seam), so these tests are about what the worker does around a handler. The real handlers
// run in test/platform-worker-integration.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import * as v from "valibot";
import { isAttachmentStillCurrent } from "../lib/platform/attachment-check";
import type { JobKind } from "../lib/platform/contracts";
import { cancelJobs, enqueueJob, leaseJobs, type Job } from "../lib/platform/jobs";
import { platformAgent, startPlatformFlue } from "../lib/platform/flue";
import { StageInputError } from "../lib/platform/stages";
import { attachSubagent, updateAttachment } from "../lib/platform/subagents";
import { createPlatformWorker, defaultBackoffMs, PermanentJobError, silentLogger, type HandlerContext, type JobHandler } from "../lib/platform/worker";
import { FakeStages } from "./fixtures/research-stages";
import { deferred, recordingLogger, settle, sleep, testWorker, waitFor } from "./fixtures/platform-inbox/worker-harness";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

type Payloads = Record<JobKind, () => Record<string, unknown>>;
const PAYLOADS: Payloads = {
  "research.interpret": () => ({ runId: randomUUID() }),
  "research.acquire": () => ({ runId: randomUUID() }),
  "research.evidence": () => ({ runId: randomUUID(), batchIndex: 0, evidenceIds: [randomUUID()] }),
  "research.synthesize": () => ({ runId: randomUUID(), revision: 1 }),
  "mail.decide": () => ({ eventId: randomUUID() }),
  "outbox.send": () => ({ effectId: randomUUID() }),
  "replay.fresh": () => ({ versionId: randomUUID() }),
};

/** Queues one job of `kind` for the agent (a payload valid for the kind, unless one is given). */
async function enqueue(pool: pg.Pool, agentId: string, kind: JobKind, options: { payload?: Record<string, unknown>; maxAttempts?: number; runAfter?: Date } = {}): Promise<Job> {
  return enqueueJob(pool, {
    kind,
    agentId,
    refId: randomUUID(),
    payload: (options.payload ?? PAYLOADS[kind]()) as never,
    maxAttempts: options.maxAttempts,
    runAfter: options.runAfter,
  });
}

const jobRow = async (pool: pg.Pool, id: string) =>
  (await pool.query<{ status: string; attempts: number; last_error: string | null; run_after: Date; lease_owner: string | null; lease_until: Date | null }>("select status, attempts, last_error, run_after, lease_owner, lease_until from jobs where id = $1", [id])).rows[0]!;

const done: JobHandler = async () => "done";

// ---------------------------------------------------------------------------------------------------------------
// Leasing and dispatch

test("each kind of job goes to its own handler, and a handler's done completes the job", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const seen: { kind: JobKind; id: string }[] = [];
    const handlers = Object.fromEntries(
      (Object.keys(PAYLOADS) as JobKind[]).map((kind) => [
        kind,
        (async (job) => {
          seen.push({ kind, id: job.id });
          return "done";
        }) as JobHandler,
      ]),
    ) as Record<JobKind, JobHandler>;
    const worker = testWorker(pool, { handlers, concurrency: 7, kindLimits: { "research.interpret": 7, "research.synthesize": 7, "replay.fresh": 7 } });

    const queued = new Map<JobKind, Job>();
    for (const kind of Object.keys(PAYLOADS) as JobKind[]) queued.set(kind, await enqueue(pool, agent.id, kind));
    const result = await worker.tickOnce();

    assert.deepEqual(result, { leased: 7, done: 7, retried: 0, failed: 0, lost: 0, released: 0 });
    assert.equal(seen.length, 7);
    for (const [kind, job] of queued) {
      assert.deepEqual(seen.filter((entry) => entry.kind === kind).map((entry) => entry.id), [job.id], `${kind} ran once, as its own kind`);
      assert.equal((await jobRow(pool, job.id)).status, "done");
    }
    // Sends and decisions are leased before research.
    assert.deepEqual(seen.slice(0, 2).map((entry) => entry.kind), ["outbox.send", "mail.decide"]);
  });
});

test("a job is leased under this worker's unique owner, with the pid and a random part", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const first = testWorker(pool, { owner: "tester", handlers: { "mail.decide": done } });
    const second = testWorker(pool, { owner: "tester", handlers: { "mail.decide": done } });
    assert.notEqual(first.owner, second.owner);
    assert.match(first.owner, new RegExp(`^tester:${process.pid}:[0-9a-f]{12}$`));
    assert.match(testWorker(pool).owner, /^platform-worker:\d+:[0-9a-f]{12}$/);

    const gate = deferred();
    const owners: (string | null)[] = [];
    const worker = testWorker(pool, {
      handlers: { "mail.decide": async (job) => (owners.push(job.leaseOwner), await gate.promise, "done") },
    });
    const job = await enqueue(pool, agent.id, "mail.decide");
    const tick = worker.tickOnce();
    await waitFor(() => owners.length === 1);
    assert.equal(owners[0], worker.owner);
    assert.equal((await jobRow(pool, job.id)).lease_owner, worker.owner);
    gate.resolve();
    await tick;
  });
});

test("a retry result requeues the job with the backoff for its attempt, and the last attempt fails it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const worker = testWorker(pool, { handlers: { "mail.decide": async () => "retry" }, backoffMs: (attempt) => 10_000 * attempt });
    const job = await enqueue(pool, agent.id, "mail.decide", { maxAttempts: 2 });

    const before = Date.now();
    assert.deepEqual(await worker.tickOnce(), { leased: 1, done: 0, retried: 1, failed: 0, lost: 0, released: 0 });
    let row = await jobRow(pool, job.id);
    assert.equal(row.status, "queued");
    assert.equal(row.attempts, 1);
    // The database stamps the time, so allow for its clock to differ a little from this process's.
    assert.ok(row.run_after.getTime() >= before + 8_000 && row.run_after.getTime() <= Date.now() + 12_000, "waits the backoff for attempt 1");
    assert.equal((await worker.tickOnce()).leased, 0, "not due yet");

    await pool.query("update jobs set run_after = now() where id = $1", [job.id]);
    assert.deepEqual(await worker.tickOnce(), { leased: 1, done: 0, retried: 0, failed: 1, lost: 0, released: 0 });
    row = await jobRow(pool, job.id);
    assert.equal(row.status, "failed");
    assert.equal(row.attempts, 2);
  });
});

test("the default backoff doubles from five seconds and stops at five minutes", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map(defaultBackoffMs), [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
});

test("a thrown error requeues the job as retryable and keeps only the error's class and database code, never its message", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const marker = `MARKER-${randomUUID()}`;
    const log = recordingLogger();
    let calls = 0;
    const worker = testWorker(pool, {
      logger: log.logger,
      backoffMs: () => 0,
      handlers: {
        "mail.decide": async () => {
          calls++;
          throw Object.assign(new Error(`insert refused for "Dear ${marker}, your balance is 100"`), { code: "23514" });
        },
        "research.acquire": async () => {
          throw new TypeError(`${marker} is not a function`);
        },
      },
    });
    const decide = await enqueue(pool, agent.id, "mail.decide");
    const acquire = await enqueue(pool, agent.id, "research.acquire");

    const result = await worker.tickOnce();
    assert.equal(result.retried, 2);
    assert.equal((await jobRow(pool, decide.id)).status, "queued");
    assert.equal((await jobRow(pool, decide.id)).last_error, "Error 23514");
    assert.equal((await jobRow(pool, acquire.id)).last_error, "TypeError");
    assert.equal(calls, 1);

    // It is tried again until its attempts are used up.
    await settle(worker);
    assert.equal(calls, 5, "five attempts by default");
    assert.deepEqual([(await jobRow(pool, decide.id)).status, (await jobRow(pool, decide.id)).attempts], ["failed", 5]);
    assert.ok(!log.text().includes(marker), "nothing of the message reached the log");
    const stored = await pool.query("select last_error from jobs");
    assert.ok(!JSON.stringify(stored.rows).includes(marker), "nor the job rows");
    assert.ok(log.named("job.error").length >= 2);
    assert.deepEqual(log.named("job.error")[0]!.fields.permanent, false);
  });
});

test("validation errors fail the job for good on the first attempt", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const throwing = (error: () => unknown): JobHandler => async () => {
      throw error();
    };
    const worker = testWorker(pool, {
      handlers: {
        "mail.decide": throwing(() => new PermanentJobError("nope")),
        "outbox.send": throwing(() => {
          v.parse(v.string(), 42);
        }),
        "research.acquire": throwing(() => new StageInputError("too big")),
        "research.interpret": throwing(() => new Error("a plain error")),
      },
    });
    const jobs = {
      permanent: await enqueue(pool, agent.id, "mail.decide"),
      vali: await enqueue(pool, agent.id, "outbox.send"),
      stage: await enqueue(pool, agent.id, "research.acquire"),
      plain: await enqueue(pool, agent.id, "research.interpret"),
    };
    assert.deepEqual(await worker.tickOnce(), { leased: 4, done: 0, retried: 1, failed: 3, lost: 0, released: 0 });
    assert.deepEqual(
      await Promise.all(Object.values(jobs).map(async (job) => (await jobRow(pool, job.id)).status)),
      ["failed", "failed", "failed", "queued"],
    );
    assert.equal((await jobRow(pool, jobs.vali.id)).last_error, "ValiError");
  });
});

test("a payload that is not valid for its kind fails the job without calling its handler", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    let called = false;
    const worker = testWorker(pool, { handlers: { "mail.decide": async () => ((called = true), "done") } });
    // enqueueJob refuses a bad payload, so this one is written the way a corrupted row would be.
    const { rows } = await pool.query<{ id: string }>(
      "insert into jobs (kind, agent_id, ref_id, payload) values ('mail.decide', $1, 'broken', '{\"eventId\": \"not-a-uuid\"}'::jsonb) returning id",
      [agent.id],
    );
    assert.equal((await worker.tickOnce()).failed, 1);
    assert.equal(called, false);
    const row = await jobRow(pool, rows[0]!.id);
    assert.equal(row.status, "failed");
    assert.equal(row.attempts, 1);
    assert.match(row.last_error ?? "", /mail\.decide job payload is not valid/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Heartbeat and lost leases

test("a long handler keeps its lease alive with heartbeats, so nobody else can take the job", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const release = deferred();
    const worker = testWorker(pool, { leaseMs: 300, handlers: { "mail.decide": async () => (await release.promise, "done") } });
    const job = await enqueue(pool, agent.id, "mail.decide");

    const tick = worker.tickOnce();
    await waitFor(async () => (await jobRow(pool, job.id)).status === "leased");
    const first = (await jobRow(pool, job.id)).lease_until!;
    await sleep(750); // Two and a half lease lengths.
    const later = (await jobRow(pool, job.id)).lease_until!;
    assert.ok(later.getTime() > first.getTime(), "the lease moved forward");
    assert.deepEqual(await leaseJobs(pool, { owner: "thief", kinds: ["mail.decide"], limit: 5, leaseMs: 60_000 }), [], "the job was not available to another worker");

    release.resolve();
    assert.equal((await tick).done, 1);
    assert.equal((await jobRow(pool, job.id)).status, "done");
  });
});

test("a job cancelled while it runs finds its lease lost: the handler is signalled and its result is not recorded", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const log = recordingLogger();
    const aborted = deferred<boolean>();
    const release = deferred();
    const worker = testWorker(pool, {
      leaseMs: 300,
      logger: log.logger,
      handlers: {
        "mail.decide": async (_job: Job, context: HandlerContext) => {
          context.signal.addEventListener("abort", () => aborted.resolve(true), { once: true });
          await release.promise;
          return "done";
        },
      },
    });
    const job = await enqueue(pool, agent.id, "mail.decide");

    const tick = worker.tickOnce();
    await waitFor(async () => (await jobRow(pool, job.id)).status === "leased");
    await cancelJobs(pool, { jobIds: [job.id] });
    assert.equal(await aborted.promise, true, "the handler's signal fired once a heartbeat found the lease gone");
    release.resolve();

    assert.deepEqual(await tick, { leased: 1, done: 0, retried: 0, failed: 0, lost: 1, released: 0 });
    assert.equal((await jobRow(pool, job.id)).status, "cancelled", "the late result was ignored");
    assert.equal(log.named("job.lease_lost").length, 1);
  });
});

test("a job another worker took over after the lease expired is left to that worker", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const release = deferred();
    const worker = testWorker(pool, { leaseMs: 300, handlers: { "mail.decide": async () => (await release.promise, "done") } });
    const job = await enqueue(pool, agent.id, "mail.decide");

    const tick = worker.tickOnce();
    await waitFor(async () => (await jobRow(pool, job.id)).status === "leased");
    await pool.query("update jobs set lease_until = now() - interval '1 second' where id = $1", [job.id]);
    const stolen = await leaseJobs(pool, { owner: "other-worker", kinds: ["mail.decide"], limit: 1, leaseMs: 60_000 });
    assert.equal(stolen.length, 1);
    await sleep(150); // A heartbeat of ours finds the lease is not ours.
    release.resolve();

    assert.equal((await tick).lost, 1);
    const row = await jobRow(pool, job.id);
    assert.deepEqual([row.status, row.lease_owner, row.attempts], ["leased", "other-worker", 2], "the other worker's lease is untouched");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Caps

/** Handlers that record the most that ran at once. */
function trackConcurrency(ms = 60) {
  const stats = { active: 0, max: 0, total: 0 };
  const handler: JobHandler = async () => {
    stats.active++;
    stats.total++;
    stats.max = Math.max(stats.max, stats.active);
    await sleep(ms);
    stats.active--;
    return "done";
  };
  return { stats, handler };
}

test("no more handlers run at once than the concurrency, and every job still runs", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const { stats, handler } = trackConcurrency();
    const worker = testWorker(pool, { concurrency: 2, handlers: { "mail.decide": handler } });
    for (let i = 0; i < 6; i++) await enqueue(pool, agent.id, "mail.decide");
    assert.equal(await settle(worker), 6);
    assert.deepEqual([stats.max, stats.total], [2, 6]);
  });
});

test("synthesis and replay have their own caps, and a cap can be set per kind", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const synth = trackConcurrency();
    const replay = trackConcurrency();
    const interpret = trackConcurrency();
    const worker = testWorker(pool, {
      concurrency: 10,
      kindLimits: { "research.interpret": 3 },
      handlers: { "research.synthesize": synth.handler, "replay.fresh": replay.handler, "research.interpret": interpret.handler },
    });
    for (let i = 0; i < 5; i++) {
      await enqueue(pool, agent.id, "research.synthesize");
      await enqueue(pool, agent.id, "replay.fresh");
      await enqueue(pool, agent.id, "research.interpret");
    }
    await settle(worker);
    assert.equal(synth.stats.max, 2, "research.synthesize defaults to 2");
    assert.equal(replay.stats.max, 1, "replay.fresh defaults to 1");
    assert.equal(interpret.stats.max, 3, "the per-kind option overrides the default");
    assert.deepEqual([synth.stats.total, replay.stats.total, interpret.stats.total], [5, 5, 5]);
  });
});

test("one research run never has more than three evidence batches running, and another run's batches are not held back by it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const perRun = new Map<string, { active: number; max: number }>();
    let overall = 0;
    let overallMax = 0;
    const worker = testWorker(pool, {
      concurrency: 10,
      handlers: {
        "research.evidence": async (job) => {
          const runId = (job.payload as { runId: string }).runId;
          const entry = perRun.get(runId) ?? { active: 0, max: 0 };
          perRun.set(runId, entry);
          entry.active++;
          entry.max = Math.max(entry.max, entry.active);
          overall++;
          overallMax = Math.max(overallMax, overall);
          await sleep(80);
          overall--;
          entry.active--;
          return "done";
        },
      },
    });
    const runA = randomUUID();
    const runB = randomUUID();
    for (let batch = 0; batch < 6; batch++) await enqueue(pool, agent.id, "research.evidence", { payload: { runId: runA, batchIndex: batch, evidenceIds: [randomUUID()] } });
    for (let batch = 0; batch < 2; batch++) await enqueue(pool, agent.id, "research.evidence", { payload: { runId: runB, batchIndex: batch, evidenceIds: [randomUUID()] } });

    const result = await worker.tickOnce();
    assert.equal(result.done, 8);
    assert.equal(perRun.get(runA)!.max, 3);
    assert.equal(perRun.get(runB)!.max, 2);
    assert.ok(overallMax >= 5, `run B's batches ran beside run A's (saw ${overallMax} at once)`);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The loop and its lifecycle

test("a finished job wakes a sleeping loop, so follow-up jobs run without waiting for the next poll", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const order: string[] = [];
    const worker = testWorker(pool, {
      pollMs: 30_000,
      handlers: {
        "research.interpret": async (job) => {
          order.push("interpret");
          await enqueue(pool, job.agentId, "research.acquire");
          return "done";
        },
        "research.acquire": async () => (order.push("acquire"), "done"),
      },
    });
    // The first job is there before the loop starts, so the loop's first pass runs it; the second job appears while it runs.
    await enqueue(pool, agent.id, "research.interpret");
    await worker.start();
    try {
      await waitFor(() => order.length === 2, 4_000, "the follow-up job");
      assert.deepEqual(order, ["interpret", "acquire"]);
    } finally {
      await worker.stop();
    }
  });
});

test("start() polls: a job queued later is picked up within a poll", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const seen: string[] = [];
    const worker = testWorker(pool, { pollMs: 30, handlers: { "mail.decide": async (job) => (seen.push(job.id), "done") } });
    await worker.start();
    try {
      await sleep(80);
      const job = await enqueue(pool, agent.id, "mail.decide");
      await waitFor(() => seen.includes(job.id), 3_000, "the job to run");
      await waitFor(async () => (await jobRow(pool, job.id)).status === "done", 3_000);
    } finally {
      await worker.stop();
    }
  });
});

test("stop() stops leasing, waits for the handlers that are running, and leaves later jobs queued", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const release = deferred();
    const started = deferred();
    const worker = testWorker(pool, {
      handlers: { "mail.decide": async () => (started.resolve(), await release.promise, "done") },
    });
    const first = await enqueue(pool, agent.id, "mail.decide");
    await worker.start();
    await started.promise;

    let stopped = false;
    const stopping = worker.stop().then(() => void (stopped = true));
    await sleep(100);
    assert.equal(stopped, false, "stop waits for the running handler");
    const later = await enqueue(pool, agent.id, "mail.decide");
    await sleep(100);
    assert.equal((await jobRow(pool, later.id)).status, "queued", "no new job is leased once stopping");

    release.resolve();
    await stopping;
    assert.equal((await jobRow(pool, first.id)).status, "done", "the running job was settled normally");
    assert.equal((await jobRow(pool, later.id)).status, "queued");
    assert.equal((await worker.tickOnce()).leased, 0, "a stopped worker leases nothing");
    await assert.rejects(() => worker.start(), /stopped/);
  });
});

test("stop() gives up on a handler that does not finish within the deadline and leaves its lease to expire", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const log = recordingLogger();
    const started = deferred();
    const never = deferred();
    const worker = testWorker(pool, {
      logger: log.logger,
      leaseMs: 300,
      stopDeadlineMs: 200,
      handlers: { "mail.decide": async () => (started.resolve(), await never.promise, "done") },
    });
    const job = await enqueue(pool, agent.id, "mail.decide");
    await worker.start();
    await started.promise;

    const before = Date.now();
    await worker.stop();
    assert.ok(Date.now() - before < 3_000, "stop returned after about the deadline");
    assert.equal(log.named("worker.stop_deadline").length, 1);
    assert.equal(log.named("worker.stop_deadline")[0]!.fields.abandoned, 1);

    // Its heartbeat stopped with it, so the lease runs out and another worker takes the job over.
    assert.equal((await jobRow(pool, job.id)).status, "leased");
    // Compared on the database's own clock: the container's clock need not agree with this process's.
    await waitFor(async () => (await pool.query("select 1 from jobs where id = $1 and lease_until <= now()", [job.id])).rowCount === 1, 3_000, "the lease to expire");
    const taken = await leaseJobs(pool, { owner: "replacement", kinds: ["mail.decide"], limit: 1, leaseMs: 60_000 });
    assert.deepEqual(taken.map((entry) => [entry.id, entry.attempts]), [[job.id, 2]]);
    never.resolve(); // The abandoned handler finally returns; the result must be ignored.
    await sleep(50);
    assert.equal((await jobRow(pool, job.id)).lease_owner, "replacement");
  });
});

test("stop() shuts the platform Flue runtime down, and stopping twice is the same stop", { skip }, async () => {
  process.env.PLATFORM_FLUE_DB = ":memory:";
  await withTestSchema(async (pool) => {
    await startPlatformFlue();
    assert.ok(platformAgent("platform-classify-mail"), "the runtime is up");
    const worker = testWorker(pool);
    await worker.start();
    const first = worker.stop();
    assert.equal(worker.stop(), first);
    await first;
    assert.throws(() => platformAgent("platform-classify-mail"), /not started/);
  });
});

test("the worker registers the subagent attachment check for its pool, and removes it when it stops", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const attachment = await attachSubagent(pool, agent.id, { templateId: "evidence-reviewer", displayName: "Reviewer", allowedStages: ["research", "synthesis"], skillIds: null }, "owner:test");
    const check = { agentId: agent.id, attachmentId: attachment.id, revision: attachment.revision, stage: "research" as const };

    assert.equal(await isAttachmentStillCurrent(check), false, "no checker is registered yet, so the answer is no");
    const worker = testWorker(pool);
    await worker.start();
    assert.equal(await isAttachmentStillCurrent(check), true);
    await updateAttachment(pool, agent.id, attachment.id, { enabled: false }, "owner:test");
    assert.equal(await isAttachmentStillCurrent(check), false, "a disabled attachment is no longer current");
    await worker.stop();
    assert.equal(await isAttachmentStillCurrent({ ...check, revision: attachment.revision + 1 }), false);
  });
});

test("the worker validates its options", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const base = { pool, stages: new FakeStages(), transport: testWorker(pool).transport, gmailFor: () => assert.fail("not used"), logger: silentLogger };
    for (const bad of [{ concurrency: 0 }, { pollMs: -1 }, { leaseMs: 1.5 }, { stopDeadlineMs: 0 }, { kindLimits: { "mail.decide": 0 } }]) {
      assert.throws(() => createPlatformWorker({ ...base, ...bad }), RangeError, JSON.stringify(bad));
    }
  });
});
