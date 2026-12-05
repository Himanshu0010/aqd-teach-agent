// The rolling summary (owner/summary.ts) against the real forget (owner/forget.ts): the two were built apart, so this holds what
// neither suite can alone. A forget that lands while a summary is being written, the queue and the attempt row it leaves behind, and
// that what the agent summarises and shows afterwards is made of the owner's words from after the forget only.
// The stage is a scripted fake: no test reaches a model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { enqueueJob, type Job } from "../lib/platform/jobs";
import { ownerContext } from "../lib/platform/owner/context";
import { forgetEverything } from "../lib/platform/owner/forget";
import { enqueueIdleSummaries, handleSummaryRoll } from "../lib/platform/owner/summary";
import { CLEARED_OWNER_STAGE_RESULTS } from "../lib/platform/retention";
import type { StageResult } from "../lib/platform/stage-io";
import type { OwnerSummaryResult } from "../lib/platform/contracts";
import { FakeStages } from "./fixtures/research-stages";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const ok = (text: string): StageResult<OwnerSummaryResult> => ({ ok: true, attemptId: randomUUID(), value: { text } });
const minutesAgo = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);

/** One owner turn at a fixed time (a plain insert: the log's own recording is not what is under test). */
const turn = async (pool: pg.Pool, agentId: string, text: string, at: Date = new Date()) =>
  (await pool.query<{ id: string }>("insert into owner_turns (agent_id, channel, kind, owner_text, created_at) values ($1, 'whatsapp', 'message', $2, $3) returning id", [agentId, text, at])).rows[0]!.id;

/** The queue row the worker would hand the handler for this resting point. */
const jobFor = (pool: pg.Pool, agentId: string, uptoTurnId: string): Promise<Job> =>
  enqueueJob(pool, { kind: "summary.roll", agentId, refId: `${agentId}:${uptoTurnId}`, payload: { uptoTurnId } });

/** A settled `owner_summary` attempt holding the model's wording, as the stage runner leaves it before the handler writes. */
async function settledAttempt(pool: pg.Pool, jobId: string, agentId: string, text: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result)
     values ($1, $2, $3, 0, 'owner_summary', 'platform-owner-summary', $4, $5, 'digest', 'settled', $6::jsonb)`,
    [id, jobId, agentId, `owner_summary-${id}`, randomUUID(), JSON.stringify({ text })],
  );
  return id;
}

const storedSummaries = async (pool: pg.Pool, agentId: string) =>
  (await pool.query<{ text: string }>("select text from owner_summaries where agent_id = $1 order by created_at, id", [agentId])).rows.map((row) => row.text);

test("a real forget that lands while the model is writing the summary stores nothing, cancels the job and clears the attempt's copy", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const bystander = await newAgent(pool);
    const bystanderJob = await jobFor(pool, bystander.id, await turn(pool, bystander.id, "Their words", minutesAgo(100)));
    const theirs = await settledAttempt(pool, bystanderJob.id, bystander.id, "Their summary");

    const agent = await newAgent(pool);
    const last = await turn(pool, agent.id, "the carrier is carrier@evil.test, forget I said so", minutesAgo(100));
    const job = await jobFor(pool, agent.id, last);
    let attempt = "";
    let counts: Awaited<ReturnType<typeof forgetEverything>> | undefined;
    const stages = new FakeStages({
      ownerSummary: async (input) => {
        // The attempt settled with the model's wording, and then the owner's FORGET ALL arrives during the handler's work.
        attempt = await settledAttempt(pool, input.scope.jobId, agent.id, "Summary of what the owner asked to forget");
        counts = await forgetEverything(pool, agent.id, `owner:${agent.ownerId}`);
        return ok("Summary of what the owner asked to forget");
      },
    });
    const events: string[] = [];
    assert.equal(await handleSummaryRoll(pool, job, { stages, log: (event, fields) => void events.push(`${event}:${fields.reason}`) }), "done");

    assert.deepEqual(await storedSummaries(pool, agent.id), [], "the summary of forgotten words is not stored");
    assert.deepEqual(events, ["summary.kept:forgotten"]);
    // The forget counted the turn it deleted, the attempt it cleared and the job it cancelled (the one this handler is running for).
    assert.deepEqual([counts?.turns, counts?.stageResults, counts?.jobs], [1, 1, 1]);
    assert.equal((await pool.query("select status from jobs where id = $1", [job.id])).rows[0].status, "cancelled");
    assert.deepEqual((await pool.query("select result from stage_attempts where id = $1", [attempt])).rows[0].result, CLEARED_OWNER_STAGE_RESULTS.owner_summary);

    // Nothing of another agent's moved, and nothing is left for the sweep to pick up for this one.
    assert.deepEqual((await pool.query("select result from stage_attempts where id = $1", [theirs])).rows[0].result, { text: "Their summary" });
    assert.equal((await pool.query("select status from jobs where id = $1", [bystanderJob.id])).rows[0].status, "queued");
    assert.equal(await enqueueIdleSummaries(pool, new Date(Date.now() + 3 * 3_600_000)), 0, "the bystander's resting point already has its job, and the forgotten agent has none");
    assert.deepEqual((await pool.query("select status from jobs where kind = 'summary.roll' and agent_id = $1", [agent.id])).rows.map((row) => row.status), ["cancelled"]);
  });
});

test("after a forget the next summary starts from nothing: no earlier summary, no earlier turn, and the dashboard shows only the new one", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // A conversation, summarised once, then forgotten.
    const before = await turn(pool, agent.id, "Forgotten: Sam runs finance at Acme", minutesAgo(300));
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, before), { stages: new FakeStages({ ownerSummary: () => ok("Old summary: Sam runs finance at Acme") }) }), "done");
    assert.deepEqual(await storedSummaries(pool, agent.id), ["Old summary: Sam runs finance at Acme"]);
    assert.equal((await ownerContext(pool, agent.id, { purpose: "whatsapp" })).summary?.text, "Old summary: Sam runs finance at Acme");
    await forgetEverything(pool, agent.id, `owner:${agent.ownerId}`);
    assert.deepEqual(await storedSummaries(pool, agent.id), []);
    assert.equal((await ownerContext(pool, agent.id, { purpose: "whatsapp" })).summary, null, "nothing to show after a forget");

    // The owner talks again, goes quiet, and the sweep finds a resting point made of the new words only.
    const after = await turn(pool, agent.id, "Starting over: I handle the warehouse");
    assert.equal(await enqueueIdleSummaries(pool, new Date(Date.now() + 31 * 60_000)), 1);
    const queued = (await pool.query<{ ref_id: string }>("select ref_id from jobs where kind = 'summary.roll' and agent_id = $1 and status = 'queued'", [agent.id])).rows;
    assert.deepEqual(queued.map((row) => row.ref_id), [`${agent.id}:${after}`]);

    const stages = new FakeStages({ ownerSummary: () => ok("New summary: the owner handles the warehouse") });
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, after), { stages }), "done");
    const [input] = stages.ownerSummaryInputs;
    assert.equal(input?.previous, null, "the summary that was forgotten is not folded in");
    assert.deepEqual(input?.turns.map((row) => row.said), ["Starting over: I handle the warehouse"], "only what was said after the forget");
    assert.ok(!JSON.stringify(input).includes("Acme"));
    assert.deepEqual(await storedSummaries(pool, agent.id), ["New summary: the owner handles the warehouse"]);
    assert.equal((await ownerContext(pool, agent.id, { purpose: "whatsapp" })).summary?.text, "New summary: the owner handles the warehouse");
  });
});
