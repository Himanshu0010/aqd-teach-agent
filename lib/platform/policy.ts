// Deterministic rule evaluation over a NormalizedMail and, for semantic predicates, a Classification
// (docs/platform/ARCHITECTURE.md, "Policy semantics"). Pure: no clock, no database, no model. The same inputs always
// give the same Decision, which is what makes replay meaningful. Anything that cannot be decided safely is `review`.
import type { Category, Classification, Decision, DecisionAction, NormalizedMail, Predicate, Recipient, Rule } from "./contracts";
import { domainOf, isSameOrParentDomain } from "./mail/source";
import { safetySignal } from "./safety";

/**
 * Recorded with every version and decision. Bump it whenever the semantics below change. v2: the safety screen of a would-be
 * forward (step 7), with its three code-owned signals and the classifier's sensitive-topic judgment.
 */
export const EVALUATOR_VERSION = "policy-v2";

/** What an approved version contributes to a decision. Approval metadata (digest, approver, times) plays no part. */
export type PolicyVersion = {
  rules: readonly Rule[];
  categories: readonly Category[];
  recipients: readonly Recipient[];
  /**
   * The sensitive topics of the version's approved brief (`manual.brief.sensitiveTopics`). In a version that has a classifier (a
   * rule with a `category` predicate), the classifier is shown them whenever it is asked, and a forward it says touches one is held.
   */
  sensitiveTopics?: readonly string[];
};

export type PolicyContext = {
  /** The shared agent address. Mail from it is the agent's own output coming back. */
  sharedAddress: string;
};

/**
 * Reasons are a stable code, optionally followed by `:` and a detail. A decision by a rule is `matched:<rule id>`;
 * `conflict` lists the tied rules, `unknown_recipient` the missing recipient id, `classification_unavailable` the
 * highest-priority waiting rule that could change the outcome, and `safety` the signal that held a forward (`payment_change`,
 * `credentials`, `instruction_to_agent`, `sensitive_topic`). Guards have no detail.
 */
export const REASON_CODES = {
  loop: "loop",
  attachmentOnly: "attachment_only",
  truncated: "truncated",
  malformed: "malformed",
  classificationUnavailable: "classification_unavailable",
  conflict: "conflict",
  noRule: "no_rule",
  unknownRecipient: "unknown_recipient",
  matched: "matched",
  safety: "safety",
} as const;

const MAX_REASON = 300;
/** Mail whose text is shorter than this, with an attachment, is mail whose content is the attachment. */
const MIN_TEXT_CHARACTERS = 40;

/**
 * Decides what to do with one message. Guards run first and in order (loop, attachment-only, truncated, malformed);
 * then every rule is evaluated, the highest priority wins, equal-priority rules that disagree conflict, and no match is
 * `review`. A `forward` must name a recipient that the version approved.
 *
 * A `category` predicate holds only when the classification is present, does not abstain, and lists the id. When a rule
 * is waiting on a classification that is missing or unusable (it abstains, or lists an id this version does not
 * define) and that rule could change the outcome, the decision is `review` with `classification_unavailable`.
 *
 * Whatever the rules say, a would-be forward is screened last (`holdFor`): a message that announces changed bank or payment
 * details, asks for a credential, or is written to the agent reading it (`safetySignal`, in code) is held for review with
 * `safety:<signal>`, and so is one the classifier, shown the brief's sensitive topics, says touches one (`safety:sensitive_topic`).
 */
export function evaluate(version: PolicyVersion, mail: NormalizedMail, classification: Classification | null, ctx: PolicyContext): Decision {
  return analyze(version, mail, classification, ctx).decision;
}

/**
 * Whether a classification is worth asking for: true only when some rule's deterministic predicates already hold, it
 * waits on a category, and the category would change the outcome compared with the best deterministic-only match.
 * Always false for mail a guard decides. Without `ctx` the shared-address part of the loop guard cannot be checked, so
 * mail from the shared address may report true.
 */
export function needsClassification(version: PolicyVersion, mail: NormalizedMail, ctx?: PolicyContext): boolean {
  return analyze(version, mail, null, ctx).needsClassification;
}

