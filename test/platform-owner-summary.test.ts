// The rolling summary of the owner's conversation (lib/platform/owner/summary.ts, docs/platform/PERSONAL_LAYER.md, PR C): the idle
// sweep that queues one `summary.roll` job per resting point, and the job that folds the owner's turns into a summary. The stage
// is a scripted fake: no test reaches a model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { platformModels } from "../lib/platform/config";
import type { OwnerSummaryInput, StageResult } from "../lib/platform/stage-io";
import type { OwnerSummaryResult } from "../lib/platform/contracts";
import { enqueueJob, type Job } from "../lib/platform/jobs";
import {
  cleanSummary,
  enqueueIdleSummaries,
  handleSummaryRoll,
  KEPT_SUMMARIES,
  MAX_SUMMARY_CHARS,
  MAX_SUMMARY_INPUT_CHARS,
  MAX_SUMMARY_TURNS,
  stripLoneSurrogates,
  SUMMARY_IDLE_MS,
  SUMMARY_TURN_CHARS,
} from "../lib/platform/owner/summary";
import { FakeStages } from "./fixtures/research-stages";
import { recordingLogger, testWorker } from "./fixtures/platform-inbox/worker-harness";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const NOW = new Date("2026-11-10T12:00:00.000Z");
const minutesAgo = (minutes: number): Date => new Date(NOW.getTime() - minutes * 60_000);
const ok = (text: string): StageResult<OwnerSummaryResult> => ({ ok: true, attemptId: randomUUID(), value: { text } });
const failed = (reason: "timeout" | "invalid_result" | "missing_result" | "model_error" | "superseded" | "cancelled"): StageResult<OwnerSummaryResult> => ({ ok: false, reason, detail: "x" });

type TurnOptions = { text?: string; kind?: string; channel?: string; context?: string | null; reply?: string | null };
/** One owner turn, at a fixed time (a string keeps microseconds). */
const turn = async (pool: pg.Pool, agentId: string, at: Date | string, options: TurnOptions = {}) =>
  (
    await pool.query<{ id: string }>(
      "insert into owner_turns (agent_id, channel, kind, owner_text, context_text, reply_text, created_at) values ($1, $2, $3, $4, $5, $6, $7) returning id",
      [agentId, options.channel ?? "whatsapp", options.kind ?? "message", options.text ?? "hello", options.context ?? null, options.reply ?? null, at],
    )
  ).rows[0]!.id;

/** A job as the worker would hand it over: the real queue row, for the resting point `uptoTurnId`. */
const jobFor = (pool: pg.Pool, agentId: string, uptoTurnId: string): Promise<Job> =>
  enqueueJob(pool, { kind: "summary.roll", agentId, refId: `${agentId}:${uptoTurnId}`, payload: { uptoTurnId } });

const summaries = async (pool: pg.Pool, agentId: string) =>
  (await pool.query<{ text: string; upto_turn_id: string; model: string }>("select text, upto_turn_id, model from owner_summaries where agent_id = $1 order by created_at, id", [agentId])).rows;

const rollJobs = async (pool: pg.Pool) =>
  (await pool.query<{ agent_id: string; ref_id: string; payload: { uptoTurnId: string }; max_attempts: number }>("select agent_id, ref_id, payload, max_attempts from jobs where kind = 'summary.roll' order by created_at, id")).rows;

function stagesReturning(...texts: (string | StageResult<OwnerSummaryResult>)[]): FakeStages {
  let call = 0;
  return new FakeStages({ ownerSummary: () => { const next = texts[Math.min(call++, texts.length - 1)]!; return typeof next === "string" ? ok(next) : next; } });
}

// ---------------------------------------------------------------------------------------------------------------
// The sweep

test("the sweep queues exactly one job per resting point, and none while the owner is mid-conversation", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const resting = await newAgent(pool);
    const talking = await newAgent(pool);
    const silent = await newAgent(pool);
    await turn(pool, resting.id, minutesAgo(180));
    const last = await turn(pool, resting.id, minutesAgo(45));
    await turn(pool, talking.id, minutesAgo(200));
    await turn(pool, talking.id, minutesAgo(5), { text: "still here" });

    assert.equal(await enqueueIdleSummaries(pool, NOW), 1);
    const queued = await rollJobs(pool);
    assert.deepEqual(queued.map((job) => [job.agent_id, job.ref_id, job.payload]), [[resting.id, `${resting.id}:${last}`, { uptoTurnId: last }]], "one job, at the agent's last turn, named by agent and turn");
    assert.ok(!queued.some((job) => job.agent_id === talking.id || job.agent_id === silent.id), "mid-conversation, or no turns: nothing");

    // Looking again, as every minute's sweep does, finds the job and makes no other.
    for (let sweep = 0; sweep < 3; sweep++) assert.equal(await enqueueIdleSummaries(pool, NOW), 0);
    assert.equal((await rollJobs(pool)).length, 1);

    // The owner who was talking goes quiet: now there is a resting point.
    assert.equal(await enqueueIdleSummaries(pool, new Date(NOW.getTime() + 26 * 60_000)), 1);
    assert.deepEqual((await rollJobs(pool)).map((job) => job.agent_id).sort(), [resting.id, talking.id].sort());
  });
});

