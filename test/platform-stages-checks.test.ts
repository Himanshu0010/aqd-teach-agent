// The checks that tie a model's result to the frozen stage input, and the attempt key. Pure functions: no database and
// no model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import * as v from "valibot";
import { ManualProposal } from "../lib/platform/contracts";
import { SynthesisInput } from "../lib/platform/stage-io";
import { setAttachmentChecker } from "../lib/platform/attachment-check";
import {
  attemptKey,
  briefProblem,
  classificationProblem,
  finalizeManual,
  findingsProblem,
  goalAddresses,
  manualProblem,
  schemaProblem,
  settleFindings,
  StageInputError,
} from "../lib/platform/stages";
import { brief, classification, classifyInput, findings, manual, NO_ATTACHMENTS, questionsFor, researchInput, reviewerAttachment, synthesisInput } from "./fixtures/platform-stage-inputs";
import { FINANCE } from "./helpers/platform-fixtures";

afterEach(() => setAttachmentChecker(null));

const scope = { agentId: randomUUID(), skillId: randomUUID(), jobId: randomUUID() };

test("attemptKey is a stable sha256 over the stage, job, input digest and attempt number", () => {
  const digest = "a".repeat(64);
  const key = attemptKey("classify", scope.jobId, digest, 1);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(attemptKey("classify", scope.jobId, digest, 1), key);
  for (const other of [attemptKey("research", scope.jobId, digest, 1), attemptKey("classify", randomUUID(), digest, 1), attemptKey("classify", scope.jobId, "b".repeat(64), 1), attemptKey("classify", scope.jobId, digest, 2)]) {
    assert.notEqual(other, key);
  }
});

test("StageInputError is an Error with its own name", () => {
  const error = new StageInputError("too big");
  assert.ok(error instanceof Error);
  assert.equal(error.name, "StageInputError");
  assert.equal(error.message, "too big");
});

test("classificationProblem accepts the input's categories and an abstention, and names unknown ids", () => {
  const input = classifyInput(scope);
  assert.equal(classificationProblem(input, classification()), null);
  assert.equal(classificationProblem(input, classification({ categories: ["invoice", "statement"] })), null);
  assert.equal(classificationProblem(input, classification({ categories: [], abstain: true })), null);
  assert.equal(classificationProblem(input, classification({ categories: ["invoice", "refund", "wire"] })), "unknown category ids: refund, wire");
});

test("findingsProblem accepts ids from the batch and reports each finding that cites anything else", () => {
  const input = researchInput(scope);
  assert.equal(findingsProblem(input, findings()), null);
  assert.equal(findingsProblem(input, findings({ patterns: [], exceptions: [], gaps: [] })), null);

  const problem = findingsProblem(
    input,
    findings({
      patterns: [{ id: "p", description: "d", evidenceIds: ["ev-1", "ev-9"], counterexampleIds: [], support: 1 }],
      exceptions: [{ id: "e", description: "d", evidenceIds: ["ev-2"], counterexampleIds: ["ev-8"], support: 1 }],
      gaps: [{ id: "g", description: "d", evidenceIds: [], counterexampleIds: [], support: 0 }],
    }),
  );
  assert.equal(problem, 'pattern "p" cites evidence outside the batch: ev-9; exception "e" cites evidence outside the batch: ev-8');

  const many = Array.from({ length: 7 }, (_, index) => `x-${index}`);
  assert.match(findingsProblem(input, findings({ gaps: [{ id: "g", description: "d", evidenceIds: many, counterexampleIds: [], support: 7 }] }))!, /x-0, x-1, x-2, x-3, x-4, \.\.\./);
});

test("manualProblem accepts a proposal that stays inside the input", () => {
  const input = synthesisInput(scope);
  assert.equal(manualProblem(input, manual()), null);
});

test("manualProblem rejects evidence outside the index in rules and in category examples", () => {
  const input = synthesisInput(scope);
  const base = manual();
  const rules = base.rules.map((rule, index) => (index === 0 ? { ...rule, counterexampleIds: ["ev-77"] } : rule));
  assert.match(manualProblem(input, manual({ rules }))!, /rule "bank-change" cites evidence outside the index: ev-77/);
  const categories = base.categories.map((category) => ({ ...category, examples: ["ev-1", "ev-66"] }));
  assert.match(manualProblem(input, manual({ categories }))!, /category "invoice" cites examples outside the index: ev-66/);
});

