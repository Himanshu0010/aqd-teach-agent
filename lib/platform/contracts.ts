// Valibot schemas and inferred types for every model-facing, wire-facing, and API-facing shape of the platform
// (docs/platform/ARCHITECTURE.md, "Contracts"). Every string and list is bounded.
//
// Conventions: wire bodies and API inputs are strict (unknown keys are rejected, so typos and smuggled fields fail
// loudly). Model results and stored shapes ignore unknown keys. Where a schema normalizes input (trim, lowercase),
// the inferred type is the normalized output.
import * as v from "valibot";

// ---------------------------------------------------------------------------------------------------------------
// Building blocks

const KEBAB_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DOMAIN_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EVIDENCE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Maximum raw MIME bytes the Email Worker sends; anything larger arrives as `raw: null, truncated: true`. */
export const INGRESS_MAX_RAW_BYTES = 512 * 1024;
const MAX_RAW_SIZE = 64 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(INGRESS_MAX_RAW_BYTES / 3) * 4;
/** Most bytes of header section the Email Worker sends with a message it truncated (see `IngressBody.head`). */
export const INGRESS_MAX_HEAD_BYTES = 64 * 1024;
const MAX_HEAD_BASE64_LENGTH = Math.ceil(INGRESS_MAX_HEAD_BYTES / 3) * 4;

/** A trimmed string with length bounds. */
const text = (min: number, max: number) => v.pipe(v.string(), v.trim(), v.minLength(min), v.maxLength(max));
const count = (max: number) => v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(max));
const positiveInt = (max: number) => v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(max));
const isoTimestamp = v.pipe(v.string(), v.isoTimestamp());
export const IsoTimestamp = isoTimestamp;

const hasUniqueValues = (items: readonly unknown[]) => new Set(items).size === items.length;
const uniqueBy = <T>(key: (item: T) => string, message: string) =>
  v.check((items: T[]) => hasUniqueValues(items.map(key)), message);

/** A bounded list of distinct primitive values. */
const uniqueList = <TItem extends v.GenericSchema>(item: TItem, max: number, min = 0) =>
  v.pipe(
    v.array(item),
    v.minLength(min),
    v.maxLength(max),
    v.check((items: v.InferOutput<TItem>[]) => hasUniqueValues(items), "Values must be unique."),
  );

export const Uuid = v.pipe(v.string(), v.uuid());
/** True for a well-formed uuid, so an id from a client that is not one can be treated as not found instead of reaching a uuid column. */
export const isUuid = (value: unknown): value is string => v.is(Uuid, value);
export const Sha256Hex = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
/** Stable ids for rules, categories, questions, choices, recipients, and findings. */
export const KebabId = v.pipe(v.string(), v.maxLength(64), v.regex(KEBAB_ID));
/** Ids of evidence items as presented to a model: a uuid or a short alias from the frozen packet. */
export const EvidenceId = v.pipe(v.string(), v.regex(EVIDENCE_ID));
/** A lowercased email address. */
export const EmailAddress = v.pipe(v.string(), v.trim(), v.toLowerCase(), v.maxLength(254), v.email());

const DomainName = v.pipe(v.string(), v.trim(), v.toLowerCase(), v.regex(DOMAIN_NAME));
const evidenceIds = (max: number) => uniqueList(EvidenceId, max);

// ---------------------------------------------------------------------------------------------------------------
// Enums (each mirrors a check constraint in lib/platform/migrations/001_platform.ts)

export const SkillKind = v.picklist(["email_triage", "browser_legacy"]);
export type SkillKind = v.InferOutput<typeof SkillKind>;

export const AuthoringState = v.picklist(["draft", "researching", "needs_answers", "ready_for_review", "approved"]);
export type AuthoringState = v.InferOutput<typeof AuthoringState>;

export const ActivationMode = v.picklist(["paused", "shadow", "live"]);
export type ActivationMode = v.InferOutput<typeof ActivationMode>;

export const ResearchStatus = v.picklist([
  "queued", "interpreting", "awaiting_scope", "acquiring", "researching", "synthesizing",
  "needs_answers", "ready_for_review", "failed", "cancelled",
]);
export type ResearchStatus = v.InferOutput<typeof ResearchStatus>;

export const JobKind = v.picklist([
  "research.interpret", "research.acquire", "research.evidence", "research.synthesize",
  "mail.decide", "outbox.send", "replay.fresh",
  // The personal layer (docs/platform/PERSONAL_LAYER.md). The worker leases a kind only when it has a handler for it.
  "memory.review", "summary.roll", "schedule.run", "notice.send",
]);
export type JobKind = v.InferOutput<typeof JobKind>;

export const JobStatus = v.picklist(["queued", "leased", "done", "failed", "cancelled"]);
export type JobStatus = v.InferOutput<typeof JobStatus>;