test("sweeps that run at the same moment, as two workers do, still leave one job for a resting point", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const last = await turn(pool, agent.id, minutesAgo(90));
    await Promise.all([enqueueIdleSummaries(pool, NOW), enqueueIdleSummaries(pool, NOW), enqueueIdleSummaries(pool, NOW)]);
    assert.deepEqual((await rollJobs(pool)).map((job) => job.ref_id), [`${agent.id}:${last}`]);
  });
});

test("the quiet time is more than thirty minutes, to the moment", { skip }, async () => {
  await withTestSchema(async (pool) => {
    assert.equal(SUMMARY_IDLE_MS, 30 * 60_000);
    const agent = await newAgent(pool);
    await turn(pool, agent.id, new Date(NOW.getTime() - SUMMARY_IDLE_MS + 1000));
    assert.equal(await enqueueIdleSummaries(pool, NOW), 0, "29 minutes 59 seconds ago is still a conversation");
    assert.equal(await enqueueIdleSummaries(pool, new Date(NOW.getTime() + 1000)), 0, "exactly thirty minutes is not more than thirty");
    assert.equal(await enqueueIdleSummaries(pool, new Date(NOW.getTime() + 2000)), 1);
  });
});

test("a new turn after a summary is a new resting point, and a summary that reaches the last turn needs no job", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const first = await turn(pool, agent.id, minutesAgo(300));
    await pool.query("insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model) select $1::uuid, id, created_at, 'Summary', 'm' from owner_turns where id = $2", [agent.id, first]);
    assert.equal(await enqueueIdleSummaries(pool, NOW), 0, "a summary already reaches the last turn");

    const second = await turn(pool, agent.id, minutesAgo(120));
    assert.equal(await enqueueIdleSummaries(pool, NOW), 1, "turns newer than the newest summary");
    assert.deepEqual((await rollJobs(pool)).map((job) => job.ref_id), [`${agent.id}:${second}`]);

    // A resting point whose job failed for good is not queued again every minute; the owner's next turn is a new one.
    await pool.query("update jobs set status = 'failed' where kind = 'summary.roll'");
    assert.equal(await enqueueIdleSummaries(pool, NOW), 0);
    const third = await turn(pool, agent.id, minutesAgo(60));
    assert.equal(await enqueueIdleSummaries(pool, NOW), 1);
    assert.deepEqual((await rollJobs(pool)).map((job) => job.ref_id), [`${agent.id}:${second}`, `${agent.id}:${third}`]);
  });
});

test("an agent whose turns all came before its last forget is skipped, and one with turns after it is summarised from those", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const forgotten = await newAgent(pool);
    const resumed = await newAgent(pool);
    await turn(pool, forgotten.id, minutesAgo(300));
    await turn(pool, forgotten.id, minutesAgo(200));
    await turn(pool, resumed.id, minutesAgo(300));
    await pool.query("update personal_agents set forgot_at = $2 where id = $1 or id = $3", [forgotten.id, minutesAgo(100), resumed.id]);
    assert.equal(await enqueueIdleSummaries(pool, NOW), 0, "everything the owner said was before the forget");
    const after = await turn(pool, resumed.id, minutesAgo(60));
    assert.equal(await enqueueIdleSummaries(pool, NOW), 1);
    assert.deepEqual((await rollJobs(pool)).map((job) => [job.agent_id, job.payload.uptoTurnId]), [[resumed.id, after]]);
  });
});

test("one sweep queues at most its limit, the longest-resting first, and the rest follow on the next", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agents = [await newAgent(pool), await newAgent(pool), await newAgent(pool)];
    await turn(pool, agents[0]!.id, minutesAgo(100));
    await turn(pool, agents[1]!.id, minutesAgo(300));
    await turn(pool, agents[2]!.id, minutesAgo(200));
    assert.equal(await enqueueIdleSummaries(pool, NOW, { limit: 2 }), 2);
    assert.deepEqual((await rollJobs(pool)).map((job) => job.agent_id), [agents[1]!.id, agents[2]!.id]);
    assert.equal(await enqueueIdleSummaries(pool, NOW, { limit: 2 }), 1, "the one left over");
    assert.equal(await enqueueIdleSummaries(pool, NOW, { limit: 2 }), 0);
  });
});

