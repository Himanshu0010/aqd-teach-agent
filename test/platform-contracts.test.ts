import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as v from "valibot";
import {
  ActivationInput,
  ActivationMode,
  AnswersInput,
  ApproveInput,
  AttachSubagentInput,
  AuthoringState,
  AuthResults,
  BindingInput,
  Category,
  Classification,
  ConnectionStatus,
  ConnectionVendor,
  CreateSkillInput,
  Decision,
  DecisionAction,
  EffectAttemptStatus,
  EffectStatus,
  EmailAddress,
  EvidenceCohort,
  EvidenceFinding,
  EvidenceFindings,
  EvidenceId,
  EvidenceSourceKind,
  GoalBrief,
  IngressBody,
  INGRESS_MAX_HEAD_BYTES,
  INGRESS_MAX_RAW_BYTES,
  InboundStatus,
  JobKind,
  JobPayloadSchemas,
  JobStatus,
  KebabId,
  MailDecidePayload,
  MailHeaderName,
  ManualProposal,
  NormalizedMail,
  ObservedBasis,
  ObservedOutcome,
  OutboxSendPayload,
  parseJobPayload,
  Predicate,
  Question,
  Recipient,
  RecipientSource,
  ReplayFreshPayload,
  ReplayKind,
  ResearchAcquirePayload,
  ResearchEvidencePayload,
  ResearchInterpretPayload,
  ResearchScopeInput,
  ResearchSource,
  ResearchStatus,
  ResearchSynthesizePayload,
  ResolveEffectInput,
  Rule,
  SendBody,
  Sha256Hex,
  SkillKind,
  SourceIdentity,
  SourceKind,
  StageAttemptStatus,
  StageName,
  SubagentStageName,
  UpdateAttachmentInput,
  UpdateSkillInput,
  Uuid,
} from "../lib/platform/contracts";
import { sha256Hex } from "../lib/platform/digest";

const parse = <T extends v.GenericSchema>(schema: T, value: unknown): v.InferOutput<T> => {
  const result = v.safeParse(schema, value);
  assert.ok(result.success, result.success ? "" : `expected valid, got: ${v.summarize(result.issues)}`);
  return result.output;
};

const reject = (schema: v.GenericSchema, value: unknown, message?: RegExp) => {
  const result = v.safeParse(schema, value);
  assert.equal(result.success, false, "expected the value to be rejected");
  if (!result.success && message) assert.match(v.summarize(result.issues), message);
};

const hex64 = sha256Hex("fixture");
const [uuid1, uuid2] = [randomUUID(), randomUUID()];

// ---------------------------------------------------------------------------------------------------------------
// Fixtures

const mail = (overrides: Record<string, unknown> = {}) => ({
  messageId: "<id-1@example.com>",
  from: { address: "vendor@example.com", name: "Vendor" },
  to: ["group@example.com"],
  cc: [],
  replyTo: null,
  subject: "Invoice 42",
  date: "2026-03-01T09:30:00.000Z",
  text: "Please find the invoice attached.",
  attachments: [{ filename: "invoice.pdf", mimeType: "application/pdf", size: 1234 }],
  headers: { "list-id": "<finance.example.com>", precedence: "list" },
  authResults: { dkim: [{ result: "pass", domain: "example.com" }], spf: { result: "pass", domain: "example.com" }, dmarc: null, issuer: "mx.cloudflare.net" },
  rawSha256: hex64,
  rawSize: 2048,
  truncated: false,
  ...overrides,
});

const brief = (overrides: Record<string, unknown> = {}) => ({
  objective: "Triage the finance group inbox.",
  permittedActions: ["forward", "review", "skip"],
  forbiddenActions: ["reply"],
  sources: ["finance group"],
  sensitiveTopics: ["bank details"],
  recipientCandidates: ["finance team"],
  unknowns: ["who handles refunds"],
  assumptions: ["invoices are PDFs"],
  ...overrides,
});

const finding = (overrides: Record<string, unknown> = {}) => ({
  id: "invoice-pattern",
  description: "Vendor invoices go to finance.",
  evidenceIds: ["e1", uuid1],
  counterexampleIds: [],
  support: 12,
  ...overrides,
});

const rule = (overrides: Record<string, unknown> = {}) => ({
  id: "forward-invoices",
  priority: 80,
  all: [{ type: "from_domain", domains: ["Example.com"] }, { type: "category", id: "vendor-invoice" }],
  action: "forward",
  recipientId: "finance",
  rationale: "Ordinary invoices go to finance.",
  evidenceIds: ["e1"],
  counterexampleIds: [],
  support: 12,
  ...overrides,
});

const question = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  prompt: "Should attachment-only invoices be forwarded?",
  tradeoff: "Forwarding saves time but may leak sensitive files.",
  choices: [{ id: "forward", label: "Forward" }, { id: "review", label: "Review" }],
  affectsRules: ["forward-invoices"],
  ...overrides,
});

const proposal = (overrides: Record<string, unknown> = {}) => ({
  brief: brief(),
  coverage: { acquired: 100, eligible: 90, labelled: 40, unmatched: 5, excluded: 10 },
  categories: [{ id: "vendor-invoice", description: "An ordinary vendor invoice.", examples: ["e1"] }],
  rules: [rule()],
  recipients: [{ id: "finance", address: "Finance@Example.com", label: "Finance team", source: "historical" }],
  gaps: ["No examples of refunds."],
  questions: [question("q-one"), question("q-two"), question("q-three")],
  manualMarkdown: "# Manual\n\nForward ordinary invoices to finance.",
  ...overrides,
});

