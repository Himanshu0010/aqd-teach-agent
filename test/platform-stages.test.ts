// Stage results: each stage's happy path and every way a result can be missing or invalid, against a real PostgreSQL
// schema and a real Flue runtime with a scripted model. Attempt lifecycle, subagents, runtime boot, and crash recovery
// are in platform-stages-attempts, -subagent, -flue, and -recovery.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { init, AgentRunError } from "@flue/runtime";
import * as v from "valibot";
import { ManualProposal } from "../lib/platform/contracts";
import { platformAgent } from "../lib/platform/flue";
import { attemptKey, StageInputError } from "../lib/platform/stages";
import { callTool, fauxAssistantMessage, fauxToolCall, say } from "./fixtures/platform-stage-faux";
import { attemptsOf, faux, skip, stopRuntime, withStages } from "./fixtures/platform-stage-harness";
import { brief, classification, classifyInput, findings, interpretInput, manual, questionsFor, researchInput, seedStageJob, synthesisInput } from "./fixtures/platform-stage-inputs";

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

test("synthesize shows the model the owner's goal and its addresses, accepts the goal's destination as the owner's, and refuses one the goal does not have", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    // The live run: the owner typed the destination in the goal, while the history forwarded to another address.
    const goal = { text: "Triage vendor invoices: forward ordinary ones to Owner+Finance@example.org, and bring me anything about bank details." };
    const input = synthesisInput(seed.scope, { recipients: [], goal });
    const named = { id: "finance-inbox", address: "owner+finance@example.org", label: "Finance inbox", source: "owner" as const };
    const historical = { id: "finance-history", address: "finance@example.com", label: "Finance", source: "historical" as const };
    const destination = {
      id: "forward-destination",
      prompt: "Where should ordinary vendor invoices go?",
      tradeoff: "Your description names one address and the history another; until you choose, invoices wait for you.",
      defaultOutcome: "review" as const,
      choices: [
        { id: "goal-address", label: "Forward to owner+finance@example.org (from your description)" },
        { id: "historical-address", label: "Forward to finance@example.com as before" },
        { id: "hold-review", label: "Hold for review until I choose" },
      ],
      affectsRules: ["invoice-to-finance"],
    };
    const proposal = manual({ questions: [destination, ...questionsFor().slice(0, 2)] }, [named, historical]);
    let shown = "";
    faux.setResponses([
      (context) => {
        shown = JSON.stringify(context);
        return callTool("save_manual", proposal);
      },
    ]);
    const result = await stages.synthesize(input);
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.deepEqual(result.value.recipients, [named, historical]);
    assert.equal(result.value.rules.find((rule) => rule.action === "forward")!.recipientId, "finance-inbox");
    assert.deepEqual(result.value.questions[0]!.choices.map((choice) => choice.id), ["goal-address", "historical-address", "hold-review"]);
    assert.ok(shown.includes("bring me anything about bank details"), "the goal reaches the model");
    // The goal writes it "Owner+Finance@..."; the lower-case form is what the code found in it.
    assert.ok(shown.includes("goalAddresses") && shown.includes("owner+finance@example.org"), "with the addresses the code found in it");

    // An address the goal does not have word for word is refused, whatever source the model claims.
    const completed = manual({}, [{ ...named, id: "finance", address: "owner+finance@example.org.uk" }]);
    faux.setResponses([callTool("save_manual", completed)]);
    const refused = await stages.synthesize(synthesisInput(seed.scope, { recipients: [], goal }));
    assert.ok(!refused.ok);
    assert.match(refused.detail, /recipient "finance" is neither an approved recipient nor an address the owner wrote in the goal/);
  });
});

