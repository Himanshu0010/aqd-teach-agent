import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import type { PersonalAgent } from "../lib/platform/agents";
import type { JobKind } from "../lib/platform/contracts";
import { cancelJobs, completeJob, enqueueJob, failJob, heartbeat, JobConflictError, leaseJobs, type Job } from "../lib/platform/jobs";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

const decide = (pool: pg.Pool, agent: PersonalAgent, overrides: Record<string, unknown> = {}) => {
  const eventId = randomUUID();
  return enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: eventId, payload: { eventId }, ...overrides } as never);
};

const row = async (pool: pg.Pool, id: string) =>
  (await pool.query("select status, attempts, lease_owner, lease_until, run_after, last_error from jobs where id = $1", [id])).rows[0] as {
    status: string; attempts: number; lease_owner: string | null; lease_until: Date | null; run_after: Date; last_error: string | null;
  };

/** Leases the one due job as `owner`; the returned job is the token heartbeat, completeJob, and failJob take. */
const leaseOne = async (pool: pg.Pool, owner = "w", leaseMs = 60_000): Promise<Job> => {
  const [job] = await leaseJobs(pool, { owner, limit: 1, leaseMs });
  assert.ok(job, "a job was due");
  return job;
};

const expireLease = (pool: pg.Pool, id: string) => pool.query("update jobs set lease_until = now() - interval '1 second' where id = $1", [id]);
const makeDue = (pool: pg.Pool, id: string) => pool.query("update jobs set run_after = now() - interval '1 second' where id = $1", [id]);

// ---------------------------------------------------------------------------------------------------------------
// enqueueJob

test("enqueueJob creates a queued job with defaults and a validated payload", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const runId = randomUUID();
    const before = Date.now();
    const job = await enqueueJob(pool, { kind: "research.interpret", agentId: agent.id, refId: runId, payload: { runId } });
    assert.equal(job.kind, "research.interpret");
    assert.equal(job.agentId, agent.id);
    assert.equal(job.refId, runId);
    assert.deepEqual(job.payload, { runId });
    assert.equal(job.status, "queued");
    assert.equal(job.attempts, 0);
    assert.equal(job.maxAttempts, 5);
    assert.equal(job.leaseOwner, null);
    assert.equal(job.leaseUntil, null);
    assert.equal(job.lastError, null);
    assert.ok(job.runAfter.getTime() >= before - 5_000 && job.runAfter.getTime() <= Date.now() + 5_000);
  });
});

test("enqueueJob honors runAfter and maxAttempts", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const later = new Date(Date.now() + 3_600_000);
    const job = await decide(pool, agent, { runAfter: later, maxAttempts: 2 });
    assert.equal(job.maxAttempts, 2);
    assert.equal(job.runAfter.getTime(), later.getTime());
  });
});

test("enqueueJob rejects payloads that are invalid for the kind, and bad attempt limits", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const enqueue = (input: Record<string, unknown>) => enqueueJob(pool, { agentId: agent.id, refId: "r", ...input } as never);
    await assert.rejects(enqueue({ kind: "mail.decide", payload: {} }), /Invalid mail\.decide job payload/);
    await assert.rejects(enqueue({ kind: "mail.decide", payload: { eventId: "nope" } }), /Invalid mail\.decide job payload/);
    await assert.rejects(enqueue({ kind: "mail.decide", payload: { eventId: randomUUID(), text: "mail body" } }), /Invalid mail\.decide job payload/);
    await assert.rejects(enqueue({ kind: "outbox.send", payload: { eventId: randomUUID() } }), /Invalid outbox\.send job payload/);
    await assert.rejects(enqueue({ kind: "mail.decide", payload: { eventId: randomUUID() }, maxAttempts: 0 }), /maxAttempts must be a positive integer/);
    assert.equal((await pool.query("select count(*)::int as n from jobs")).rows[0].n, 0);
  });
});

test("enqueueJob is idempotent on (kind, refId) in any state and returns the existing job", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const eventId = randomUUID();
    const input = { kind: "mail.decide", agentId: agent.id, refId: eventId, payload: { eventId } } as const;
    const first = await enqueueJob(pool, input);
    assert.deepEqual(await enqueueJob(pool, input), first);

    const [leased] = await leaseJobs(pool, { owner: "w", limit: 1, leaseMs: 60_000 });
    assert.equal(leased!.id, first.id);
    assert.equal((await enqueueJob(pool, input)).id, first.id, "a leased job is returned as is");
    await completeJob(pool, leased!);
    const again = await enqueueJob(pool, input);
    assert.equal(again.id, first.id);
    assert.equal(again.status, "done", "a finished job is not re-enqueued");
    assert.equal((await pool.query("select count(*)::int as n from jobs")).rows[0].n, 1);
  });
});

