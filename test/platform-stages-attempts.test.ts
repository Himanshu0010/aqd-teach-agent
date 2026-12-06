// The attempt lifecycle of the stage runner: freezing, reattaching after a timeout, terminal failures, the idempotency
// key, the compare-and-set commit, deliberate cancellation, and owner isolation. Real PostgreSQL, real Flue runtime,
// scripted model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { AgentInstanceExistsError, AgentRunError, init, SubmissionConflictError, type AgentReply } from "@flue/runtime";
import type { Pool } from "pg";
import * as v from "valibot";
import { withLogContext } from "../lib/log";
import { digestOf } from "../lib/platform/digest";
import { platformAgent, startPlatformFlue } from "../lib/platform/flue";
import { ClassifyInput } from "../lib/platform/stage-io";
import { attemptKey, createPlatformStages, DEFAULT_STAGE_BUDGETS, StageInputError } from "../lib/platform/stages";
import { callTool, gate } from "./fixtures/platform-stage-faux";
import { attemptsOf, faux, skip, stopRuntime, waitFor, withStages } from "./fixtures/platform-stage-harness";
import { classification, classifyInput, findings, manual, researchInput, seedStageJob, synthesisInput } from "./fixtures/platform-stage-inputs";
import { newAgent } from "./helpers/platform-fixtures";

after(stopRuntime);

const classified = () => callTool("save_classification", classification());

/** Inserts the frozen attempt row a crashed call would have left, so the next call has to pick it up. */
async function insertFrozen(pool: import("pg").Pool, seed: { agentId: string; jobId: string }, input: ClassifyInput, seq = 1) {
  const id = randomUUID();
  const digest = digestOf(v.parse(ClassifyInput, input));
  await pool.query(
    `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest)
     values ($1, $2, $3, 0, 'classify', 'platform-classify-mail', $4, $5, $6)`,
    [id, seed.jobId, seed.agentId, `classify-${id}`, attemptKey("classify", seed.jobId, digest, seq), digest],
  );
  return { id, instanceId: `classify-${id}`, key: attemptKey("classify", seed.jobId, digest, seq) };
}

/** The Flue submission as the runtime recorded it: resolves with its reply, or rejects with the AgentRunError that settled it. */
const settlementOf = (instanceId: string, submissionId: string): Promise<AgentReply> =>
  init(platformAgent("platform-classify-mail"), { id: instanceId }).read(submissionId, { signal: AbortSignal.timeout(10_000) });

const isAborted = (error: unknown) => error instanceof AgentRunError && error.outcome === "aborted";