const base64Of = (bytes: Buffer) => bytes.toString("base64");
const ingress = (overrides: Record<string, unknown> = {}) => {
  const raw = Buffer.from("From: a@example.com\r\n\r\nhello");
  return {
    v: 1,
    envelope: { from: "vendor@example.com", to: "agent@agents.example.com" },
    receivedAt: "2026-03-01T09:30:00.000Z",
    rawSize: raw.length,
    rawSha256: sha256Hex(raw),
    raw: base64Of(raw),
    truncated: false,
    cfAuthenticationResults: "mx.cloudflare.net; dkim=pass header.d=example.com",
    ...overrides,
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Building blocks and enums

test("Uuid, Sha256Hex, KebabId, EvidenceId, and EmailAddress accept well-formed values and normalize addresses", () => {
  parse(Uuid, uuid1);
  reject(Uuid, "not-a-uuid");
  parse(Sha256Hex, hex64);
  reject(Sha256Hex, hex64.toUpperCase());
  reject(Sha256Hex, hex64.slice(1));
  for (const id of ["a", "rule-1", "forward-ordinary-invoices", "9"]) assert.equal(parse(KebabId, id), id);
  for (const id of ["", "Rule", "a_b", "-a", "a-", "a--b", "a b", "a".repeat(65)]) reject(KebabId, id);
  for (const id of [uuid1, "e-1", "ref_2", "A".repeat(64)]) assert.equal(parse(EvidenceId, id), id);
  for (const id of ["", "has space", "a/b", "x".repeat(65)]) reject(EvidenceId, id);
  assert.equal(parse(EmailAddress, "  Finance@Example.COM "), "finance@example.com");
  for (const address of ["", "plainstring", "a@b", "a b@example.com", `${"x".repeat(250)}@example.com`]) reject(EmailAddress, address);
});

test("every enum accepts exactly its documented values", () => {
  const enums = [
    [SkillKind, ["email_triage", "browser_legacy"]],
    [AuthoringState, ["draft", "researching", "needs_answers", "ready_for_review", "approved"]],
    [ActivationMode, ["paused", "shadow", "live"]],
    [ResearchStatus, ["queued", "interpreting", "awaiting_scope", "acquiring", "researching", "synthesizing", "needs_answers", "ready_for_review", "failed", "cancelled"]],
    [JobKind, ["research.interpret", "research.acquire", "research.evidence", "research.synthesize", "mail.decide", "outbox.send", "replay.fresh", "memory.review", "summary.roll", "schedule.run", "notice.send"]],
    [JobStatus, ["queued", "leased", "done", "failed", "cancelled"]],
    [EffectStatus, ["pending", "authorized", "sent", "unknown", "failed", "suppressed", "cancelled"]],
    [EffectAttemptStatus, ["started", "accepted", "rejected", "unknown"]],
    [DecisionAction, ["forward", "review", "skip"]],
    [InboundStatus, ["admitted", "unassigned", "contested", "duplicate_conflict", "rejected"]],
    [ConnectionVendor, ["composio_connect", "import"]],
    [ConnectionStatus, ["pending", "active", "revoked"]],
    [EvidenceSourceKind, ["import", "gmail"]],
    [EvidenceCohort, ["train", "holdout"]],
    [ObservedBasis, ["labelled", "sent_copy", "owner_verified", "inferred", "unknown"]],
    [ReplayKind, ["policy", "fresh"]],
    [SourceKind, ["list", "sender"]],
    [StageName, ["interpret", "research", "synthesis", "classify", "memory_review", "owner_summary"]],
    [SubagentStageName, ["interpret", "research", "synthesis", "classify"]],
    [StageAttemptStatus, ["frozen", "dispatched", "settled", "failed", "superseded"]],
    [RecipientSource, ["historical", "owner"]],
  ] as const;
  for (const [schema, values] of enums) {
    assert.deepEqual([...schema.options], [...values]);
    for (const value of values) assert.equal(parse(schema, value), value);
    reject(schema, "nonsense");
    reject(schema, "");
    reject(schema, 1);
  }
});

test("ObservedOutcome records what a person did, allowing unknown outcomes", () => {
  parse(ObservedOutcome, { action: "forward", destination: "finance@example.com", basis: "sent_copy" });
  parse(ObservedOutcome, { action: null, destination: null, basis: "unknown" });
  reject(ObservedOutcome, { action: "reply", destination: null, basis: "labelled" });
  reject(ObservedOutcome, { action: null, destination: null, basis: "guessed" });
});

// ---------------------------------------------------------------------------------------------------------------
// NormalizedMail

test("NormalizedMail accepts a complete message and one with every optional part absent", () => {
  const full = parse(NormalizedMail, mail());
  assert.equal(full.headers["list-id"], "<finance.example.com>");
  const bare = parse(NormalizedMail, mail({
    messageId: null, from: { address: "", name: "" }, to: [], date: null, text: "", attachments: [], headers: {}, authResults: null,
    truncated: true,
  }));
  assert.equal(bare.truncated, true);
});

test("NormalizedMail enforces every bound", () => {
  parse(NormalizedMail, mail({ subject: "s".repeat(500), text: "t".repeat(20_000) }));
  reject(NormalizedMail, mail({ subject: "s".repeat(501) }));
  reject(NormalizedMail, mail({ text: "t".repeat(20_001) }));
  reject(NormalizedMail, mail({ to: Array.from({ length: 101 }, (_, index) => `a${index}@example.com`) }));
  reject(NormalizedMail, mail({ cc: ["x".repeat(321)] }));
  reject(NormalizedMail, mail({ messageId: "m".repeat(999) }));
  reject(NormalizedMail, mail({ from: { address: "a".repeat(321), name: "" } }));
  reject(NormalizedMail, mail({ from: { address: "a@example.com", name: "n".repeat(201) } }));
  reject(NormalizedMail, mail({ attachments: Array.from({ length: 51 }, () => ({ filename: "f", mimeType: "text/plain", size: 1 })) }));
  reject(NormalizedMail, mail({ attachments: [{ filename: "f", mimeType: "text/plain", size: -1 }] }));
  reject(NormalizedMail, mail({ attachments: [{ filename: "f".repeat(256), mimeType: "text/plain", size: 1 }] }));
  reject(NormalizedMail, mail({ headers: { references: "r".repeat(2001) } }));
});

test("NormalizedMail rejects malformed dates, hashes, sizes, and non-allowlisted headers", () => {
  reject(NormalizedMail, mail({ date: "yesterday" }));
  reject(NormalizedMail, mail({ rawSha256: "abc" }));
  reject(NormalizedMail, mail({ rawSize: -1 }));
  reject(NormalizedMail, mail({ rawSize: 1.5 }));
  reject(NormalizedMail, mail({ truncated: "no" }));
  reject(NormalizedMail, mail({ headers: { "x-spam-score": "5" } }));
  for (const name of MailHeaderName.options) parse(NormalizedMail, mail({ headers: { [name]: "value" } }));
  assert.deepEqual([...MailHeaderName.options].sort(), [
    "auto-submitted", "delivered-to", "in-reply-to", "list-id", "list-post", "precedence", "references",
    "return-path", "x-aqd-effect", "x-auto-response-suppress", "x-google-group-id", "x-original-from",
  ]);
});

test("AuthResults parses lowercase verdicts with optional domains and bounds the dkim list", () => {
  parse(AuthResults, { dkim: [], spf: null, dmarc: null, issuer: null });
  parse(AuthResults, { dkim: [{ result: "pass", domain: "Example.COM" }], spf: { result: "softfail", domain: null }, dmarc: { result: "pass", domain: "example.com" }, issuer: "mx.cloudflare.net" });
  assert.equal(parse(AuthResults, { dkim: [{ result: "pass", domain: "Example.COM" }], spf: null, dmarc: null, issuer: null }).dkim[0]?.domain, "example.com");
  reject(AuthResults, { dkim: [{ result: "PASS", domain: "example.com" }], spf: null, dmarc: null, issuer: null });
  reject(AuthResults, { dkim: [{ result: "pass", domain: "not a domain" }], spf: null, dmarc: null, issuer: null });
  reject(AuthResults, { dkim: Array.from({ length: 9 }, () => ({ result: "pass", domain: "example.com" })), spf: null, dmarc: null, issuer: null });
  reject(AuthResults, { dkim: [], spf: null, dmarc: null });
});

// ---------------------------------------------------------------------------------------------------------------
// Research shapes

test("GoalBrief accepts a full brief and enforces action sets and bounds", () => {
  parse(GoalBrief, brief());
  parse(GoalBrief, brief({ permittedActions: ["review"], forbiddenActions: [], sources: [], sensitiveTopics: [], recipientCandidates: [], unknowns: [], assumptions: [] }));
  reject(GoalBrief, brief({ objective: "" }));
  reject(GoalBrief, brief({ objective: "o".repeat(1001) }));
  reject(GoalBrief, brief({ permittedActions: [] }));
  reject(GoalBrief, brief({ permittedActions: ["reply"] }));
  reject(GoalBrief, brief({ permittedActions: ["forward", "forward"] }), /unique/);
  reject(GoalBrief, brief({ forbiddenActions: Array.from({ length: 11 }, (_, index) => `action ${index}`) }));
  reject(GoalBrief, brief({ sources: Array.from({ length: 11 }, () => "s") }));
  reject(GoalBrief, brief({ unknowns: ["u".repeat(301)] }));
  reject(GoalBrief, { ...brief(), assumptions: undefined });
});

test("EvidenceFinding and EvidenceFindings bound ids, support, and list sizes", () => {
  parse(EvidenceFinding, finding());
  reject(EvidenceFinding, finding({ id: "Bad_Id" }));
  reject(EvidenceFinding, finding({ description: "" }));
  reject(EvidenceFinding, finding({ support: -1 }));
  reject(EvidenceFinding, finding({ support: 1.5 }));
  reject(EvidenceFinding, finding({ evidenceIds: Array.from({ length: 51 }, (_, index) => `e${index}`) }));
  reject(EvidenceFinding, finding({ evidenceIds: ["e1", "e1"] }), /unique/);
  reject(EvidenceFinding, finding({ counterexampleIds: ["has space"] }));

  parse(EvidenceFindings, { patterns: [finding()], exceptions: [finding({ id: "refund-exception" })], gaps: [], outcomeNotes: ["Most were forwarded."] });
  parse(EvidenceFindings, { patterns: [], exceptions: [], gaps: [], outcomeNotes: [] });
  reject(EvidenceFindings, { patterns: [finding(), finding()], exceptions: [], gaps: [], outcomeNotes: [] }, /Finding ids must be unique/);
  reject(EvidenceFindings, { patterns: Array.from({ length: 31 }, (_, index) => finding({ id: `p-${index}` })), exceptions: [], gaps: [], outcomeNotes: [] });
  reject(EvidenceFindings, { patterns: [], exceptions: [], gaps: [] });
});

test("Category requires a kebab id and a bounded set of examples", () => {
  parse(Category, { id: "vendor-invoice", description: "An invoice.", examples: ["e1", "e2"] });
  reject(Category, { id: "Vendor Invoice", description: "x", examples: [] });
  reject(Category, { id: "ok", description: "", examples: [] });
  reject(Category, { id: "ok", description: "x", examples: Array.from({ length: 11 }, (_, index) => `e${index}`) });
});

test("Predicate accepts every documented variant and normalizes domains and addresses", () => {
  const valid: unknown[] = [
    { type: "from_domain", domains: ["example.com", "mail.example.co.uk"] },
    { type: "from_address", addresses: ["a@example.com"] },
    { type: "subject_contains", terms: ["invoice"] },
    { type: "body_contains", terms: ["IBAN", "bank details"] },
    { type: "has_attachment", value: true },
    { type: "header_present", name: "list-id" },
    { type: "auto_generated" },
    { type: "category", id: "vendor-invoice" },
  ];
  for (const predicate of valid) parse(Predicate, predicate);
  assert.deepEqual(parse(Predicate, { type: "from_domain", domains: ["Example.COM "] }), { type: "from_domain", domains: ["example.com"] });
  assert.deepEqual(parse(Predicate, { type: "from_address", addresses: [" A@Example.com"] }), { type: "from_address", addresses: ["a@example.com"] });
});

test("Predicate rejects unknown types, empty or oversized lists, and malformed members", () => {
  reject(Predicate, { type: "subject_regex", pattern: ".*" });
  reject(Predicate, { domains: ["example.com"] });
  reject(Predicate, { type: "from_domain", domains: [] });
  reject(Predicate, { type: "from_domain", domains: ["localhost"] });
  reject(Predicate, { type: "from_domain", domains: ["bad domain.com"] });
  reject(Predicate, { type: "from_domain", domains: ["example.com", "EXAMPLE.com"] }, /unique/);
  reject(Predicate, { type: "from_domain", domains: Array.from({ length: 21 }, (_, index) => `d${index}.example.com`) });
  reject(Predicate, { type: "from_address", addresses: ["not-an-address"] });
  reject(Predicate, { type: "subject_contains", terms: [] });
  reject(Predicate, { type: "subject_contains", terms: ["   "] });
  reject(Predicate, { type: "body_contains", terms: ["t".repeat(101)] });
  reject(Predicate, { type: "has_attachment", value: "yes" });
  reject(Predicate, { type: "has_attachment" });
  reject(Predicate, { type: "header_present", name: "x-custom" });
  reject(Predicate, { type: "header_present", name: "List-Id" });
  reject(Predicate, { type: "category", id: "Not Kebab" });
});

test("Rule requires a recipient exactly for forward and bounds priority and predicates", () => {
  const parsed = parse(Rule, rule());
  assert.equal(parsed.all[0]?.type, "from_domain");
  parse(Rule, rule({ action: "review", recipientId: undefined, uncertainty: "Few examples." }));
  parse(Rule, rule({ action: "skip", recipientId: undefined, priority: 1 }));
  reject(Rule, rule({ recipientId: undefined }), /forward rule needs a recipientId/);
  reject(Rule, rule({ action: "review" }), /no other action may have one/);
  reject(Rule, rule({ id: "Forward Invoices" }));
  reject(Rule, rule({ priority: 0 }));
  reject(Rule, rule({ priority: 1001 }));
  reject(Rule, rule({ priority: 1.5 }));
  reject(Rule, rule({ all: [] }));
  reject(Rule, rule({ all: Array.from({ length: 11 }, () => ({ type: "auto_generated" })) }));
  reject(Rule, rule({ all: [{ type: "unknown" }] }));
  reject(Rule, rule({ action: "reply" }));
  reject(Rule, rule({ rationale: "" }));
  reject(Rule, rule({ support: -1 }));
  reject(Rule, rule({ uncertainty: "u".repeat(401) }));
});

test("Question defaults its outcome to review and bounds its choices", () => {
  const parsed = parse(Question, question("q-one"));
  assert.equal(parsed.defaultOutcome, "review");
  assert.equal(parse(Question, question("q-one", { defaultOutcome: "skip" })).defaultOutcome, "skip");
  parse(Question, question("q-one", { choices: [], affectsRules: [] }));
  reject(Question, question("Q One"));
  reject(Question, question("q-one", { prompt: "" }));
  reject(Question, question("q-one", { tradeoff: "t".repeat(501) }));
  reject(Question, question("q-one", { defaultOutcome: "reply" }));
  reject(Question, question("q-one", { choices: [{ id: "a", label: "A" }, { id: "a", label: "B" }] }), /Choice ids must be unique/);
  reject(Question, question("q-one", { choices: Array.from({ length: 7 }, (_, index) => ({ id: `c-${index}`, label: "C" })) }));
  reject(Question, question("q-one", { choices: [{ id: "A", label: "A" }] }));
  reject(Question, question("q-one", { affectsRules: ["r", "r"] }));
});

test("Recipient normalizes the address and requires a known source", () => {
  const parsed = parse(Recipient, { id: "finance", address: " Finance@Example.com ", label: "Finance", source: "owner" });
  assert.equal(parsed.address, "finance@example.com");
  reject(Recipient, { id: "finance", address: "finance@example.com", label: "Finance" });
  reject(Recipient, { id: "finance", address: "finance@example.com", label: "Finance", source: "guess" });
  reject(Recipient, { id: "Finance", address: "finance@example.com", label: "Finance", source: "owner" });
  reject(Recipient, { id: "finance", address: "nope", label: "Finance", source: "owner" });
  reject(Recipient, { id: "finance", address: "finance@example.com", label: "", source: "owner" });
});

test("ManualProposal accepts a complete manual and enforces its question batch size", () => {
  const parsed = parse(ManualProposal, proposal());
  assert.equal(parsed.recipients[0]?.address, "finance@example.com");
  assert.equal(parsed.questions[0]?.defaultOutcome, "review");
  parse(ManualProposal, proposal({ questions: [], reviewerNotes: "No contradictions found." }));
  parse(ManualProposal, proposal({ questions: Array.from({ length: 7 }, (_, index) => question(`q-${index}`)) }));
  parse(ManualProposal, proposal({ rules: [], categories: [], questions: [] }));
  reject(ManualProposal, proposal({ questions: [question("q-one")] }), /Ask 3 to 7 questions/);
  reject(ManualProposal, proposal({ questions: [question("q-one"), question("q-two")] }), /Ask 3 to 7 questions/);
  reject(ManualProposal, proposal({ questions: Array.from({ length: 8 }, (_, index) => question(`q-${index}`)) }));
  reject(ManualProposal, proposal({ questions: [question("q-one"), question("q-one"), question("q-three")] }), /Question ids must be unique/);
});

test("ManualProposal checks that rules, categories, recipients, and questions agree", () => {
  reject(ManualProposal, proposal({ rules: [rule({ recipientId: "ghost" })] }), /unknown recipient "ghost"/);
  reject(ManualProposal, proposal({ categories: [] }), /unknown category "vendor-invoice"/);
  reject(ManualProposal, proposal({ questions: [question("q-one", { affectsRules: ["ghost-rule"] }), question("q-two"), question("q-three")] }), /unknown rule "ghost-rule"/);
  reject(ManualProposal, proposal({ rules: [rule(), rule()] }), /Rule ids must be unique/);
  reject(ManualProposal, proposal({ categories: [
    { id: "vendor-invoice", description: "x", examples: [] }, { id: "vendor-invoice", description: "y", examples: [] },
  ] }), /Category ids must be unique/);
  const finance = { id: "finance", address: "finance@example.com", label: "Finance", source: "owner" };
  reject(ManualProposal, proposal({ recipients: [finance, { ...finance, address: "other@example.com" }] }), /Recipient ids and addresses must each be unique/);
  reject(ManualProposal, proposal({ recipients: [finance, { ...finance, id: "finance-two", address: "FINANCE@example.com" }] }), /Recipient ids and addresses must each be unique/);
});

test("ManualProposal bounds its text, lists, and coverage counts", () => {
  parse(ManualProposal, proposal({ manualMarkdown: "m".repeat(6000), gaps: Array.from({ length: 20 }, () => "gap") }));
  reject(ManualProposal, proposal({ manualMarkdown: "" }));
  reject(ManualProposal, proposal({ manualMarkdown: "m".repeat(6001) }));
  reject(ManualProposal, proposal({ reviewerNotes: "n".repeat(4001) }));
  reject(ManualProposal, proposal({ gaps: Array.from({ length: 21 }, () => "gap") }));
  reject(ManualProposal, proposal({ coverage: { acquired: -1, eligible: 0, labelled: 0, unmatched: 0, excluded: 0 } }));
  reject(ManualProposal, proposal({ coverage: { acquired: 0, eligible: 0, labelled: 0, unmatched: 0 } }));
  reject(ManualProposal, proposal({ rules: Array.from({ length: 41 }, (_, index) => rule({ id: `r-${index}` })) }));
  reject(ManualProposal, proposal({ categories: Array.from({ length: 21 }, (_, index) => ({ id: `c-${index}`, description: "d", examples: [] })) }));
  reject(ManualProposal, proposal({ recipients: Array.from({ length: 21 }, (_, index) => ({ id: `r-${index}`, address: `r${index}@example.com`, label: "R", source: "owner" })) }));
});

// ---------------------------------------------------------------------------------------------------------------
// Runtime results

test("Classification lists categories, observations, and a reason, and abstains cleanly", () => {
  parse(Classification, { categories: ["vendor-invoice"], observations: ["Has a PDF"], abstain: false, reason: "Looks like an invoice." });
  parse(Classification, { categories: [], observations: [], abstain: true, reason: "Unclear request." });
  reject(Classification, { categories: ["vendor-invoice"], observations: [], abstain: true, reason: "Unsure" }, /abstaining classification lists no categories/);
  reject(Classification, { categories: ["Vendor Invoice"], observations: [], abstain: false, reason: "x" });
  reject(Classification, { categories: ["a", "a"], observations: [], abstain: false, reason: "x" });
  reject(Classification, { categories: [], observations: ["o".repeat(201)], abstain: false, reason: "x" });
  reject(Classification, { categories: [], observations: Array.from({ length: 11 }, () => "o"), abstain: false, reason: "x" });
  reject(Classification, { categories: [], observations: [], abstain: false, reason: "" });
  reject(Classification, { categories: [], observations: [], abstain: "no", reason: "x" });
});

test("Decision requires a rule and recipient exactly when forwarding", () => {
  parse(Decision, { action: "forward", ruleId: "forward-invoices", recipient: "finance@example.com", reason: "rule", matchedRuleIds: ["forward-invoices"] });
  parse(Decision, { action: "review", ruleId: null, recipient: null, reason: "no_rule", matchedRuleIds: [] });
  parse(Decision, { action: "skip", ruleId: null, recipient: null, reason: "loop", matchedRuleIds: [] });
  assert.equal(parse(Decision, { action: "review", ruleId: null, recipient: "Finance@Example.com", reason: "x", matchedRuleIds: [] }).recipient, "finance@example.com");
  reject(Decision, { action: "forward", ruleId: null, recipient: "finance@example.com", reason: "x", matchedRuleIds: [] }, /names the rule and the recipient/);
  reject(Decision, { action: "forward", ruleId: "r", recipient: null, reason: "x", matchedRuleIds: [] }, /names the rule and the recipient/);
  reject(Decision, { action: "reply", ruleId: null, recipient: null, reason: "x", matchedRuleIds: [] });
  reject(Decision, { action: "review", ruleId: null, recipient: null, reason: "", matchedRuleIds: [] });
  reject(Decision, { action: "review", ruleId: null, recipient: null, reason: "x", matchedRuleIds: ["a", "a"] });
  reject(Decision, { action: "review", ruleId: null, recipient: null, reason: "x" });
});

// ---------------------------------------------------------------------------------------------------------------
// Wire bodies

test("IngressBody accepts complete and truncated deliveries", () => {
  parse(IngressBody, ingress());
  parse(IngressBody, ingress({ envelope: { from: "", to: "agent@agents.example.com" } }));
  parse(IngressBody, ingress({ raw: null, truncated: true, rawSize: 700_000, cfAuthenticationResults: null }));
});

test("IngressBody ties raw, truncated, and rawSize together", () => {
  reject(IngressBody, ingress({ raw: null, truncated: false }), /raw is null exactly when/);
  reject(IngressBody, ingress({ truncated: true }), /raw is null exactly when/);
  reject(IngressBody, ingress({ rawSize: 5 }), /rawSize does not match/);
  const padded = Buffer.from("ab");
  parse(IngressBody, ingress({ raw: base64Of(padded), rawSize: 2 }));
  reject(IngressBody, ingress({ raw: base64Of(padded), rawSize: 3 }), /rawSize does not match/);
  const single = Buffer.from("a");
  parse(IngressBody, ingress({ raw: base64Of(single), rawSize: 1 }));
  parse(IngressBody, ingress({ raw: "", rawSize: 0 }));
});

test("IngressBody is strict and bounds every field", () => {
  reject(IngressBody, ingress({ v: 2 }));
  reject(IngressBody, { ...ingress(), extra: true });
  reject(IngressBody, ingress({ envelope: { from: "a@example.com", to: "b@example.com", extra: 1 } }));
  reject(IngressBody, ingress({ envelope: { from: "a@example.com", to: "" } }));
  reject(IngressBody, ingress({ envelope: { from: "a".repeat(321), to: "b@example.com" } }));
  reject(IngressBody, ingress({ receivedAt: "not a time" }));
  reject(IngressBody, ingress({ rawSha256: "xyz" }));
  reject(IngressBody, ingress({ raw: "***not base64***" }));
  reject(IngressBody, ingress({ cfAuthenticationResults: "a".repeat(8193) }));
  reject(IngressBody, ingress({ rawSize: -1 }));
  const { raw: _omitted, ...withoutRaw } = ingress();
  reject(IngressBody, withoutRaw);
});

test("IngressBody accepts a maximum-size message and rejects one byte over the cap", () => {
  assert.equal(INGRESS_MAX_RAW_BYTES, 512 * 1024);
  const full = Buffer.alloc(INGRESS_MAX_RAW_BYTES, 0x61);
  parse(IngressBody, ingress({ raw: base64Of(full), rawSize: full.length, rawSha256: sha256Hex(full) }));
  const over = Buffer.alloc(INGRESS_MAX_RAW_BYTES + 3, 0x61);
  reject(IngressBody, ingress({ raw: base64Of(over), rawSize: over.length, rawSha256: sha256Hex(over) }));
});

test("IngressBody takes the header section of a truncated message, and of no other", () => {
  const head = Buffer.from("From: billing@vendor.example.com\r\nSubject: Invoice\r\n\r\n");
  const truncated = { raw: null, truncated: true, rawSize: 700_000 };
  assert.equal(parse(IngressBody, ingress({ ...truncated, head: base64Of(head) })).head, base64Of(head));
  parse(IngressBody, ingress({ ...truncated, head: null }));
  parse(IngressBody, ingress({ ...truncated }));
  // A complete message has no use for it, and the header section is bounded.
  reject(IngressBody, ingress({ head: base64Of(head) }), /head accompanies a truncated message only/);
  parse(IngressBody, ingress({ head: null }));
  assert.equal(INGRESS_MAX_HEAD_BYTES, 64 * 1024);
  parse(IngressBody, ingress({ ...truncated, head: base64Of(Buffer.alloc(INGRESS_MAX_HEAD_BYTES, 0x61)) }));
  reject(IngressBody, ingress({ ...truncated, head: base64Of(Buffer.alloc(INGRESS_MAX_HEAD_BYTES + 3, 0x61)) }));
  reject(IngressBody, ingress({ ...truncated, head: "***not base64***" }));
  reject(IngressBody, ingress({ ...truncated, head: 7 }));
});

test("SendBody validates the effect key, addresses, subject, and text, and is strict", () => {
  const body = { v: 1, effectKey: hex64, from: "Agent@agents.example.com", to: "finance@example.com", subject: "Fwd: Invoice 42", text: "Body" };
  const parsed = parse(SendBody, body);
  assert.equal(parsed.from, "agent@agents.example.com");
  parse(SendBody, { ...body, subject: "" });
  reject(SendBody, { ...body, v: 2 });
  reject(SendBody, { ...body, effectKey: "short" });
  reject(SendBody, { ...body, from: "agent" });
  reject(SendBody, { ...body, to: "" });
  reject(SendBody, { ...body, subject: "s".repeat(601) });
  reject(SendBody, { ...body, text: "" });
  reject(SendBody, { ...body, text: "t".repeat(30_001) });
  reject(SendBody, { ...body, cc: "x@example.com" });
});

// ---------------------------------------------------------------------------------------------------------------
// Job payloads

test("job payload schemas accept ids only and reject unknown fields", () => {
  parse(ResearchInterpretPayload, { runId: uuid1 });
  parse(ResearchAcquirePayload, { runId: uuid1 });
  parse(ResearchEvidencePayload, { runId: uuid1, batchIndex: 0, evidenceIds: [uuid1, uuid2] });
  parse(ResearchSynthesizePayload, { runId: uuid1, revision: 2 });
  parse(MailDecidePayload, { eventId: uuid1 });
  parse(OutboxSendPayload, { effectId: uuid1 });
  parse(ReplayFreshPayload, { versionId: uuid1 });
  reject(ResearchInterpretPayload, { runId: "nope" });
  reject(ResearchInterpretPayload, { runId: uuid1, text: "mail body" });
  reject(MailDecidePayload, {});
  reject(OutboxSendPayload, { effectId: uuid1, secret: "x" });
  reject(ReplayFreshPayload, { versionId: 5 });
  reject(ResearchSynthesizePayload, { runId: uuid1, revision: 0 });
});

test("ResearchEvidencePayload freezes one batch of at most 25 distinct evidence ids", () => {
  const ids = (count: number) => Array.from({ length: count }, () => randomUUID());
  parse(ResearchEvidencePayload, { runId: uuid1, batchIndex: 3, evidenceIds: ids(25) });
  reject(ResearchEvidencePayload, { runId: uuid1, batchIndex: 3, evidenceIds: ids(26) });
  reject(ResearchEvidencePayload, { runId: uuid1, batchIndex: 3, evidenceIds: [] });
  reject(ResearchEvidencePayload, { runId: uuid1, batchIndex: 3, evidenceIds: [uuid1, uuid1] });
  reject(ResearchEvidencePayload, { runId: uuid1, batchIndex: -1, evidenceIds: [uuid1] });
  reject(ResearchEvidencePayload, { runId: uuid1, evidenceIds: [uuid1] });
});

test("parseJobPayload dispatches on kind and names the kind in its error", () => {
  assert.deepEqual(parseJobPayload("mail.decide", { eventId: uuid1 }), { eventId: uuid1 });
  assert.deepEqual(parseJobPayload("research.synthesize", { runId: uuid1, revision: 3 }), { runId: uuid1, revision: 3 });
  assert.throws(() => parseJobPayload("mail.decide", { runId: uuid1 }), /Invalid mail\.decide job payload/);
  assert.throws(() => parseJobPayload("outbox.send", null), /Invalid outbox\.send job payload/);
  assert.deepEqual(Object.keys(JobPayloadSchemas).sort(), [...JobKind.options].sort());
});

// ---------------------------------------------------------------------------------------------------------------
// Owner API inputs

test("CreateSkillInput bounds title, goal, and narration and trims them", () => {
  const parsed = parse(CreateSkillInput, { title: "  Triage  ", goal: " Route invoices. ", narration: " I forward invoices. " });
  assert.deepEqual(parsed, { title: "Triage", goal: "Route invoices.", narration: "I forward invoices." });
  parse(CreateSkillInput, { title: "t".repeat(120), goal: "g".repeat(4000), narration: "n".repeat(20_000) });
  assert.equal("narration" in parse(CreateSkillInput, { title: "t", goal: "g" }), false);
  reject(CreateSkillInput, { title: "", goal: "g" });
  reject(CreateSkillInput, { title: "   ", goal: "g" });
  reject(CreateSkillInput, { title: "t".repeat(121), goal: "g" });
  reject(CreateSkillInput, { title: "t", goal: "g".repeat(4001) });
  reject(CreateSkillInput, { title: "t", goal: "g", narration: "n".repeat(20_001) });
  reject(CreateSkillInput, { title: "t" });
  reject(CreateSkillInput, { title: "t", goal: "g", agentId: uuid1 });
});

test("UpdateSkillInput needs at least one field and applies the same bounds", () => {
  parse(UpdateSkillInput, { title: "New" });
  parse(UpdateSkillInput, { goal: "New goal" });
  parse(UpdateSkillInput, { title: "New", goal: "Newer" });
  reject(UpdateSkillInput, {}, /Provide a title or a goal/);
  reject(UpdateSkillInput, { title: "t".repeat(121) });
  reject(UpdateSkillInput, { goal: "" });
  reject(UpdateSkillInput, { title: "x", kind: "browser_legacy" });
});

test("ResearchSource and ResearchScopeInput accept import and bounded Gmail scopes", () => {
  parse(ResearchScopeInput, { source: { kind: "import" } });
  const gmail = { kind: "gmail", connectionId: uuid1, query: "list:finance@example.com", after: "2026-01-01", before: "2026-03-01" };
  const parsed = parse(ResearchScopeInput, { source: gmail });
  assert.equal(parsed.source.kind === "gmail" && parsed.source.maxMessages, 200);
  assert.equal(parse(ResearchSource, { ...gmail, maxMessages: 1 }).kind, "gmail");
  parse(ResearchSource, { ...gmail, maxMessages: 500 });
  reject(ResearchSource, { ...gmail, maxMessages: 0 });
  reject(ResearchSource, { ...gmail, maxMessages: 501 });
  reject(ResearchSource, { ...gmail, maxMessages: 1.5 });
});

test("ResearchSource rejects inverted windows, bad dates, missing fields, and unknown kinds", () => {
  const gmail = { kind: "gmail", connectionId: uuid1, query: "q", after: "2026-01-01", before: "2026-03-01" };
  reject(ResearchSource, { ...gmail, after: "2026-03-01", before: "2026-01-01" }, /start before it ends/);
  reject(ResearchSource, { ...gmail, after: "2026-03-01", before: "2026-03-01" }, /start before it ends/);
  reject(ResearchSource, { ...gmail, after: "01/01/2026" });
  reject(ResearchSource, { ...gmail, query: "" });
  reject(ResearchSource, { ...gmail, query: "q".repeat(501) });
  reject(ResearchSource, { ...gmail, connectionId: "conn" });
  reject(ResearchSource, { kind: "gmail" });
  reject(ResearchSource, { kind: "imap" });
  reject(ResearchSource, { kind: "import", extra: true });
  reject(ResearchScopeInput, { kind: "import" });
  reject(ResearchScopeInput, { source: { kind: "import" }, extra: true });
});

test("AnswersInput maps question ids to answers and carries owner recipients", () => {
  const parsed = parse(AnswersInput, {
    answers: { "q-one": "forward", "q-two": " Only invoices over 100 " },
    recipients: [{ id: "finance", address: "Finance@Example.com", label: "Finance" }],
  });
  assert.deepEqual(parsed.answers, { "q-one": "forward", "q-two": "Only invoices over 100" });
  assert.equal(parsed.recipients[0]?.address, "finance@example.com");
  assert.deepEqual(parse(AnswersInput, { answers: {} }).recipients, []);
  reject(AnswersInput, { answers: { "Q One": "x" } });
  reject(AnswersInput, { answers: { "q-one": "" } });
  reject(AnswersInput, { answers: { "q-one": "a".repeat(1001) } });
  reject(AnswersInput, { answers: Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`q-${index}`, "a"])) }, /At most 20 answers/);
  reject(AnswersInput, { answers: {}, recipients: [{ id: "finance", address: "nope", label: "Finance" }] });
  reject(AnswersInput, { answers: {}, recipients: [{ id: "finance", address: "a@example.com", label: "A", source: "owner" }] });
  reject(AnswersInput, {
    answers: {},
    recipients: [{ id: "a", address: "a@example.com", label: "A" }, { id: "a", address: "b@example.com", label: "B" }],
  }, /Recipient ids and addresses must each be unique/);
  reject(AnswersInput, { recipients: [] });
});