test("enqueueJob keeps kinds apart, lets a null reference repeat, and refuses another agent's job", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const id = randomUUID();
    const interpret = await enqueueJob(pool, { kind: "research.interpret", agentId: alice.id, refId: id, payload: { runId: id } });
    const acquire = await enqueueJob(pool, { kind: "research.acquire", agentId: alice.id, refId: id, payload: { runId: id } });
    assert.notEqual(interpret.id, acquire.id, "the same reference under another kind is another job");

    const unreferenced = { kind: "mail.decide", agentId: alice.id, refId: null, payload: { eventId: id } } as const;
    assert.notEqual((await enqueueJob(pool, unreferenced)).id, (await enqueueJob(pool, unreferenced)).id);

    await assert.rejects(
      enqueueJob(pool, { kind: "research.interpret", agentId: bob.id, refId: id, payload: { runId: id } }),
      (error) => error instanceof JobConflictError && !error.message.includes(alice.id),
    );
    assert.equal((await pool.query("select count(*)::int as n from jobs where agent_id = $1", [bob.id])).rows[0].n, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// leaseJobs

test("leaseJobs leases due jobs oldest first with a lease and an attempt, and never leases one twice", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const jobs: Job[] = [];
    for (let index = 0; index < 4; index++) jobs.push(await decide(pool, agent));
    const first = await leaseJobs(pool, { owner: "worker-1", limit: 3, leaseMs: 60_000 });
    assert.deepEqual(first.map((job) => job.id), jobs.slice(0, 3).map((job) => job.id));
    for (const job of first) {
      assert.equal(job.status, "leased");
      assert.equal(job.leaseOwner, "worker-1");
      assert.equal(job.attempts, 1);
      assert.ok(job.leaseUntil!.getTime() > Date.now() + 30_000 && job.leaseUntil!.getTime() <= Date.now() + 60_000 + 5_000);
    }
    const rest = await leaseJobs(pool, { owner: "worker-2", limit: 10, leaseMs: 60_000 });
    assert.deepEqual(rest.map((job) => job.id), [jobs[3]!.id]);
    assert.deepEqual(await leaseJobs(pool, { owner: "worker-3", limit: 10, leaseMs: 60_000 }), []);
  });
});

test("leaseJobs skips jobs that are not due yet, are finished, or are of other kinds", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const future = await decide(pool, agent, { runAfter: new Date(Date.now() + 3_600_000) });
    const interpretRef = randomUUID();
    const interpret = await enqueueJob(pool, { kind: "research.interpret", agentId: agent.id, refId: interpretRef, payload: { runId: interpretRef } });
    const ready = await decide(pool, agent);
    const done = await decide(pool, agent);
    await pool.query("update jobs set status = 'done' where id = $1", [done.id]);

    assert.deepEqual((await leaseJobs(pool, { owner: "w", kinds: ["research.interpret"], limit: 10, leaseMs: 1000 })).map((job) => job.id), [interpret.id]);
    assert.deepEqual(await leaseJobs(pool, { owner: "w", kinds: [], limit: 10, leaseMs: 1000 }), [], "an empty kind list leases nothing");
    assert.deepEqual((await leaseJobs(pool, { owner: "w", limit: 10, leaseMs: 1000 })).map((job) => job.id), [ready.id]);

    await makeDue(pool, future.id);
    assert.deepEqual((await leaseJobs(pool, { owner: "w", limit: 10, leaseMs: 1000 })).map((job) => job.id), [future.id], "due once run_after passes");
  });
});

test("leaseJobs validates its arguments", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const lease = (input: Record<string, unknown>) => leaseJobs(pool, { owner: "w", limit: 1, leaseMs: 1000, ...input } as never);
    await assert.rejects(lease({ owner: " " }), /needs an owner/);
    await assert.rejects(lease({ limit: 0 }), /limit must be a positive integer/);
    await assert.rejects(lease({ limit: 1.5 }), /limit must be a positive integer/);
    await assert.rejects(lease({ limit: 101 }), /limit must be at most 100/);
    await assert.rejects(lease({ leaseMs: 0 }), /leaseMs must be a positive integer/);
    await assert.rejects(lease({ leaseMs: 3_600_001 }), /leaseMs must be at most/);
    await assert.rejects(lease({ kinds: ["mail.nope"] }), /Unknown job kind "mail\.nope"/);
  });
});