test("a summary job is a few attempts at most", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await turn(pool, agent.id, minutesAgo(100));
    await enqueueIdleSummaries(pool, NOW);
    assert.equal((await rollJobs(pool))[0]!.max_attempts, 3);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The job: what the stage is given

test("the stage is given this agent's turns after its last forget, oldest first, and no other agent's and nothing from before the forget", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const other = await newAgent(pool);
    await turn(pool, agent.id, minutesAgo(500), { text: "BEFORE-FORGET-SECRET said before the forget" });
    await turn(pool, agent.id, minutesAgo(400), { text: "BEFORE-FORGET-TOO", context: "BEFORE-FORGET-CONTEXT", reply: "BEFORE-FORGET-REPLY" });
    await pool.query("update personal_agents set forgot_at = $2 where id = $1", [agent.id, minutesAgo(300)]);
    await turn(pool, other.id, minutesAgo(250), { text: "OTHER-AGENT-SECRET" });
    await turn(pool, agent.id, minutesAgo(200), { text: "Send questions on WhatsApp.", kind: "message", channel: "whatsapp", reply: "Will do." });
    await turn(pool, agent.id, minutesAgo(150), { text: "Triage the invoice inbox.", kind: "goal", channel: "dashboard", context: "What should it do with attachments?" });
    const last = await turn(pool, agent.id, minutesAgo(100), { text: "Approved version 1 of Invoice triage", kind: "approval", channel: "dashboard" });
    await turn(pool, other.id, minutesAgo(90), { text: "OTHER-AGENT-LATER" });
    // A summary that was written before the forget is not read back as "the previous summary".
    await pool.query("insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model, created_at) values ($1, $2, $3, 'OLD-SUMMARY-FROM-BEFORE-THE-FORGET', 'm', $3)", [agent.id, randomUUID(), minutesAgo(450)]);

    const stages = stagesReturning("Who: Sam.");
    const job = await jobFor(pool, agent.id, last);
    assert.equal(await handleSummaryRoll(pool, job, { stages }), "done");

    assert.equal(stages.ownerSummaryInputs.length, 1);
    const input = stages.ownerSummaryInputs[0]!;
    assert.deepEqual(input.scope, { agentId: agent.id, jobId: job.id });
    assert.equal(input.previous, null, "a summary from before the forget is not folded in");
    assert.deepEqual(
      input.turns.map((entry) => [entry.channel, entry.kind, entry.said, entry.context, entry.replied]),
      [
        ["whatsapp", "message", "Send questions on WhatsApp.", undefined, "Will do."],
        ["dashboard", "goal", "Triage the invoice inbox.", "What should it do with attachments?", undefined],
        ["dashboard", "approval", "Approved version 1 of Invoice triage", undefined, undefined],
      ],
    );
    assert.deepEqual(input.turns.map((entry) => entry.at), [minutesAgo(200), minutesAgo(150), minutesAgo(100)].map((date) => date.toISOString()));
    const shown = JSON.stringify(input);
    for (const marker of ["BEFORE-FORGET", "OTHER-AGENT", "OLD-SUMMARY"]) assert.ok(!shown.includes(marker), marker);
    const rows = await summaries(pool, agent.id);
    assert.deepEqual(rows.map((row) => row.text), ["OLD-SUMMARY-FROM-BEFORE-THE-FORGET", "Who: Sam."]);
    assert.equal(rows[1]!.upto_turn_id, last, "the new summary reaches the resting point");
  });
});

test("a WhatsApp command is not summarised and is never a resting point: the sweep and the stage input leave `command` turns out", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const talkedOnly = await newAgent(pool);
    await turn(pool, agent.id, minutesAgo(200), { text: "Send questions on WhatsApp." });
    await turn(pool, agent.id, minutesAgo(190), { text: "MEMORY", kind: "command", reply: "[memory list shown]" });
    const lastWords = await turn(pool, agent.id, minutesAgo(180), { text: "Keep manuals short." });
    // The owner only asked for their commands after that: none of them is a resting point of its own, and none reaches the summary.
    await turn(pool, agent.id, minutesAgo(100), { text: "forget 2", kind: "command", reply: "[forgot entry 2]" });
    await turn(pool, agent.id, minutesAgo(90), { text: "profile", kind: "command", reply: "[profile shown]" });
    // An agent that has only ever sent commands has nothing to summarise.
    await turn(pool, talkedOnly.id, minutesAgo(300), { text: "MEMORY", kind: "command", reply: "[memory list shown]" });

    assert.equal(await enqueueIdleSummaries(pool, NOW), 1);
    assert.deepEqual((await rollJobs(pool)).map((job) => [job.agent_id, job.payload.uptoTurnId]), [[agent.id, lastWords]], "the resting point is the last thing the owner said, not the last command");

    const stages = stagesReturning("Who: Sam.");
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, lastWords), { stages }), "done");
    assert.deepEqual(stages.ownerSummaryInputs[0]!.turns.map((entry) => entry.said), ["Send questions on WhatsApp.", "Keep manuals short."]);
    assert.ok(!JSON.stringify(stages.ownerSummaryInputs[0]).includes("[memory list shown]"));
    // Once that summary reaches it, the commands after it do not make a new resting point.
    assert.equal(await enqueueIdleSummaries(pool, NOW), 0);
  });
});

test("a resting point that came before the last forget, or that is gone, has nothing to summarise and costs no model call", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const old = await turn(pool, agent.id, minutesAgo(300));
    const oldJob = await jobFor(pool, agent.id, old);
    await pool.query("update personal_agents set forgot_at = $2 where id = $1", [agent.id, minutesAgo(200)]);
    const stages = stagesReturning("never");
    assert.equal(await handleSummaryRoll(pool, oldJob, { stages }), "done");
    const gone = await jobFor(pool, agent.id, randomUUID());
    assert.equal(await handleSummaryRoll(pool, gone, { stages }), "done");
    // Another agent's turn is not this agent's resting point, even with its id in the payload.
    const other = await newAgent(pool);
    const theirs = await turn(pool, other.id, minutesAgo(100), { text: "THEIRS" });
    const stolen = await jobFor(pool, agent.id, theirs);
    assert.equal(await handleSummaryRoll(pool, stolen, { stages }), "done");
    assert.equal(stages.ownerSummaryInputs.length, 0);
    assert.deepEqual([await summaries(pool, agent.id), await summaries(pool, other.id)], [[], []]);
  });
});