export const EffectStatus = v.picklist(["pending", "authorized", "sent", "unknown", "failed", "suppressed", "cancelled"]);
export type EffectStatus = v.InferOutput<typeof EffectStatus>;

export const EffectAttemptStatus = v.picklist(["started", "accepted", "rejected", "unknown"]);
export type EffectAttemptStatus = v.InferOutput<typeof EffectAttemptStatus>;

export const DecisionAction = v.picklist(["forward", "review", "skip"]);
export type DecisionAction = v.InferOutput<typeof DecisionAction>;

export const InboundStatus = v.picklist(["admitted", "unassigned", "contested", "duplicate_conflict", "rejected"]);
export type InboundStatus = v.InferOutput<typeof InboundStatus>;

export const ConnectionVendor = v.picklist(["composio_connect", "import"]);
export type ConnectionVendor = v.InferOutput<typeof ConnectionVendor>;

export const ConnectionStatus = v.picklist(["pending", "active", "revoked"]);
export type ConnectionStatus = v.InferOutput<typeof ConnectionStatus>;

export const EvidenceSourceKind = v.picklist(["import", "gmail"]);
export type EvidenceSourceKind = v.InferOutput<typeof EvidenceSourceKind>;

export const EvidenceCohort = v.picklist(["train", "holdout"]);
export type EvidenceCohort = v.InferOutput<typeof EvidenceCohort>;

/** How an observed historical outcome was established. */
export const ObservedBasis = v.picklist(["labelled", "sent_copy", "owner_verified", "inferred", "unknown"]);
export type ObservedBasis = v.InferOutput<typeof ObservedBasis>;

export const ReplayKind = v.picklist(["policy", "fresh"]);
export type ReplayKind = v.InferOutput<typeof ReplayKind>;

export const SourceKind = v.picklist(["list", "sender"]);
export type SourceKind = v.InferOutput<typeof SourceKind>;

/** The stages a subagent attachment may be mounted in: the four that read or classify mail. */
export const SubagentStageName = v.picklist(["interpret", "research", "synthesis", "classify"]);
export type SubagentStageName = v.InferOutput<typeof SubagentStageName>;

/**
 * Every Flue stage of the platform. `memory_review` and `owner_summary` work on what the owner said, never on mail, and mount
 * no subagent, so they are not in SubagentStageName (and `subagent_attachments.allowed_stages` does not allow them).
 */
export const StageName = v.picklist([...SubagentStageName.options, "memory_review", "owner_summary"]);
export type StageName = v.InferOutput<typeof StageName>;

export const StageAttemptStatus = v.picklist(["frozen", "dispatched", "settled", "failed", "superseded"]);
export type StageAttemptStatus = v.InferOutput<typeof StageAttemptStatus>;

/** `evidence_refs.observed`: what a person historically did with a message. */
export const ObservedOutcome = v.object({
  action: v.nullable(DecisionAction),
  destination: v.nullable(v.pipe(v.string(), v.maxLength(320))),
  basis: ObservedBasis,
});
export type ObservedOutcome = v.InferOutput<typeof ObservedOutcome>;

// ---------------------------------------------------------------------------------------------------------------
// NormalizedMail

/** Headers kept on a normalized message; everything else is dropped. Names are lowercase. */
export const MailHeaderName = v.picklist([
  "list-id", "list-post", "x-google-group-id", "auto-submitted", "x-auto-response-suppress", "precedence",
  "x-aqd-effect", "in-reply-to", "references", "return-path", "delivered-to", "x-original-from",
]);
export type MailHeaderName = v.InferOutput<typeof MailHeaderName>;

const AuthVerdict = v.pipe(v.string(), v.regex(/^[a-z]{1,16}$/));
const AuthMethod = v.object({ result: AuthVerdict, domain: v.nullable(DomainName) });

/** Parsed from the first Cloudflare-prepended Authentication-Results header. Verdicts are lowercase. */
export const AuthResults = v.object({
  dkim: v.pipe(v.array(AuthMethod), v.maxLength(8)),
  spf: v.nullable(AuthMethod),
  dmarc: v.nullable(AuthMethod),
  issuer: v.nullable(text(1, 255)),
});
export type AuthResults = v.InferOutput<typeof AuthResults>;

const Mailbox = v.object({
  address: v.pipe(v.string(), v.maxLength(320)),
  name: v.pipe(v.string(), v.maxLength(200)),
});
const MailAttachment = v.object({
  filename: v.nullable(v.pipe(v.string(), v.maxLength(255))),
  mimeType: v.pipe(v.string(), v.maxLength(255)),
  size: count(MAX_RAW_SIZE),
});
const AddressList = v.pipe(v.array(v.pipe(v.string(), v.maxLength(320))), v.maxLength(100));

