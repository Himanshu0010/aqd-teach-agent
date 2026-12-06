// Retention for the personal layer (lib/platform/retention.ts, purgeExpiredOwnerData): old conversation turns after
// AQD_OWNER_TURN_RETENTION_DAYS (180 by default), notices after 90 days, spent email codes at their expiry. What was learned
// from a deleted turn stays, with its pointer cleared. The worker runs it in its hourly sweep.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import * as v from "valibot";
import { ConfigError } from "../lib/platform/config";
import { MemoryReviewResult, OwnerSummaryResult } from "../lib/platform/contracts";
import { enqueueJob } from "../lib/platform/jobs";
import { clearOwnerStageResults, OWNER_NOTICE_RETENTION_DAYS, purgeExpiredOwnerData } from "../lib/platform/retention";
import { sha256Hex } from "../lib/platform/digest";
import { recordingLogger, testWorker } from "./fixtures/platform-inbox/worker-harness";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const NOW = new Date("2026-11-10T10:00:00.000Z");
const daysAgo = (days: number, extraMinutes = 0) => new Date(NOW.getTime() - days * 86_400_000 - extraMinutes * 60_000);

async function withRetentionEnv<T>(days: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.AQD_OWNER_TURN_RETENTION_DAYS;
  if (days === undefined) delete process.env.AQD_OWNER_TURN_RETENTION_DAYS;
  else process.env.AQD_OWNER_TURN_RETENTION_DAYS = days;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.AQD_OWNER_TURN_RETENTION_DAYS;
    else process.env.AQD_OWNER_TURN_RETENTION_DAYS = previous;
  }
}

const turn = async (pool: pg.Pool, agentId: string, at: Date, text = "hello") =>
  (await pool.query<{ id: string }>("insert into owner_turns (agent_id, channel, kind, owner_text, created_at) values ($1, 'dashboard', 'message', $2, $3) returning id", [agentId, text, at])).rows[0]!.id;
const notice = (pool: pg.Pool, agentId: string, at: Date) =>
  pool.query("insert into owner_notices (agent_id, kind, channel, dedupe_key, body, created_at) values ($1, 'daily_digest', 'none', $2, 'x', $3)", [agentId, randomUUID(), at]);
const count = async (pool: pg.Pool, table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number;

test("turns older than the retention window are deleted and newer ones stay, 180 days by default", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withRetentionEnv(undefined, async () => {
      const agent = await newAgent(pool);
      const other = await newAgent(pool);
      const old = await turn(pool, agent.id, daysAgo(181), "old");
      const edge = await turn(pool, agent.id, daysAgo(180), "exactly at the edge");
      const fresh = await turn(pool, agent.id, daysAgo(179, 1), "fresh");
      const recent = await turn(pool, agent.id, daysAgo(1), "recent");
      const theirOld = await turn(pool, other.id, daysAgo(400), "their old turn");
      const counts = await purgeExpiredOwnerData(pool, NOW);
      assert.deepEqual(counts, { ownerTurns: 3, ownerNotices: 0, emailChallenges: 0, ownerStageResults: 0, pendingMemory: 0 }, "it runs for every agent at once");
      const left = (await pool.query<{ id: string }>("select id from owner_turns order by created_at")).rows.map((row) => row.id);
      assert.deepEqual(left, [fresh, recent]);
      assert.ok(![old, edge, theirOld].some((id) => left.includes(id)));
      assert.deepEqual(await purgeExpiredOwnerData(pool, NOW), { ownerTurns: 0, ownerNotices: 0, emailChallenges: 0, ownerStageResults: 0, pendingMemory: 0 }, "running it again changes nothing");
    });
  });
});