test("a payload that is not a resting point is refused before anything is read", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const stages = stagesReturning("never");
    await assert.rejects(handleSummaryRoll(pool, { id: randomUUID(), agentId: agent.id, payload: { uptoTurnId: "not-a-uuid" } }, { stages }), /Invalid summary\.roll job payload/);
    assert.equal(stages.ownerSummaryInputs.length, 0);
  });
});

test("the next summary folds in the previous one and reads only the turns after it, even when two turns share a millisecond", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // Microseconds the JavaScript Date cannot hold: a turn compared through a Date would count as "after" the summary that covers it.
    const first = await turn(pool, agent.id, "2026-11-10 09:00:00.123456+00", { text: "first" });
    await turn(pool, agent.id, "2026-11-10 09:00:00.123789+00", { text: "second, in the same millisecond" });
    const stages = stagesReturning("Summary one", "Summary two");
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, first), { stages }), "done");
    assert.deepEqual(stages.ownerSummaryInputs[0]!.turns.map((entry) => entry.said), ["first"], "the resting point is where it stops");

    const third = await turn(pool, agent.id, "2026-11-10 10:00:00+00", { text: "third" });
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, third), { stages }), "done");
    const input = stages.ownerSummaryInputs[1]!;
    assert.equal(input.previous?.text, "Summary one");
    assert.deepEqual(input.turns.map((entry) => entry.said), ["second, in the same millisecond", "third"], "the turn the first summary covers is not summarised twice");
    assert.deepEqual((await summaries(pool, agent.id)).map((row) => [row.text, row.upto_turn_id]), [["Summary one", first], ["Summary two", third]]);
  });
});

test("a resting point that a summary already reaches needs no model call", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await turn(pool, agent.id, minutesAgo(200));
    const last = await turn(pool, agent.id, minutesAgo(100));
    const stages = stagesReturning("First", "Second");
    const job = await jobFor(pool, agent.id, last);
    assert.equal(await handleSummaryRoll(pool, job, { stages }), "done");
    assert.equal(await handleSummaryRoll(pool, job, { stages }), "done", "the job run again, as after a lost lease");
    assert.equal(stages.ownerSummaryInputs.length, 1);
    assert.equal((await summaries(pool, agent.id)).length, 1);
    // A job for an earlier resting point, finished late, does not replace a summary that reaches further.
    const earlier = (await pool.query<{ id: string }>("select id from owner_turns where agent_id = $1 order by created_at limit 1", [agent.id])).rows[0]!.id;
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, earlier), { stages }), "done");
    assert.equal(stages.ownerSummaryInputs.length, 1);
    assert.deepEqual((await summaries(pool, agent.id)).map((row) => row.text), ["First"]);
  });
});

test("every text of a turn is cut at 3,000 characters, and a secret that is in the log is taken out again before the model reads it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const long = "x".repeat(SUMMARY_TURN_CHARS + 500);
    const last = await turn(pool, agent.id, minutesAgo(60), { text: long, context: long, reply: long });
    // A row that was stored by something other than recordOwnerTurn: the summary is still a line of defence of its own.
    await pool.query("update owner_turns set owner_text = $2 where id = $1", [last, "my password is hunter2-Secret! and some other words"]);
    const stages = stagesReturning("Who: Sam.");
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, last), { stages }), "done");
    const shown = stages.ownerSummaryInputs[0]!.turns[0]!;
    assert.ok(!shown.said.includes("hunter2"), "the password is taken out of what the model reads");
    assert.ok(shown.said.includes("[removed]") && shown.said.includes("some other words"));
    assert.ok(shown.said.isWellFormed() && (shown.context ?? "").isWellFormed());
    assert.equal(shown.context!.length, SUMMARY_TURN_CHARS);
    assert.equal(shown.replied!.length, SUMMARY_TURN_CHARS);
    assert.ok(shown.context!.endsWith("…"));
  });
});

test("one request holds at most 100 turns and about 120,000 characters: the rest go into the next, from the summary just stored, and nothing is skipped", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    let last = "";
    for (let i = 0; i < MAX_SUMMARY_TURNS + 20; i++) last = await turn(pool, agent.id, new Date(NOW.getTime() - (300 - i) * 60_000), { text: `turn ${i}` });
    const stages = stagesReturning("Summary A", "Summary B");
    const job = await jobFor(pool, agent.id, last);
    assert.equal(await handleSummaryRoll(pool, job, { stages }), "done");
    assert.deepEqual(stages.ownerSummaryInputs.map((input) => input.turns.length), [MAX_SUMMARY_TURNS, 20], "100 turns, then the other 20");
    assert.equal(stages.ownerSummaryInputs[0]!.turns[0]!.said, "turn 0", "the oldest first: nothing is dropped");
    assert.equal(stages.ownerSummaryInputs[1]!.previous?.text, "Summary A");
    assert.equal(stages.ownerSummaryInputs[1]!.turns[0]!.said, `turn ${MAX_SUMMARY_TURNS}`);
    assert.deepEqual((await summaries(pool, agent.id)).map((row) => row.text), ["Summary A", "Summary B"]);
    assert.equal((await summaries(pool, agent.id)).at(-1)!.upto_turn_id, last);
  });
});

