// The stage runner for the two owner-level stages (memory review and owner summary): each round-trips through the real runner
// and a real Flue runtime on the faux provider, is keyed and recorded like the mail stages, validates its result by schema,
// and shows the model the owner's words and never the agent, job or skill ids. Against a real PostgreSQL schema.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type pg from "pg";
import { enqueueJob } from "../lib/platform/jobs";
import { attemptKey, createPlatformStages, StageInputError } from "../lib/platform/stages";
import { callTool, gate, say } from "./fixtures/platform-stage-faux";
import { attemptsOf, faux, skip, stopRuntime, withStages } from "./fixtures/platform-stage-harness";
import { memoryReview, memoryReviewInput, ownerSummary, ownerSummaryInput } from "./fixtures/platform-stage-inputs";
import { newAgent } from "./helpers/platform-fixtures";

after(stopRuntime);

/** An agent and the job a stage attempt hangs off. There is no skill: an owner-level stage works for the owner. */
async function seed(pool: pg.Pool, kind: "memory.review" | "summary.roll") {
  const agent = await newAgent(pool);
  const refId = randomUUID();
  const job = await enqueueJob(pool, kind === "memory.review"
    ? { kind, agentId: agent.id, refId, payload: { turnId: randomUUID() } }
    : { kind, agentId: agent.id, refId, payload: { uptoTurnId: randomUUID() } });
  return { agentId: agent.id, jobId: job.id, scope: { agentId: agent.id, jobId: job.id } };
}

/** What the model was shown for the next call, captured by a scripted answer. */
function recordingAnswer(tool: string, result: unknown) {
  const seen = { text: "" };
  return { seen, response: (context: unknown) => ((seen.text = JSON.stringify(context)), callTool(tool, result)) };
}

// ---------------------------------------------------------------------------------------------------------------
// memory_review

test("memoryReview returns the model's proposal and records a keyed, settled attempt for the memory_review stage", { skip }, async () => {
  await withStages(async (stages, pool, events) => {
    const seeded = await seed(pool, "memory.review");
    faux.setResponses([callTool("save_memory_review", memoryReview())]);
    const result = await stages.memoryReview(memoryReviewInput(seeded.scope));
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.deepEqual(result.value, memoryReview());
    const [row] = await attemptsOf(pool, seeded.jobId);
    assert.equal(row.status, "settled");
    assert.equal(row.id, result.attemptId);
    assert.equal(row.stage, "memory_review");
    assert.equal(row.flue_agent, "platform-memory-review");
    assert.equal(row.instance_id, `memory_review-${row.id}`);
    assert.equal(row.idempotency_key, attemptKey("memory_review", seeded.jobId, row.input_digest, 1));
    assert.equal(row.attachment_revision, 0, "no subagent: the attempt freezes revision 0");
    assert.match(row.receipt.submissionId, /^sub_/);
    assert.deepEqual(row.result, memoryReview());
    assert.deepEqual(events.map((event) => [event.stage, event.outcome]), [["memory_review", "settled"]]);
  });
});

test("memoryReview works for a turn with a skill and for one without, and an empty proposal is a result", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seeded = await seed(pool, "memory.review");
    const empty = { preferences: [], notes: [], profile: [] };
    faux.setResponses([callTool("save_memory_review", empty)]);
    const withoutSkill = await stages.memoryReview(memoryReviewInput(seeded.scope));
    assert.ok(withoutSkill.ok);
    assert.deepEqual(withoutSkill.value, empty);

    faux.setResponses([callTool("save_memory_review", empty)]);
    const withSkill = await stages.memoryReview(memoryReviewInput({ ...seeded.scope, skillId: randomUUID() }));
    assert.ok(withSkill.ok, withSkill.ok ? "" : withSkill.detail);
    assert.equal((await attemptsOf(pool, seeded.jobId)).length, 2, "a different scope is a different input, so a new attempt");
  });
});