test("manualProblem keeps the owner's limits: actions the brief permits, forbidden actions kept, the brief not widened", () => {
  const limited = synthesisInput(scope, { brief: brief({ permittedActions: ["review", "skip"], forbiddenActions: ["reply", "forward attachments"] }) });
  const problem = manualProblem(limited, manual())!;
  assert.match(problem, /rule "invoice-to-finance" uses the action "forward", which the brief does not permit/);
  assert.match(problem, /the brief was widened with forward/);
  assert.match(problem, /forbidden actions were dropped: forward attachments/);

  const compliant = manual({
    brief: { ...manual().brief, permittedActions: ["review", "skip"], forbiddenActions: ["reply", "forward attachments"] },
    rules: [{ id: "all-review", priority: 10, all: [{ type: "has_attachment", value: true }], action: "review", rationale: "Attachments go to the owner.", evidenceIds: ["ev-1"], counterexampleIds: [], support: 1 }],
    recipients: [],
    categories: [],
    questions: questionsFor(["all-review"]),
  });
  assert.equal(manualProblem(limited, compliant), null);
});

test("manualProblem accepts approved recipients exactly as given, and historical ones only if observed in the evidence", () => {
  const input = synthesisInput(scope);
  const withRecipients = (recipients: unknown[]) =>
    manual({ recipients, rules: manual().rules.filter((rule) => rule.action !== "forward"), questions: questionsFor(["bank-change"]) });
  assert.equal(manualProblem(input, withRecipients([FINANCE])), null);

  const wrongAddress = { ...FINANCE, address: "payments@example.com" };
  assert.match(manualProblem(input, withRecipients([wrongAddress]))!, /recipient "finance" differs from the approved recipient/);
  const wrongSource = { ...FINANCE, source: "historical" };
  assert.match(manualProblem(input, withRecipients([wrongSource]))!, /recipient "finance" differs from the approved recipient/);

  // "Finance <finance@example.com>" and "finance@example.com" are both observed destinations in the fixture.
  const historical = { id: "finance-history", address: "finance@example.com", label: "Finance", source: "historical" };
  assert.equal(manualProblem(input, withRecipients([historical])), null);
  const unobserved = { id: "cfo", address: "cfo@example.com", label: "CFO", source: "historical" };
  assert.match(manualProblem(input, withRecipients([unobserved]))!, /recipient "cfo" is neither an approved recipient nor a destination observed/);
  const claimedOwner = { id: "cfo", address: "finance@example.com", label: "CFO", source: "owner" };
  assert.match(manualProblem(input, withRecipients([claimedOwner]))!, /recipient "cfo" is neither an approved recipient/);
});

test("goalAddresses reads the addresses the owner typed in the goal and narration, whole and in lower case, and nothing else", () => {
  assert.deepEqual([...goalAddresses(undefined)], []);
  assert.deepEqual(
    [...goalAddresses({ text: "Forward vendor invoices to Owner+Finance@Example.org. Bank changes come to me.", narration: "Copy audit@example.org (not cfo at example.org)." })],
    ["owner+finance@example.org", "audit@example.org"],
  );
  assert.deepEqual([...goalAddresses({ text: "Send them to owner+finance@example (the finance alias)." })], [], "an address without its domain is not completed");
});

test("manualProblem accepts an owner destination only when the goal has its address word for word", () => {
  const goal = { text: "Forward vendor invoices to owner+finance@example.org and send anything about bank details to me." };
  const input = synthesisInput(scope, { recipients: [], goal });
  const named = { id: "finance-inbox", address: "owner+finance@example.org", label: "Finance inbox", source: "owner" };
  const historical = { id: "finance-history", address: "finance@example.com", label: "Finance", source: "historical" };
  const forwardTo = (recipientId: string) => manual().rules.map((rule) => (rule.action === "forward" ? { ...rule, recipientId } : rule));
  const withRecipients = (recipients: unknown[], recipientId = "finance-inbox") => manual({ recipients, rules: forwardTo(recipientId), questions: questionsFor(["invoice-to-finance"]) });

  // The live case: the goal's own address next to the one the history shows, with the forward pointed at the goal's.
  assert.equal(manualProblem(input, withRecipients([named, historical])), null);
  assert.equal(manualProblem(input, withRecipients([named, historical], "finance-history")), null);

  // Never invented, completed, shortened or taken from elsewhere.
  for (const address of ["finance@example.org", "owner+finance@example.org.uk", "owner@example.org", "cfo@example.org"]) {
    assert.match(manualProblem(input, withRecipients([{ ...named, address }]))!, /recipient "finance-inbox" is neither an approved recipient nor an address the owner wrote in the goal/, address);
  }
  // Without the goal, or with the address only in what the agent remembers about the owner, there is no owner destination.
  assert.match(manualProblem(synthesisInput(scope, { recipients: [] }), withRecipients([named]))!, /an address the owner wrote in the goal/);
  const remembered = synthesisInput(scope, { recipients: [], owner: "[11111111-1111-4111-8111-111111111111] Vendor invoices go to owner+finance@example.org." });
  assert.match(manualProblem(remembered, withRecipients([named]))!, /an address the owner wrote in the goal/);
  // A goal address is the owner's, never "historical": that claim is checked against the evidence and fails.
  assert.match(manualProblem(input, withRecipients([{ ...named, source: "historical" }]))!, /neither an approved recipient nor a destination observed/);
});

