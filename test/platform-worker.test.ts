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
import { DEFAULT_SEND_DEADLINE_MS } from "../lib/platform/outbox";
import { createPlatformWorker, defaultBackoffMs, defaultStopDeadlineMs, PermanentJobError, silentLogger, type HandlerContext, type JobHandler } from "../lib/platform/worker";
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
  "memory.review": () => ({ turnId: randomUUID() }),
  "summary.roll": () => ({ uptoTurnId: randomUUID() }),
  "schedule.run": () => ({ scheduleId: randomUUID(), occurrence: new Date().toISOString() }),
  "notice.send": () => ({ noticeId: randomUUID() }),
};
/**
 * The personal layer's kinds. Which of them the default wiring has a handler for depends on which pull requests have landed, so a
 * test of "no handler, so it stays queued" takes the handler out itself (`withoutHandlers`) instead of counting on there being none.
 */
const PERSONAL_KINDS: readonly JobKind[] = ["memory.review", "summary.roll", "schedule.run", "notice.send"];

/** Handlers for a test worker that has none for `kinds` whatever the default wiring holds (an explicit undefined replaces a default), plus the given ones. */
const withoutHandlers = (kinds: readonly JobKind[], handlers: Partial<Record<JobKind, JobHandler>> = {}): Partial<Record<JobKind, JobHandler | undefined>> => ({
  ...Object.fromEntries(kinds.map((kind) => [kind, undefined])),
  ...handlers,
});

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
    const kinds = Object.keys(PAYLOADS) as JobKind[];
    const worker = testWorker(pool, { handlers, concurrency: kinds.length, kindLimits: { "research.interpret": 7, "research.synthesize": 7, "replay.fresh": 7, "memory.review": 7, "summary.roll": 7 } });

    const queued = new Map<JobKind, Job>();
    for (const kind of kinds) queued.set(kind, await enqueue(pool, agent.id, kind));
    const result = await worker.tickOnce();

    assert.deepEqual(result, { leased: kinds.length, done: kinds.length, retried: 0, failed: 0, lost: 0, released: 0 });
    assert.equal(seen.length, kinds.length);
    for (const [kind, job] of queued) {
      assert.deepEqual(seen.filter((entry) => entry.kind === kind).map((entry) => entry.id), [job.id], `${kind} ran once, as its own kind`);
      assert.equal((await jobRow(pool, job.id)).status, "done");
    }
    // Sends and decisions are leased before research.
    assert.deepEqual(seen.slice(0, 2).map((entry) => entry.kind), ["outbox.send", "mail.decide"]);
  });
});

test("a kind with no handler stays queued: never leased, never failed, and it runs once a worker has a handler", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const waiting = new Map<JobKind, Job>();
    for (const kind of PERSONAL_KINDS) waiting.set(kind, await enqueue(pool, agent.id, kind));
    const decision = await enqueue(pool, agent.id, "mail.decide");

    // A worker with no handler for these kinds leaves them, however many ticks go by.
    const worker = testWorker(pool, { handlers: withoutHandlers(PERSONAL_KINDS, { "mail.decide": done }) });
    assert.deepEqual(await worker.tickOnce(), { leased: 1, done: 1, retried: 0, failed: 0, lost: 0, released: 0 });
    for (let tick = 0; tick < 3; tick++) assert.deepEqual(await worker.tickOnce(), { leased: 0, done: 0, retried: 0, failed: 0, lost: 0, released: 0 });
    assert.equal((await jobRow(pool, decision.id)).status, "done", "the kinds it can run still run");
    for (const [kind, job] of waiting) {
      const row = await jobRow(pool, job.id);
      assert.deepEqual([row.status, row.attempts, row.lease_owner, row.lease_until, row.last_error], ["queued", 0, null, null, null], `${kind} is untouched`);
    }
    assert.equal((await worker.health()).queued, PERSONAL_KINDS.length, "they show as waiting, so a deployment that never gets a handler is noticed");

    // Due for a long time, they are still not failed by the lease sweep.
    await pool.query("update jobs set run_after = now() - interval '1 hour' where kind = any($1)", [PERSONAL_KINDS]);
    assert.equal((await worker.tickOnce()).leased, 0);
    assert.equal((await pool.query("select count(*)::int as n from jobs where status = 'queued' and kind = any($1)", [PERSONAL_KINDS])).rows[0].n, PERSONAL_KINDS.length);

    // A worker that has a handler for one of them runs that one and still leaves the rest.
    const ran: string[] = [];
    const capable = testWorker(pool, { handlers: withoutHandlers(PERSONAL_KINDS, { "memory.review": async (job) => (ran.push(job.id), "done") }) });
    assert.deepEqual(await capable.tickOnce(), { leased: 1, done: 1, retried: 0, failed: 0, lost: 0, released: 0 });
    assert.deepEqual(ran, [waiting.get("memory.review")!.id]);
    assert.equal((await jobRow(pool, waiting.get("memory.review")!.id)).status, "done");
    for (const kind of PERSONAL_KINDS.filter((candidate) => candidate !== "memory.review")) assert.equal((await jobRow(pool, waiting.get(kind)!.id)).status, "queued", kind);
  });
});