test("a later pass may rename a rule whose scope an answer widened, while the rules no answer touched keep their ids", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const known = manual();
    const previousRules = known.rules.map((rule) => ({ id: rule.id, priority: rule.priority, action: rule.action, ...(rule.recipientId === undefined ? {} : { recipientId: rule.recipientId }) }));
    const input = synthesisInput(seed.scope, {
      revision: 2,
      previousQuestions: [{ id: "new-vendors", prompt: "Should invoices from vendors not seen before be forwarded?", choices: [{ id: "any", label: "Any vendor, including new ones" }, { id: "known", label: "Only known vendors" }] }],
      answers: { "new-vendors": "any" },
      previousRules,
    });
    // The answer widened "invoice-to-finance" (known vendors) to any vendor: it is a different rule now, under a name that says so.
    const widened = manual({
      questions: [],
      rules: known.rules.map((rule) =>
        rule.id === "invoice-to-finance"
          ? { ...rule, id: "any-vendor-invoice-to-finance", all: rule.all.filter((predicate) => predicate.type !== "from_domain"), rationale: "The owner widened this from known vendors to any vendor." }
          : rule,
      ),
    });
    faux.setResponses([callTool("save_manual", widened)]);
    const result = await stages.synthesize(input);
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.deepEqual(result.value.rules.map((rule) => rule.id), ["bank-change", "any-vendor-invoice-to-finance", "auto-reports"]);
    assert.deepEqual(
      result.value.rules.filter((rule) => rule.id !== "any-vendor-invoice-to-finance"),
      known.rules.filter((rule) => rule.id !== "invoice-to-finance").map((rule) => ({ ...rule, support: rule.evidenceIds.length })),
      "untouched rules keep their ids and wording (support is the platform's count)",
    );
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

// ---------------------------------------------------------------------------------------------------------------
// Numbers the platform owns

test("synthesize with coverage the manual cannot store is a caller bug: nothing is frozen, nothing is sent, nothing is echoed", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const base = synthesisInput(seed.scope);
    const before = faux.state.callCount;
    for (const coverage of [{ ...base.coverage, acquired: 100_001 }, { ...base.coverage, unmatched: -3 }, { ...base.coverage, excluded: 0.5 }]) {
      await assert.rejects(stages.synthesize({ ...base, coverage }), (error: Error) => error instanceof StageInputError && /Invalid synthesis stage input: coverage\.\w+: Invalid /.test(error.message) && !/100001|-3|0\.5/.test(error.message));
    }
    assert.equal((await attemptsOf(pool, seed.jobId)).length, 0);
    assert.equal(faux.state.callCount, before);
  });
});

test("a settled manual always parses again, so asking twice is one model call and one settled row, with the platform's numbers", { skip }, async () => {
  await withStages(async (stages, pool, events) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const input = synthesisInput(seed.scope);
    const model = manual({ coverage: { acquired: 1, eligible: 1, labelled: 1, unmatched: 1, excluded: 1 } });
    // The model claims support it cannot show.
    const inflated = { ...model, rules: model.rules.map((rule) => ({ ...rule, support: 99_999 })) };
    faux.setResponses([callTool("save_manual", inflated)]);
    const before = faux.state.callCount;

    const first = await stages.synthesize(input);
    const again = await stages.synthesize(input);
    assert.ok(first.ok && again.ok, first.ok && again.ok ? "" : "failed");
    assert.equal(again.attemptId, first.attemptId);
    assert.deepEqual(again.value, first.value);
    assert.equal(faux.state.callCount - before, 1, "the settled result is reused without another model call");

    const rows = await attemptsOf(pool, seed.jobId);
    assert.deepEqual(rows.map((row) => row.status), ["settled"]);
    assert.ok(v.safeParse(ManualProposal, rows[0].result).success, "the stored result passes the schema it is replayed through");
    assert.deepEqual(first.value.coverage, input.coverage);
    assert.deepEqual(first.value.rules.map((rule) => rule.support), model.rules.map((rule) => rule.evidenceIds.length), "support is what the rule cites, not what the model claimed");
    assert.deepEqual(events.map((event) => event.reattached), [false, true]);
  });
});