test("two concurrent leasers over fifty jobs never lease a job twice and drain the queue", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const ids = new Set<string>();
    for (let index = 0; index < 50; index++) ids.add((await decide(pool, agent)).id);
    await Promise.all([pool.query("select 1"), pool.query("select 1")]); // Open both connections so the workers truly overlap.

    const drain = async (owner: string): Promise<string[]> => {
      const mine: string[] = [];
      for (;;) {
        const batch = await leaseJobs(pool, { owner, limit: 7, leaseMs: 60_000 });
        if (batch.length === 0) return mine;
        mine.push(...batch.map((job) => job.id));
      }
    };
    const [a, b] = await Promise.all([drain("worker-a"), drain("worker-b")]);

    assert.equal(a.length + b.length, 50, "every job was leased exactly once");
    assert.equal(new Set([...a, ...b]).size, 50, "no job went to both workers");
    assert.deepEqual(new Set([...a, ...b]), ids);
    const { rows } = await pool.query("select count(*)::int as n from jobs where status = 'leased' and attempts = 1");
    assert.equal(rows[0].n, 50);
  });
});

test("six concurrent leasers with large batches still lease each job once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    for (let index = 0; index < 30; index++) await decide(pool, agent);
    const batches = await Promise.all(Array.from({ length: 6 }, (_, index) => leaseJobs(pool, { owner: `w${index}`, limit: 30, leaseMs: 60_000 })));
    const leased = batches.flat().map((job) => job.id);
    assert.equal(leased.length, 30);
    assert.equal(new Set(leased).size, 30);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Lease expiry

test("an expired lease is recovered by another worker and the old owner loses the job", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await decide(pool, agent);
    const stale = await leaseOne(pool, "dead-worker");
    assert.deepEqual(await leaseJobs(pool, { owner: "other", limit: 1, leaseMs: 60_000 }), [], "a live lease is respected");

    await expireLease(pool, job.id);
    const [recovered] = await leaseJobs(pool, { owner: "rescuer", limit: 1, leaseMs: 60_000 });
    assert.equal(recovered!.id, job.id);
    assert.equal(recovered!.leaseOwner, "rescuer");
    assert.equal(recovered!.attempts, 2);
    assert.equal(recovered!.lastError, "Lease expired; leased again.");

    assert.equal(await heartbeat(pool, stale, 60_000), false);
    assert.equal(await completeJob(pool, stale), false);
    assert.equal(await failJob(pool, stale, { error: "late", retryable: true, backoffMs: 0 }), null);
    assert.equal((await row(pool, job.id)).lease_owner, "rescuer");
    assert.equal(await completeJob(pool, recovered!), true);
  });
});

test("a handler from an earlier attempt cannot act once the same worker has leased the job again", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await decide(pool, agent);
    const first = await leaseOne(pool, "w");
    await expireLease(pool, job.id);
    const second = await leaseOne(pool, "w");
    assert.equal(second.id, first.id);
    assert.deepEqual([first.attempts, second.attempts], [1, 2], "the same owner holds both leases");

    assert.equal(await heartbeat(pool, first, 120_000), false, "the stale handler learns the lease is gone");
    assert.equal(await failJob(pool, first, { error: "stale", retryable: true, backoffMs: 0 }), null);
    assert.equal(await completeJob(pool, first), false);
    const held = await row(pool, job.id);
    assert.equal(held.status, "leased");
    assert.equal(held.attempts, 2);
    assert.equal(held.last_error, "Lease expired; leased again.", "the stale handler's calls changed nothing");

    assert.equal(await heartbeat(pool, second, 120_000), true);
    assert.equal(await completeJob(pool, second), true);
    assert.equal(await completeJob(pool, first), false, "and it still cannot settle the job afterwards");
  });
});