test("the personal layer's job payloads are validated for their kind, and an invalid one fails the job at once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // The queue refuses a payload that is not valid for its kind (strict: no extra keys, ids and an ISO time only).
    await assert.rejects(enqueue(pool, agent.id, "memory.review", { payload: { turnId: "not-a-uuid" } }), /memory\.review job payload/);
    await assert.rejects(enqueue(pool, agent.id, "summary.roll", { payload: { uptoTurnId: randomUUID(), extra: true } }), /summary\.roll job payload/);
    await assert.rejects(enqueue(pool, agent.id, "schedule.run", { payload: { scheduleId: randomUUID(), occurrence: "tomorrow" } }), /schedule\.run job payload/);
    await assert.rejects(enqueue(pool, agent.id, "notice.send", { payload: {} }), /notice\.send job payload/);
    // One that got in some other way (a bad write, an older writer) is failed for good by the worker that has the handler.
    const row = await pool.query<{ id: string }>(
      `insert into jobs (kind, agent_id, ref_id, payload) values ('memory.review', $1, 'bad', '{"turnId": 5}'::jsonb) returning id`,
      [agent.id],
    );
    const worker = testWorker(pool, { handlers: { "memory.review": done } });
    assert.deepEqual(await worker.tickOnce(), { leased: 1, done: 0, retried: 0, failed: 1, lost: 0, released: 0 });
    assert.equal((await jobRow(pool, row.rows[0]!.id)).status, "failed");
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

test("research and replay never take the slots reserved for sends and decisions, so a live agent's mail is not held up by other people's onboarding", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const release = deferred();
    const background = { active: 0, max: 0 };
    const blocked: JobHandler = async () => {
      background.active++;
      background.max = Math.max(background.max, background.active);
      await release.promise;
      background.active--;
      return "done";
    };
    const ran: JobKind[] = [];
    // The defaults: four handlers, two of them reserved.
    const worker = testWorker(pool, {
      handlers: {
        "research.evidence": blocked,
        "replay.fresh": blocked,
        "mail.decide": async () => (ran.push("mail.decide"), "done"),
        "outbox.send": async () => (ran.push("outbox.send"), "done"),
      },
    });
    // Two people researching at once, each with three batches due, and an approved version waiting for its replay.
    for (const runId of [randomUUID(), randomUUID()]) {
      for (let batch = 0; batch < 3; batch++) await enqueue(pool, agent.id, "research.evidence", { payload: { runId, batchIndex: batch, evidenceIds: [randomUUID()] } });
    }
    await enqueue(pool, agent.id, "replay.fresh");
    await worker.start();
    try {
      await waitFor(() => background.active === 2, 5_000, "the research slots to fill");
      await sleep(150);
      assert.equal(background.max, 2, "research and replay together stop at the two unreserved slots");

      // A forward and a decision arrive now. They run at once, beside the research that is still blocked.
      await enqueue(pool, agent.id, "outbox.send");
      await enqueue(pool, agent.id, "mail.decide");
      await waitFor(() => ran.length === 2, 3_000, "the send and the decision to run while research is blocked");
      assert.deepEqual([...ran].sort(), ["mail.decide", "outbox.send"]);
      assert.equal(background.active, 2, "research was still holding its slots");
      assert.equal((await worker.health()).queued, 5, "the other batches and the replay still wait their turn");
    } finally {
      release.resolve();
      await worker.stop();
    }
    assert.equal(background.max, 2);
  });
});

test("reservedSlots sets how many slots research and replay leave free: none lets them take every slot", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const peaks: Record<string, number> = {};
    for (const reservedSlots of [0, 1, 3]) {
      const { stats, handler } = trackConcurrency(80);
      const worker = testWorker(pool, { concurrency: 4, reservedSlots, handlers: { "research.interpret": handler }, kindLimits: { "research.interpret": 4 } });
      for (let i = 0; i < 6; i++) await enqueue(pool, agent.id, "research.interpret");
      assert.equal(await settle(worker), 6);
      peaks[reservedSlots] = stats.max;
    }
    assert.deepEqual(peaks, { 0: 4, 1: 3, 3: 1 });
  });
});

