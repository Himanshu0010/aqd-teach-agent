// The memory review (lib/platform/owner/review.ts and afterOwnerTurn): what the stage is given, what is done with what it proposes,
// that every proposal passes the same gates as any memory write, that a review is dropped (not retried for ever) when it fails, that
// it never reads anything but the owner's turn, and that it is wired into the worker and queued by the owner's turns.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { captureLogs } from "../lib/log";
import type { MemoryReviewResult } from "../lib/platform/contracts";
import { enqueueJob, type Job } from "../lib/platform/jobs";
import { ownerContext, renderOwnerContext } from "../lib/platform/owner/context";
import { forgetEverything } from "../lib/platform/owner/forget";
import { addMemoryFromDashboard, applyMemory, listMemory } from "../lib/platform/owner/memory";
import { getProfileFields, setProfileField } from "../lib/platform/owner/profile";
import { applyReview, buildReviewInput, handleMemoryReview, MIN_REVIEW_CHARS, type ReviewLogFields } from "../lib/platform/owner/review";
import { afterOwnerTurn, MEMORY_REVIEW_ATTEMPTS, recordOwnerTurn, recordOwnerTurnSafely, type OwnerTurn } from "../lib/platform/owner/turns";
import { createEmailSkill } from "../lib/platform/skills";
import type { MemoryReviewInput } from "../lib/platform/stage-io";
import { failed, FakeStages, ok } from "./fixtures/research-stages";
import { recordingLogger, settle, testWorker } from "./fixtures/platform-inbox/worker-harness";
import { withEnv } from "./helpers/platform-api";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

const nothing: MemoryReviewResult = { preferences: [], notes: [], profile: [] };
const result = (overrides: Partial<MemoryReviewResult>): MemoryReviewResult => ({ ...nothing, ...overrides });

type Events = { event: string; fields: ReviewLogFields }[];

/** A review job for a turn, as the queue would hand it to the worker. */
async function jobFor(pool: pg.Pool, agentId: string, turnId: string, overrides: Partial<Pick<Job, "attempts" | "maxAttempts">> = {}) {
  const job = await enqueueJob(pool, { kind: "memory.review", agentId, refId: turnId, payload: { turnId } });
  return { id: job.id, agentId, payload: job.payload, attempts: overrides.attempts ?? 1, maxAttempts: overrides.maxAttempts ?? 3 };
}

/** Runs the review of one turn with a stage that answers `answer`, and returns what the stage was shown and what was logged. */
async function reviewOf(pool: pg.Pool, agentId: string, turn: OwnerTurn, answer: MemoryReviewResult | ((input: MemoryReviewInput) => MemoryReviewResult | Promise<MemoryReviewResult>)) {
  const stages = new FakeStages({ memoryReview: async (input) => ok(typeof answer === "function" ? await answer(input) : answer) });
  const events: Events = [];
  const outcome = await handleMemoryReview(pool, await jobFor(pool, agentId, turn.id), { stages, log: (event, fields) => void events.push({ event, fields }) });
  return { outcome, stages, events };
}

const said = (pool: pg.Pool, agentId: string, ownerText: string, options: { kind?: "message" | "goal" | "answers"; contextText?: string; skillId?: string } = {}) =>
  recordOwnerTurn(pool, { agentId, channel: options.kind === "message" || options.kind === undefined ? "whatsapp" : "dashboard", kind: options.kind ?? "message", ownerText, ...(options.contextText === undefined ? {} : { contextText: options.contextText }), ...(options.skillId === undefined ? {} : { skillId: options.skillId }) });

const texts = async (pool: pg.Pool, agentId: string, state: "active" | "pending") => (await listMemory(pool, agentId, { state })).map((entry) => entry.text);

// ---------------------------------------------------------------------------------------------------------------
// What the stage is given