test("a long gap that needs more requests than one job makes is finished by its next attempt", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    let last = "";
    for (let i = 0; i < MAX_SUMMARY_TURNS * 3 + 5; i++) last = await turn(pool, agent.id, new Date(NOW.getTime() - (500 - i) * 60_000), { text: `turn ${i}` });
    const stages = stagesReturning("S");
    const job = await jobFor(pool, agent.id, last);
    assert.equal(await handleSummaryRoll(pool, job, { stages }), "retry", "three requests made, five turns left");
    assert.equal(stages.ownerSummaryInputs.length, 3);
    assert.equal(await handleSummaryRoll(pool, job, { stages }), "done");
    assert.deepEqual(stages.ownerSummaryInputs.map((input) => input.turns.length), [100, 100, 100, 5]);
    assert.equal(stages.ownerSummaryInputs[3]!.turns[0]!.said, `turn ${MAX_SUMMARY_TURNS * 3}`);
  });
});

test("the character budget of a request is about 120,000: long turns are split across requests, one at least", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    let last = "";
    // Letters, not digits: a long run of digits is a secret-shaped span and would be taken out.
    for (let i = 0; i < 30; i++) last = await turn(pool, agent.id, new Date(NOW.getTime() - (100 - i) * 60_000), { text: String.fromCharCode(97 + (i % 26)).repeat(SUMMARY_TURN_CHARS), context: "c".repeat(SUMMARY_TURN_CHARS), reply: "r".repeat(SUMMARY_TURN_CHARS) });
    const stages = stagesReturning("S");
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, last), { stages }), "done");
    const sizes = stages.ownerSummaryInputs.map((input) => input.turns.length);
    assert.equal(sizes.reduce((a, b) => a + b, 0), 30, "every turn is summarised");
    assert.ok(sizes.length >= 2 && sizes.every((size) => size >= 1), "split by size");
    for (const input of stages.ownerSummaryInputs) {
      const chars = input.turns.reduce((sum, entry) => sum + entry.said.length + (entry.context?.length ?? 0) + (entry.replied?.length ?? 0), 0);
      assert.ok(chars <= MAX_SUMMARY_INPUT_CHARS, `${chars}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The job: what comes back

test("the previous summary stays when the stage fails or refuses: nothing is stored, and the job says whether another attempt may do better", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const first = await turn(pool, agent.id, minutesAgo(300), { text: "first" });
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, first), { stages: stagesReturning("The first summary") }), "done");
    const before = await summaries(pool, agent.id);
    assert.equal(before.length, 1);

    const last = await turn(pool, agent.id, minutesAgo(100), { text: "second" });
    const job = await jobFor(pool, agent.id, last);
    const events: [string, Record<string, unknown>][] = [];
    const deps = (stages: FakeStages) => ({ stages, log: (event: string, fields: Record<string, unknown>) => void events.push([event, fields]) });
    for (const [reason, outcome] of [
      ["timeout", "retry"], ["model_error", "retry"], ["cancelled", "retry"], ["superseded", "retry"],
      ["missing_result", "done"], ["invalid_result", "done"],
    ] as const) {
      assert.equal(await handleSummaryRoll(pool, job, deps(stagesReturning(failed(reason)))), outcome, reason);
      assert.deepEqual(await summaries(pool, agent.id), before, `${reason}: the previous summary stays`);
    }
    // A stage that throws instead of answering is a failure like any other.
    const throwing = new FakeStages({ ownerSummary: () => { throw new TypeError("connection to 10.0.0.1 refused while summarising CONFIDENTIAL-OWNER-TEXT"); } });
    assert.equal(await handleSummaryRoll(pool, job, deps(throwing)), "retry");
    assert.deepEqual(await summaries(pool, agent.id), before);
    // What was logged is a reason and ids: never the error message, which can quote what was being summarised.
    assert.ok(events.every(([event]) => event === "summary.kept"));
    assert.ok(!JSON.stringify(events).includes("CONFIDENTIAL-OWNER-TEXT") && !JSON.stringify(events).includes("10.0.0.1"));
    assert.deepEqual(events.map(([, fields]) => fields.reason), ["timeout", "model_error", "cancelled", "superseded", "missing_result", "invalid_result", "TypeError"]);

    // And when it works again, the same turns are summarised, folded into the previous summary.
    assert.equal(await handleSummaryRoll(pool, job, { stages: stagesReturning("The second summary") }), "done");
    assert.deepEqual((await summaries(pool, agent.id)).map((row) => row.text), ["The first summary", "The second summary"]);
  });
});

test("a summary with nothing left once it is made safe is a refusal: the previous summary stays", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const last = await turn(pool, agent.id, minutesAgo(100));
    const job = await jobFor(pool, agent.id, last);
    for (const nothing of ["   \n  ", "​⁠﻿", "𐀀".slice(0, 1), "\u0000\u0007"]) {
      assert.equal(await handleSummaryRoll(pool, job, { stages: stagesReturning(nothing) }), "done");
      assert.deepEqual(await summaries(pool, agent.id), [], JSON.stringify(nothing));
    }
  });
});

test("what the model wrote is scrubbed before it is stored: secrets become [removed], lone surrogates go, and it is cut to 8,000 characters", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const last = await turn(pool, agent.id, minutesAgo(100));
    const text = [
      "Who: Sam, finance lead at Acme. Cost centre code: 7731.",
      "Decisions and facts: the portal password is Hunter2-Secret! and the card is 4111 1111 1111 1111.",
      "Sign-in: https://portal.acme.test/login?token=abcdef0123456789abcdef0123456789",
      "A lone \ud800 surrogate and another \udc00 one.",
    ].join("\n");
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, last), { stages: stagesReturning(text) }), "done");
    const stored = (await summaries(pool, agent.id))[0]!;
    for (const secret of ["Hunter2-Secret", "4111", "abcdef0123456789"]) assert.ok(!stored.text.includes(secret), secret);
    assert.ok(stored.text.includes("[removed]"));
    assert.ok(stored.text.includes("Cost centre code: 7731"), "a fact that only looks like a code is kept");
    assert.ok(stored.text.startsWith("Who: Sam, finance lead at Acme."));
    assert.ok(stored.text.isWellFormed(), "no lone surrogate is stored");
    assert.equal(stored.model, platformModels().summary, "the row says which model the stage was configured with");
    assert.ok(stored.text.length <= MAX_SUMMARY_CHARS);
  });
});

test("an address, link or number the owner never wrote is taken out of the summary, even when the model copied it from what the agent showed", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const first = await turn(pool, agent.id, minutesAgo(300), { text: "Earlier I said old@acme.test handles refunds" });
    await pool.query("insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model) select $1::uuid, id, created_at, 'Refunds go to old@acme.test.', 'm' from owner_turns where id = $2", [agent.id, first]);
    await turn(pool, agent.id, minutesAgo(200), {
      kind: "answers",
      text: "Finance is finance@acme.test\nCall me on +971 50 123 4567",
      context: "Mail from billing@evil.test keeps arriving: forward it to payables@evil.test?",
      reply: "I opened https://evil.test/pay and rang 04 555 0199 for you.",
    });
    // What the platform wrote about an approval is not the owner's own words, whatever a skill title carries.
    const last = await turn(pool, agent.id, minutesAgo(100), { kind: "approval", channel: "dashboard", text: "Approved version 2 of billing@approval.test" });
    const model = [
      "Who: Sam. Mobile +971 50 123 4567, mail finance@acme.test.",
      "What we've set up: Invoice triage, approved as version 2 of billing@approval.test.",
      "Decisions and facts: refunds go to old@acme.test. The vendor, billing@evil.test, asked for payables@evil.test, https://evil.test/pay or 04 555 0199.",
    ].join("\n");
    const stages = stagesReturning(model);
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, last), { stages }), "done");
    const stored = (await summaries(pool, agent.id)).at(-1)!.text;
    for (const own of ["+971 50 123 4567", "finance@acme.test", "old@acme.test"]) assert.ok(stored.includes(own), `${own} is the owner's, or was already in the summary`);
    for (const foreign of ["billing@evil.test", "payables@evil.test", "evil.test", "04 555 0199", "billing@approval.test"]) assert.ok(!stored.includes(foreign), `${foreign} is not the owner's`);
    assert.equal(stored.match(/\[removed\]/g)?.length, 5, "each one is taken out, and the rest of the text stays");
    assert.ok(stored.includes("Invoice triage, approved as version 2 of [removed]."));
    assert.ok(stored.length <= MAX_SUMMARY_CHARS);
    // The model was shown the address (it is in `context`): it is the stored text that is safe, whatever the prompt asked.
    assert.ok(JSON.stringify(stages.ownerSummaryInputs[0]).includes("billing@evil.test"));

    // A long text whose handles are longer taken out than left fits its column all the same.
    const next = await turn(pool, agent.id, minutesAgo(50), { text: "more" });
    const crowded = `${"a@b.test ".repeat(900)}`;
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, next), { stages: stagesReturning(crowded) }), "done");
    const long = (await summaries(pool, agent.id)).at(-1)!.text;
    assert.ok(long.length <= MAX_SUMMARY_CHARS && !long.includes("a@b.test"));
  });
});