/** The same pool, except that `before` runs ahead of every statement: the way to make something happen between two statements of a call. */
function withHook(pool: Pool, before: (sql: string, params: unknown[]) => Promise<void>): Pool {
  return new Proxy(pool, {
    get(target, property) {
      if (property === "query") {
        return async (sql: string, params: unknown[]) => {
          await before(sql, params);
          return target.query(sql, params);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const stageSignal = (body: string) => ({ kind: "signal" as const, type: "aqd.stage", body });

test("the default budgets are 25 s for classify, 4 min for research, 6 min for synthesis, 2 min for interpret, 90 s for memory review, 3 min for the summary", () => {
  assert.equal(DEFAULT_STAGE_BUDGETS.classify, 25_000);
  assert.equal(DEFAULT_STAGE_BUDGETS.research, 240_000);
  assert.equal(DEFAULT_STAGE_BUDGETS.synthesis, 360_000);
  assert.equal(DEFAULT_STAGE_BUDGETS.interpret, 120_000);
  assert.equal(DEFAULT_STAGE_BUDGETS.memory_review, 90_000);
  assert.equal(DEFAULT_STAGE_BUDGETS.owner_summary, 180_000);
  assert.ok(Object.isFrozen(DEFAULT_STAGE_BUDGETS));
});

// ---------------------------------------------------------------------------------------------------------------
// Timeout and re-attachment

test("a read timeout leaves the attempt dispatched, and a second call re-attaches to the same submission without a second model call", { skip }, async () => {
  await withStages(async (stages, pool, events) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    const release = gate();
    faux.setResponses([
      async () => {
        await release.wait;
        return classified();
      },
    ]);
    const callsBefore = faux.state.callCount;

    const first = await stages.classify(input);
    assert.ok(!first.ok);
    assert.equal(first.reason, "timeout");
    assert.ok(first.attemptId);
    const [dispatched] = await attemptsOf(pool, seed.jobId);
    assert.equal(dispatched.status, "dispatched", "a timeout stops only the wait");
    assert.equal(dispatched.id, first.attemptId);
    const submissionId = dispatched.receipt.submissionId;
    assert.match(submissionId, /^sub_/);

    release.open();
    const patient = createPlatformStages({ db: pool, budgets: { classify: 10_000 }, onStage: (event) => events.push(event) });
    const second = await patient.classify(input);
    assert.ok(second.ok, second.ok ? "" : second.detail);
    assert.equal(second.attemptId, first.attemptId);
    assert.deepEqual(second.value, classification());

    const rows = await attemptsOf(pool, seed.jobId);
    assert.equal(rows.length, 1, "no second attempt");
    assert.equal(rows[0].status, "settled");
    assert.equal(rows[0].receipt.submissionId, submissionId, "the same submission");
    assert.equal(faux.state.callCount - callsBefore, 1, "one model call in total");
    assert.deepEqual(events.map((event) => [event.outcome, event.reattached]), [["timeout", false], ["settled", true]]);
  }, { budgets: { classify: 150 } });
});

// ---------------------------------------------------------------------------------------------------------------
// Terminal failures

test("a terminal Flue failure marks the attempt failed, and the next call with the same input starts a new attempt with a new key", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    process.env.PLATFORM_CLASSIFY_MODEL = "no-such-provider/model";
    try {
      const first = await stages.classify(input);
      assert.ok(!first.ok);
      assert.equal(first.reason, "model_error");
      assert.ok(first.detail.length > 0 && first.detail.length <= 300);
    } finally {
      delete process.env.PLATFORM_CLASSIFY_MODEL;
    }
    faux.setResponses([classified()]);
    const second = await stages.classify(input);
    assert.ok(second.ok, second.ok ? "" : second.detail);

    const rows = await attemptsOf(pool, seed.jobId);
    assert.deepEqual(rows.map((row) => row.status), ["failed", "settled"]);
    assert.match(rows[0].error, /^model_error: /);
    assert.notEqual(rows[0].idempotency_key, rows[1].idempotency_key);
    assert.notEqual(rows[0].instance_id, rows[1].instance_id);
    assert.equal(rows[1].idempotency_key, attemptKey("classify", seed.jobId, rows[1].input_digest, 2));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The idempotency key

test("Flue rejects a changed payload under the same idempotency key with a 409 submission_conflict", { skip }, async () => {
  await startPlatformFlue();
  const agent = platformAgent("platform-classify-mail");
  const initialData = { attemptId: randomUUID(), scope: { agentId: randomUUID(), skillId: randomUUID(), jobId: randomUUID() }, eventId: randomUUID(), versionId: randomUUID(), categoryIds: ["invoice"] };
  const signal = (body: string) => ({ kind: "signal" as const, type: "aqd.stage", body });
  faux.setResponses([classified()]);
  const instance = `conflict-${randomUUID()}`;
  const receipt = await init(agent, { id: instance, uid: null }).dispatch({ message: signal('{"task":"a"}'), initialData, idempotencyKey: "same-key" });

  const same = await init(agent, { id: instance }).dispatch({ message: signal('{"task":"a"}'), initialData, idempotencyKey: "same-key" });
  assert.equal(same.submissionId, receipt.submissionId);
  assert.equal(same.deduplicated, true);

  await assert.rejects(
    init(agent, { id: instance }).dispatch({ message: signal('{"task":"b"}'), initialData, idempotencyKey: "same-key" }),
    (error: Error) => error instanceof SubmissionConflictError && (error as SubmissionConflictError & { type: string }).type === "submission_conflict",
  );
});

test("a conflicting submission under an attempt's key surfaces as a failed attempt naming submission_conflict, and the retry recovers", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    const frozen = await insertFrozen(pool, seed, input);
    // Something else already holds this key on this attempt's instance, with a different payload.
    faux.setResponses([classified()]);
    await startPlatformFlue();
    await init(platformAgent("platform-classify-mail"), { id: frozen.instanceId, uid: null }).dispatch({
      message: { kind: "signal", type: "aqd.stage", body: '{"task":"something else"}' },
      initialData: { attemptId: frozen.id, scope: seed.scope, eventId: input.eventId, versionId: input.versionId, categoryIds: ["invoice"] },
      idempotencyKey: frozen.key,
    });

    const first = await stages.classify(input);
    assert.ok(!first.ok);
    assert.equal(first.reason, "model_error");
    assert.match(first.detail, /submission_conflict/);
    assert.equal(first.attemptId, frozen.id);

    faux.setResponses([classified()]);
    const second = await stages.classify(input);
    assert.ok(second.ok, second.ok ? "" : second.detail);
    const rows = await attemptsOf(pool, seed.jobId);
    assert.deepEqual(rows.map((row) => row.status), ["failed", "settled"]);
    assert.match(rows[0].error, /submission_conflict/);
  });
});

test("a call that finds an attempt whose receipt was lost redispatches the same request and converges on the same submission", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    faux.setResponses([classified()]);
    const callsBefore = faux.state.callCount;
    const first = await stages.classify(input);
    assert.ok(first.ok);
    const [original] = await attemptsOf(pool, seed.jobId);

    // As after a crash between Flue admitting the dispatch and the receipt being saved. Flue's keyed replay answers the
    // first dispatch (create-only, same key) with the existing submission; the AgentInstanceExistsError path is the next test.
    await pool.query("update stage_attempts set status = 'frozen', receipt = null, result = null where id = $1", [first.attemptId]);
    const again = await stages.classify(input);
    assert.ok(again.ok, again.ok ? "" : again.detail);
    assert.equal(again.attemptId, first.attemptId);
    assert.deepEqual(again.value, first.value);

    const [row] = await attemptsOf(pool, seed.jobId);
    assert.equal(row.status, "settled");
    assert.equal(row.receipt.submissionId, original.receipt.submissionId, "the same submission");
    assert.equal(faux.state.callCount - callsBefore, 1, "Flue deduplicated on the key: no second model call");
  });
});