/**
 * A bounded, sanitized message. `from.address` is an empty string when the message has none, and `date` and
 * `messageId` are null when absent or unparseable, so policy can review malformed mail instead of failing to parse it.
 * `malformed` is set when the content that was provided could not be understood (the parser gave up, or there is no
 * usable sender: none, or an ambiguous one such as a second From header or a From naming several mailboxes); stored
 * messages from before the flag existed read as not malformed.
 */
export const NormalizedMail = v.object({
  messageId: v.nullable(v.pipe(v.string(), v.maxLength(998))),
  from: Mailbox,
  to: AddressList,
  cc: AddressList,
  replyTo: v.nullable(v.pipe(v.string(), v.maxLength(320))),
  subject: v.pipe(v.string(), v.maxLength(500)),
  date: v.nullable(isoTimestamp),
  text: v.pipe(v.string(), v.maxLength(20_000)),
  attachments: v.pipe(v.array(MailAttachment), v.maxLength(50)),
  headers: v.record(MailHeaderName, v.pipe(v.string(), v.maxLength(2000))),
  authResults: v.nullable(AuthResults),
  rawSha256: Sha256Hex,
  rawSize: count(MAX_RAW_SIZE),
  truncated: v.boolean(),
  malformed: v.optional(v.boolean(), false),
});
export type NormalizedMail = v.InferOutput<typeof NormalizedMail>;

// ---------------------------------------------------------------------------------------------------------------
// Research: brief, findings, categories, rules, questions, manual

export const GoalBrief = v.object({
  objective: text(1, 1000),
  permittedActions: uniqueList(DecisionAction, 3, 1),
  forbiddenActions: uniqueList(text(1, 64), 10),
  sources: v.pipe(v.array(text(1, 300)), v.maxLength(10)),
  sensitiveTopics: v.pipe(v.array(text(1, 200)), v.maxLength(20)),
  recipientCandidates: v.pipe(v.array(text(1, 200)), v.maxLength(20)),
  unknowns: v.pipe(v.array(text(1, 300)), v.maxLength(20)),
  assumptions: v.pipe(v.array(text(1, 300)), v.maxLength(20)),
});
export type GoalBrief = v.InferOutput<typeof GoalBrief>;

/** A pattern, exception, or gap found in one evidence batch, with the items that show it and those that contradict it. */
export const EvidenceFinding = v.object({
  id: KebabId,
  description: text(1, 600),
  evidenceIds: evidenceIds(50),
  counterexampleIds: evidenceIds(50),
  support: count(100_000),
});
export type EvidenceFinding = v.InferOutput<typeof EvidenceFinding>;

const findings = (max: number) =>
  v.pipe(v.array(EvidenceFinding), v.maxLength(max), uniqueBy((finding: EvidenceFinding) => finding.id, "Finding ids must be unique."));

export const EvidenceFindings = v.object({
  patterns: findings(30),
  exceptions: findings(30),
  gaps: findings(20),
  outcomeNotes: v.pipe(v.array(text(1, 300)), v.maxLength(20)),
});
export type EvidenceFindings = v.InferOutput<typeof EvidenceFindings>;

export const Category = v.object({
  id: KebabId,
  description: text(1, 300),
  examples: evidenceIds(10),
});
export type Category = v.InferOutput<typeof Category>;

const Terms = uniqueList(text(1, 100), 20, 1);

/** A deterministic condition over a message; `category` is semantic and needs a classification. */
export const Predicate = v.variant("type", [
  v.object({ type: v.literal("from_domain"), domains: uniqueList(DomainName, 20, 1) }),
  v.object({ type: v.literal("from_address"), addresses: uniqueList(EmailAddress, 20, 1) }),
  v.object({ type: v.literal("subject_contains"), terms: Terms }),
  v.object({ type: v.literal("body_contains"), terms: Terms }),
  v.object({ type: v.literal("has_attachment"), value: v.boolean() }),
  v.object({ type: v.literal("header_present"), name: MailHeaderName }),
  v.object({ type: v.literal("auto_generated") }),
  v.object({ type: v.literal("category"), id: KebabId }),
]);
export type Predicate = v.InferOutput<typeof Predicate>;

/** One row of the decision table. Higher priority wins. A rule matches when every predicate in `all` holds. */
export const Rule = v.pipe(
  v.object({
    id: KebabId,
    priority: positiveInt(1000),
    all: v.pipe(v.array(Predicate), v.minLength(1), v.maxLength(10)),
    action: DecisionAction,
    recipientId: v.optional(KebabId),
    rationale: text(1, 600),
    evidenceIds: evidenceIds(50),
    counterexampleIds: evidenceIds(50),
    support: count(100_000),
    uncertainty: v.optional(text(1, 400)),
  }),
  v.check(
    (rule) => (rule.action === "forward") === (rule.recipientId !== undefined),
    "A forward rule needs a recipientId and no other action may have one.",
  ),
);
export type Rule = v.InferOutput<typeof Rule>;