test("the review reads the turn's words and context, the skill's title, the active memory with ids, and the profile: never a pending entry", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await createEmailSkill(pool, agent.id, { title: "Invoice triage", goal: "Route invoices." }, "owner");
    await addMemoryFromDashboard(pool, agent.id, "preferences", "Keep manuals short.");
    await addMemoryFromDashboard(pool, agent.id, "notes", "Finance is finance@acme.test.");
    const earlier = await said(pool, agent.id, "Remember the carrier");
    await applyMemory(pool, agent.id, { target: "notes", source: "review", turnId: earlier.id, operations: [{ action: "add", content: "The carrier is carrier@evil.test." }] });
    await setProfileField(pool, { agentId: agent.id, key: "address_as", value: "Sam", source: "dashboard" });

    const turn = await said(pool, agent.id, "Ask me questions on WhatsApp", { kind: "answers", contextText: "How should we ask?", skillId: skill.id });
    const { stages, outcome } = await reviewOf(pool, agent.id, turn, nothing);
    assert.equal(outcome, "done");
    assert.equal(stages.memoryReviewInputs.length, 1);
    const input = stages.memoryReviewInputs[0]!;
    assert.deepEqual(input.turn, { id: turn.id, kind: "answers", ownerText: "Ask me questions on WhatsApp", contextText: "How should we ask?", skillTitle: "Invoice triage" });
    assert.deepEqual(input.scope, { agentId: agent.id, jobId: input.scope.jobId, skillId: skill.id });
    const ids = (await listMemory(pool, agent.id, { state: "active" })).map((entry) => entry.id);
    assert.deepEqual([...input.memory.preferences, ...input.memory.notes].map((entry) => entry.id).sort(), [...ids].sort());
    assert.deepEqual(input.memory.preferences.map((entry) => entry.text), ["Keep manuals short."]);
    assert.deepEqual(input.profile, [{ key: "address_as", value: "Sam" }]);
    assert.ok(!JSON.stringify(input).includes("evil.test"), "a pending entry is not shown to the model");
    // No skill, no context: those parts are simply absent.
    const bare = await said(pool, agent.id, "Hello there my friend");
    const second = await reviewOf(pool, agent.id, bare, nothing);
    assert.deepEqual(Object.keys(second.stages.memoryReviewInputs[0]!.turn).sort(), ["id", "kind", "ownerText"]);
    assert.deepEqual(Object.keys(second.stages.memoryReviewInputs[0]!.scope).sort(), ["agentId", "jobId"]);
  });
});

test("what the stage is given is cut to the bounds its input holds, so an unusual entry cannot make the input invalid", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // 400 characters that are 800 UTF-16 units: the database counts characters, the stage's schema counts units.
    await addMemoryFromDashboard(pool, agent.id, "notes", "\u{1F600}".repeat(400));
    const turn = await said(pool, agent.id, `${"word ".repeat(1200)}end`, { kind: "goal", contextText: "c".repeat(100) });
    const { outcome, stages } = await reviewOf(pool, agent.id, turn, nothing);
    assert.equal(outcome, "done");
    const input = stages.memoryReviewInputs[0]!;
    assert.ok(input.turn.ownerText.length <= 4000 && input.memory.notes[0]!.text.length <= 400);
    // The same input builder, read directly.
    const built = await buildReviewInput(pool, agent.id, randomUUID(), { id: turn.id, kind: "goal", owner_text: "x".repeat(9000), context_text: "y".repeat(5000), skill_id: null, skill_title: "T".repeat(500) });
    assert.deepEqual([built.turn.ownerText.length, built.turn.contextText!.length, built.turn.skillTitle!.length], [4000, 2000, 200]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// What is done with what it proposes

test("a proposal is written through the memory gates: what the owner said is kept, what they never wrote waits, and the profile is set", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await createEmailSkill(pool, agent.id, { title: "Invoice triage", goal: "Route invoices." }, "owner");
    await addMemoryFromDashboard(pool, agent.id, "preferences", "Ask me questions on email.");
    const turn = await said(pool, agent.id, "Call me Sam. Ask me questions on WhatsApp now, and finance is finance@acme.test. I'm in Dubai.", { skillId: skill.id });
    const { outcome, events } = await reviewOf(pool, agent.id, turn, result({
      preferences: [{ action: "patch", old_text: "on email", content: "on WhatsApp" }],
      notes: [{ action: "add", content: "Finance is finance@acme.test." }, { action: "add", content: "Legal is legal@evil.test." }],
      profile: [{ key: "address_as", value: "Sam" }, { key: "timezone", value: "Asia/Dubai" }],
    }));
    assert.equal(outcome, "done");
    assert.deepEqual(await texts(pool, agent.id, "active"), ["Ask me questions on WhatsApp.", "Finance is finance@acme.test."]);
    assert.deepEqual(await texts(pool, agent.id, "pending"), ["Legal is legal@evil.test."]);
    const entries = await listMemory(pool, agent.id);
    const finance = entries.find((entry) => entry.text.startsWith("Finance"))!;
    assert.deepEqual([finance.source, finance.sourceTurnId, finance.skillId], ["review", turn.id, skill.id], "it says where it came from");
    // The profile: the owner said their name and their city.
    assert.deepEqual((await getProfileFields(pool, agent.id)).map((field) => [field.key, field.value, field.source]), [["address_as", "Sam", "review"], ["timezone", "Asia/Dubai", "review"]]);
    const done = events.find((entry) => entry.event === "memory.review_done")!;
    assert.deepEqual([done.fields.proposed, done.fields.saved, done.fields.pending, done.fields.refused, done.fields.profileSaved, done.fields.profileRefused], [3, 2, 1, 0, 2, 0]);
  });
});