test("a job whose lease expired on its final attempt is failed, not leased again", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await decide(pool, agent, { maxAttempts: 1 });
    const other = await decide(pool, agent);
    await leaseJobs(pool, { owner: "dead-worker", limit: 1, leaseMs: 60_000 });
    await expireLease(pool, job.id);

    const leased = await leaseJobs(pool, { owner: "w", limit: 10, leaseMs: 60_000 });
    assert.deepEqual(leased.map((entry) => entry.id), [other.id]);
    const failed = await row(pool, job.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.lease_owner, null);
    assert.equal(failed.lease_until, null);
    assert.equal(failed.last_error, "Lease expired on the final attempt.");
  });
});

test("failing exhausted expired leases respects the kinds filter", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await decide(pool, agent, { maxAttempts: 1 });
    await leaseJobs(pool, { owner: "dead-worker", limit: 1, leaseMs: 60_000 });
    await expireLease(pool, job.id);
    await leaseJobs(pool, { owner: "w", kinds: ["research.interpret"], limit: 10, leaseMs: 60_000 });
    assert.equal((await row(pool, job.id)).status, "leased", "another kind's job is left for its own workers");
    await leaseJobs(pool, { owner: "w", kinds: ["mail.decide"], limit: 10, leaseMs: 60_000 });
    assert.equal((await row(pool, job.id)).status, "failed");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// heartbeat, completeJob, failJob

test("heartbeat extends the lease for its owner only while the job is leased", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await decide(pool, agent);
    assert.equal(await heartbeat(pool, job, 60_000), false, "a queued job has no lease to extend");
    const leased = await leaseOne(pool, "w", 1_000);
    const short = (await row(pool, job.id)).lease_until!.getTime();
    assert.equal(await heartbeat(pool, leased, 120_000), true);
    assert.ok((await row(pool, job.id)).lease_until!.getTime() > short + 60_000);
    assert.equal(await heartbeat(pool, { ...leased, leaseOwner: "intruder" }, 120_000), false);
    assert.equal(await heartbeat(pool, { ...leased, attempts: leased.attempts + 1 }, 120_000), false, "a lease from another attempt");
    await assert.rejects(heartbeat(pool, leased, 0), /leaseMs must be a positive integer/);
    await completeJob(pool, leased);
    assert.equal(await heartbeat(pool, leased, 60_000), false);
  });
});

test("completeJob settles a leased job once and only for the lease holder", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await decide(pool, agent);
    assert.equal(await completeJob(pool, job), false, "not leased yet");
    const leased = await leaseOne(pool);
    assert.equal(await completeJob(pool, { ...leased, leaseOwner: "intruder" }), false);
    assert.equal(await completeJob(pool, { ...leased, attempts: leased.attempts + 1 }), false, "a lease from another attempt");
    assert.equal(await completeJob(pool, leased), true);
    assert.equal(await completeJob(pool, leased), false, "already done");
    const done = await row(pool, job.id);
    assert.equal(done.status, "done");
    assert.equal(done.lease_owner, null);
    assert.equal(done.lease_until, null);
    assert.deepEqual(await leaseJobs(pool, { owner: "w", limit: 1, leaseMs: 60_000 }), []);
  });
});

test("failJob requeues a retryable failure after the backoff while attempts remain", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await decide(pool, agent, { maxAttempts: 3 });
    const leased = await leaseOne(pool);
    const before = Date.now();
    assert.equal(await failJob(pool, leased, { error: "provider timeout", retryable: true, backoffMs: 30_000 }), "queued");
    const queued = await row(pool, job.id);
    assert.equal(queued.status, "queued");
    assert.equal(queued.attempts, 1);
    assert.equal(queued.last_error, "provider timeout");
    assert.equal(queued.lease_owner, null);
    assert.ok(queued.run_after.getTime() >= before + 25_000 && queued.run_after.getTime() <= Date.now() + 35_000);
    assert.deepEqual(await leaseJobs(pool, { owner: "w", limit: 1, leaseMs: 60_000 }), [], "not due during the backoff");

    await makeDue(pool, job.id);
    const [again] = await leaseJobs(pool, { owner: "w", limit: 1, leaseMs: 60_000 });
    assert.equal(again!.attempts, 2);
  });
});

test("failJob fails a job for good when it is not retryable or attempts are used up", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const permanent = await decide(pool, agent);
    assert.equal(await failJob(pool, await leaseOne(pool), { error: "bad input", retryable: false, backoffMs: 1000 }), "failed");
    assert.equal((await row(pool, permanent.id)).status, "failed");

    const limited = await decide(pool, agent, { maxAttempts: 2 });
    assert.equal(await failJob(pool, await leaseOne(pool), { error: "try 1", retryable: true, backoffMs: 0 }), "queued");
    assert.equal(await failJob(pool, await leaseOne(pool), { error: "try 2", retryable: true, backoffMs: 0 }), "failed");
    const final = await row(pool, limited.id);
    assert.equal(final.status, "failed");
    assert.equal(final.attempts, 2);
    assert.equal(final.last_error, "try 2");
    assert.deepEqual(await leaseJobs(pool, { owner: "w", limit: 5, leaseMs: 60_000 }), []);
  });
});