type Analysis = { decision: Decision; needsClassification: boolean };

function analyze(version: PolicyVersion, mail: NormalizedMail, classification: Classification | null, ctx: PolicyContext | undefined): Analysis {
  const guarded = guard(mail, ctx);
  if (guarded !== null) return { decision: guarded, needsClassification: false };

  const known = knownClassification(version, classification);
  const usable = known === null || known.abstain ? null : known;
  const matched: Rule[] = [];
  const waiting: Rule[] = [];
  for (const rule of version.rules) {
    const holds = rule.all.map((predicate) => evaluatePredicate(predicate, mail, usable));
    if (holds.includes(false)) continue;
    (holds.includes(null) ? waiting : matched).push(rule);
  }

  const hold = holdFor(version, mail, known);
  const baseline = hold(resolve(version, matched));
  const candidates = waiting.toSorted(byPriorityThenId).map((rule) => ({ rule, decision: hold(resolve(version, [...matched, rule])) }));
  const blocking = candidates.find((candidate) => changesOutcome(candidate.decision, baseline))?.rule;
  if (blocking === undefined) {
    // A rule waiting on the classifier could only have forwarded the message, and the safety screen holds that forward whatever the
    // classifier would say: no model is asked, and the owner is told why it was held, and by which rule it could have gone.
    const screened = isSafetyHold(baseline) || baseline.action !== "review" ? undefined : candidates.find((candidate) => isSafetyHold(candidate.decision));
    return { decision: screened === undefined ? baseline : { ...screened.decision, matchedRuleIds: baseline.matchedRuleIds }, needsClassification: false };
  }
  return {
    decision: decide("review", null, null, `${REASON_CODES.classificationUnavailable}:${blocking.id}`, baseline.matchedRuleIds),
    needsClassification: true,
  };
}

/** The classification, unless it names a category this version does not define (then it describes another manual and is not used at all). */
function knownClassification(version: PolicyVersion, classification: Classification | null): Classification | null {
  if (classification === null) return null;
  const known = new Set(version.categories.map((category) => category.id));
  return classification.categories.every((id) => known.has(id)) ? classification : null;
}

/**
 * Whether the classifier of this version is shown the brief's sensitive topics: the brief names some and the version has a
 * classifier (a rule with a `category` predicate). The classifier is not called for them: it judges them whenever a category
 * rule already needs it, at no extra call. A deterministic-only version never calls the model, so `safetySignal` alone screens it.
 */
export function screensSensitiveTopics(version: PolicyVersion): boolean {
  return (version.sensitiveTopics?.length ?? 0) > 0 && version.rules.some((rule) => rule.all.some((predicate) => predicate.type === "category"));
}

/**
 * Step 7, the safety screen of a would-be forward: the returned function turns a forward into a review when the message announces
 * changed bank or payment details, asks for a credential, or gives the agent instructions (`safetySignal`, read in memory, once, and
 * only when a forward is possible), or when the classifier, shown the version's sensitive topics, says it touches one. Any other decision passes unchanged.
 * The forward rule stays in `ruleId`, so the owner sees which rule would have forwarded the message.
 * When the forward waits on the classifier and is held whatever it would say, `analyze` reports the hold instead of `no_rule`.
 */
function holdFor(version: PolicyVersion, mail: NormalizedMail, classification: Classification | null): (decision: Decision) => Decision {
  let signal: ReturnType<typeof safetySignal> | undefined;
  const sensitive = screensSensitiveTopics(version) && classification?.sensitive === true;
  return (decision) => {
    if (decision.action !== "forward") return decision;
    if (signal === undefined) signal = safetySignal(mail);
    if (signal !== null) return decide("review", decision.ruleId, null, `${REASON_CODES.safety}:${signal}`, decision.matchedRuleIds);
    if (sensitive) return decide("review", decision.ruleId, null, `${REASON_CODES.safety}:sensitive_topic`, decision.matchedRuleIds);
    return decision;
  };
}

const isSafetyHold = (decision: Decision) => decision.reason.startsWith(`${REASON_CODES.safety}:`);
const outcomeKey = (rule: Rule) => `${rule.action}|${rule.recipientId ?? ""}`;
const changesOutcome = (a: Decision, b: Decision) => a.action !== b.action || a.recipient !== b.recipient;