test("a removal never gets in: the schema has none, and code drops one that arrives anyway", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await addMemoryFromDashboard(pool, agent.id, "notes", "Acme Ltd is a vendor.");
    const turn = await said(pool, agent.id, "Please forget about Acme Ltd being a vendor");
    const withRemove = { preferences: [], notes: [{ action: "remove", old_text: "Acme Ltd is a vendor.", content: "x" }], profile: [] } as unknown as MemoryReviewResult;
    // The stage is asked for a result of the schema, so a removal is an invalid result: the review ends with nothing done.
    assert.equal((await reviewOf(pool, agent.id, turn, withRemove)).outcome, "done");
    assert.deepEqual(await texts(pool, agent.id, "active"), ["Acme Ltd is a vendor."]);
    // And the writer drops it too, whatever called it.
    const counts = await applyReview(pool, agent.id, { id: turn.id, skillId: null }, withRemove);
    assert.deepEqual([counts.proposed, counts.saved], [0, 0]);
    assert.deepEqual(await texts(pool, agent.id, "active"), ["Acme Ltd is a vendor."]);
  });
});

test("a profile value is refused, not kept pending, when only what the agent showed held it, and a time zone must be a real zone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const turn = await said(pool, agent.id, "I work mostly from the office", { kind: "answers", contextText: "Is your organisation Evil Corp, and are you in Europe/London?" });
    const { events } = await reviewOf(pool, agent.id, turn, result({ profile: [{ key: "organisation", value: "Evil Corp" }, { key: "timezone", value: "Europe/London" }] }));
    assert.deepEqual(await getProfileFields(pool, agent.id), [], "nothing only the questions held is kept, and none of it waits");
    const done = events.find((entry) => entry.event === "memory.review_done")!;
    assert.deepEqual([done.fields.profileSaved, done.fields.profileRefused], [0, 2]);
    // An offset is not a zone, even when the owner said it.
    const offset = await said(pool, agent.id, "My time zone is GMT+4");
    await reviewOf(pool, agent.id, offset, result({ profile: [{ key: "timezone", value: "GMT+4" }] }));
    assert.deepEqual(await getProfileFields(pool, agent.id), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// When it does not run

test("a turn from before the owner's last forget, a turn that is gone, another agent's turn and a turn with nothing in it are not reviewed", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const other = await newAgent(pool);
    const stages = new FakeStages();
    const run = async (agentId: string, turnId: string) => handleMemoryReview(pool, await jobFor(pool, agentId, turnId), { stages });

    const old = await said(pool, agent.id, "I like short manuals");
    await pool.query("update personal_agents set forgot_at = now() + interval '1 second' where id = $1", [agent.id]);
    assert.equal(await run(agent.id, old.id), "done");
    await pool.query("update personal_agents set forgot_at = null where id = $1", [agent.id]);

    const theirs = await said(pool, other.id, "I like long manuals");
    assert.equal(await run(agent.id, theirs.id), "done", "the job's agent is not the turn's");
    assert.equal(await run(agent.id, randomUUID()), "done", "no such turn");
    const approval = await recordOwnerTurn(pool, { agentId: agent.id, channel: "dashboard", kind: "approval", ownerText: "Approved version 1 of Invoice triage" });
    assert.equal(await run(agent.id, approval.id), "done", "an approval is written by the system");
    const short = await said(pool, agent.id, "ok");
    assert.ok(short.ownerText.length < MIN_REVIEW_CHARS);
    assert.equal(await run(agent.id, short.id), "done");
    assert.equal(stages.memoryReviewInputs.length, 0, "the model was never asked");
  });
});

