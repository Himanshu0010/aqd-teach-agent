// Stage results: each stage's happy path and every way a result can be missing or invalid, against a real PostgreSQL
// schema and a real Flue runtime with a scripted model. Attempt lifecycle, subagents, runtime boot, and crash recovery
// are in platform-stages-attempts, -subagent, -flue, and -recovery.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { attemptKey } from "../lib/platform/stages";
import { callTool, fauxAssistantMessage, fauxToolCall, say } from "./fixtures/platform-stage-faux";
import { attemptsOf, faux, skip, stopRuntime, withStages } from "./fixtures/platform-stage-harness";
import { brief, classification, classifyInput, findings, interpretInput, manual, researchInput, seedStageJob, synthesisInput } from "./fixtures/platform-stage-inputs";

after(stopRuntime);

// ---------------------------------------------------------------------------------------------------------------
// Happy paths

test("classify returns the model's classification and records a settled attempt", { skip }, async () => {
  await withStages(async (stages, pool, events) => {
    const seed = await seedStageJob(pool);
    faux.setResponses([callTool("save_classification", classification())]);
    const result = await stages.classify(classifyInput(seed.scope));
    assert.ok(result.ok);
    assert.deepEqual(result.value, classification());
    const [row] = await attemptsOf(pool, seed.jobId);
    assert.equal(row.status, "settled");
    assert.equal(row.id, result.attemptId);
    assert.equal(row.stage, "classify");
    assert.equal(row.flue_agent, "platform-classify-mail");
    assert.equal(row.instance_id, `classify-${row.id}`);
    assert.equal(row.idempotency_key, attemptKey("classify", seed.jobId, row.input_digest, 1));
    assert.equal(row.attachment_revision, 0);
    assert.match(row.receipt.submissionId, /^sub_/);
    assert.deepEqual(row.result, classification());
    assert.deepEqual(events.map((event) => [event.stage, event.outcome, event.reattached]), [["classify", "settled", false]]);
  });
});

test("classify can abstain, and an abstention is a successful result", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const abstention = classification({ categories: [], abstain: true, reason: "The message is mostly empty.", observations: [] });
    faux.setResponses([callTool("save_classification", abstention)]);
    const result = await stages.classify(classifyInput(seed.scope));
    assert.ok(result.ok);
    assert.deepEqual(result.value, abstention);
  });
});

test("interpret returns a goal brief and shows the model the owner's words, not the owner, skill or run ids", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.interpret");
    const input = interpretInput(seed.scope);
    let shown = "";
    faux.setResponses([
      (context) => {
        shown = JSON.stringify(context);
        return callTool("save_brief", brief());
      },
    ]);
    const result = await stages.interpret(input);
    assert.ok(result.ok);
    assert.deepEqual(result.value, brief());
    assert.ok(shown.includes("Finance wants the normal ones"), "the narration reaches the model");
    assert.ok(shown.includes("aqd.stage"), "the input arrives as an aqd.stage signal");
    // The signal's attributes carry the job and attempt ids for tracing; owner, skill and run ids stay out of the prompt.
    assert.ok(shown.includes(seed.jobId));
    for (const opaque of [seed.agentId, seed.skillId, input.runId]) assert.ok(!shown.includes(opaque), "opaque ids stay out of the prompt");
    assert.equal((await attemptsOf(pool, seed.jobId))[0].flue_agent, "platform-interpret-goal");
  });
});

test("researchBatch returns findings whose ids all belong to the batch", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    faux.setResponses([callTool("save_findings", findings())]);
    const result = await stages.researchBatch(researchInput(seed.scope));
    assert.ok(result.ok);
    assert.deepEqual(result.value, findings());
    assert.equal((await attemptsOf(pool, seed.jobId))[0].flue_agent, "platform-research-evidence");
  });
});

test("synthesize returns a manual, keeps the platform's coverage, and records the frozen agent revision", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const input = synthesisInput(seed.scope, { attachments: { agentRevision: 7, attachments: [] } });
    faux.setResponses([callTool("save_manual", manual({ coverage: { acquired: 1, eligible: 1, labelled: 1, unmatched: 0, excluded: 0 } }))]);
    const result = await stages.synthesize(input);
    assert.ok(result.ok);
    assert.deepEqual(result.value.coverage, input.coverage, "the model cannot change the numbers the platform computed");
    assert.equal(result.value.questions.length, 3);
    const [row] = await attemptsOf(pool, seed.jobId);
    assert.equal(row.attachment_revision, 7);
    assert.equal(row.flue_agent, "platform-synthesize-manual");
    assert.deepEqual(row.result, result.value);
  });
});