test("researchBatch stores support as the number of cited items, whatever the model claimed", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    const claimed = findings({
      patterns: [{ id: "invoices-to-finance", description: "Invoices were forwarded to Finance.", evidenceIds: ["ev-1", "ev-2"], counterexampleIds: [], support: 99_999 }],
      exceptions: [{ id: "bank-change", description: "A bank detail change went to review.", evidenceIds: ["ev-3"], counterexampleIds: [], support: 0 }],
      gaps: [{ id: "no-attachments", description: "No example with an attachment.", evidenceIds: [], counterexampleIds: [], support: 7 }],
    });
    faux.setResponses([callTool("save_findings", claimed)]);
    const result = await stages.researchBatch(researchInput(seed.scope));
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.deepEqual([result.value.patterns[0]!.support, result.value.exceptions[0]!.support, result.value.gaps[0]!.support], [2, 1, 0]);
    assert.deepEqual((await attemptsOf(pool, seed.jobId))[0].result, result.value);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Grounding and owner limits

test("researchBatch rejects a pattern or an exception that cites nothing, and the next call may try again", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    const input = researchInput(seed.scope);
    faux.setResponses([callTool("save_findings", findings({ patterns: [{ id: "everyone-forwards", description: "Everything goes to Finance.", evidenceIds: [], counterexampleIds: [], support: 4000 }] }))]);
    const result = await stages.researchBatch(input);
    assert.ok(!result.ok);
    assert.equal(result.reason, "invalid_result");
    assert.match(result.detail, /pattern "everyone-forwards" cites no evidence/);
    const [row] = await attemptsOf(pool, seed.jobId);
    assert.equal(row.status, "failed");
    assert.equal(row.result, null);

    faux.setResponses([callTool("save_findings", findings())]);
    assert.ok((await stages.researchBatch(input)).ok);
  });
});

test("synthesize rejects a forward rule with nothing behind it, and a question that defaults to anything but review", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const input = synthesisInput(seed.scope);
    const base = manual();

    const ungrounded = { ...base, rules: base.rules.map((rule) => (rule.action === "forward" ? { ...rule, evidenceIds: [], support: 99_999 } : rule)) };
    faux.setResponses([callTool("save_manual", ungrounded)]);
    const first = await stages.synthesize(input);
    assert.ok(!first.ok);
    assert.equal(first.reason, "invalid_result");
    assert.match(first.detail, /rule "invoice-to-finance" uses the action "forward" without citing any evidence/);

    const defaulting = { ...base, questions: base.questions.map((question) => ({ ...question, defaultOutcome: "forward" })) };
    faux.setResponses([callTool("save_manual", defaulting)]);
    const second = await stages.synthesize(input);
    assert.ok(!second.ok);
    assert.match(second.detail, /question "bank-details" defaults to "forward"; an unanswered question defaults to review/);
    assert.deepEqual((await attemptsOf(pool, seed.jobId)).map((row) => row.status), ["failed", "failed"]);
  });
});