test("the retention window follows AQD_OWNER_TURN_RETENTION_DAYS", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await turn(pool, agent.id, daysAgo(40));
    await turn(pool, agent.id, daysAgo(20));
    await withRetentionEnv("30", async () => assert.equal((await purgeExpiredOwnerData(pool, NOW)).ownerTurns, 1));
    assert.equal(await count(pool, "owner_turns"), 1);
    await withRetentionEnv("1", async () => assert.equal((await purgeExpiredOwnerData(pool, NOW)).ownerTurns, 1));
    assert.equal(await count(pool, "owner_turns"), 0);
    await withRetentionEnv("0", async () => assert.rejects(purgeExpiredOwnerData(pool, NOW), /AQD_OWNER_TURN_RETENTION_DAYS must be a whole number of days/));
  });
});

test("a bad AQD_OWNER_TURN_RETENTION_DAYS stops only the purge of turns: the notices, spent codes and stage results that hold the owner's words are still purged, and the error names the variable", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const proposal = { preferences: [{ action: "add", content: "Keep manuals short." }], notes: [], profile: [{ key: "role", value: "CFO" }] };
    const stale = await ownerStageAttempt(pool, agent.id, "memory_review", 8, "done", proposal);
    await notice(pool, agent.id, daysAgo(100));
    await notice(pool, agent.id, daysAgo(1));
    await pool.query("insert into email_challenges (agent_id, address, code_hash, expires_at) values ($1, 'owner@acme.test', $2, $3)", [agent.id, "a".repeat(64), daysAgo(1)]);
    await turn(pool, agent.id, daysAgo(400));
    for (const bad of ["0", "6 months", "1e3", "-5", "3651"]) {
      await withRetentionEnv(bad, async () =>
        assert.rejects(purgeExpiredOwnerData(pool, NOW), (error: unknown) => error instanceof ConfigError && /^AQD_OWNER_TURN_RETENTION_DAYS must be a whole number of days from 1 to 3650\.$/.test(error.message) && !error.message.includes(bad === "0" ? "zzz" : bad)),
      );
    }
    assert.equal(await count(pool, "owner_notices"), 1, "the notice past its 90 days went");
    assert.equal(await count(pool, "email_challenges"), 0, "the spent code went");
    assert.deepEqual(await resultOf(pool, stale), { preferences: [], notes: [], profile: [] }, "the model's reworded copy of the owner's words was cleared");
    assert.equal(await count(pool, "owner_turns"), 1, "what the window decides is not guessed: no turn was deleted");
    // With the setting fixed the turn goes on the next sweep.
    await withRetentionEnv("180", async () => assert.equal((await purgeExpiredOwnerData(pool, NOW)).ownerTurns, 1));
  });
});

test("notices are kept 90 days and spent email codes go at their expiry", { skip }, async () => {
  assert.equal(OWNER_NOTICE_RETENTION_DAYS, 90);
  await withTestSchema(async (pool) => {
    await withRetentionEnv(undefined, async () => {
      const agent = await newAgent(pool);
      const other = await newAgent(pool);
      await notice(pool, agent.id, daysAgo(91));
      await notice(pool, agent.id, daysAgo(89));
      await notice(pool, other.id, daysAgo(200));
      await pool.query("insert into email_challenges (agent_id, address, code_hash, expires_at) values ($1, 'a@acme.test', $2, $3), ($4, 'b@acme.test', $5, $6)", [
        agent.id, sha256Hex("1"), new Date(NOW.getTime() - 1000), other.id, sha256Hex("2"), new Date(NOW.getTime() + 60_000),
      ]);
      assert.deepEqual(await purgeExpiredOwnerData(pool, NOW), { ownerTurns: 0, ownerNotices: 2, emailChallenges: 1, ownerStageResults: 0, pendingMemory: 0 });
      assert.equal(await count(pool, "owner_notices"), 1);
      assert.deepEqual((await pool.query("select address from email_challenges")).rows, [{ address: "b@acme.test" }], "a code that can still be used is kept");
    });
  });
});