test("an attempt frozen but never dispatched is dispatched by the next call, on the same row", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    const frozen = await insertFrozen(pool, seed, input);
    faux.setResponses([classified()]);
    const result = await stages.classify(input);
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.equal(result.attemptId, frozen.id);
    assert.equal((await attemptsOf(pool, seed.jobId)).length, 1);
  });
});

test("an attempt records the trace of the job that froze it", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    faux.setResponses([classified()]);
    const result = await withLogContext({ traceId: "trace-of-the-mail" }, () => stages.classify(classifyInput(seed.scope)));
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.deepEqual((await pool.query("select trace_id from stage_attempts where id = $1", [result.attemptId])).rows, [{ trace_id: "trace-of-the-mail" }]);
  });
});

test("concurrent calls with the same input share one attempt, one submission, and one result", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    faux.setResponses([classified()]);
    const callsBefore = faux.state.callCount;
    const [a, b] = await Promise.all([stages.classify(input), stages.classify(input)]);
    assert.ok(a.ok && b.ok);
    assert.equal(a.attemptId, b.attemptId);
    assert.deepEqual(a.value, b.value);
    assert.equal((await attemptsOf(pool, seed.jobId)).length, 1);
    assert.equal(faux.state.callCount - callsBefore, 1);
  });
});