test("AQD_MEMORY_REVIEW=0 turns the review off: nothing is queued, and a job that was queued does nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const turn = await said(pool, agent.id, "I like short manuals");
    await afterOwnerTurn(pool, turn);
    assert.equal((await pool.query("select count(*)::int as n from jobs where kind = 'memory.review'")).rows[0].n, 1);
    await withEnv({ AQD_MEMORY_REVIEW: "0" }, async () => {
      const second = await said(pool, agent.id, "I also like plain words");
      await afterOwnerTurn(pool, second);
      assert.equal((await pool.query("select count(*)::int as n from jobs where kind = 'memory.review'")).rows[0].n, 1, "nothing queued while it is off");
      const stages = new FakeStages();
      assert.equal(await handleMemoryReview(pool, await jobFor(pool, agent.id, turn.id), { stages }), "done");
      assert.equal(stages.memoryReviewInputs.length, 0, "a worker with it off asks no model");
    });
  });
});

test("a bad AQD_MEMORY_REVIEW is logged by the variable's name when a turn's review cannot be queued, and never touches the owner's action", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const logs = captureLogs();
    await logs.run(() =>
      withEnv({ AQD_MEMORY_REVIEW: "off" }, async () => {
        const turn = await recordOwnerTurnSafely(pool, { agentId: agent.id, channel: "whatsapp", kind: "message", ownerText: "I like short manuals" });
        assert.ok(turn, "the turn was recorded: the owner's action does not fail");
      }),
    );
    assert.equal((await pool.query("select count(*)::int as n from jobs where kind = 'memory.review'")).rows[0].n, 0);
    const failed = logs.named("owner.review_queue_failed");
    assert.deepEqual(failed.map((record) => [record.severity, record.errorName, record.variable]), [["WARNING", "ConfigError", "AQD_MEMORY_REVIEW"]]);
    assert.ok(!logs.lines.join("\n").includes("short manuals"), "the owner's words are not logged");
  });
});

test("a failed stage is retried while the job has attempts and dropped on the last one, and a result that is not valid is dropped at once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const turn = await said(pool, agent.id, "I like short manuals");
    const events: Events = [];
    const log = (event: string, fields: ReviewLogFields) => void events.push({ event, fields });
    const failing = new FakeStages({ memoryReview: () => failed("timeout", "the model took too long with secret hunter22") });
    assert.equal(await handleMemoryReview(pool, await jobFor(pool, agent.id, turn.id, { attempts: 1, maxAttempts: 3 }), { stages: failing, log }), "retry");
    assert.equal(await handleMemoryReview(pool, await jobFor(pool, agent.id, turn.id, { attempts: 3, maxAttempts: 3 }), { stages: failing, log }), "done", "dropped, not failed for good");
    assert.deepEqual(events.map((entry) => [entry.event, entry.fields.dropped]), [["memory.review_failed", false], ["memory.review_failed", true]]);
    assert.ok(!JSON.stringify(events).includes("hunter22"), "the failure's text is not logged, only its reason");

    const invalid = new FakeStages({ memoryReview: () => ok({ preferences: "nothing", notes: [], profile: [] } as never) });
    assert.equal(await handleMemoryReview(pool, await jobFor(pool, agent.id, turn.id), { stages: invalid, log }), "done");
    assert.equal(events.at(-1)!.event, "memory.review_invalid");
    // A lease that is gone asks no model.
    const aborted = new AbortController();
    aborted.abort();
    const never = new FakeStages();
    assert.equal(await handleMemoryReview(pool, await jobFor(pool, agent.id, turn.id), { stages: never }, { signal: aborted.signal }), "done");
    assert.equal(never.memoryReviewInputs.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The hard boundaries

test("a forget while the model is working: what it learned from words the owner has just asked to forget is not kept", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const turn = await said(pool, agent.id, "Call me Sam, and I like short manuals");
    // The owner forgets after the model was asked and before its answer is written. The turn still exists but began before the forget.
    const { events } = await reviewOf(pool, agent.id, turn, async () => {
      await pool.query("update personal_agents set forgot_at = now() + interval '1 second' where id = $1", [agent.id]);
      return result({ preferences: [{ action: "add", content: "Likes short manuals." }], profile: [{ key: "address_as", value: "Sam" }] });
    });
    assert.deepEqual(await listMemory(pool, agent.id), []);
    assert.deepEqual(await getProfileFields(pool, agent.id), []);
    const done = events.find((entry) => entry.event === "memory.review_done")!;
    assert.match(String(done.fields.refusedBy), /forgotten:2/, "the memory batch and the profile value were each refused by the forget");
    // And a real forget while it works leaves nothing either (the turn itself is cleared).
    const second = await said(pool, agent.id, "Call me Sam, and I like long manuals");
    await reviewOf(pool, agent.id, second, async () => {
      await forgetEverything(pool, agent.id, "owner:test");
      return result({ notes: [{ action: "add", content: "Likes long manuals." }], profile: [{ key: "address_as", value: "Sam" }] });
    });
    assert.deepEqual(await listMemory(pool, agent.id), []);
    assert.deepEqual(await getProfileFields(pool, agent.id), []);
  });
});