test("manualProblem needs 3 to 7 questions on the first pass only", () => {
  const first = synthesisInput(scope);
  assert.match(manualProblem(first, manual({ questions: [] }))!, /the first pass needs 3 to 7 questions/);
  assert.equal(manualProblem(first, manual()), null);

  const answered = synthesisInput(scope, { previousQuestions: [{ id: "bank-details", prompt: "Bank details?" }], answers: { "bank-details": "review" } });
  assert.equal(manualProblem(answered, manual({ questions: [] })), null);
  const onlyAnswers = synthesisInput(scope, { answers: { "bank-details": "review" } });
  assert.equal(manualProblem(onlyAnswers, manual({ questions: [] })), null);
});

test("manualProblem joins every problem and keeps the text short", () => {
  const input = synthesisInput(scope);
  const base = manual();
  const rules = base.rules.map((rule) => ({ ...rule, evidenceIds: Array.from({ length: 40 }, (_, index) => `missing-evidence-${index}`) }));
  const problem = manualProblem(input, manual({ rules, questions: [] }))!;
  assert.ok(problem.length <= 400);
  assert.match(problem, /; /);
});

// ---------------------------------------------------------------------------------------------------------------
// Grounding: findings and rules need something behind them

test("findingsProblem needs evidence behind every pattern and exception, but a gap may cite none", () => {
  const input = researchInput(scope);
  const ungrounded = { description: "d", evidenceIds: [], counterexampleIds: [], support: 99_999 };
  assert.equal(
    findingsProblem(input, findings({ patterns: [{ id: "invented", ...ungrounded }], exceptions: [], gaps: [] })),
    'pattern "invented" cites no evidence',
  );
  assert.equal(
    findingsProblem(input, findings({ patterns: [], exceptions: [{ id: "rare", ...ungrounded }], gaps: [] })),
    'exception "rare" cites no evidence',
  );
  // Counterexamples alone are not evidence for a pattern.
  assert.match(findingsProblem(input, findings({ patterns: [{ id: "only-against", ...ungrounded, counterexampleIds: ["ev-1"] }], exceptions: [], gaps: [] }))!, /cites no evidence/);
  assert.equal(findingsProblem(input, findings({ patterns: [], exceptions: [], gaps: [{ id: "no-attachments", ...ungrounded, support: 0 }] })), null);
});

test("settleFindings replaces every support with the number of cited items and leaves the rest alone", () => {
  const inflated = findings({
    patterns: [{ id: "p", description: "d", evidenceIds: ["ev-1", "ev-2"], counterexampleIds: ["ev-3"], support: 99_999 }],
    exceptions: [{ id: "e", description: "d", evidenceIds: ["ev-3"], counterexampleIds: [], support: 0 }],
    gaps: [{ id: "g", description: "d", evidenceIds: [], counterexampleIds: [], support: 5 }],
  });
  const settled = settleFindings(inflated);
  assert.deepEqual(settled.patterns.map((finding) => finding.support), [2]);
  assert.deepEqual(settled.exceptions.map((finding) => finding.support), [1]);
  assert.deepEqual(settled.gaps.map((finding) => finding.support), [0]);
  assert.deepEqual(settled.patterns[0]!.counterexampleIds, ["ev-3"]);
  assert.deepEqual(settled.outcomeNotes, inflated.outcomeNotes);
  assert.equal(inflated.patterns[0]!.support, 99_999, "the model's value is not mutated in place");
  assert.deepEqual(settleFindings(settled), settled, "settling twice changes nothing");
});