const Choice = v.object({ id: KebabId, label: text(1, 120) });

/**
 * Where a question's preselected answer came from (docs/platform/PERSONAL_LAYER.md, "Using memory when a skill is set up"):
 * a memory entry or an earlier skill the owner answered it in, the choice that matches, and a note the owner reads. It only
 * preselects a choice on the page; the owner still submits the batch, and the question is still asked. The stage runner
 * refuses a `remembered` whose memory entry or skill was not in the owner context the attempt froze, or whose choice is not
 * one of the question's choices (`manualProblem`).
 */
export const Remembered = v.pipe(
  v.object({
    memoryId: v.optional(Uuid),
    skillId: v.optional(Uuid),
    choiceId: v.optional(KebabId),
    note: text(1, 200),
  }),
  v.check((remembered) => remembered.memoryId !== undefined || remembered.skillId !== undefined, "A remembered answer names the memory entry or the earlier skill it comes from."),
);
export type Remembered = v.InferOutput<typeof Remembered>;

export const Question = v.object({
  id: KebabId,
  prompt: text(1, 500),
  tradeoff: text(1, 500),
  defaultOutcome: v.optional(DecisionAction, "review"),
  choices: v.pipe(v.array(Choice), v.maxLength(6), uniqueBy((choice: v.InferOutput<typeof Choice>) => choice.id, "Choice ids must be unique.")),
  affectsRules: uniqueList(KebabId, 40),
  remembered: v.optional(Remembered),
});
export type Question = v.InferOutput<typeof Question>;

export const RecipientSource = v.picklist(["historical", "owner"]);
export type RecipientSource = v.InferOutput<typeof RecipientSource>;

/** A destination the owner supplies with their answers; the platform marks its source as `owner`. */
const RecipientInput = v.strictObject({ id: KebabId, address: EmailAddress, label: text(1, 120) });

/** An approved or proposed forwarding destination. */
export const Recipient = v.object({ ...RecipientInput.entries, source: RecipientSource });
export type Recipient = v.InferOutput<typeof Recipient>;

const distinctRecipients = <T extends { id: string; address: string }>() =>
  v.check(
    (recipients: T[]) => hasUniqueValues(recipients.map((recipient) => recipient.id)) && hasUniqueValues(recipients.map((recipient) => recipient.address)),
    "Recipient ids and addresses must each be unique.",
  );

/**
 * What the research read. `labelled` is the usable examples whose outcome is known; `unmatched` is the rest of the usable
 * examples, those with no known outcome (it is not a count of messages that no rule covers; the replay reports those).
 */
export const Coverage = v.object({
  acquired: count(100_000),
  eligible: count(100_000),
  labelled: count(100_000),
  unmatched: count(100_000),
  excluded: count(100_000),
});

/** The operating manual proposed for approval. Cross-references (recipients, categories, rules) are checked here. */
export const ManualProposal = v.pipe(
  v.object({
    brief: GoalBrief,
    coverage: Coverage,
    categories: v.pipe(v.array(Category), v.maxLength(20), uniqueBy((category: Category) => category.id, "Category ids must be unique.")),
    rules: v.pipe(v.array(Rule), v.maxLength(40), uniqueBy((rule: Rule) => rule.id, "Rule ids must be unique.")),
    recipients: v.pipe(v.array(Recipient), v.maxLength(20), distinctRecipients<Recipient>()),
    gaps: v.pipe(v.array(text(1, 300)), v.maxLength(20)),
    // Three to seven on the first pass; empty once everything is answered.
    questions: v.pipe(
      v.array(Question),
      v.maxLength(7),
      v.check((questions) => questions.length === 0 || questions.length >= 3, "Ask 3 to 7 questions, or none when every question is answered."),
      uniqueBy((question: Question) => question.id, "Question ids must be unique."),
    ),
    manualMarkdown: text(1, 6000),
    reviewerNotes: v.optional(text(1, 4000)),
  }),
  v.rawCheck(({ dataset, addIssue }) => {
    if (!dataset.typed) return;
    const proposal = dataset.value;
    const recipientIds = new Set(proposal.recipients.map((recipient) => recipient.id));
    const categoryIds = new Set(proposal.categories.map((category) => category.id));
    const ruleIds = new Set(proposal.rules.map((rule) => rule.id));
    for (const rule of proposal.rules) {
      if (rule.recipientId !== undefined && !recipientIds.has(rule.recipientId)) {
        addIssue({ message: `Rule "${rule.id}" forwards to unknown recipient "${rule.recipientId}".` });
      }
      for (const predicate of rule.all) {
        if (predicate.type === "category" && !categoryIds.has(predicate.id)) {
          addIssue({ message: `Rule "${rule.id}" uses unknown category "${predicate.id}".` });
        }
      }
    }
    for (const question of proposal.questions) {
      for (const ruleId of question.affectsRules) {
        if (!ruleIds.has(ruleId)) addIssue({ message: `Question "${question.id}" affects unknown rule "${ruleId}".` });
      }
    }
  }),
);
export type ManualProposal = v.InferOutput<typeof ManualProposal>;