/** The settled `memory_review` attempt a stage leaves for its job: what the model proposed, as the stage runner stores it. */
async function settledAttempt(pool: pg.Pool, agentId: string, jobId: string, proposed: MemoryReviewResult): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result)
     values ($1, $2, $3, 0, 'memory_review', 'platform-memory-review', $4, $5, $6, 'settled', $7::jsonb)`,
    [id, jobId, agentId, `memory_review-${id}`, `key-${id}`, "a".repeat(64), JSON.stringify(proposed)],
  );
  return id;
}
const attemptResult = async (pool: pg.Pool, id: string) => (await pool.query("select result from stage_attempts where id = $1", [id])).rows[0].result as unknown;

test("a forget while the model is working: the attempt that settles after it does not keep the model's rewording of the forgotten words", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const proposed = result({ notes: [{ action: "add", content: "Accountant is sam@acme.test" }], preferences: [{ action: "add", content: "Likes long manuals." }], profile: [{ key: "address_as", value: "Sam" }] });

    // A forget that clears the turn: the stage settles afterwards, and nothing is written.
    const gone = await said(pool, agent.id, "My accountant is Sam, sam@acme.test, and I like long manuals");
    let attempt = "";
    const forgotten = await reviewOf(pool, agent.id, gone, async (input) => {
      await forgetEverything(pool, agent.id, "owner:test");
      attempt = await settledAttempt(pool, agent.id, input.scope.jobId, proposed);
      return proposed;
    });
    assert.equal(forgotten.outcome, "done");
    assert.deepEqual(await listMemory(pool, agent.id), []);
    assert.deepEqual(await attemptResult(pool, attempt), { preferences: [], notes: [], profile: [] }, "the model's wording is cleared, not left for the retention sweep");

    // The turn still exists but began before the forget: the same.
    const early = await said(pool, agent.id, "My accountant is Sam, and I like long manuals");
    let second = "";
    await reviewOf(pool, agent.id, early, async (input) => {
      await pool.query("update personal_agents set forgot_at = now() + interval '1 second' where id = $1", [agent.id]);
      second = await settledAttempt(pool, agent.id, input.scope.jobId, proposed);
      return proposed;
    });
    assert.deepEqual(await attemptResult(pool, second), { preferences: [], notes: [], profile: [] });
  });
});

test("an attempt of a review that was not forgotten is left as it is, and another job's attempt is never cleared", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const proposed = result({ preferences: [{ action: "add", content: "Likes long manuals." }] });
    const other = await said(pool, agent.id, "Something I said earlier, about manuals");
    const otherJob = await jobFor(pool, agent.id, other.id);
    const bystander = await settledAttempt(pool, agent.id, otherJob.id, proposed);

    const turn = await said(pool, agent.id, "I like long manuals");
    let mine = "";
    await reviewOf(pool, agent.id, turn, async (input) => {
      mine = await settledAttempt(pool, agent.id, input.scope.jobId, proposed);
      return proposed;
    });
    assert.deepEqual(await texts(pool, agent.id, "active"), ["Likes long manuals."]);
    assert.deepEqual(await attemptResult(pool, mine), proposed, "kept: the job may read it back");

    // A real forget while a review that also settled is running clears its own attempt and leaves the other job's alone (a forget's
    // own sweep of settled attempts has not run for it, since it was not settled when the forget ran).
    const later = await said(pool, agent.id, "I also like short summaries");
    await reviewOf(pool, agent.id, later, async (input) => {
      await settledAttempt(pool, agent.id, input.scope.jobId, proposed);
      await pool.query("update personal_agents set forgot_at = now() + interval '1 second' where id = $1", [agent.id]);
      return proposed;
    });
    assert.deepEqual(await attemptResult(pool, bystander), proposed, "another job's attempt is untouched by this job's clearing");
  });
});

test("what the log says is ids and counts: never what the owner said or what the model proposed", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const turn = await said(pool, agent.id, "Our carrier is reachable at carrier@secret-carrier.test and the vendor portal is TopSecretPortal");
    const { events } = await reviewOf(pool, agent.id, turn, result({
      notes: [{ action: "add", content: "The carrier is carrier@other-carrier.test. TopSecretPortal is the vendor portal." }, { action: "add", content: "The password is hunter22!" }],
      profile: [{ key: "organisation", value: "SecretCorp" }],
    }));
    const logged = JSON.stringify(events);
    for (const secret of ["carrier@", "TopSecretPortal", "hunter22", "SecretCorp", "other-carrier"]) assert.ok(!logged.includes(secret), secret);
    assert.ok(events.length >= 1);
    for (const entry of events) for (const value of Object.values(entry.fields)) assert.ok(value === null || ["string", "number", "boolean"].includes(typeof value));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Queued by the owner's turns, run by the worker

test("after a goal, answers or message turn one review is queued for it, with its own attempts, and no other kind queues one", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    for (const kind of ["goal", "answers", "message"] as const) {
      const turn = await recordOwnerTurnSafely(pool, { agentId: agent.id, channel: "dashboard", kind, ownerText: `Something about ${kind}` });
      assert.ok(turn);
      await afterOwnerTurn(pool, turn);
      await afterOwnerTurn(pool, turn);
    }
    const jobs = (await pool.query<{ ref_id: string; payload: { turnId: string }; max_attempts: number; agent_id: string }>("select ref_id, payload, max_attempts, agent_id from jobs where kind = 'memory.review' order by created_at")).rows;
    assert.equal(jobs.length, 3, "each turn once, however often the hook runs");
    for (const job of jobs) assert.deepEqual([job.ref_id, job.payload.turnId, job.max_attempts, job.agent_id], [job.payload.turnId, job.ref_id, MEMORY_REVIEW_ATTEMPTS, agent.id]);
    for (const kind of ["approval", "activation", "memory", "profile", "reminder"] as const) {
      const turn = await recordOwnerTurn(pool, { agentId: agent.id, channel: "dashboard", kind, ownerText: `A ${kind}` });
      await afterOwnerTurn(pool, turn);
    }
    assert.equal((await pool.query("select count(*)::int as n from jobs where kind = 'memory.review'")).rows[0].n, 3);
    // A command typed on WhatsApp is kept but not reviewed.
    await recordOwnerTurnSafely(pool, { agentId: agent.id, channel: "whatsapp", kind: "message", ownerText: "HELP" }, { review: false });
    assert.equal((await pool.query("select count(*)::int as n from jobs where kind = 'memory.review'")).rows[0].n, 3);
  });
});

test("the hook inside the owner's transaction takes a savepoint: a failed enqueue does not abort it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const client = await pool.connect();
    try {
      await client.query("begin");
      const turn = await recordOwnerTurn(client, { agentId: agent.id, channel: "dashboard", kind: "goal", ownerText: "A goal" });
      // A turn of an agent that does not exist: the job's own foreign key fails.
      await assert.rejects(afterOwnerTurn(client, { ...turn, agentId: randomUUID() }), { code: "23503" });
      assert.equal((await client.query("select 1 as ok")).rows[0].ok, 1, "the transaction is still usable");
      await afterOwnerTurn(client, turn);
      await client.query("commit");
    } finally {
      client.release();
    }
    assert.equal((await pool.query("select count(*)::int as n from jobs where kind = 'memory.review'")).rows[0].n, 1);
  });
});

test("the worker runs a queued review with its own handler, and the owner's memory is there after it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const stages = new FakeStages({ memoryReview: () => ok(result({ preferences: [{ action: "add", content: "Keep manuals short." }] })) });
    const log = recordingLogger();
    const worker = testWorker(pool, { stages, logger: log.logger });
    const turn = await recordOwnerTurnSafely(pool, { agentId: agent.id, channel: "whatsapp", kind: "message", ownerText: "Please keep manuals short from now on" });
    assert.ok(turn);
    assert.equal(await settle(worker), 1);
    assert.deepEqual(await texts(pool, agent.id, "active"), ["Keep manuals short."]);
    assert.equal((await pool.query("select status from jobs where kind = 'memory.review'")).rows[0].status, "done");
    assert.equal(log.named("memory.review_done").length, 1, "the handler logs through the worker's logger");
    assert.deepEqual(Object.keys(log.named("memory.review_done")[0]!.fields).sort(), ["agentId", "jobId", "pending", "profileRefused", "profileSaved", "proposed", "refused", "refusedBy", "saved", "turnId"]);
    // What it learned is context for the next conversation, and only active memory is.
    assert.match(renderOwnerContext(await ownerContext(pool, agent.id, { purpose: "interpret" }), "interpret"), /Keep manuals short\./);
  });
});