test("ApproveInput requires the run, revision, and digest", () => {
  assert.deepEqual(parse(ApproveInput, { runId: uuid1, revision: 2, digest: hex64 }), { runId: uuid1, revision: 2, digest: hex64 });
  reject(ApproveInput, { runId: uuid1, revision: 0, digest: hex64 });
  reject(ApproveInput, { runId: uuid1, revision: 1, digest: "abc" });
  reject(ApproveInput, { runId: "run", revision: 1, digest: hex64 });
  reject(ApproveInput, { runId: uuid1, revision: 1 });
  reject(ApproveInput, { runId: uuid1, revision: 1, digest: hex64, approvedBy: "me" });
});

test("ActivationInput requires confirmed recipients to go live and bounds the daily cap", () => {
  parse(ActivationInput, { mode: "paused", versionId: uuid1 });
  parse(ActivationInput, { mode: "shadow", versionId: uuid1, dailyCap: 100 });
  const live = parse(ActivationInput, { mode: "live", versionId: uuid1, allowedRecipients: ["Finance@Example.com"], dailyCap: 1 });
  assert.deepEqual(live.allowedRecipients, ["finance@example.com"]);
  reject(ActivationInput, { mode: "live", versionId: uuid1 }, /requires the allowed recipients/);
  reject(ActivationInput, { mode: "live", versionId: uuid1, allowedRecipients: [] }, /requires the allowed recipients/);
  reject(ActivationInput, { mode: "shadow", versionId: uuid1, dailyCap: 0 });
  reject(ActivationInput, { mode: "shadow", versionId: uuid1, dailyCap: 101 });
  reject(ActivationInput, { mode: "armed", versionId: uuid1 });
  reject(ActivationInput, { mode: "live", versionId: "v1", allowedRecipients: ["a@example.com"] });
  reject(ActivationInput, { mode: "live", versionId: uuid1, allowedRecipients: ["a@example.com", "A@example.com"] }, /unique/);
  reject(ActivationInput, { mode: "live", versionId: uuid1, allowedRecipients: ["not-an-address"] });
  reject(ActivationInput, { mode: "shadow", versionId: uuid1, generation: 5 });
});