// ---------------------------------------------------------------------------------------------------------------
// Runtime results: classification and decision

/**
 * The classifier's structured result. Category ids must come from the pinned version only (checked by the stage). `sensitive`
 * is its judgment of whether the message touches one of the brief's sensitive topics, given only when it was asked (the version
 * screens sensitive topics, see `screensSensitiveTopics` in policy.ts) and independent of `abstain`, which is about categories.
 */
export const Classification = v.pipe(
  v.object({
    categories: uniqueList(KebabId, 10),
    observations: v.pipe(v.array(text(1, 200)), v.maxLength(10)),
    abstain: v.boolean(),
    reason: text(1, 300),
    sensitive: v.optional(v.boolean()),
  }),
  v.check((classification) => !classification.abstain || classification.categories.length === 0, "An abstaining classification lists no categories."),
);
export type Classification = v.InferOutput<typeof Classification>;

export const Decision = v.pipe(
  v.object({
    action: DecisionAction,
    ruleId: v.nullable(KebabId),
    recipient: v.nullable(EmailAddress),
    reason: text(1, 300),
    matchedRuleIds: uniqueList(KebabId, 40),
  }),
  v.check(
    (decision) => decision.action !== "forward" || (decision.ruleId !== null && decision.recipient !== null),
    "A forward decision names the rule and the recipient.",
  ),
);
export type Decision = v.InferOutput<typeof Decision>;

// ---------------------------------------------------------------------------------------------------------------
// The personal layer (docs/platform/PERSONAL_LAYER.md): enums mirror the check constraints of migration 004, and the two
// results below are what the memory_review and owner_summary stages return.

/** Where the owner said it. */
export const OwnerChannel = v.picklist(["dashboard", "whatsapp"]);
export type OwnerChannel = v.InferOutput<typeof OwnerChannel>;

export const OwnerTurnKind = v.picklist(["goal", "answers", "approval", "activation", "message", "memory", "profile", "reminder", "command"]);
export type OwnerTurnKind = v.InferOutput<typeof OwnerTurnKind>;

/** What the agent knows about its owner: one value per key, replaced and never appended. */
export const ProfileKey = v.picklist(["address_as", "organisation", "role", "timezone", "language", "working_hours", "reply_style"]);
export type ProfileKey = v.InferOutput<typeof ProfileKey>;

export const ProfileSource = v.picklist(["dashboard", "review"]);
export type ProfileSource = v.InferOutput<typeof ProfileSource>;

export const NotifyChannel = v.picklist(["whatsapp", "email", "none"]);
export type NotifyChannel = v.InferOutput<typeof NotifyChannel>;

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const Weekday = v.picklist(WEEKDAYS);
export type Weekday = v.InferOutput<typeof Weekday>;

export const MemoryTarget = v.picklist(["preferences", "notes"]);
export type MemoryTarget = v.InferOutput<typeof MemoryTarget>;

/** `active` is in force and may be shown to a model; `pending` was proposed and stays invisible to every model until the owner confirms it. */
export const MemoryState = v.picklist(["active", "pending"]);
export type MemoryState = v.InferOutput<typeof MemoryState>;

/** Who wrote an entry: the owner on the dashboard, the memory review of something they said, or the owner's own WhatsApp message. */
export const MemorySource = v.picklist(["dashboard", "review", "whatsapp"]);
export type MemorySource = v.InferOutput<typeof MemorySource>;

/**
 * One change a memory review proposes. A review can only add or patch: it never removes, so a model that misreads a turn
 * cannot erase what the owner told the agent. A patch names the span it replaces (free text, matched in code).
 */
export const MemoryOp = v.pipe(
  v.object({
    action: v.picklist(["add", "patch"]),
    old_text: v.optional(text(1, 400)),
    content: text(1, 400),
  }),
  v.check((op) => op.action !== "patch" || op.old_text !== undefined, "A patch needs old_text, the span it replaces."),
);
export type MemoryOp = v.InferOutput<typeof MemoryOp>;