test("failJob returns null when the lease is lost, truncates errors, and validates the backoff", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await decide(pool, agent);
    assert.equal(await failJob(pool, job, { error: "x", retryable: true, backoffMs: 0 }), null, "not leased");
    const leased = await leaseOne(pool);
    assert.equal(await failJob(pool, { ...leased, leaseOwner: "intruder" }, { error: "x", retryable: true, backoffMs: 0 }), null);
    assert.equal(await failJob(pool, { ...leased, attempts: leased.attempts + 1 }, { error: "x", retryable: true, backoffMs: 0 }), null, "a lease from another attempt");
    await assert.rejects(failJob(pool, leased, { error: "x", retryable: true, backoffMs: -1 }), /backoffMs must be a non-negative integer/);
    await assert.rejects(failJob(pool, leased, { error: "x", retryable: true, backoffMs: 1.5 }), /backoffMs must be a non-negative integer/);
    assert.equal(await failJob(pool, leased, { error: "e".repeat(5000), retryable: false, backoffMs: 0 }), "failed");
    assert.equal((await row(pool, job.id)).last_error!.length, 2000);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// cancelJobs

test("cancelJobs cancels queued and leased jobs that match every filter", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const queued = await decide(pool, agent);
    const leasedJob = await decide(pool, agent);
    const done = await decide(pool, agent);
    const refId = randomUUID();
    const other = await enqueueJob(pool, { kind: "research.interpret", agentId: agent.id, refId, payload: { runId: refId } });
    await pool.query("update jobs set status = 'done' where id = $1", [done.id]);
    await pool.query("update jobs set status = 'leased', lease_owner = 'w', lease_until = now() + interval '1 minute' where id = $1", [leasedJob.id]);

    const cancelled = await cancelJobs(pool, { kind: "mail.decide", agentId: agent.id });
    assert.deepEqual(cancelled.map((job) => job.id).sort(), [queued.id, leasedJob.id].sort());
    for (const job of cancelled) {
      assert.equal(job.status, "cancelled");
      assert.equal(job.leaseOwner, null);
      assert.equal(job.leaseUntil, null);
    }
    assert.equal((await row(pool, done.id)).status, "done", "finished jobs stay finished");
    assert.equal((await row(pool, other.id)).status, "queued", "other kinds are untouched");
    const held = { id: leasedJob.id, leaseOwner: "w", attempts: 0 };
    assert.equal(await completeJob(pool, held), false, "the worker holding a cancelled job has lost its lease");
    assert.equal(await heartbeat(pool, held, 1000), false);
    assert.deepEqual(await cancelJobs(pool, { kind: "mail.decide", agentId: agent.id }), [], "nothing is left to cancel");
  });
});

test("cancelJobs filters by reference and by job ids, and is scoped to an agent when asked", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const target = await decide(pool, alice);
    const sibling = await decide(pool, alice);
    const bobsJob = await decide(pool, bob);

    assert.deepEqual((await cancelJobs(pool, { kind: "mail.decide", refId: target.refId! })).map((job) => job.id), [target.id]);
    assert.deepEqual(await cancelJobs(pool, { agentId: alice.id, jobIds: [bobsJob.id] }), [], "an id of another agent's job is ignored");
    assert.deepEqual(await cancelJobs(pool, { jobIds: [] }), [], "an empty id list cancels nothing");
    assert.deepEqual((await cancelJobs(pool, { jobIds: [sibling.id, bobsJob.id] })).map((job) => job.id).sort(), [sibling.id, bobsJob.id].sort());
  });
});

test("cancelJobs refuses to run without a filter and rejects unknown kinds", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await decide(pool, agent);
    await assert.rejects(cancelJobs(pool, {}), /needs at least one filter/);
    await assert.rejects(cancelJobs(pool, { kind: "nope" as JobKind }), /Unknown job kind "nope"/);
    assert.equal((await row(pool, job.id)).status, "queued");
  });
});