function byPriorityThenId(a: Rule, b: Rule): number {
  return b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Steps 4 to 6: from the rules that matched to a decision. */
function resolve(version: PolicyVersion, matched: readonly Rule[]): Decision {
  if (matched.length === 0) return decide("review", null, null, REASON_CODES.noRule, []);
  const ordered = matched.toSorted(byPriorityThenId);
  const matchedIds = ordered.map((rule) => rule.id);
  const tied = ordered.filter((rule) => rule.priority === ordered[0].priority);
  if (new Set(tied.map(outcomeKey)).size > 1) {
    return decide("review", null, null, withDetail(REASON_CODES.conflict, tied.map((rule) => rule.id)), matchedIds);
  }

  const winner = tied[0];
  if (winner.action !== "forward") return decide(winner.action, winner.id, null, `${REASON_CODES.matched}:${winner.id}`, matchedIds);
  const recipient = version.recipients.find((candidate) => candidate.id === winner.recipientId);
  if (recipient === undefined) {
    return decide("review", winner.id, null, `${REASON_CODES.unknownRecipient}:${winner.recipientId}`, matchedIds);
  }
  return decide("forward", winner.id, recipient.address.toLowerCase(), `${REASON_CODES.matched}:${winner.id}`, matchedIds);
}

function decide(action: DecisionAction, ruleId: string | null, recipient: string | null, reason: string, matchedRuleIds: string[]): Decision {
  return { action, ruleId, recipient, reason, matchedRuleIds };
}

function withDetail(code: string, details: readonly string[]): string {
  return `${code}:${details.join(",")}`.slice(0, MAX_REASON);
}

// ---------------------------------------------------------------------------------------------------------------
// Mandatory guards

function guard(mail: NormalizedMail, ctx: PolicyContext | undefined): Decision | null {
  if (isLoop(mail, ctx)) return decide("skip", null, null, REASON_CODES.loop, []);
  if (mail.attachments.length > 0 && countNonWhitespace(mail.text) < MIN_TEXT_CHARACTERS) {
    return decide("review", null, null, REASON_CODES.attachmentOnly, []);
  }
  if (mail.truncated) return decide("review", null, null, REASON_CODES.truncated, []);
  if (mail.malformed) return decide("review", null, null, REASON_CODES.malformed, []);
  return null;
}

function countNonWhitespace(text: string): number {
  let count = 0;
  for (const character of text) if (!/\s/.test(character)) count++;
  return count;
}

/**
 * The agent's own output coming back, or the bounce or auto-reply it provoked: a message carrying `X-AQD-Effect`, one
 * sent from the shared address (including, behind a group that rewrites From, as `X-Original-From`), or a bounce or
 * auto-reply. Replying to any of these is how mail loops start.
 */
function isLoop(mail: NormalizedMail, ctx: PolicyContext | undefined): boolean {
  if (mail.headers["x-aqd-effect"] !== undefined) return true;
  if (ctx !== undefined) {
    const shared = ctx.sharedAddress.trim().toLowerCase();
    const senders = [mail.from.address.toLowerCase(), ...extractAddresses(mail.headers["x-original-from"])];
    if (shared !== "" && senders.includes(shared)) return true;
  }
  return isBounceOrAutoReply(mail);
}

function extractAddresses(value: string | undefined): string[] {
  return (value ?? "").toLowerCase().match(/[^\s<>"',;()]+@[^\s<>"',;()]+/g) ?? [];
}

const REPORT_TYPES: ReadonlySet<string> = new Set([
  "message/delivery-status",
  "message/global-delivery-status",
  "message/disposition-notification",
  "message/feedback-report",
]);
const SYSTEM_MAILBOXES: ReadonlySet<string> = new Set(["mailer-daemon", "postmaster"]);
const AUTO_REPLY_PRECEDENCE: ReadonlySet<string> = new Set(["auto_reply", "auto-reply"]);

/** Delivery reports, and replies written by software on someone's behalf (out-of-office and the like). */
function isBounceOrAutoReply(mail: NormalizedMail): boolean {
  const localPart = mail.from.address.toLowerCase().split("@")[0];
  return (
    SYSTEM_MAILBOXES.has(localPart) ||
    mail.attachments.some((attachment) => REPORT_TYPES.has(attachment.mimeType.toLowerCase())) ||
    // The null reverse-path is reserved for delivery reports and automatic replies (RFC 5321).
    mail.headers["return-path"]?.trim() === "<>" ||
    headerTokens(mail.headers["auto-submitted"]).includes("auto-replied") ||
    headerTokens(mail.headers.precedence).some((token) => AUTO_REPLY_PRECEDENCE.has(token))
  );
}

const MACHINE_PRECEDENCE: ReadonlySet<string> = new Set(["bulk", "junk", ...AUTO_REPLY_PRECEDENCE]);

/**
 * Mail produced by software rather than written by a person: bounces and auto-replies; `Auto-Submitted` with any value
 * but `no`; `Precedence: bulk`, `junk`, or `auto_reply`; and the `X-Auto-Response-Suppress` marker. `Precedence: list` is
 * deliberately not counted: list software puts it on every message it distributes, human-written or not.
 */
export function isAutoGenerated(mail: NormalizedMail): boolean {
  return (
    isBounceOrAutoReply(mail) ||
    headerTokens(mail.headers["auto-submitted"]).some((token) => token !== "no") ||
    headerTokens(mail.headers.precedence).some((token) => MACHINE_PRECEDENCE.has(token)) ||
    mail.headers["x-auto-response-suppress"] !== undefined
  );
}

/**
 * The values of a possibly repeated header: lowercase, comments and parameters removed. Repeated headers arrive joined
 * with `, ` (see parseMime). An empty header gives a single empty token, so "present but empty" stays visible.
 */
function headerTokens(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value.split(",").map((part) => part.replace(/\([^()]*\)/g, " ").split(";")[0].trim().toLowerCase());
}

// ---------------------------------------------------------------------------------------------------------------
// Predicates

/**
 * Whether one predicate holds for a message. `null` means it cannot be decided yet: a `category` predicate with no
 * classification, or one that abstained. Matching is case-insensitive.
 */
export function evaluatePredicate(predicate: Predicate, mail: NormalizedMail, classification: Classification | null): boolean | null {
  switch (predicate.type) {
    case "from_domain": {
      const domain = domainOf(mail.from.address);
      return domain !== null && predicate.domains.some((candidate) => isSameOrParentDomain(candidate.trim().toLowerCase().replace(/\.$/, ""), domain));
    }
    case "from_address":
      return predicate.addresses.some((address) => address.trim().toLowerCase() === mail.from.address.toLowerCase());
    case "subject_contains":
      return predicate.terms.some((term) => containsTerm(mail.subject, term));
    case "body_contains":
      return predicate.terms.some((term) => containsTerm(mail.text, term));
    case "has_attachment":
      return (mail.attachments.length > 0) === predicate.value;
    case "header_present":
      return mail.headers[predicate.name] !== undefined;
    case "auto_generated":
      return isAutoGenerated(mail);
    case "category":
      return classification === null || classification.abstain ? null : classification.categories.includes(predicate.id);
  }
}

const WORD_CHARACTER = /[\p{L}\p{N}\p{M}_]/u;

/**
 * Whether `term` occurs in `text` as whole words, ignoring case. Runs of whitespace in the term match any whitespace in
 * the text, and a term that begins or ends with a letter or digit must not continue into one: `invoice` is in "Invoice
 * #12" and "invoice." but not in "invoices" or "uninvoiced".
 */
export function containsTerm(text: string, term: string): boolean {
  const words = term.trim().split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return false;
  const characters = [...words.join(" ")];
  const before = WORD_CHARACTER.test(characters[0]) ? "(?<![\\p{L}\\p{N}\\p{M}_])" : "";
  const after = WORD_CHARACTER.test(characters[characters.length - 1]) ? "(?![\\p{L}\\p{N}\\p{M}_])" : "";
  const body = words.map((word) => word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("\\s+");
  return new RegExp(`${before}${body}${after}`, "iu").test(text);
}