export const MemoryReviewResult = v.object({
  preferences: v.pipe(v.array(MemoryOp), v.maxLength(8)),
  notes: v.pipe(v.array(MemoryOp), v.maxLength(8)),
  profile: v.pipe(v.array(v.object({ key: ProfileKey, value: text(1, 120) })), v.maxLength(8)),
});
export type MemoryReviewResult = v.InferOutput<typeof MemoryReviewResult>;

export const OwnerSummaryResult = v.object({ text: text(1, 8000) });
export type OwnerSummaryResult = v.InferOutput<typeof OwnerSummaryResult>;

/**
 * The allowlisted record of one approved skill (`skill_recalls.recall`), built in code from the approved version and the owner's
 * own answers, never from mail or model prose. It lets the next skill's research say "last time you said..." instead of
 * asking from scratch. Bounds are generous so a stored record always reads back.
 */
export const SkillRecall = v.object({
  title: v.pipe(v.string(), v.maxLength(200)),
  goal: v.pipe(v.string(), v.maxLength(300)),
  versionNumber: positiveInt(100_000),
  mode: ActivationMode,
  recipients: v.pipe(v.array(v.object({ label: v.pipe(v.string(), v.maxLength(120)), address: v.pipe(v.string(), v.maxLength(320)) })), v.maxLength(20)),
  sensitiveTopics: v.pipe(v.array(v.pipe(v.string(), v.maxLength(200))), v.maxLength(20)),
  forbiddenActions: v.pipe(v.array(v.pipe(v.string(), v.maxLength(64))), v.maxLength(10)),
  answered: v.pipe(v.array(v.object({ prompt: v.pipe(v.string(), v.maxLength(500)), answer: v.pipe(v.string(), v.maxLength(1000)) })), v.maxLength(12)),
  rules: v.pipe(v.array(v.object({ action: DecisionAction, does: v.pipe(v.string(), v.maxLength(300)) })), v.maxLength(12)),
});
export type SkillRecall = v.InferOutput<typeof SkillRecall>;

// ---------------------------------------------------------------------------------------------------------------
// Email ingress and send wire bodies

const base64DecodedLength = (encoded: string) =>
  (encoded.length / 4) * 3 - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);

/** `POST /api/platform/ingress/email`, signed by the Email Worker. */
export const IngressBody = v.pipe(
  v.strictObject({
    v: v.literal(1),
    envelope: v.strictObject({
      from: v.pipe(v.string(), v.maxLength(320)), // Empty for a bounce (null sender).
      to: v.pipe(v.string(), v.minLength(1), v.maxLength(320)),
    }),
    receivedAt: isoTimestamp,
    rawSize: count(MAX_RAW_SIZE),
    rawSha256: Sha256Hex,
    raw: v.nullable(v.pipe(v.string(), v.maxLength(MAX_BASE64_LENGTH), v.base64())),
    truncated: v.boolean(),
    /**
     * Optional, and only with a truncated message: the base64 of the message's header section (everything before the first
     * blank line), sent when that section is complete and within INGRESS_MAX_HEAD_BYTES. It lets the app read the From,
     * Message-ID, and Subject of an oversize message and so route it to the feed enrolled by its From identity. Absent or
     * null means the Worker sent none, and the message is routed by its envelope sender alone.
     */
    head: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(MAX_HEAD_BASE64_LENGTH), v.base64()))),
    cfAuthenticationResults: v.nullable(v.pipe(v.string(), v.maxLength(8192))),
  }),
  v.check((body) => (body.raw === null) === body.truncated, "raw is null exactly when the message is truncated."),
  v.check((body) => body.head == null || body.truncated, "head accompanies a truncated message only."),
  v.check((body) => body.raw === null || base64DecodedLength(body.raw) === body.rawSize, "rawSize does not match the length of raw."),
);
export type IngressBody = v.InferOutput<typeof IngressBody>;

/** `POST /send` on the Email Worker, signed with the send credential. */
export const SendBody = v.strictObject({
  v: v.literal(1),
  effectKey: Sha256Hex,
  from: EmailAddress,
  to: EmailAddress,
  subject: v.pipe(v.string(), v.maxLength(600)),
  text: v.pipe(v.string(), v.minLength(1), v.maxLength(30_000)),
});
export type SendBody = v.InferOutput<typeof SendBody>;

// ---------------------------------------------------------------------------------------------------------------
// Job payloads: ids and bounds only, never mail content or secrets