test("a receipt pointing at a Flue instance that no longer exists fails the attempt so the next call starts afresh", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    const frozen = await insertFrozen(pool, seed, input);
    await pool.query("update stage_attempts set status = 'dispatched', receipt = $2::jsonb where id = $1", [frozen.id, JSON.stringify({ uid: "inst_gone", submissionId: "sub_gone" })]);
    const first = await stages.classify(input);
    assert.ok(!first.ok);
    assert.equal(first.reason, "model_error");
    assert.match(first.detail, /no longer exists/);

    faux.setResponses([classified()]);
    const second = await stages.classify(input);
    assert.ok(second.ok);
    assert.notEqual(second.attemptId, frozen.id);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Compare-and-set commit and cancellation

test("an attempt superseded before it commits returns superseded and keeps no result", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    faux.setResponses([
      async () => {
        // Another process supersedes the attempt while the model is still answering.
        await pool.query("update stage_attempts set status = 'superseded' where job_id = $1", [seed.jobId]);
        return classified();
      },
    ]);
    const result = await stages.classify(classifyInput(seed.scope));
    assert.ok(!result.ok);
    assert.equal(result.reason, "superseded");
    const [row] = await attemptsOf(pool, seed.jobId);
    assert.equal(row.status, "superseded");
    assert.equal(row.result, null);
  });
});

test("cancelAttempt supersedes the attempt and aborts its Flue instance, and only for the owner of the attempt", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const stranger = await newAgent(pool);
    const input = classifyInput(seed.scope);
    const release = gate();
    faux.setResponses([
      async () => {
        await release.wait;
        return classified();
      },
    ]);
    const patient = createPlatformStages({ db: pool, budgets: { classify: 10_000 } });
    const pending = patient.classify(input);
    const row = await waitFor(async () => (await attemptsOf(pool, seed.jobId))[0]?.status === "dispatched" && (await attemptsOf(pool, seed.jobId))[0]);

    assert.equal(await stages.cancelAttempt(row.id, stranger.id), false, "another agent cannot cancel it");
    assert.equal((await attemptsOf(pool, seed.jobId))[0].status, "dispatched");
    assert.equal(await stages.cancelAttempt(randomUUID(), seed.agentId), false, "unknown attempt");

    assert.equal(await stages.cancelAttempt(row.id, seed.agentId), true);
    release.open();
    // The abort reached Flue: the submission settles as aborted, not as the completed reply the released model produced.
    await assert.rejects(settlementOf(row.instance_id, row.receipt.submissionId), isAborted);
    const result = await pending;
    assert.ok(!result.ok);
    assert.equal(result.reason, "superseded");
    const [after] = await attemptsOf(pool, seed.jobId);
    assert.equal(after.status, "superseded");
    assert.equal(after.result, null);
    assert.equal(await stages.cancelAttempt(row.id, seed.agentId), false, "already closed");

    // Cancelling does not poison the input: the next call is a new attempt.
    faux.setResponses([classified()]);
    const retry = await stages.classify(input);
    assert.ok(retry.ok, retry.ok ? "" : retry.detail);
    assert.notEqual(retry.attemptId, row.id);
  });
});