test("what was learned from a deleted turn stays, and only its pointer to the turn is cleared", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withRetentionEnv(undefined, async () => {
      const agent = await newAgent(pool);
      const old = await turn(pool, agent.id, daysAgo(300), "I like short manuals");
      await pool.query("insert into agent_memories (agent_id, target, text, source, source_turn_id) values ($1, 'preferences', 'Keep manuals short.', 'review', $2)", [agent.id, old]);
      await pool.query("insert into owner_profile_fields (agent_id, key, value, source, source_turn_id) values ($1, 'role', 'CFO', 'review', $2)", [agent.id, old]);
      await pool.query("insert into agent_schedules (agent_id, kind, created_by, next_run_at, source_turn_id) values ($1, 'reminder', 'owner', now(), $2)", [agent.id, old]);
      await pool.query("insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model) values ($1, $2, now(), 'The gist.', 'm')", [agent.id, old]);
      assert.equal((await purgeExpiredOwnerData(pool, NOW)).ownerTurns, 1);
      assert.deepEqual((await pool.query("select text, source_turn_id from agent_memories")).rows, [{ text: "Keep manuals short.", source_turn_id: null }]);
      assert.deepEqual((await pool.query("select value, source_turn_id from owner_profile_fields")).rows, [{ value: "CFO", source_turn_id: null }]);
      assert.equal((await pool.query("select source_turn_id from agent_schedules")).rows[0].source_turn_id, null);
      assert.equal(await count(pool, "owner_summaries"), 1, "the summary keeps the gist");
    });
  });
});

/** A settled stage attempt of one of the two owner-level stages, with its job in a given state. */
async function ownerStageAttempt(pool: pg.Pool, agentId: string, stage: "memory_review" | "owner_summary", ageDays: number, jobStatus: "done" | "queued" | "failed", result: unknown) {
  const job = await enqueueJob(pool, { kind: stage === "memory_review" ? "memory.review" : "summary.roll", agentId, refId: randomUUID(), payload: stage === "memory_review" ? { turnId: randomUUID() } : { uptoTurnId: randomUUID() } });
  if (jobStatus !== "queued") await pool.query("update jobs set status = $2 where id = $1", [job.id, jobStatus]);
  const id = randomUUID();
  await pool.query(
    `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result, updated_at)
     values ($1, $2, $3, 0, $4, $5, $6, $7, $8, 'settled', $9::jsonb, $10)`,
    [id, job.id, agentId, stage, `platform-${stage}`, `${stage}-${id}`, `key-${id}`, "0".repeat(64), JSON.stringify(result), daysAgo(ageDays)],
  );
  return id;
}
const resultOf = async (pool: pg.Pool, id: string) => (await pool.query("select result from stage_attempts where id = $1", [id])).rows[0].result as Record<string, unknown>;

test("what a memory review or a summary wrote from the owner's words is cleared from its stage attempt after a week, once its job is over", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withRetentionEnv(undefined, async () => {
      const agent = await newAgent(pool);
      const gist = { text: "Sam runs finance and wants short manuals; the card ending 1111 is theirs." };
      const proposal = { preferences: [{ action: "add", content: "Keep manuals short." }], notes: [], profile: [{ key: "role", value: "CFO" }] };
      const oldSummary = await ownerStageAttempt(pool, agent.id, "owner_summary", 8, "done", gist);
      const oldReview = await ownerStageAttempt(pool, agent.id, "memory_review", 8, "failed", proposal);
      const recent = await ownerStageAttempt(pool, agent.id, "owner_summary", 6, "done", gist);
      const unfinished = await ownerStageAttempt(pool, agent.id, "owner_summary", 30, "queued", gist);
      const counts = await purgeExpiredOwnerData(pool, NOW);
      assert.equal(counts.ownerStageResults, 2);
      assert.deepEqual(await resultOf(pool, oldSummary), { text: "(cleared)" });
      assert.deepEqual(await resultOf(pool, oldReview), { preferences: [], notes: [], profile: [] });
      assert.deepEqual(await resultOf(pool, recent), gist, "inside the week it is kept");
      assert.deepEqual(await resultOf(pool, unfinished), gist, "a job that is not over may still read it back");
      // What it leaves is valid for the stage's own schema, so a late read of the attempt can never fail on it.
      assert.ok(v.safeParse(OwnerSummaryResult, await resultOf(pool, oldSummary)).success);
      assert.ok(v.safeParse(MemoryReviewResult, await resultOf(pool, oldReview)).success);
      assert.equal((await purgeExpiredOwnerData(pool, NOW)).ownerStageResults, 0, "running it again changes nothing");
    });
  });
});