test("SourceIdentity accepts list and sender identities, and BindingInput only a captured event", () => {
  assert.equal(parse(SourceIdentity, "list:finance.example.com"), "list:finance.example.com");
  assert.equal(parse(SourceIdentity, " Sender:Vendor@Example.com "), "sender:vendor@example.com");
  for (const identity of ["finance.example.com", "list:", "list:has space", "sender:not-an-address", "group:finance", "sender:a@b", `list:${"a".repeat(251)}`]) {
    reject(SourceIdentity, identity);
  }
  assert.deepEqual(parse(BindingInput, { eventId: uuid1 }), { eventId: uuid1 });
  reject(BindingInput, {});
  reject(BindingInput, { sourceIdentity: "list:finance.example.com" }); // An owner cannot name a feed.
  reject(BindingInput, { sourceIdentity: "list:a.example.com", eventId: uuid1 });
  reject(BindingInput, { eventId: "evt" });
});

test("AttachSubagentInput requires distinct stages and defaults to every skill", () => {
  const parsed = parse(AttachSubagentInput, { templateId: "evidence-reviewer", displayName: " Reviewer ", allowedStages: ["research", "synthesis"] });
  assert.deepEqual(parsed, { templateId: "evidence-reviewer", displayName: "Reviewer", allowedStages: ["research", "synthesis"], skillIds: null });
  assert.deepEqual(parse(AttachSubagentInput, { templateId: "t", displayName: "R", allowedStages: ["research"], skillIds: [uuid1, uuid2] }).skillIds, [uuid1, uuid2]);
  assert.equal(parse(AttachSubagentInput, { templateId: "t", displayName: "R", allowedStages: ["research"], skillIds: null }).skillIds, null);
  const base = { templateId: "t", displayName: "R", allowedStages: ["research"] };
  reject(AttachSubagentInput, { ...base, allowedStages: [] });
  reject(AttachSubagentInput, { ...base, allowedStages: ["deploy"] });
  reject(AttachSubagentInput, { ...base, allowedStages: ["research", "research"] });
  reject(AttachSubagentInput, { ...base, displayName: "d".repeat(81) });
  reject(AttachSubagentInput, { ...base, displayName: " " });
  reject(AttachSubagentInput, { ...base, templateId: "Evidence Reviewer" });
  reject(AttachSubagentInput, { ...base, skillIds: ["not-a-uuid"] });
  reject(AttachSubagentInput, { ...base, skillIds: [uuid1, uuid1] });
  reject(AttachSubagentInput, { ...base, skillIds: Array.from({ length: 51 }, () => randomUUID()) });
  reject(AttachSubagentInput, { ...base, enabled: false });
});