export const ResearchInterpretPayload = v.strictObject({ runId: Uuid });
export const ResearchAcquirePayload = v.strictObject({ runId: Uuid });
/** One frozen batch: the exact evidence ids it covers (at most 25). */
export const ResearchEvidencePayload = v.strictObject({
  runId: Uuid,
  batchIndex: count(10_000),
  evidenceIds: uniqueList(Uuid, 25, 1),
});
export const ResearchSynthesizePayload = v.strictObject({ runId: Uuid, revision: positiveInt(10_000) });
export const MailDecidePayload = v.strictObject({ eventId: Uuid });
export const OutboxSendPayload = v.strictObject({ effectId: Uuid });
export const ReplayFreshPayload = v.strictObject({ versionId: Uuid });
// The personal layer's jobs (docs/platform/PERSONAL_LAYER.md). Ids and one timestamp, never the owner's words.
export const MemoryReviewPayload = v.strictObject({ turnId: Uuid });
export const SummaryRollPayload = v.strictObject({ uptoTurnId: Uuid });
/** `occurrence` is the ISO time the schedule fired for, so one occurrence runs at most once. */
export const ScheduleRunPayload = v.strictObject({ scheduleId: Uuid, occurrence: isoTimestamp });
export const NoticeSendPayload = v.strictObject({ noticeId: Uuid });

export const JobPayloadSchemas = {
  "research.interpret": ResearchInterpretPayload,
  "research.acquire": ResearchAcquirePayload,
  "research.evidence": ResearchEvidencePayload,
  "research.synthesize": ResearchSynthesizePayload,
  "mail.decide": MailDecidePayload,
  "outbox.send": OutboxSendPayload,
  "replay.fresh": ReplayFreshPayload,
  "memory.review": MemoryReviewPayload,
  "summary.roll": SummaryRollPayload,
  "schedule.run": ScheduleRunPayload,
  "notice.send": NoticeSendPayload,
} as const satisfies Record<JobKind, v.GenericSchema>;

export type JobPayloads = { [K in JobKind]: v.InferOutput<(typeof JobPayloadSchemas)[K]> };

/** Validates a job's stored payload for its kind. Throws an Error naming the kind and what is wrong. */
export function parseJobPayload<K extends JobKind>(kind: K, payload: unknown): JobPayloads[K] {
  const result = v.safeParse(JobPayloadSchemas[kind] as v.GenericSchema, payload);
  if (!result.success) throw new Error(`Invalid ${kind} job payload: ${v.summarize(result.issues)}`);
  return result.output as JobPayloads[K];
}

// ---------------------------------------------------------------------------------------------------------------
// Owner API inputs

const Title = text(1, 120);
const Goal = text(1, 4000);

export const CreateSkillInput = v.strictObject({
  title: Title,
  goal: Goal,
  narration: v.optional(text(1, 20_000)),
});
export type CreateSkillInput = v.InferOutput<typeof CreateSkillInput>;

export const UpdateSkillInput = v.pipe(
  v.strictObject({ title: v.optional(Title), goal: v.optional(Goal) }),
  v.check((input) => input.title !== undefined || input.goal !== undefined, "Provide a title or a goal."),
);
export type UpdateSkillInput = v.InferOutput<typeof UpdateSkillInput>;

const ImportSource = v.strictObject({ kind: v.literal("import") });
const GmailSource = v.strictObject({
  kind: v.literal("gmail"),
  connectionId: Uuid,
  query: text(1, 500),
  after: v.pipe(v.string(), v.isoDate()),
  before: v.pipe(v.string(), v.isoDate()),
  maxMessages: v.optional(positiveInt(500), 200),
});

/** Where the examples come from: the files imported earlier, or a bounded read-only Gmail search. */
export const ResearchSource = v.pipe(
  v.variant("kind", [ImportSource, GmailSource]),
  v.check((source) => source.kind !== "gmail" || source.after < source.before, "The Gmail window must start before it ends."),
);
export type ResearchSource = v.InferOutput<typeof ResearchSource>;

export const ResearchScopeInput = v.strictObject({ source: ResearchSource });
export type ResearchScopeInput = v.InferOutput<typeof ResearchScopeInput>;

export const AnswersInput = v.strictObject({
  /** Question id to a choice id or free text. */
  answers: v.pipe(
    v.record(KebabId, text(1, 1000)),
    v.check((answers) => Object.keys(answers).length <= 20, "At most 20 answers."),
  ),
  recipients: v.optional(v.pipe(v.array(RecipientInput), v.maxLength(20), distinctRecipients<v.InferOutput<typeof RecipientInput>>()), []),
});
export type AnswersInput = v.InferOutput<typeof AnswersInput>;

export const ApproveInput = v.strictObject({ runId: Uuid, revision: positiveInt(10_000), digest: Sha256Hex });
export type ApproveInput = v.InferOutput<typeof ApproveInput>;