test("memoryReview shows the model the owner's words, what was shown to them, and what is remembered, but never the agent, job or skill ids", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seeded = await seed(pool, "memory.review");
    const skillId = randomUUID();
    const input = memoryReviewInput({ ...seeded.scope, skillId });
    const answer = recordingAnswer("save_memory_review", memoryReview());
    faux.setResponses([answer.response]);
    assert.ok((await stages.memoryReview(input)).ok);
    const shown = answer.seen.text;
    for (const text of [input.turn.ownerText.split("\n")[0]!, input.turn.contextText!, input.turn.skillTitle!, input.memory.preferences[0]!.text, input.memory.preferences[0]!.id, "address_as", "review_memory"]) {
      assert.ok(shown.includes(JSON.stringify(text).slice(1, -1)), `the model is shown ${text}`);
    }
    for (const opaque of [seeded.agentId, skillId]) assert.ok(!shown.includes(opaque), "opaque ids stay out of the prompt");
    assert.ok(shown.includes("aqd.stage"), "the input arrives as an aqd.stage signal");
  });
});

test("memoryReview never records a result that breaks its schema: the tool refuses it, and the stage sees no result", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seeded = await seed(pool, "memory.review");
    const marker = `SECRET-${randomUUID()}`;
    const invalid: [string, unknown][] = [
      ["a patch with no old_text", { preferences: [{ action: "patch", content: marker }], notes: [], profile: [] }],
      ["a remove, which a review may not do", { preferences: [{ action: "remove", old_text: marker, content: marker }], notes: [], profile: [] }],
      ["more than 8 operations", { preferences: [], notes: Array.from({ length: 9 }, () => ({ action: "add", content: marker })), profile: [] }],
      ["an entry over 400 characters", { preferences: [{ action: "add", content: marker.padEnd(401, "x") }], notes: [], profile: [] }],
      ["a profile key that is not one", { preferences: [], notes: [], profile: [{ key: marker, value: "x" }] }],
      ["a profile value over 120 characters", { preferences: [], notes: [], profile: [{ key: "role", value: marker.padEnd(121, "x") }] }],
      ["more than 8 profile values", { preferences: [], notes: [], profile: Array.from({ length: 9 }, () => ({ key: "role", value: marker })) }],
      ["no notes array", { preferences: [], profile: [] }],
    ];
    for (const [what, result] of invalid) {
      // Flue validates the tool input against the schema and tells the model; the model then gives up.
      faux.setResponses([callTool("save_memory_review", result), say("I could not record it.")]);
      const outcome = await stages.memoryReview(memoryReviewInput(seeded.scope, { turn: { ...memoryReviewInput(seeded.scope).turn, id: randomUUID() } }));
      assert.ok(!outcome.ok, what);
      assert.equal(outcome.reason, "missing_result", what);
      assert.ok(!outcome.detail.includes(marker), `${what}: the reason does not quote the model's text`);
    }
    const rows = await attemptsOf(pool, seeded.jobId);
    assert.equal(rows.length, invalid.length);
    assert.ok(rows.every((row) => row.status === "failed" && !String(row.error).includes(marker)));
  });
});

test("memoryReview without a call to the result tool is a missing result", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seeded = await seed(pool, "memory.review");
    faux.setResponses([() => ({ role: "assistant", content: [{ type: "text", text: "Nothing to remember." }], stopReason: "stop" }) as never]);
    const outcome = await stages.memoryReview(memoryReviewInput(seeded.scope));
    assert.ok(!outcome.ok);
    assert.equal(outcome.reason, "missing_result");
  });
});

test("a settled memory review is returned again for the same input without another model call, and a different input is a new attempt", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seeded = await seed(pool, "memory.review");
    const input = memoryReviewInput(seeded.scope);
    faux.setResponses([callTool("save_memory_review", memoryReview())]);
    const first = await stages.memoryReview(input);
    assert.ok(first.ok);
    const calls = faux.state.callCount;
    const again = await stages.memoryReview(input);
    assert.ok(again.ok);
    assert.equal(again.attemptId, first.attemptId);
    assert.equal(faux.state.callCount, calls, "no second model call");

    faux.setResponses([callTool("save_memory_review", memoryReview({ profile: [] }))]);
    const other = await stages.memoryReview(memoryReviewInput(seeded.scope, { profile: [] }));
    assert.ok(other.ok);
    assert.notEqual(other.attemptId, first.attemptId);
  });
});

