// The checks that tie a model's result to the frozen stage input, and the attempt key. Pure functions: no database and
// no model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { classificationProblem, findingsProblem, manualProblem, attemptKey, StageInputError } from "../lib/platform/stages";
import { brief, classification, classifyInput, findings, manual, questionsFor, researchInput, synthesisInput } from "./fixtures/platform-stage-inputs";
import { FINANCE } from "./helpers/platform-fixtures";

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