test("only the last write of the result part counts", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    // Two terminating tool calls in one batch: both write the part, and the later write is the result.
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("save_classification", classification({ categories: ["statement"], reason: "First thought." }) as never),
          fauxToolCall("save_classification", classification({ categories: ["invoice"], reason: "Second thought." }) as never),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const result = await stages.classify(classifyInput(seed.scope));
    assert.ok(result.ok);
    assert.deepEqual(result.value.categories, ["invoice"]);
    assert.equal(result.value.reason, "Second thought.");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Missing and invalid results

test("a model that answers in text without calling the result tool yields missing_result, and the next call starts a new attempt", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    faux.setResponses([say("This is an invoice.")]);
    const first = await stages.classify(input);
    assert.ok(!first.ok);
    assert.equal(first.reason, "missing_result");
    assert.ok(first.attemptId);
    assert.ok(!first.detail.includes("This is an invoice"), "model text is not copied into the failure");

    faux.setResponses([callTool("save_classification", classification())]);
    const second = await stages.classify(input);
    assert.ok(second.ok);
    assert.notEqual(second.attemptId, first.attemptId);

    const rows = await attemptsOf(pool, seed.jobId);
    assert.deepEqual(rows.map((row) => row.status), ["failed", "settled"]);
    assert.match(rows[0].error, /^missing_result: /);
    assert.equal(rows[0].idempotency_key, attemptKey("classify", seed.jobId, rows[0].input_digest, 1));
    assert.equal(rows[1].idempotency_key, attemptKey("classify", seed.jobId, rows[1].input_digest, 2));
    assert.notEqual(rows[0].instance_id, rows[1].instance_id);
  });
});

test("a result that breaks its schema is never written, so the stage sees no result", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    // Flue validates the tool input against the Classification schema and tells the model; the model then gives up.
    faux.setResponses([callTool("save_classification", classification({ categories: ["invoice"], abstain: true })), say("I could not record it.")]);
    const result = await stages.classify(classifyInput(seed.scope));
    assert.ok(!result.ok);
    assert.equal(result.reason, "missing_result");
  });
});

test("classify rejects category ids that the pinned version does not have", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    faux.setResponses([callTool("save_classification", classification({ categories: ["invoice", "wire-transfer"] }))]);
    const result = await stages.classify(classifyInput(seed.scope));
    assert.ok(!result.ok);
    assert.equal(result.reason, "invalid_result");
    assert.match(result.detail, /unknown category ids: wire-transfer/);
    const [row] = await attemptsOf(pool, seed.jobId);
    assert.equal(row.status, "failed");
    assert.equal(row.result, null);
  });
});

test("researchBatch rejects evidence ids outside the batch, counterexamples included", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    faux.setResponses([callTool("save_findings", findings({ gaps: [{ id: "g", description: "x", evidenceIds: [], counterexampleIds: ["ev-99"], support: 0 }] }))]);
    const result = await stages.researchBatch(researchInput(seed.scope));
    assert.ok(!result.ok);
    assert.equal(result.reason, "invalid_result");
    assert.match(result.detail, /gap "g" cites evidence outside the batch: ev-99/);
  });
});

test("synthesize rejects a proposal citing unknown evidence, and one that invents a recipient", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const input = synthesisInput(seed.scope);
    const base = manual();
    const unknownEvidence = { ...base, rules: base.rules.map((rule, index) => (index === 1 ? { ...rule, evidenceIds: ["ev-1", "ev-404"] } : rule)) };
    faux.setResponses([callTool("save_manual", unknownEvidence)]);
    const first = await stages.synthesize(input);
    assert.ok(!first.ok);
    assert.equal(first.reason, "invalid_result");
    assert.match(first.detail, /invoice-to-finance" cites evidence outside the index: ev-404/);

    const invented = manual({ recipients: [{ id: "finance", address: "finance@example.com", label: "Finance", source: "owner" }, { id: "cfo", address: "cfo@example.com", label: "CFO", source: "historical" }] });
    faux.setResponses([callTool("save_manual", invented)]);
    const second = await stages.synthesize(input);
    assert.ok(!second.ok);
    assert.match(second.detail, /recipient "cfo" is neither an approved recipient nor a destination observed/);
    assert.deepEqual((await attemptsOf(pool, seed.jobId)).map((row) => row.status), ["failed", "failed"]);
  });
});

test("synthesize accepts a historical recipient seen in the evidence, with or without a display name", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const input = synthesisInput(seed.scope, { recipients: [] });
    const historical = [{ id: "finance", address: "finance@example.com", label: "Finance", source: "historical" as const }];
    faux.setResponses([callTool("save_manual", manual({ recipients: historical }, historical))]);
    const result = await stages.synthesize(input);
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.deepEqual(result.value.recipients, historical);
  });
});

test("a result the platform has already settled is returned for the same input without another model call", { skip }, async () => {
  await withStages(async (stages, pool, events) => {
    const seed = await seedStageJob(pool);
    const input = classifyInput(seed.scope);
    faux.setResponses([callTool("save_classification", classification())]);
    const before = faux.state.callCount;
    const first = await stages.classify(input);
    const again = await stages.classify(input);
    assert.ok(first.ok && again.ok);
    assert.equal(again.attemptId, first.attemptId);
    assert.deepEqual(again.value, first.value);
    assert.equal(faux.state.callCount - before, 1, "one model call in total");
    assert.equal((await attemptsOf(pool, seed.jobId)).length, 1);
    assert.deepEqual(events.map((event) => event.reattached), [false, true]);
  });
});