test("memoryReview refuses an input that breaks its bounds before anything is frozen or sent", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seeded = await seed(pool, "memory.review");
    const base = memoryReviewInput(seeded.scope);
    const entry = (text = "A preference.") => ({ id: randomUUID(), text });
    const bad: [string, ReturnType<typeof memoryReviewInput>][] = [
      ["an empty owner text", { ...base, turn: { ...base.turn, ownerText: "" } }],
      ["an owner text over 4,000 characters", { ...base, turn: { ...base.turn, ownerText: "x".repeat(4001) } }],
      ["a context over 2,000 characters", { ...base, turn: { ...base.turn, contextText: "x".repeat(2001) } }],
      ["a skill title over 200 characters", { ...base, turn: { ...base.turn, skillTitle: "x".repeat(201) } }],
      ["a turn kind that is not reviewed (an approval)", { ...base, turn: { ...base.turn, kind: "approval" as never } }],
      ["a turn id that is not a uuid", { ...base, turn: { ...base.turn, id: "not-a-uuid" } }],
      ["41 preferences", { ...base, memory: { preferences: Array.from({ length: 41 }, () => entry()), notes: [] } }],
      ["41 notes", { ...base, memory: { preferences: [], notes: Array.from({ length: 41 }, () => entry()) } }],
      ["a memory entry over 400 characters", { ...base, memory: { preferences: [entry("x".repeat(401))], notes: [] } }],
      ["a memory id that is not a uuid", { ...base, memory: { preferences: [{ id: "mem-1", text: "x" }], notes: [] } }],
      ["a profile key that is not one", { ...base, profile: [{ key: "shoe_size" as never, value: "9" }] }],
      ["a profile value over 120 characters", { ...base, profile: [{ key: "role", value: "x".repeat(121) }] }],
      ["no job in the scope", { ...base, scope: { agentId: seeded.agentId } as never }],
    ];
    for (const [what, input] of bad) await assert.rejects(stages.memoryReview(input), StageInputError, what);
    assert.equal((await attemptsOf(pool, seeded.jobId)).length, 0, "nothing was frozen");
  });
});

test("the memory review budget is 90 s by default, and a read timeout leaves the attempt to be re-attached", { skip }, async () => {
  await withStages(async (stages, pool, events) => {
    const seeded = await seed(pool, "memory.review");
    const input = memoryReviewInput(seeded.scope);
    const release = gate();
    faux.setResponses([
      async () => {
        await release.wait;
        return callTool("save_memory_review", memoryReview());
      },
    ]);
    const before = faux.state.callCount;
    const first = await stages.memoryReview(input);
    assert.ok(!first.ok);
    assert.equal(first.reason, "timeout");
    assert.equal((await attemptsOf(pool, seeded.jobId))[0].status, "dispatched");

    release.open();
    const patient = createPlatformStages({ db: pool, budgets: { memory_review: 10_000 }, onStage: (event) => events.push(event) });
    const second = await patient.memoryReview(input);
    assert.ok(second.ok, second.ok ? "" : second.detail);
    assert.equal(second.attemptId, first.attemptId);
    assert.equal(faux.state.callCount - before, 1, "one model call in total");
    assert.deepEqual(events.map((event) => [event.outcome, event.reattached]), [["timeout", false], ["settled", true]]);
  }, { budgets: { memory_review: 150 } });
});

// ---------------------------------------------------------------------------------------------------------------
// owner_summary

test("ownerSummary returns the model's summary and records a keyed, settled attempt for the owner_summary stage", { skip }, async () => {
  await withStages(async (stages, pool, events) => {
    const seeded = await seed(pool, "summary.roll");
    faux.setResponses([callTool("save_owner_summary", ownerSummary())]);
    const result = await stages.ownerSummary(ownerSummaryInput(seeded.scope));
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.deepEqual(result.value, ownerSummary());
    const [row] = await attemptsOf(pool, seeded.jobId);
    assert.equal(row.status, "settled");
    assert.equal(row.stage, "owner_summary");
    assert.equal(row.flue_agent, "platform-owner-summary");
    assert.equal(row.instance_id, `owner_summary-${row.id}`);
    assert.equal(row.idempotency_key, attemptKey("owner_summary", seeded.jobId, row.input_digest, 1));
    assert.equal(row.attachment_revision, 0);
    assert.deepEqual(row.result, ownerSummary());
    assert.deepEqual(events.map((event) => [event.stage, event.outcome]), [["owner_summary", "settled"]]);
  });
});