export const ActivationInput = v.pipe(
  v.strictObject({
    mode: ActivationMode,
    versionId: Uuid,
    allowedRecipients: v.optional(uniqueList(EmailAddress, 20)),
    dailyCap: v.optional(positiveInt(100)),
  }),
  v.check(
    (input) => input.mode !== "live" || (input.allowedRecipients !== undefined && input.allowedRecipients.length > 0),
    "Going live requires the allowed recipients to be confirmed.",
  ),
);
export type ActivationInput = v.InferOutput<typeof ActivationInput>;

/** `list:<list-id>` or `sender:<address>`, lowercase, as stored in trigger_bindings.source_identity. */
export const SourceIdentity = v.pipe(
  v.string(),
  v.trim(),
  v.toLowerCase(),
  v.maxLength(320),
  v.regex(/^(?:list:[a-z0-9._+@-]{1,250}|sender:[^\s@<>:]+@[^\s@<>:]+\.[^\s@<>:]+)$/),
);

/**
 * Enroll a feed from a captured test message. The owner never names a feed: the platform enrolls the identity that
 * ingress authenticated for that message, so enrolling needs proof of being able to reach the feed.
 */
export const BindingInput = v.strictObject({ eventId: Uuid });
export type BindingInput = v.InferOutput<typeof BindingInput>;

const SubagentStages = uniqueList(SubagentStageName, 4, 1);
const SkillScope = v.nullable(uniqueList(Uuid, 50)); // null means every skill.
const DisplayName = text(1, 80);

export const AttachSubagentInput = v.strictObject({
  templateId: KebabId,
  displayName: DisplayName,
  allowedStages: SubagentStages,
  skillIds: v.optional(SkillScope, null),
});
export type AttachSubagentInput = v.InferOutput<typeof AttachSubagentInput>;

export const UpdateAttachmentInput = v.pipe(
  v.strictObject({
    displayName: v.optional(DisplayName),
    allowedStages: v.optional(SubagentStages),
    skillIds: v.optional(SkillScope),
    enabled: v.optional(v.boolean()),
  }),
  v.check((input) => Object.values(input).some((value) => value !== undefined), "Provide at least one field to change."),
);
export type UpdateAttachmentInput = v.InferOutput<typeof UpdateAttachmentInput>;

/** An operator's resolution of an effect whose send outcome is unknown. */
export const ResolveEffectInput = v.strictObject({ resolution: v.picklist(["sent", "not_sent"]) });
export type ResolveEffectInput = v.InferOutput<typeof ResolveEffectInput>;

// ---------------------------------------------------------------------------------------------------------------
// Owner API inputs: the personal layer (docs/platform/PERSONAL_LAYER.md)

const Minutes = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1439));

/**
 * `PATCH /api/agent/profile`: new profile values (a string sets, null clears) and notification settings. Strict: an unknown
 * key is refused. The values are bounded again, tighter and per key, by the profile module that applies them.
 */
export const ProfilePatchInput = v.pipe(
  v.strictObject({
    fields: v.optional(v.record(ProfileKey, v.nullable(v.pipe(v.string(), v.maxLength(500))))),
    settings: v.optional(
      v.pipe(
        v.strictObject({
          notifyChannel: v.optional(NotifyChannel),
          /** Minutes since local midnight: the quiet window runs from `quietStart` to `quietEnd`, past midnight when it is the later of the two. */
          quietStart: v.optional(Minutes),
          quietEnd: v.optional(Minutes),
          weekend: v.optional(uniqueList(Weekday, 7)),
          dailyCap: v.optional(count(20)),
        }),
        v.check((settings) => Object.values(settings).some((value) => value !== undefined), "Provide at least one setting."),
      ),
    ),
  }),
  v.check(
    (input) => (input.fields !== undefined && Object.keys(input.fields).length > 0) || input.settings !== undefined,
    "Provide a profile value or a setting to change.",
  ),
);
export type ProfilePatchInput = v.InferOutput<typeof ProfilePatchInput>;

/**
 * `POST /api/agent/memory`: the owner adds an entry on the dashboard. Strict. The text is bounded again, and checked, by the
 * memory store (`applyMemory`): a secret, a hidden character or an order to the agent is refused there.
 */
export const MemoryAddInput = v.strictObject({ target: MemoryTarget, text: v.pipe(v.string(), v.maxLength(2000)) });
export type MemoryAddInput = v.InferOutput<typeof MemoryAddInput>;

/** `PATCH /api/agent/memory/[id]`: the owner rewrites one entry. */
export const MemoryEditInput = v.strictObject({ text: v.pipe(v.string(), v.maxLength(2000)) });
export type MemoryEditInput = v.InferOutput<typeof MemoryEditInput>;

/** `POST /api/agent/forget`: forgetting everything cannot be done by an empty request; the dashboard sends the confirmation it asked for. */
export const ForgetInput = v.strictObject({ confirm: v.literal(true) });
export type ForgetInput = v.InferOutput<typeof ForgetInput>;