test("manualProblem needs evidence behind every forward and skip rule, and lets a review rule stand without any", () => {
  const input = synthesisInput(scope);
  const withRules = (...changes: Array<Partial<ReturnType<typeof manual>["rules"][number]>>) =>
    manual({ rules: manual().rules.map((rule, index) => ({ ...rule, ...(changes[index] ?? {}) })) });

  // The fixture's rules are review (bank-change), forward (invoice-to-finance) and skip (auto-reports).
  assert.equal(manualProblem(input, withRules({ evidenceIds: [], counterexampleIds: [], support: 0 })), null, "a safety rule needs no example in the history");
  assert.equal(manualProblem(input, withRules({}, { evidenceIds: [], support: 99_999 })), 'rule "invoice-to-finance" uses the action "forward" without citing any evidence');
  assert.equal(manualProblem(input, withRules({}, {}, { evidenceIds: [] })), 'rule "auto-reports" uses the action "skip" without citing any evidence');
  assert.match(manualProblem(input, withRules({}, { evidenceIds: [], counterexampleIds: ["ev-1"] }))!, /invoice-to-finance" uses the action "forward" without citing any evidence/);
});

test("manualProblem keeps every unanswered question defaulting to review", () => {
  const input = synthesisInput(scope);
  const questions = (defaultOutcome: "review" | "forward" | "skip") => questionsFor().map((question, index) => (index === 1 ? { ...question, defaultOutcome } : question));
  assert.equal(manualProblem(input, manual({ questions: questions("review") })), null);
  assert.equal(manualProblem(input, manual({ questions: questions("forward") })), 'question "attachments" defaults to "forward"; an unanswered question defaults to review');
  assert.match(manualProblem(input, manual({ questions: questions("skip") }))!, /question "attachments" defaults to "skip"/);

  // Also when the owner's limits are already the narrowest: the default is checked against review, not against the brief.
  const reviewOnly = synthesisInput(scope, { brief: brief({ permittedActions: ["review"], forbiddenActions: ["reply", "forward", "skip"] }) });
  const proposal = manual({
    brief: { ...manual().brief, permittedActions: ["review"], forbiddenActions: ["reply", "forward", "skip"] },
    rules: [{ id: "all-review", priority: 10, all: [{ type: "has_attachment", value: true }], action: "review", rationale: "Attachments go to the owner.", evidenceIds: ["ev-1"], counterexampleIds: [], support: 1 }],
    recipients: [],
    categories: [],
    questions: questionsFor(["all-review"]).map((question) => ({ ...question, defaultOutcome: "forward" as const })),
  });
  assert.match(manualProblem(reviewOnly, proposal)!, /question "bank-details" defaults to "forward"/);
});

// ---------------------------------------------------------------------------------------------------------------
// The interpreted brief

test("briefProblem needs review among the permitted actions and reply among the forbidden ones", () => {
  assert.equal(briefProblem(brief()), null);
  assert.equal(briefProblem(brief({ permittedActions: ["review"], forbiddenActions: ["reply", "forward attachments"] })), null);
  assert.equal(briefProblem(brief({ forbiddenActions: ["  Reply "] })), null, "the owner's wording is compared loosely");

  assert.equal(briefProblem(brief({ permittedActions: ["forward"] })), 'the brief must permit "review"');
  assert.equal(briefProblem(brief({ forbiddenActions: [] })), 'the brief must forbid "reply"');
  assert.equal(briefProblem(brief({ forbiddenActions: ["reply to anyone but me"] })), 'the brief must forbid "reply"');
  assert.equal(briefProblem(brief({ permittedActions: ["forward", "skip"], forbiddenActions: ["delete"] })), 'the brief must permit "review"; the brief must forbid "reply"');
});

// ---------------------------------------------------------------------------------------------------------------
// Commit-time numbers

test("finalizeManual takes coverage from the input and recounts every rule's support from its evidence", async () => {
  const input = synthesisInput(scope);
  const model = manual({ coverage: { acquired: 1, eligible: 2, labelled: 3, unmatched: 4, excluded: 5 } });
  assert.notDeepEqual(model.coverage, input.coverage);
  const settled = await finalizeManual(input, model);
  assert.deepEqual(settled.coverage, input.coverage);
  assert.notEqual(settled.coverage, input.coverage, "the input's object is copied, not shared");
  assert.deepEqual(settled.rules.map((rule) => [rule.id, rule.support]), model.rules.map((rule) => [rule.id, rule.evidenceIds.length]));
  assert.ok(v.safeParse(ManualProposal, settled).success, "what is committed parses again");
  assert.deepEqual(settled.rules.map((rule) => rule.evidenceIds), model.rules.map((rule) => rule.evidenceIds));
});

test("finalizeManual keeps reviewer notes only while the frozen reviewer is still enabled", async () => {
  const attachment = reviewerAttachment("synthesis");
  const input = synthesisInput(scope, { attachments: { agentRevision: 2, attachments: [attachment] } });
  const noted = manual({ reviewerNotes: "The reviewer found no contradictions." });

  setAttachmentChecker(async (check) => check.attachmentId === attachment.id && check.revision === attachment.revision && check.stage === "synthesis");
  assert.equal((await finalizeManual(input, noted)).reviewerNotes, "The reviewer found no contradictions.");

  setAttachmentChecker(async () => false);
  const dropped = await finalizeManual(input, noted);
  assert.ok(!("reviewerNotes" in dropped));
  assert.ok(v.safeParse(ManualProposal, dropped).success);

  setAttachmentChecker(null);
  assert.ok(!("reviewerNotes" in (await finalizeManual(input, noted))), "no checker denies");
  assert.ok(!("reviewerNotes" in (await finalizeManual(synthesisInput(scope, { attachments: NO_ATTACHMENTS }), noted))), "no frozen reviewer denies");
  assert.equal((await finalizeManual(input, manual())).reviewerNotes, undefined);
});

test("SynthesisInput bounds the coverage numbers exactly as the manual stores them", () => {
  const input = synthesisInput(scope);
  assert.ok(v.safeParse(SynthesisInput, input).success);
  assert.ok(v.safeParse(SynthesisInput, { ...input, coverage: { acquired: 100_000, eligible: 0, labelled: 0, unmatched: 0, excluded: 0 } }).success);
  for (const coverage of [
    { ...input.coverage, acquired: 100_001 },
    { ...input.coverage, unmatched: -3 },
    { ...input.coverage, excluded: 0.5 },
    { ...input.coverage, labelled: Number.NaN },
  ]) {
    assert.ok(!v.safeParse(SynthesisInput, { ...input, coverage }).success, JSON.stringify(coverage));
  }
});

// ---------------------------------------------------------------------------------------------------------------
// What a failure may say

test("schemaProblem drops the rejected value from every kind of Valibot message the contracts use", () => {
  const value = "wire-50000-secret-token-9f8e7d6c";
  const cases: Array<[string, v.GenericSchema, unknown]> = [
    ["uuid", v.pipe(v.string(), v.uuid()), value],
    ["regex", v.pipe(v.string(), v.regex(/^\d+$/)), value],
    ["timestamp", v.pipe(v.string(), v.isoTimestamp()), value],
    ["maxLength", v.pipe(v.string(), v.maxLength(5)), value],
    ["minLength", v.pipe(v.array(v.string()), v.minLength(2)), [value]],
    ["picklist", v.picklist(["forward", "review", "skip"]), value],
    ["literal", v.literal("review"), value],
    ["type", v.number(), value],
    ["object key", v.object({ id: v.string() }), { id: 1, [value]: value }],
    ["integer", v.pipe(v.number(), v.integer()), 0.5],
  ];
  for (const [name, schema, input] of cases) {
    const result = v.safeParse(schema, input);
    assert.ok(!result.success, name);
    const problem = schemaProblem(result.issues);
    assert.match(problem, /^result: Invalid |^id: Invalid /, name);
    assert.ok(!problem.includes("wire") && !problem.includes("9f8e7d6c") && !/received/i.test(problem), `${name}: ${problem}`);
  }
});

test("schemaProblem names where a schema failed and never repeats the rejected value", () => {
  const secret = "Please wire $50,000 from account 12345 api_key=abc123def456";
  const result = v.safeParse(v.object({ categories: v.array(v.pipe(v.string(), v.regex(/^[a-z-]+$/))), size: v.pipe(v.number(), v.maxValue(5)) }), { categories: ["fine", secret], size: 70 });
  assert.ok(!result.success);
  const problem = schemaProblem(result.issues);
  assert.match(problem, /categories\.1: Invalid format/);
  assert.match(problem, /size: Invalid value/);
  assert.ok(!problem.includes("wire") && !problem.includes("api_key") && !problem.includes("12345") && !problem.includes("received"), problem);

  const many = v.safeParse(v.array(v.number()), Array.from({ length: 20 }, () => "x"));
  assert.ok(!many.success);
  const bounded = schemaProblem(many.issues);
  assert.ok(bounded.length <= 300);
  assert.equal(bounded.split("; ").length, 5, "at most five issues");

  const wrongType = v.safeParse(v.number(), "x");
  assert.ok(!wrongType.success);
  assert.equal(schemaProblem(wrongType.issues), "result: Invalid type: Expected number");
});