test("an attempt cancelled while its dispatch is in flight aborts the late submission and never saves its receipt", { skip }, async () => {
  await withStages(async (_stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    const release = gate();
    faux.setResponses([
      async () => {
        await release.wait;
        return classified();
      },
    ]);
    let submissionId = "";
    let instanceId = "";
    // Between Flue admitting the dispatch and the runner saving the receipt, something else supersedes the attempt.
    const racing = withHook(pool, async (sql, params) => {
      if (!sql.includes("set status = 'dispatched'")) return;
      submissionId = (JSON.parse(params[2] as string) as { submissionId: string }).submissionId;
      instanceId = (await pool.query<{ instance_id: string }>("select instance_id from stage_attempts where id = $1", [params[0]])).rows[0]!.instance_id;
      await pool.query("update stage_attempts set status = 'superseded' where id = $1", [params[0]]);
    });
    const result = await createPlatformStages({ db: racing, budgets: { classify: 10_000 } }).classify(input);
    assert.ok(!result.ok);
    assert.equal(result.reason, "superseded");
    const [row] = await attemptsOf(pool, seed.jobId);
    assert.equal(row.status, "superseded");
    assert.equal(row.receipt, null, "a receipt for a closed attempt is not saved");
    assert.match(submissionId, /^sub_/);

    // The late submission was told to stop: once the model answers, Flue settles it as aborted.
    release.open();
    await assert.rejects(settlementOf(instanceId, submissionId), isAborted);
  });
});

test("a create-only dispatch that finds the instance already there redispatches the same request under the same key", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    const frozen = await insertFrozen(pool, seed, input);
    const agent = platformAgent("platform-classify-mail");
    await startPlatformFlue();

    // Something else created this attempt's instance first, under a key of its own, with the attempt's frozen data.
    const initialData = { attemptId: frozen.id, scope: seed.scope, eventId: input.eventId, versionId: input.versionId, categoryIds: ["invoice"] };
    faux.setResponses([classified(), classified()]);
    const before = faux.state.callCount;
    const earlier = await init(agent, { id: frozen.instanceId, uid: null }).dispatch({ message: stageSignal('{"task":"earlier"}'), initialData, idempotencyKey: "created-by-someone-else" });
    await settlementOf(frozen.instanceId, earlier.submissionId);

    // That is the case Flue refuses a create-only dispatch for, so the runner has to take the second branch.
    await assert.rejects(
      init(agent, { id: frozen.instanceId, uid: null }).dispatch({ message: stageSignal('{"task":"probe"}'), initialData, idempotencyKey: "a-key-the-instance-has-not-seen" }),
      (error: unknown) => error instanceof AgentInstanceExistsError,
    );

    const result = await stages.classify(input);
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.equal(result.attemptId, frozen.id);
    const rows = await attemptsOf(pool, seed.jobId);
    assert.equal(rows.length, 1, "the same attempt row");
    assert.equal(rows[0].status, "settled");
    assert.notEqual(rows[0].receipt.submissionId, earlier.submissionId, "a submission of its own, on the existing instance");
    assert.equal(faux.state.callCount - before, 2, "the earlier submission and this one");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Inputs, owners, observers

test("an input that breaks its bounds is a caller bug: it throws StageInputError and freezes nothing", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    await assert.rejects(stages.classify({ ...classifyInput(seed.scope), categories: [] }), (error: Error) => error instanceof StageInputError && /Invalid classify stage input/.test(error.message));

    // Valid piece by piece, but far too much for one model call.
    const word = "x".repeat(30);
    const evidenceIds = (set: number) => Array.from({ length: 50 }, (_, index) => `${word}-${set}-${index}`);
    const pattern = (set: number, index: number) => ({ id: `pattern-${set}-${index}`, description: "d".repeat(600), evidenceIds: evidenceIds(set * 100 + index), counterexampleIds: [], support: 50 });
    const huge = Array.from({ length: 12 }, (_, set) => ({
      patterns: Array.from({ length: 30 }, (_unused, index) => pattern(set, index)),
      exceptions: [],
      gaps: [],
      outcomeNotes: [],
    }));
    const oversized = synthesisInput(seed.scope, { findings: huge });
    await assert.rejects(stages.synthesize(oversized), (error: Error) => error instanceof StageInputError && /Send smaller batches/.test(error.message));
    assert.equal((await attemptsOf(pool, seed.jobId)).length, 0);
  });
});