test("a forget clears every result of the agent's owner-level stages at once, whatever the job is doing, and no other agent's", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const other = await newAgent(pool);
    const gist = { text: "Sam runs finance." };
    const mine = [await ownerStageAttempt(pool, agent.id, "owner_summary", 0, "queued", gist), await ownerStageAttempt(pool, agent.id, "owner_summary", 3, "done", gist)];
    const theirs = await ownerStageAttempt(pool, other.id, "owner_summary", 3, "done", gist);
    assert.equal(await clearOwnerStageResults(pool, { agentId: agent.id }), 2);
    for (const id of mine) assert.deepEqual(await resultOf(pool, id), { text: "(cleared)" });
    assert.deepEqual(await resultOf(pool, theirs), gist, "another agent's attempt is never touched");
    assert.equal(await clearOwnerStageResults(pool, { agentId: agent.id }), 0);
  });
});

test("a classifier attempt is not an owner-level stage and is left to its own retention", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const job = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: randomUUID(), payload: { eventId: randomUUID() } });
    const id = randomUUID();
    await pool.query(
      `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result, updated_at)
       values ($1, $2, $3, 0, 'classify', 'platform-classify-mail', $4, $5, $6, 'settled', '{"reason": "kept"}'::jsonb, $7)`,
      [id, job.id, agent.id, `classify-${id}`, `key-${id}`, "0".repeat(64), daysAgo(40)],
    );
    await pool.query("update jobs set status = 'done' where id = $1", [job.id]);
    assert.equal((await purgeExpiredOwnerData(pool, NOW)).ownerStageResults, 0);
    assert.deepEqual(await resultOf(pool, id), { reason: "kept" });
    assert.equal(await clearOwnerStageResults(pool, { agentId: agent.id }), 0);
  });
});

test("it refuses a date that is not one", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(purgeExpiredOwnerData(pool, new Date("nope")), TypeError);
    await assert.rejects(purgeExpiredOwnerData(pool, "2026-01-01" as never), TypeError);
  });
});

test("the worker runs it in its retention sweep, logs the counts, and a failure of its own does not stop the sweep or the jobs", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withRetentionEnv(undefined, async () => {
      const log = recordingLogger();
      let clock = new Date(NOW);
      const worker = testWorker(pool, { logger: log.logger, now: () => clock, handlers: { "mail.decide": async () => "done" } });
      const agent = await newAgent(pool);
      const old = await turn(pool, agent.id, daysAgo(200));
      await turn(pool, agent.id, daysAgo(1));
      await worker.tickOnce();
      assert.equal(await count(pool, "owner_turns"), 1);
      assert.deepEqual(log.named("retention.owner_purged")[0]!.fields, { ownerTurns: 1, ownerNotices: 0, emailChallenges: 0, ownerStageResults: 0, pendingMemory: 0 });
      assert.ok(!(await pool.query("select 1 from owner_turns where id = $1", [old])).rowCount);

      // Nothing to purge logs nothing; and a bad setting is logged by name and class, and the evidence purge still ran.
      clock = new Date(clock.getTime() + 61 * 60_000);
      await worker.tickOnce();
      assert.equal(log.named("retention.owner_purged").length, 1);
      clock = new Date(clock.getTime() + 61 * 60_000);
      await withRetentionEnv("not a number", async () => {
        await worker.tickOnce();
        const failed = log.named("sweep.owner_retention_failed");
        assert.equal(failed.length, 1);
        // The variable is named (a setting carries nothing of the owner's), not only the class: "Error" left the operator guessing.
        assert.equal(failed[0]!.fields.error, "AQD_OWNER_TURN_RETENTION_DAYS must be a whole number of days from 1 to 3650.");
        assert.equal(log.named("sweep.retention_failed").length, 0, "the evidence purge is not the one that failed");
      });
    });
  });
});