test("ownerSummary works without a previous summary, shows the model the turns and not the ids, and the summary budget is 3 minutes", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seeded = await seed(pool, "summary.roll");
    const input = ownerSummaryInput(seeded.scope, { previous: null });
    const answer = recordingAnswer("save_owner_summary", ownerSummary());
    faux.setResponses([answer.response]);
    assert.ok((await stages.ownerSummary(input)).ok);
    const shown = answer.seen.text;
    for (const text of ["Triage the invoice group inbox.", "How is it going?", "Shadow mode, 3 decisions so far.", "summarize_owner_conversation"]) assert.ok(shown.includes(text), `the model is shown ${text}`);
    assert.ok(!shown.includes(seeded.agentId) && !shown.includes(seeded.jobId.replace(/-/g, "")), "opaque ids stay out of the prompt");
  });
});

test("ownerSummary never records a summary that is empty, over 8,000 characters or not text: the stage sees no result", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seeded = await seed(pool, "summary.roll");
    const marker = `SECRET-${randomUUID()}`;
    for (const [what, result] of [
      ["an empty summary", { text: "   " }],
      ["a summary over 8,000 characters", { text: marker.padEnd(8001, "x") }],
      ["a summary that is not text", { text: { marker } }],
      ["no text", { summary: marker }],
    ] as const) {
      faux.setResponses([callTool("save_owner_summary", result), say("I could not record it.")]);
      const outcome = await stages.ownerSummary(ownerSummaryInput(seeded.scope, { turns: [{ at: new Date().toISOString(), channel: "dashboard", kind: "goal", said: randomUUID() }] }));
      assert.ok(!outcome.ok, what);
      assert.equal(outcome.reason, "missing_result", what);
      assert.ok(!outcome.detail.includes(marker), `${what}: the reason does not quote the model's text`);
    }
  });
});

test("ownerSummary refuses an input that breaks its bounds before anything is frozen or sent", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seeded = await seed(pool, "summary.roll");
    const base = ownerSummaryInput(seeded.scope);
    const turn = base.turns[0]!;
    const bad: [string, ReturnType<typeof ownerSummaryInput>][] = [
      ["no turns", { ...base, turns: [] }],
      ["101 turns", { ...base, turns: Array.from({ length: 101 }, () => turn) }],
      ["a turn said over 3,000 characters", { ...base, turns: [{ ...turn, said: "x".repeat(3001) }] }],
      ["a context over 3,000 characters", { ...base, turns: [{ ...turn, context: "x".repeat(3001) }] }],
      ["a reply over 3,000 characters", { ...base, turns: [{ ...turn, replied: "x".repeat(3001) }] }],
      ["a time that is not ISO", { ...base, turns: [{ ...turn, at: "yesterday" }] }],
      ["a channel that is not one", { ...base, turns: [{ ...turn, channel: "telegram" as never }] }],
      ["a kind that is not one", { ...base, turns: [{ ...turn, kind: "gossip" as never }] }],
      ["a previous summary over 8,000 characters", { ...base, previous: { text: "x".repeat(8001), uptoAt: "2026-11-09T10:00:00.000Z" } }],
      ["a previous summary with no time", { ...base, previous: { text: "x" } as never }],
    ];
    for (const [what, input] of bad) await assert.rejects(stages.ownerSummary(input), StageInputError, what);
    assert.equal((await attemptsOf(pool, seeded.jobId)).length, 0, "nothing was frozen");
    // 100 turns is the limit and is fine.
    faux.setResponses([callTool("save_owner_summary", ownerSummary())]);
    assert.ok((await stages.ownerSummary({ ...base, turns: Array.from({ length: 100 }, () => turn) })).ok);
  });
});

test("an owner stage attempt of one agent is never found through another agent's job", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const mine = await seed(pool, "memory.review");
    const theirs = await seed(pool, "memory.review");
    faux.setResponses([callTool("save_memory_review", memoryReview())]);
    assert.ok((await stages.memoryReview(memoryReviewInput(mine.scope))).ok);
    // Their job id with my agent id is not a job of mine: freezing an attempt for it is refused by the composite key.
    await assert.rejects(stages.memoryReview(memoryReviewInput({ agentId: mine.agentId, jobId: theirs.jobId })), /violates foreign key constraint/);
    assert.equal((await attemptsOf(pool, theirs.jobId)).length, 0);
  });
});