test("synthesize with a question left to default keeps it at review, and a review-only brief rejects a forward default", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const reviewOnly = brief({ permittedActions: ["review"], forbiddenActions: ["reply", "forward", "skip"] });
    const input = synthesisInput(seed.scope, { brief: reviewOnly });
    const onlyReview = {
      ...manual().brief,
      permittedActions: ["review"],
      forbiddenActions: ["reply", "forward", "skip"],
    };
    const rules = [{ id: "all-review", priority: 10, all: [{ type: "has_attachment", value: true }], action: "review", rationale: "Attachments go to the owner.", evidenceIds: ["ev-1"], counterexampleIds: [], support: 1 }];
    const proposal = (defaultOutcome: string) =>
      manual({ brief: onlyReview, rules, recipients: [], categories: [], questions: questionsFor(["all-review"]).map((question) => ({ ...question, defaultOutcome })) });

    faux.setResponses([callTool("save_manual", proposal("forward"))]);
    const rejected = await stages.synthesize(input);
    assert.ok(!rejected.ok);
    assert.match(rejected.detail, /defaults to "forward"/);

    faux.setResponses([callTool("save_manual", proposal("review"))]);
    const accepted = await stages.synthesize(input);
    assert.ok(accepted.ok, accepted.ok ? "" : accepted.detail);
    assert.deepEqual(accepted.value.questions.map((question) => question.defaultOutcome), ["review", "review", "review"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The interpreted brief is every later stage's limit

test("interpret rejects a brief that drops review from the permitted actions or reply from the forbidden ones", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.interpret");
    const input = interpretInput(seed.scope);

    faux.setResponses([callTool("save_brief", brief({ permittedActions: ["forward"] }))]);
    const noReview = await stages.interpret(input);
    assert.ok(!noReview.ok);
    assert.equal(noReview.reason, "invalid_result");
    assert.equal(noReview.detail, 'the brief must permit "review"');

    faux.setResponses([callTool("save_brief", brief({ forbiddenActions: ["forward attachments"] }))]);
    const noReplyBan = await stages.interpret(input);
    assert.ok(!noReplyBan.ok);
    assert.equal(noReplyBan.detail, 'the brief must forbid "reply"');

    faux.setResponses([callTool("save_brief", brief({ permittedActions: ["review", "forward"], forbiddenActions: ["reply", "forward attachments"] }))]);
    const fine = await stages.interpret(input);
    assert.ok(fine.ok, fine.ok ? "" : fine.detail);
    assert.deepEqual((await attemptsOf(pool, seed.jobId)).map((row) => row.status), ["failed", "failed", "settled"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// What a failed attempt may keep

test("a provider error that quotes mail and secrets never reaches the attempt row or the result", { skip }, async () => {
  await withStages(async (stages, pool, events) => {
    const seed = await seedStageJob(pool);
    const fragments = ["Please wire $50,000 from account 12345", "Authorization: Bearer AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ012345", "api_key=abc123def456ghi789", "sk-proj-abcdefghijklmnop0123"];
    const providerText = `400 invalid_request: messages.0.content: "${fragments.join(" ")}"`;
    faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: providerText } as never)]);

    const result = await stages.classify(classifyInput(seed.scope));
    assert.ok(!result.ok);
    assert.equal(result.reason, "model_error");
    const [row] = await attemptsOf(pool, seed.jobId);
    assert.equal(row.status, "failed");

    const submissionId: string = row.receipt.submissionId;
    const expected = `the model call failed (operation_failed); the provider's message is not kept here, see the Flue runtime under ${submissionId}`;
    assert.equal(result.detail, expected);
    assert.equal(row.error, `model_error: ${expected}`);
    for (const text of [result.detail, row.error, JSON.stringify(events)]) {
      for (const fragment of [...fragments, "invalid_request", "messages.0"]) assert.ok(!text.includes(fragment), `${fragment} leaked into ${text}`);
    }

    // The text the detail points to is still in Flue's own settlement record for that submission.
    await assert.rejects(
      init(platformAgent("platform-classify-mail"), { id: row.instance_id }).read(submissionId, { signal: AbortSignal.timeout(10_000) }),
      (error: unknown) => error instanceof AgentRunError && error.outcome === "failed" && JSON.stringify(error.cause).includes("invalid_request"),
    );
  });
});

test("a caller's invalid input is reported by path, without repeating the value the caller sent", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool);
    const bad = "secret-token-value-9f8e7d6c";
    await assert.rejects(stages.classify({ ...classifyInput(seed.scope), eventId: bad }), (error: Error) => {
      assert.ok(error instanceof StageInputError);
      assert.match(error.message, /^Invalid classify stage input: eventId: Invalid UUID/);
      assert.ok(!error.message.includes(bad));
      return true;
    });
  });
});