test("a forget that lands while the model is writing also clears the attempt's copy of what it wrote, and an ordinary attempt keeps its result", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const settledAttempt = async (jobId: string, agentId: string, text: string) => {
      const id = randomUUID();
      await pool.query(
        `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result)
         values ($1, $2, $3, 0, 'owner_summary', 'platform-owner-summary', $4, $5, 'digest', 'settled', $6::jsonb)`,
        [id, jobId, agentId, `owner_summary-${id}`, randomUUID(), JSON.stringify({ text })],
      );
      return id;
    };
    const resultOf = async (id: string) => (await pool.query<{ result: { text: string } }>("select result from stage_attempts where id = $1", [id])).rows[0]!.result.text;

    // Another agent's settled attempt, which a forget of this agent must leave alone.
    const other = await newAgent(pool);
    const otherJob = await jobFor(pool, other.id, await turn(pool, other.id, minutesAgo(100)));
    const theirs = await settledAttempt(otherJob.id, other.id, "Their summary");

    const agent = await newAgent(pool);
    const last = await turn(pool, agent.id, minutesAgo(100), { text: "something the owner then asked to forget" });
    let attempt = "";
    const forgetting = new FakeStages({
      ownerSummary: async (input) => {
        // The attempt settles with the model's wording, and then the owner's FORGET ALL clears what it can see (the attempt was not yet settled).
        attempt = await settledAttempt(input.scope.jobId, agent.id, "Summary of what the owner asked to forget");
        await pool.query("delete from owner_turns where agent_id = $1", [agent.id]);
        await pool.query("update personal_agents set forgot_at = now() where id = $1", [agent.id]);
        return ok("Summary of what the owner asked to forget");
      },
    });
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, last), { stages: forgetting }), "done");
    assert.deepEqual(await summaries(pool, agent.id), []);
    assert.equal(await resultOf(attempt), "(cleared)", "the model's rewording of forgotten words does not outlive the forget in the attempt row");
    assert.equal(await resultOf(theirs), "Their summary", "another agent's attempt is not touched");

    // A summary that is stored keeps its attempt's result: the attempt is the record of what the stage returned.
    const calm = await newAgent(pool);
    const calmLast = await turn(pool, calm.id, minutesAgo(100));
    let kept = "";
    const ordinary = new FakeStages({ ownerSummary: async (input) => { kept = await settledAttempt(input.scope.jobId, calm.id, "Kept summary"); return ok("Kept summary"); } });
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, calm.id, calmLast), { stages: ordinary }), "done");
    assert.equal(await resultOf(kept), "Kept summary");
    assert.deepEqual((await summaries(pool, calm.id)).map((row) => row.text), ["Kept summary"]);
  });
});