test("by default half the slots are reserved, at most two, and a single slot is shared", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seen: [number, number][] = [];
    for (const concurrency of [1, 2, 3, 4, 5, 10]) {
      const log = recordingLogger();
      const worker = testWorker(pool, { concurrency, logger: log.logger });
      await worker.start();
      await worker.stop();
      seen.push([concurrency, log.named("worker.started")[0]!.fields.backgroundSlots as number]);
    }
    assert.deepEqual(seen, [[1, 1], [2, 1], [3, 2], [4, 2], [5, 3], [10, 8]]);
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

test("a lease that lapsed and was leased to this worker again counts both handlers, so neither hides the other from the caps or from stop()", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const log = recordingLogger();
    const attempts: number[] = [];
    const gates = [deferred(), deferred()];
    const worker = testWorker(pool, {
      logger: log.logger,
      stopDeadlineMs: 150,
      handlers: {
        "mail.decide": async (job) => {
          attempts.push(job.attempts);
          await gates[job.attempts - 1]!.promise;
          return "done";
        },
      },
    });
    const job = await enqueue(pool, agent.id, "mail.decide");
    let waited = 0;
    await worker.start();
    try {
      await waitFor(() => attempts.length === 1, 5_000, "the first handler to start");

      // The first handler is still running when its lease lapses (its heartbeats could not reach the database) and the loop
      // leases the job again, to the same worker.
      await pool.query("update jobs set lease_until = now() - interval '1 second' where id = $1", [job.id]);
      await waitFor(() => attempts.length === 2, 5_000, "the job to be leased again");
      assert.deepEqual(attempts, [1, 2]);
      assert.equal((await worker.health()).inFlight, 2, "both handlers are counted");

      // The first one finishes. The second is still running, and must still be counted.
      gates[0]!.resolve();
      await waitFor(async () => (await worker.health()).inFlight < 2, 5_000, "the first handler to finish");
      assert.equal((await worker.health()).inFlight, 1, "the survivor is still counted");
      assert.equal((await jobRow(pool, job.id)).status, "leased", "the first handler's result did not settle the second lease");
    } finally {
      // stop() waits for the survivor, and abandons it at the deadline.
      const before = Date.now();
      await worker.stop();
      waited = Date.now() - before;
      gates.forEach((gate) => gate.resolve());
    }
    assert.ok(waited >= 100, "stop waited for the surviving handler");
    assert.equal(log.named("worker.stop_deadline").length, 1);
    assert.equal(log.named("worker.stop_deadline")[0]!.fields.abandoned, 1);
    await sleep(50);
    assert.equal((await jobRow(pool, job.id)).status, "leased", "the abandoned handler's result is ignored");
  });
});

test("the surviving handler of a re-leased job still counts against the per-kind cap", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    const started: string[] = [];
    const worker = testWorker(pool, {
      kindLimits: { "mail.decide": 2 },
      handlers: {
        "mail.decide": async (job) => {
          const key = `${job.id}:${job.attempts}`;
          started.push(key);
          const gate = deferred();
          gates.set(key, gate);
          await gate.promise;
          return "done";
        },
      },
    });
    const first = await enqueue(pool, agent.id, "mail.decide");
    await worker.start();
    try {
      await waitFor(() => started.length === 1);
      await pool.query("update jobs set lease_until = now() - interval '1 second' where id = $1", [first.id]);
      await waitFor(() => started.length === 2, 5_000, "the lapsed lease to be taken again");
      gates.get(started[0]!)!.resolve();
      await waitFor(async () => (await worker.health()).inFlight === 1);

      // Two more jobs are due. The cap is two handlers, and the survivor is one of them, so only one more may start.
      const more = [await enqueue(pool, agent.id, "mail.decide"), await enqueue(pool, agent.id, "mail.decide")];
      await waitFor(() => started.length === 3, 5_000, "one more handler to start");
      await sleep(200);
      assert.equal(started.length, 3, "no handler was started beyond the cap of two");
      assert.equal((await worker.health()).inFlight, 2);
      assert.deepEqual((await Promise.all(more.map((job) => jobRow(pool, job.id)))).map((row) => row.status).sort(), ["leased", "queued"]);
    } finally {
      for (const gate of gates.values()) gate.resolve();
      await worker.stop();
    }
  });
});

test("stop() waits longer than a send may take by default, and the deadline follows the send deadline", { skip }, async () => {
  assert.equal(defaultStopDeadlineMs(), 60_000);
  assert.ok(defaultStopDeadlineMs() > DEFAULT_SEND_DEADLINE_MS, "a send in its last second is still waited for");
  assert.equal(defaultStopDeadlineMs(5_000), 30_000, "never less than 30 s");
  assert.equal(defaultStopDeadlineMs(100_000), 115_000, "a longer send deadline gets a longer stop");
  await withTestSchema(async (pool) => {
    const startedWith = async (overrides: Parameters<typeof testWorker>[1]) => {
      const log = recordingLogger();
      const worker = testWorker(pool, { logger: log.logger, ...overrides });
      await worker.start();
      await worker.stop();
      return log.named("worker.started")[0]!.fields.stopDeadlineMs;
    };
    assert.equal(await startedWith({}), 60_000);
    assert.equal(await startedWith({ sendDeadlineMs: 100_000 }), 115_000);
    assert.equal(await startedWith({ sendDeadlineMs: 1_000 }), 30_000);
    assert.equal(await startedWith({ stopDeadlineMs: 777 }), 777, "an explicit deadline wins");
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
    for (const bad of [{ concurrency: 0 }, { pollMs: -1 }, { leaseMs: 1.5 }, { stopDeadlineMs: 0 }, { kindLimits: { "mail.decide": 0 } }, { reservedSlots: -1 }, { reservedSlots: 1.5 }, { reservedSlots: 4 }, { concurrency: 2, reservedSlots: 2 }]) {
      assert.throws(() => createPlatformWorker({ ...base, ...bad }), RangeError, JSON.stringify(bad));
    }
  });
});