test("UpdateAttachmentInput needs a change and distinguishes all skills (null) from unchanged", () => {
  assert.deepEqual(parse(UpdateAttachmentInput, { displayName: "Renamed" }), { displayName: "Renamed" });
  assert.deepEqual(parse(UpdateAttachmentInput, { enabled: false }), { enabled: false });
  assert.deepEqual(parse(UpdateAttachmentInput, { skillIds: null }), { skillIds: null });
  assert.deepEqual(parse(UpdateAttachmentInput, { allowedStages: ["classify"], skillIds: [uuid1] }), { allowedStages: ["classify"], skillIds: [uuid1] });
  reject(UpdateAttachmentInput, {}, /at least one field/);
  reject(UpdateAttachmentInput, { displayName: undefined }, /at least one field/);
  reject(UpdateAttachmentInput, { allowedStages: [] });
  reject(UpdateAttachmentInput, { displayName: "" });
  reject(UpdateAttachmentInput, { enabled: "no" });
  reject(UpdateAttachmentInput, { templateId: "other" });
});

test("ResolveEffectInput accepts only sent or not_sent", () => {
  assert.deepEqual(parse(ResolveEffectInput, { resolution: "sent" }), { resolution: "sent" });
  assert.deepEqual(parse(ResolveEffectInput, { resolution: "not_sent" }), { resolution: "not_sent" });
  reject(ResolveEffectInput, { resolution: "retry" });
  reject(ResolveEffectInput, {});
  reject(ResolveEffectInput, { resolution: "sent", note: "x" });
});