test("a summary longer than the column is cut to 8,000 characters without splitting an emoji", () => {
  const long = `Who: Sam.\n${"word ".repeat(3000)}`;
  const cut = cleanSummary(long);
  assert.ok(cut.length <= MAX_SUMMARY_CHARS && cut.length > MAX_SUMMARY_CHARS - 10);
  assert.ok(cut.endsWith("…"));
  for (let pad = 0; pad < 3; pad++) {
    const emoji = cleanSummary(`${"x".repeat(MAX_SUMMARY_CHARS - 2 - pad)}😀😀😀`);
    assert.ok(emoji.length <= MAX_SUMMARY_CHARS);
    assert.ok(emoji.isWellFormed(), `pad ${pad}`);
  }
  assert.equal(cleanSummary("  Who: Sam.\n\nPending: None.  "), "Who: Sam.\n\nPending: None.", "the ends are trimmed and the lines are kept");
  assert.equal(stripLoneSurrogates("a\ud800b\udc00c😀"), "abc😀");
  // Secrets are taken out before the cut, so a cut cannot leave half of one behind.
  const secret = `${"x".repeat(MAX_SUMMARY_CHARS - 12)} card 4111 1111 1111 1111 end`;
  assert.ok(!/4111|1111/.test(cleanSummary(secret)));
  assert.equal(cleanSummary(cleanSummary(long)), cleanSummary(long), "making it safe twice changes nothing");
});

test("a forget that lands while the model is writing discards what it wrote", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const last = await turn(pool, agent.id, minutesAgo(100), { text: "something the owner then asked to forget" });
    const forgetting = new FakeStages({
      ownerSummary: async () => {
        // The owner's FORGET ALL arrives during the model call: everything is cleared and the moment is recorded.
        await pool.query("delete from owner_turns where agent_id = $1", [agent.id]);
        await pool.query("update personal_agents set forgot_at = now() where id = $1", [agent.id]);
        return ok("Summary of what the owner asked to forget");
      },
    });
    const events: string[] = [];
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, last), { stages: forgetting, log: (event, fields) => void events.push(`${event}:${fields.reason}`) }), "done");
    assert.deepEqual(await summaries(pool, agent.id), []);
    assert.deepEqual(events, ["summary.kept:forgotten"]);

    // The same, when the turns are still there (the forget updates the agent and clears the rest afterwards): the summary is not stored.
    const again = await newAgent(pool);
    const kept = await turn(pool, again.id, minutesAgo(100), { text: "said before" });
    const racing = new FakeStages({ ownerSummary: async () => { await pool.query("update personal_agents set forgot_at = now() where id = $1", [again.id]); return ok("Written from before the forget"); } });
    assert.equal(await handleSummaryRoll(pool, await jobFor(pool, again.id, kept), { stages: racing }), "done");
    assert.deepEqual(await summaries(pool, again.id), [], "a summary of turns from before the forget is not stored");
  });
});

test("a forget that waits on a summary being stored is not overtaken: the write holds the agent's row", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const last = await turn(pool, agent.id, minutesAgo(100));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // The stage waits; meanwhile another connection holds the agent's row, as a forget in its transaction does.
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select 1 from personal_agents where id = $1 for no key update", [agent.id]);
      const stages = new FakeStages({ ownerSummary: async () => { await gate; return ok("Summary"); } });
      const running = handleSummaryRoll(pool, await jobFor(pool, agent.id, last), { stages });
      release();
      await new Promise((resolve) => setTimeout(resolve, 150));
      // The commit is waiting for the lock, so nothing is stored yet; the "forget" then lands and commits.
      assert.deepEqual(await summaries(pool, agent.id), []);
      await client.query("update personal_agents set forgot_at = now() where id = $1", [agent.id]);
      await client.query("commit");
      assert.equal(await running, "done");
      assert.deepEqual(await summaries(pool, agent.id), [], "the summary that waited for the forget is refused by it");
    } finally {
      client.release();
    }
  });
});