test("a job of another agent cannot be used: the attempt is never created and nothing is dispatched", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const stranger = await newAgent(pool);
    const callsBefore = faux.state.callCount;
    await assert.rejects(stages.classify(classifyInput({ ...seed.scope, agentId: stranger.id })), { code: "23503" });
    assert.equal((await attemptsOf(pool, seed.jobId)).length, 0);
    assert.equal(faux.state.callCount, callsBefore);
  });
});

test("the same input for two different jobs is two attempts", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const one = await seedStageJob(pool);
    const two = await seedStageJob(pool);
    faux.setResponses([classified(), classified()]);
    const a = await stages.classify(classifyInput(one.scope));
    const b = await stages.classify(classifyInput(two.scope));
    assert.ok(a.ok && b.ok);
    assert.notEqual(a.attemptId, b.attemptId);
  });
});

test("an observer that throws cannot change a stage's outcome, and the observer sees no content", { skip }, async () => {
  const seen: unknown[] = [];
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    faux.setResponses([callTool("save_findings", findings())]);
    const result = await stages.researchBatch(researchInput(seed.scope));
    assert.ok(result.ok);
    assert.equal(seen.length, 1);
    const text = JSON.stringify(seen);
    assert.ok(!text.includes("invoice"), "timings and outcomes only");
    // The model id and what it used (numbers only) are measurements, not content.
    assert.deepEqual(Object.keys(seen[0] as object).sort(), ["attemptId", "durationMs", "model", "outcome", "reattached", "stage", "usage"]);
    assert.ok(Object.values((seen[0] as { usage: Record<string, unknown> }).usage).every((value) => typeof value === "number"));
  }, {
    onStage: (event) => {
      seen.push(event);
      throw new Error("observer failure");
    },
  });
});

test("synthesis input with answered questions may produce a manual with no questions", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const input = synthesisInput(seed.scope, { previousQuestions: [{ id: "bank-details", prompt: "Bank details?" }], answers: { "bank-details": "review" } });
    faux.setResponses([callTool("save_manual", manual({ questions: [] }))]);
    const result = await stages.synthesize(input);
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.deepEqual(result.value.questions, []);
  });
});

test("a settled attempt records what the model used, as numbers and never any content, and cancelling a whole job aborts its open attempts", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope, { mail: { ...classifyInput(seed.scope).mail, text: "Wire EUR 640 to IBAN DE00 CANARY-USAGE" } });
    faux.setResponses([() => classified()]);
    const result = await stages.classify(input);
    assert.ok(result.ok);

    const usage = (await pool.query("select usage from stage_attempts where job_id = $1", [seed.jobId])).rows[0].usage as Record<string, unknown>;
    assert.ok(usage, "usage was recorded on the attempt");
    assert.deepEqual(Object.keys(usage).sort(), ["cacheRead", "cacheWrite", "cost", "failedTurns", "input", "modelMs", "output", "totalTokens", "turns"]);
    assert.ok(Object.values(usage).every((value) => typeof value === "number" && Number.isFinite(value)), "numbers only");
    assert.ok((usage.turns as number) >= 1, "at least the one model call");
    assert.ok(!JSON.stringify(usage).includes("CANARY-USAGE"));

    // Cancelling a job supersedes every open attempt it has and reports how many; one that is already settled is left alone.
    const other = await seedStageJob(pool);
    const frozen = await insertFrozen(pool, other, classifyInput(other.scope));
    assert.equal(await stages.cancelJobAttempts(other.jobId, other.agentId), 1);
    assert.equal((await pool.query("select status from stage_attempts where id = $1", [frozen.id])).rows[0].status, "superseded");
    assert.equal(await stages.cancelJobAttempts(other.jobId, other.agentId), 0, "nothing left open");
    assert.equal(await stages.cancelJobAttempts(seed.jobId, seed.agentId), 0, "a settled attempt is not cancelled");
    assert.equal(await stages.cancelJobAttempts(other.jobId, (await newAgent(pool)).id), 0, "another agent cannot cancel it");
  });
});