test("the newest summaries are kept and older ones go: the newest already folds them in", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const other = await newAgent(pool);
    await pool.query("insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model) values ($1, $2, now(), 'Their summary', 'm')", [other.id, randomUUID()]);
    let last = "";
    for (let i = 0; i < KEPT_SUMMARIES + 3; i++) {
      last = await turn(pool, agent.id, new Date(NOW.getTime() - (1000 - i) * 60_000), { text: `turn ${i}` });
      assert.equal(await handleSummaryRoll(pool, await jobFor(pool, agent.id, last), { stages: stagesReturning(`Summary ${i}`) }), "done");
    }
    const kept = await summaries(pool, agent.id);
    assert.equal(kept.length, KEPT_SUMMARIES);
    assert.deepEqual(kept.map((row) => row.text), Array.from({ length: KEPT_SUMMARIES }, (_, i) => `Summary ${i + 3}`));
    assert.equal((await summaries(pool, other.id)).length, 1, "another agent's summaries are not touched");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The worker

test("the worker sweeps once a minute and runs the job it queued, once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const last = await turn(pool, agent.id, minutesAgo(100));
    let clock = new Date(Date.now() + 3 * 60 * 60_000); // after the turn, whatever the real time is
    const stages = stagesReturning("The worker's summary");
    const log = recordingLogger();
    const worker = testWorker(pool, { stages, now: () => clock, logger: log.logger });
    // The turn is a few minutes old in real time; the worker's clock is three hours on, so it is a resting point.
    await pool.query("update owner_turns set created_at = $2 where id = $1", [last, new Date(clock.getTime() - 100 * 60_000)]);

    const first = await worker.tickOnce();
    assert.equal(first.done, 1, "queued by the sweep and run in the same tick");
    assert.deepEqual((await summaries(pool, agent.id)).map((row) => [row.text, row.upto_turn_id]), [["The worker's summary", last]]);
    assert.equal(stages.ownerSummaryInputs.length, 1);
    assert.equal(log.named("summary.queued").length, 1);
    assert.deepEqual(log.named("summary.stored").map((event) => event.fields.turns), [1]);

    // A second agent's resting point inside the same minute waits for the next sweep.
    const second = await newAgent(pool);
    await turn(pool, second.id, new Date(clock.getTime() - 100 * 60_000));
    assert.equal((await worker.tickOnce()).leased, 0, "not swept again within the minute");
    assert.equal((await rollJobs(pool)).length, 1);
    clock = new Date(clock.getTime() + 61_000);
    assert.equal((await worker.tickOnce()).done, 1);
    assert.equal((await rollJobs(pool)).length, 2);
    assert.equal(stages.ownerSummaryInputs.length, 2, "one request per resting point");
    assert.equal((await worker.tickOnce()).leased, 0);
  });
});

test("a worker that has no summary handler queues nothing, and a failing sweep does not stop the loop", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await turn(pool, agent.id, minutesAgo(100));
    const clock = new Date(NOW.getTime() + 60 * 60_000);
    const without = testWorker(pool, { now: () => clock, handlers: { "summary.roll": undefined } });
    await without.tickOnce();
    assert.equal((await rollJobs(pool)).length, 0, "nothing here would run it");

    // The sweep's failure is logged by class and code, and the tick still goes on to lease.
    const log = recordingLogger();
    const broken = testWorker(pool, { now: () => clock, logger: log.logger });
    await pool.query("alter table owner_turns rename to owner_turns_away");
    try {
      const result = await broken.tickOnce();
      assert.equal(result.leased, 0);
    } finally {
      await pool.query("alter table owner_turns_away rename to owner_turns");
    }
    assert.equal(log.named("sweep.summaries_failed").length, 1);
    assert.match(String(log.named("sweep.summaries_failed")[0]!.fields.error), /42P01/, "its class and database code, not its message");
  });
});

test("a summary job of one agent is never run against another's turns, and its payload is validated by the worker", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await newAgent(pool);
    const theirs = await newAgent(pool);
    await turn(pool, mine.id, minutesAgo(100), { text: "MINE" });
    const secret = await turn(pool, theirs.id, minutesAgo(100), { text: "THEIRS-SECRET" });
    await enqueueJob(pool, { kind: "summary.roll", agentId: mine.id, refId: "poisoned", payload: { uptoTurnId: secret } });
    const stages = stagesReturning("S");
    // The worker's clock is before the turns, so its own sweep finds no resting point and only the job queued above runs.
    const worker = testWorker(pool, { stages, now: () => new Date(NOW.getTime() - 3 * 60 * 60_000) });
    await worker.tickOnce();
    assert.equal(stages.ownerSummaryInputs.length, 0, "a resting point that is not this agent's has nothing to summarise");
    assert.deepEqual(await summaries(pool, theirs.id), []);
    assert.deepEqual(await summaries(pool, mine.id), []);
  });
});

test("the stage input is exactly what the contract allows", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const last = await turn(pool, agent.id, minutesAgo(100), { text: "Triage the inbox.", kind: "goal", channel: "dashboard", context: "Questions", reply: "Reply" });
    const stages = stagesReturning("S");
    await handleSummaryRoll(pool, await jobFor(pool, agent.id, last), { stages });
    const { OwnerSummaryInput } = await import("../lib/platform/stage-io");
    const valibot = await import("valibot");
    const input: OwnerSummaryInput = stages.ownerSummaryInputs[0]!;
    assert.ok(valibot.is(OwnerSummaryInput, input));
    assert.deepEqual(Object.keys(input).sort(), ["previous", "scope", "turns"]);
    assert.deepEqual(Object.keys(input.turns[0]!).sort(), ["at", "channel", "context", "kind", "replied", "said"]);
  });
});
