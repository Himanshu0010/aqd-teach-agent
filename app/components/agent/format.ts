// Plain-words formatting and small decisions for the personal agent dashboard. Pure: no React, no DOM, no fetch, so every
// function can be unit-tested (test/agent-ui-format.test.ts). Types come from lib/platform with `import type` only: those
// modules pull in server code, and a value import would drag it into the client bundle. The one exception is
// lib/platform/owner/zone.ts, which imports nothing.
import type {
  ActivationMode,
  AuthoringState,
  Category,
  DecisionAction,
  EffectStatus,
  GoalBrief,
  MemoryTarget,
  NotifyChannel,
  ObservedOutcome,
  OwnerChannel,
  OwnerTurnKind,
  Predicate,
  ProfileKey,
  Question,
  Recipient,
  ResearchStatus,
  Rule,
  SubagentStageName,
  Weekday,
} from "@/lib/platform/contracts";
import type {
  CapturedMessageView,
  ConnectionView,
  EmailSkillDetail,
  ForgetResponse,
  ImportResultView,
  KnownDestination,
  OwnerSettingsView,
  ProfileFieldView,
  ResearchItem,
  ResearchSourceView,
  ResearchView,
  SkillStage,
  SubagentView,
  VersionView,
} from "@/lib/platform/views";
import { ETC_OFFSET_MESSAGE, isEtcOffsetZone } from "@/lib/platform/owner/zone";

// ---------------------------------------------------------------------------------------------------------------
// Chips: status and activation

export type Tone = "ok" | "warn" | "bad" | "info" | "muted";
export type Chip = { label: string; tone: Tone };

const AUTHORING_CHIP: Record<AuthoringState, Chip> = {
  draft: { label: "Drafting", tone: "muted" },
  researching: { label: "Researching", tone: "info" },
  needs_answers: { label: "Needs answers", tone: "warn" },
  ready_for_review: { label: "Ready for review", tone: "warn" },
  approved: { label: "Approved", tone: "ok" },
};

/**
 * The status chip of an email skill in a list. The five authoring states say where the skill is; a skill whose goal is
 * still being read, that is waiting for its examples, or whose research failed or was cancelled, says so instead (the
 * authoring state is `researching` for all of a run's working steps). With the newest run (`research`, on the skill's own
 * page), a manual being rewritten from the owner's answers says that rather than "Researching", and a rewrite that failed
 * says that rather than "Research failed". Browser skills get none.
 */
export function skillStatusChip(item: {
  authoringState: AuthoringState | null;
  stage: SkillStage | null;
  research?: Pick<ResearchView, "status" | "revision"> | null;
}): Chip | null {
  if (item.authoringState === null) return null;
  if (item.stage === "researching" && rewritingManual(item.research)) return { label: "Rewriting the manual", tone: "info" };
  if (item.stage === "failed" && manualRewriteFailed(item.research)) return { label: "Rewriting the manual failed", tone: "bad" };
  switch (item.stage) {
    case "interpreting":
      return { label: "Reading your description", tone: "info" };
    case "failed":
      return { label: "Research failed", tone: "bad" };
    case "cancelled":
      return { label: "Cancelled", tone: "muted" };
    case "choose_examples":
      return { label: "Needs examples", tone: "warn" };
    default:
      return AUTHORING_CHIP[item.authoringState];
  }
}

/**
 * The newest run is writing a later revision of the manual, from answers the owner sent (or destinations they confirmed):
 * the research and the questions are behind it. Revision 1 is the first manual, written straight after the research.
 */
export function rewritingManual(research: Partial<Pick<ResearchView, "status" | "revision">> | null | undefined): boolean {
  return research?.status === "synthesizing" && (research.revision ?? 0) > 1;
}

/**
 * The newest run failed after the owner sent answers: a later revision only comes from answers (or destinations), and what
 * runs after them is writing the manual, so the research and the questions were done and the manual is what failed.
 */
export function manualRewriteFailed(research: Partial<Pick<ResearchView, "status" | "revision">> | null | undefined): boolean {
  return research?.status === "failed" && (research.revision ?? 0) > 1;
}

/** The line under a skill page's title: where the skill is, with a manual being rewritten from answers said as such. */
export function stageText(stage: SkillStage, research: Pick<ResearchView, "status" | "revision"> | null | undefined): string {
  if (stage === "researching" && rewritingManual(research)) return "Rewriting the manual with your answers";
  if (stage === "failed" && manualRewriteFailed(research)) return "Rewriting the manual with your answers failed";
  return STAGE_TEXT[stage];
}

/** The first words of the page's notice about a failed run: the research, or the manual rewritten after the owner's answers. */
export function runFailedText(research: Partial<Pick<ResearchView, "status" | "revision">> | null | undefined): string {
  return manualRewriteFailed(research) ? "The manual was not rewritten with your answers" : "The research did not finish";
}

/** The page's button that stops the newest run, named for what the run is doing now, since research is only one step of it. */
export function cancelRunLabel(status: ResearchStatus): string {
  switch (status) {
    case "queued":
    case "interpreting":
      return "Stop reading the description";
    case "awaiting_scope":
      return "Cancel this run";
    case "synthesizing":
      return "Stop writing the manual";
    default:
      return "Cancel research";
  }
}

const ACTIVATION_CHIP: Record<ActivationMode, Chip> = {
  paused: { label: "Paused", tone: "muted" },
  shadow: { label: "Shadow", tone: "info" },
  live: { label: "Live", tone: "ok" },
};

/** Paused, Shadow, or Live; null for a skill that was never started. */
export function activationChip(activation: { mode: ActivationMode } | null): Chip | null {
  return activation === null ? null : ACTIVATION_CHIP[activation.mode];
}

export const ACTIVATION_MODES: readonly ActivationMode[] = ["paused", "shadow", "live"];

export const MODE_TEXT: Record<ActivationMode, string> = {
  paused: "Paused",
  shadow: "Shadow",
  live: "Live",
};

export const STAGE_TEXT: Record<SkillStage, string> = {
  not_started: "Not started",
  interpreting: "Reading your description",
  choose_examples: "Choose examples",
  researching: "Researching",
  answer_questions: "Needs your answers",
  review: "Ready for your review",
  failed: "Research failed",
  cancelled: "Research cancelled",
  ready_to_start: "Approved, not started",
  shadow: "Running in shadow mode",
  live: "Live",
  paused: "Paused",
};

export const RESEARCH_TEXT: Record<ResearchStatus, string> = {
  queued: "Waiting to start",
  interpreting: "Reading your description",
  awaiting_scope: "Waiting for you to choose examples",
  acquiring: "Collecting example messages",
  researching: "Studying the examples",
  synthesizing: "Writing the manual",
  needs_answers: "Needs your answers",
  ready_for_review: "Ready for review",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const RESEARCH_STATUSES = Object.keys(RESEARCH_TEXT) as ResearchStatus[];

export const EFFECT_TEXT: Record<EffectStatus, string> = {
  pending: "Queued to send",
  authorized: "Ready to send",
  sent: "Sent",
  unknown: "Outcome unknown",
  failed: "Failed",
  suppressed: "Not sent (blocked)",
  cancelled: "Cancelled",
};

export const EFFECT_STATUSES = Object.keys(EFFECT_TEXT) as EffectStatus[];

const EFFECT_TONE: Record<EffectStatus, Tone> = {
  pending: "info",
  authorized: "info",
  sent: "ok",
  unknown: "warn",
  failed: "bad",
  suppressed: "muted",
  cancelled: "muted",
};

export function effectChip(status: EffectStatus): Chip {
  return { label: EFFECT_TEXT[status], tone: EFFECT_TONE[status] };
}

/**
 * What a decision says. In live mode the agent did it; in shadow (or paused) mode it only logged what it would have done,
 * and the wording must never suggest otherwise.
 */
export function decisionLabel(action: DecisionAction, mode: ActivationMode): string {
  if (mode === "live") return action === "forward" ? "Forwarded" : action === "review" ? "Flagged for review" : "Skipped";
  return action === "forward" ? "Would forward" : action === "review" ? "Would flag for review" : "Would skip";
}

/** The action of a rule, as one word. */
export const RULE_ACTION_TEXT: Record<DecisionAction, string> = { forward: "Forward", review: "Review", skip: "Skip" };

export const DECISION_TONE: Record<DecisionAction, Tone> = { forward: "info", review: "warn", skip: "muted" };

// ---------------------------------------------------------------------------------------------------------------
// Counting and sizes

export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

export function humanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 0.8734 becomes "87%"; a rate with nothing behind it (null) is "n/a". */
export function percent(rate: number | null | undefined): string {
  return typeof rate === "number" && Number.isFinite(rate) ? `${Math.round(rate * 100)}%` : "n/a";
}

/** "a", "a or b", "a, b or c". */
export function joinWords(items: readonly string[], conjunction = "or"): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} ${conjunction} ${items[items.length - 1]}`;
}

/** "invoice-from-vendor" becomes "Invoice from vendor". */
export function humanizeId(id: string): string {
  const words = id.replace(/[-_]+/g, " ").trim();
  return words === "" ? id : words.charAt(0).toUpperCase() + words.slice(1);
}

// ---------------------------------------------------------------------------------------------------------------
// Time

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const dateOnly = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : dateTime.format(date);
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : dateOnly.format(date);
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", and a date after a week. */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const seconds = Math.round((now.getTime() - then.getTime()) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} d ago`;
  return dateOnly.format(then);
}

// ---------------------------------------------------------------------------------------------------------------
// Rules in plain words

type HeaderName = Extract<Predicate, { type: "header_present" }>["name"];

const HEADER_WORDS: Record<HeaderName, string> = {
  "list-id": "a List-Id header (it came through a mailing list)",
  "list-post": "a List-Post header (it came through a mailing list)",
  "x-google-group-id": "a Google Groups header",
  "auto-submitted": "an Auto-Submitted header (sent by a machine)",
  "x-auto-response-suppress": "a header that asks for no automatic replies",
  precedence: "a Precedence header (bulk or list mail)",
  "x-aqd-effect": "the agent's own forwarding marker",
  "in-reply-to": "an In-Reply-To header (part of a conversation)",
  references: "a References header (part of a conversation)",
  "return-path": "a Return-Path header",
  "delivered-to": "a Delivered-To header",
  "x-original-from": "an X-Original-From header (relayed by a list)",
};

const quoted = (terms: readonly string[]): string => joinWords(terms.map((term) => `"${term}"`));

/** One condition of a rule, as a sentence fragment the owner can read without knowing the schema. */
export function describePredicate(predicate: Predicate, categories: readonly Pick<Category, "id" | "description">[] = []): string {
  switch (predicate.type) {
    case "from_domain":
      return `Sent from the ${predicate.domains.length === 1 ? "domain" : "domains"} ${joinWords(predicate.domains)}`;
    case "from_address":
      return `Sent by ${joinWords(predicate.addresses)}`;
    case "subject_contains":
      return `The subject contains ${quoted(predicate.terms)}`;
    case "body_contains":
      return `The message text contains ${quoted(predicate.terms)}`;
    case "has_attachment":
      return predicate.value ? "Has an attachment" : "Has no attachment";
    case "header_present":
      return `Has ${HEADER_WORDS[predicate.name]}`;
    case "auto_generated":
      return "Looks automatically generated (a notification or a bot)";
    case "category": {
      const category = categories.find((candidate) => candidate.id === predicate.id);
      return `Looks like: ${category?.description ?? humanizeId(predicate.id)}`;
    }
  }
}

/** Every condition of a rule (all of them must hold). */
export function describeConditions(rule: Pick<Rule, "all">, categories: readonly Pick<Category, "id" | "description">[] = []): string[] {
  return rule.all.map((predicate) => describePredicate(predicate, categories));
}

export type Destination = Pick<Recipient, "id" | "label" | "address">;

/** The destination a forward rule names, or undefined when the rule does not forward or the destination is not known. */
export function recipientFor(rule: Pick<Rule, "recipientId">, recipients: readonly Destination[]): Destination | undefined {
  return rule.recipientId === undefined ? undefined : recipients.find((recipient) => recipient.id === rule.recipientId);
}

export function describeAction(rule: Pick<Rule, "action" | "recipientId">, recipients: readonly Destination[]): string {
  if (rule.action === "skip") return "Skip it";
  if (rule.action === "review") return "Flag for a person to review";
  const destination = recipientFor(rule, recipients);
  if (destination) return `Forward to ${destination.label} (${destination.address})`;
  return rule.recipientId === undefined ? "Forward" : `Forward to ${humanizeId(rule.recipientId)}`;
}

/** How many messages back a rule: the support, the cited examples, and the ones that go against it. */
export function ruleEvidence(rule: Pick<Rule, "support" | "evidenceIds" | "counterexampleIds">): { support: number; cited: number; against: number } {
  return { support: rule.support, cited: rule.evidenceIds.length, against: rule.counterexampleIds.length };
}

export function ruleEvidenceText(rule: Pick<Rule, "support" | "evidenceIds" | "counterexampleIds">): string {
  const { support, against } = ruleEvidence(rule);
  return against > 0 ? `${plural(support, "message")}, ${against} against` : plural(support, "message");
}

/** What the agent may do, in words, from the brief's permitted actions. */
export const PERMITTED_TEXT: Record<DecisionAction, string> = {
  forward: "forward to a destination you approved",
  review: "flag for a person to review",
  skip: "skip",
};

export function permittedActionsText(actions: GoalBrief["permittedActions"]): string {
  return joinWords(actions.map((action) => PERMITTED_TEXT[action]), "and");
}

/** What a person historically did with a message, as the manual's evidence records it. */
export function observedText(observed: Pick<ObservedOutcome, "action" | "destination" | "basis">): string {
  if (observed.action === null) return "What was done with it is not known";
  const what =
    observed.action === "forward"
      ? `Forwarded${observed.destination ? ` to ${observed.destination}` : ""}`
      : observed.action === "review"
        ? "Kept for review"
        : "Skipped";
  if (observed.basis === "inferred") return `${what} (guessed from context)`;
  if (observed.basis === "unknown") return `${what} (unconfirmed)`;
  return what;
}

export const QUESTION_DEFAULT_TEXT: Record<DecisionAction, string> = {
  forward: "forward it",
  review: "flag it for review",
  skip: "skip it",
};

// ---------------------------------------------------------------------------------------------------------------
// Research: progress, sources, coverage

export type ResearchProgressInfo = { percent: number | null; label: string };

/** A bar value and a sentence for a run in progress. Percent is null until the evidence batches are planned. */
export function researchProgress(research: Pick<ResearchView, "status" | "progress">): ResearchProgressInfo {
  const base = RESEARCH_TEXT[research.status];
  const progress = research.progress;
  if (progress === null || progress.batches <= 0) return { percent: null, label: base };
  const done = Math.min(Math.max(progress.done, 0), progress.batches);
  return { percent: Math.round((done / progress.batches) * 100), label: `${base}: ${done} of ${plural(progress.batches, "batch", "batches")} done` };
}

const COUNTER_TEXT: ReadonlyArray<readonly [key: string, label: string]> = [
  ["listed", "Messages found"],
  ["fetched", "Messages read"],
  ["accepted", "Kept as examples"],
  ["excluded", "Left out"],
  ["skipped", "Skipped"],
  ["errored", "Could not read"],
  ["carried", "Carried over from earlier examples"],
];

/** The counts the platform kept for a source, with plain labels, in a fixed order. Unknown counters are not shown. */
export function sourceCounterItems(source: Pick<ResearchSourceView, "counters"> | null): { key: string; label: string; value: string }[] {
  if (source === null) return [];
  const items = COUNTER_TEXT.flatMap(([key, label]) => (typeof source.counters[key] === "number" ? [{ key, label, value: String(source.counters[key]) }] : []));
  const bytes = source.counters.importedBytes;
  if (typeof bytes === "number" && bytes > 0) items.push({ key: "importedBytes", label: "Imported size", value: humanBytes(bytes) });
  return items;
}

export type CoverageInput = { acquired: number; eligible: number; labelled: number; unmatched: number; excluded: number };

const COVERAGE_TEXT: ReadonlyArray<readonly [key: keyof CoverageInput, label: string, hint: string]> = [
  ["acquired", "Messages read", "Everything the agent collected."],
  ["eligible", "Usable examples", "Messages it could learn from."],
  ["labelled", "With a known outcome", "Messages where what you did with them is known."],
  ["unmatched", "No known outcome", "Usable messages where what you did with them is not known, so they cannot be used to check the rules."],
  ["excluded", "Left out", "Not used for the manual."],
];

export function coverageItems(coverage: CoverageInput): { key: string; label: string; hint: string; value: number }[] {
  return COVERAGE_TEXT.map(([key, label, hint]) => ({ key, label, hint, value: coverage[key] }));
}

/**
 * Where a failed run stopped: reading the goal (0 = goal), choosing examples (1), studying them (2), or rewriting the manual
 * from the owner's answers (4 = manual, `manualRewriteFailed`), when the research and the questions were already behind it.
 */
function failedStepIndex(research: (Pick<ResearchView, "brief" | "source"> & Partial<Pick<ResearchView, "status" | "revision">>) | null): number {
  if (manualRewriteFailed(research)) return STEP_ORDER.indexOf("manual");
  return research?.source ? 2 : research?.brief ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------
// The guided flow

export type StepId = "goal" | "examples" | "research" | "questions" | "manual" | "feed" | "run";
/** `available`: not the current step, but open to the owner now (after approval, the run step of a skill that is not running while no feed is connected). */
export type StepState = "done" | "current" | "upcoming" | "failed" | "available";
export type StepInfo = { id: StepId; label: string; state: StepState };

export const STEP_ORDER: readonly StepId[] = ["goal", "examples", "research", "questions", "manual", "feed", "run"];

export const STEP_LABEL: Record<StepId, string> = {
  goal: "Goal",
  examples: "Examples",
  research: "Research",
  questions: "Questions",
  manual: "Manual",
  feed: "Connect the feed",
  run: "Run",
};

const OPERATING: readonly SkillStage[] = ["ready_to_start", "shadow", "live", "paused"];

/**
 * The seven steps of an email skill and where the owner is in them, with one current step at most. After the manual is
 * approved the skill is operating: connecting a feed and running are both open (a person may start in shadow before adding
 * the address, or the other way round). Until a feed is enrolled, connecting it is the current step and the run step is
 * `available` while nothing runs (ready to start, or paused) and `done` once it runs in shadow or live; once a feed is
 * enrolled, the feed step is done and the run step is the current one.
 *
 * While the newest run rewrites the manual from the owner's answers (`rewritingManual`), the research and the questions are
 * done and the manual is the current step, though the stage is `researching` again. When that rewrite fails
 * (`manualRewriteFailed`), the manual is the step that failed, with the research and the questions done.
 *
 * A new research run on a skill that already has an approved version moves the stage back to the research steps, but the
 * approved version keeps running. Its feed and run steps stay reachable then (`hasVersion`, `activated`), so the owner can
 * always see how it runs and pause it.
 */
export function skillSteps(input: {
  stage: SkillStage;
  research: (Pick<ResearchView, "brief" | "source"> & Partial<Pick<ResearchView, "status" | "revision">>) | null;
  feeds: number;
  /** An approved version exists. */
  hasVersion?: boolean;
  /** The skill has an activation (paused, shadow, or live). */
  activated?: boolean;
}): StepInfo[] {
  const at = (id: StepId) => STEP_ORDER.indexOf(id);
  if (OPERATING.includes(input.stage)) {
    // Running in shadow or live is a run that has started: it is never offered as something that "can be done now".
    const running = input.stage === "shadow" || input.stage === "live";
    return STEP_ORDER.map((id) => ({
      id,
      label: STEP_LABEL[id],
      state: id === "run" ? (input.feeds > 0 ? "current" : running ? "done" : "available") : id === "feed" ? (input.feeds > 0 ? "done" : "current") : "done",
    }));
  }
  let current: number;
  let failed = false;
  switch (input.stage) {
    case "interpreting":
      current = at("goal");
      break;
    case "choose_examples":
      current = at("examples");
      break;
    case "researching":
      current = rewritingManual(input.research) ? at("manual") : at("research");
      break;
    case "answer_questions":
      current = at("questions");
      break;
    case "review":
      current = at("manual");
      break;
    case "failed":
      current = failedStepIndex(input.research);
      failed = true;
      break;
    default:
      current = at("goal"); // not_started and cancelled: begin again
  }
  return STEP_ORDER.map((id, index) => {
    const state: StepState = index < current ? "done" : index === current ? (failed ? "failed" : "current") : "upcoming";
    const reachable = state === "upcoming" && ((id === "feed" && input.hasVersion === true) || (id === "run" && input.activated === true));
    return { id, label: STEP_LABEL[id], state: reachable ? "done" : state };
  });
}

/**
 * How often the skill page should refresh: quickly while the agent works, slowly while mail may arrive, never when it is the
 * owner's turn. Mail is decided on only in shadow and live, so those poll. An approved skill that is not started, or is
 * paused, has one thing that can arrive from outside: the test message that enrolls a feed. It polls only while no feed
 * is connected; once one is, nothing changes there except by the owner's own actions, which reload the page themselves.
 */
export function pollIntervalMs(
  detail: Pick<EmailSkillDetail, "stage"> & {
    research: Pick<ResearchView, "status" | "inFlight"> | null;
    bindings: { bindings: readonly { enabled: boolean }[] };
  },
): number | null {
  if (detail.research?.inFlight && detail.research.status !== "awaiting_scope") return 2500;
  if (detail.stage === "shadow" || detail.stage === "live") return 6000;
  if ((detail.stage === "ready_to_start" || detail.stage === "paused") && !detail.bindings.bindings.some((binding) => binding.enabled)) return 6000;
  return null;
}

/** The notice under the run status when the approved version that runs is not the newest one. Says how it runs, never "running" for a paused skill. */
export function newerVersionText(activation: { mode: ActivationMode; version: number }, latestVersion: number): string {
  const state = activation.mode === "paused" ? "paused" : activation.mode === "shadow" ? "running in shadow mode" : "live";
  const next = activation.mode === "paused" ? "start" : "switch to";
  return `Version ${activation.version} is ${state}, but version ${latestVersion} is newer. Choose Shadow or Live to ${next} version ${latestVersion}.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Examples: imports and Gmail

export type ImportExclusionReason = "empty" | "oversize" | "duplicate" | "malformed" | "limit" | "unsupported";

export const EXCLUSION_TEXT: Record<ImportExclusionReason, string> = {
  empty: "The file is empty",
  oversize: "The file is too large",
  duplicate: "Already added",
  malformed: "Could not be read as an email",
  limit: "Over the limit for one import",
  unsupported: "Only .eml files and one .csv can be imported",
};

/** The same reasons for one row of a CSV import, which reports rows (`row 14`), not files. */
const CSV_ROW_EXCLUSION_TEXT: Record<ImportExclusionReason, string> = {
  ...EXCLUSION_TEXT,
  empty: "The row is empty",
  oversize: "The row is too long",
  malformed: "Could not be read",
};

/**
 * What one upload kept and left out, in words. A CSV import leaves out rows and an .eml import leaves out files, so the
 * count says which (`1 row left out`), and each line names the row or file with its reason. At most `shown` lines; `more`
 * counts the rest.
 */
export function importResultText(result: Pick<ImportResultView, "kind" | "accepted" | "excluded">, shown = 8): { added: string; leftOut: string | null; lines: string[]; more: number } {
  const csv = result.kind === "csv";
  const reasons = csv ? CSV_ROW_EXCLUSION_TEXT : EXCLUSION_TEXT;
  const listed = result.excluded.slice(0, shown);
  return {
    added: `${plural(result.accepted, "example")} added.`,
    leftOut: result.excluded.length > 0 ? `${plural(result.excluded.length, csv ? "row" : "file")} left out:` : null,
    lines: listed.map((entry) => `${entry.name}: ${reasons[entry.reason]}${entry.detail ? ` (${entry.detail})` : ""}`),
    more: result.excluded.length - listed.length,
  };
}

export const IMPORT_MAX_EML_FILES = 200;
export const IMPORT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Checks the picked files before they are sent: .eml files (a limited number, a limited total size) or exactly one .csv,
 * never both. Returns the sentence to show, or null when the selection can be uploaded.
 */
export function importSelectionProblem(files: readonly { name: string; size: number }[]): string | null {
  if (files.length === 0) return "Choose some .eml files or one .csv file.";
  const csv = files.filter((file) => /\.csv$/i.test(file.name));
  if (csv.length > 0) {
    if (files.length > 1) return "Import either .eml files or a single .csv file, not both.";
  } else if (files.length > IMPORT_MAX_EML_FILES) {
    return `Import at most ${IMPORT_MAX_EML_FILES} files at a time.`;
  }
  if (files.reduce((sum, file) => sum + file.size, 0) > IMPORT_MAX_BYTES) return `The files together may be at most ${humanBytes(IMPORT_MAX_BYTES)}.`;
  return null;
}

export const GMAIL_MAX_MESSAGES = 500;
export const GMAIL_DEFAULT_MESSAGES = 200;
export const GMAIL_DEFAULT_QUERY = "in:anywhere";

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** The default Gmail window: the last 90 days up to today (UTC dates, as the API expects). */
export function defaultGmailWindow(now: Date = new Date()): { after: string; before: string } {
  const before = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const after = new Date(before.getTime() - 90 * 24 * 60 * 60 * 1000);
  return { after: isoDay(after), before: isoDay(before) };
}

export type GmailScopeDraft = { connectionId: string; query: string; after: string; before: string; maxMessages: string };
export type GmailScopeErrors = Partial<Record<keyof GmailScopeDraft, string>>;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function validateGmailScope(draft: GmailScopeDraft): GmailScopeErrors {
  const errors: GmailScopeErrors = {};
  if (draft.connectionId === "") errors.connectionId = "Choose a connected Gmail account.";
  const query = draft.query.trim();
  if (query === "") errors.query = "Enter a Gmail search, for example in:inbox.";
  else if (query.length > 500) errors.query = "The search may be at most 500 characters.";
  if (!ISO_DAY.test(draft.after)) errors.after = "Choose a start date.";
  if (!ISO_DAY.test(draft.before)) errors.before = "Choose an end date.";
  if (!errors.after && !errors.before && draft.after >= draft.before) errors.before = "The end date must be after the start date.";
  const max = Number(draft.maxMessages);
  if (!Number.isInteger(max) || max < 1 || max > GMAIL_MAX_MESSAGES) errors.maxMessages = `Enter a whole number from 1 to ${GMAIL_MAX_MESSAGES}.`;
  return errors;
}

/** The scope body the research route takes for a Gmail source. Call only when validateGmailScope found nothing. */
export function gmailScope(draft: GmailScopeDraft) {
  return {
    source: {
      kind: "gmail" as const,
      connectionId: draft.connectionId,
      query: draft.query.trim(),
      after: draft.after,
      before: draft.before,
      maxMessages: Number(draft.maxMessages),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Questions and destinations

export type AnswerDraft = { choice?: string; text?: string };

/**
 * The answers to send: for each question, the free text if the owner wrote some, else the choice they picked. Questions
 * left alone are not sent (the manual then uses the question's default outcome).
 */
export function buildAnswers(questions: readonly Pick<Question, "id">[], drafts: Readonly<Record<string, AnswerDraft | undefined>>): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const question of questions) {
    const draft = drafts[question.id];
    const text = draft?.text?.trim();
    if (text) answers[question.id] = text;
    else if (draft?.choice) answers[question.id] = draft.choice;
  }
  return answers;
}

const KEBAB_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

export const isKebabId = (value: string): boolean => value.length <= 64 && KEBAB_ID.test(value);
export const isEmailAddress = (value: string): boolean => value.length <= 254 && EMAIL.test(value);

/** One row of the destinations editor. `locked` rows come from the manual, which refers to their ids, so the id cannot change. */
export type RecipientRow = { key: string; id: string; address: string; label: string; locked: boolean };
export type RecipientErrors = { id?: string; address?: string; label?: string };

export const MAX_RECIPIENTS = 20;

export const blankRecipientRow = (key: string): RecipientRow => ({ key, id: "", address: "", label: "", locked: false });
const isBlank = (row: RecipientRow) => row.id.trim() === "" && row.address.trim() === "" && row.label.trim() === "";

/** The rows to start from: the destinations the owner already approved, else the ones the manual proposes. */
export function initialRecipientRows(research: Pick<ResearchView, "recipients"> & { proposal: { recipients: readonly Recipient[] } | null }): RecipientRow[] {
  const source = research.recipients.length > 0 ? research.recipients : (research.proposal?.recipients ?? []);
  return source.map((recipient, index) => ({ key: `initial-${index}`, id: recipient.id, address: recipient.address, label: recipient.label, locked: true }));
}

/** A kebab-case id from a label that is not in `taken`. */
export function suggestRecipientId(label: string, taken: ReadonlySet<string>): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 56)
      .replace(/-+$/g, "") || "destination";
  let candidate = base;
  for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

/** Problems per row (by index) and overall. Blank rows are ignored. */
export function validateRecipients(rows: readonly RecipientRow[]): { ok: boolean; errors: RecipientErrors[]; message?: string } {
  const errors: RecipientErrors[] = rows.map(() => ({}));
  const ids = new Map<string, number>();
  const addresses = new Map<string, number>();
  let used = 0;
  rows.forEach((row, index) => {
    if (isBlank(row)) return;
    used++;
    const id = row.id.trim();
    const address = row.address.trim().toLowerCase();
    const label = row.label.trim();
    if (!isKebabId(id)) errors[index]!.id = "Use lowercase letters, numbers and hyphens, like finance-team.";
    else if (ids.has(id)) errors[index]!.id = "This id is already used.";
    else ids.set(id, index);
    if (!isEmailAddress(address)) errors[index]!.address = "Enter a full email address.";
    else if (addresses.has(address)) errors[index]!.address = "This address is already listed.";
    else addresses.set(address, index);
    if (label === "" || label.length > 120) errors[index]!.label = "Give it a short name (up to 120 characters).";
  });
  const tooMany = used > MAX_RECIPIENTS;
  const ok = !tooMany && errors.every((entry) => Object.keys(entry).length === 0);
  return { ok, errors, ...(tooMany ? { message: `At most ${MAX_RECIPIENTS} destinations.` } : {}) };
}

/** The destinations to send with the answers: trimmed, addresses lowercased, blank rows dropped. */
export function toRecipientInput(rows: readonly RecipientRow[]): { id: string; address: string; label: string }[] {
  return rows.filter((row) => !isBlank(row)).map((row) => ({ id: row.id.trim(), address: row.address.trim().toLowerCase(), label: row.label.trim() }));
}

/**
 * What the owner changed when revising answers at review: each answer whose new text is not blank and differs from the one
 * on record. Answers merge on the platform and are never removed, so a blank box keeps the earlier answer.
 */
export function changedAnswers(current: Readonly<Record<string, string>>, drafts: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const changed: Record<string, string> = {};
  for (const id of Object.keys(current)) {
    const text = drafts[id]?.trim();
    if (text && text !== current[id]) changed[id] = text;
  }
  return changed;
}

/**
 * Whether the destinations in the editor differ from the approved ones (id, address, name; order does not matter). An empty
 * list is never a change: the platform keeps the approved destinations when none are sent.
 */
export function recipientsChanged(current: readonly Pick<Recipient, "id" | "address" | "label">[], next: readonly Pick<Recipient, "id" | "address" | "label">[]): boolean {
  if (next.length === 0) return false;
  const key = (recipient: Pick<Recipient, "id" | "address" | "label">) => JSON.stringify([recipient.id, recipient.address.toLowerCase(), recipient.label]);
  const before = new Set(current.map(key));
  return next.length !== before.size || next.some((recipient) => !before.has(key(recipient)));
}

/** Ids that forward rules send to but that are not among `recipients`: the manual cannot be approved while any are missing. */
export function missingDestinations(rules: readonly Pick<Rule, "action" | "recipientId">[], recipients: readonly Pick<Recipient, "id">[]): string[] {
  const known = new Set(recipients.map((recipient) => recipient.id));
  const missing: string[] = [];
  for (const rule of rules) {
    if (rule.action === "forward" && rule.recipientId !== undefined && !known.has(rule.recipientId) && !missing.includes(rule.recipientId)) missing.push(rule.recipientId);
  }
  return missing;
}

/**
 * The destination list was emptied while a draft rule still forwards. The platform keeps the run's earlier destinations when
 * none are sent (submitAnswers: an empty list never replaces them), so an empty list cannot stand for "none here": sending it
 * would rewrite the rules with the destinations the owner just removed, while the page shows none. Answers and changes wait
 * until a destination is listed.
 */
export function destinationsEmptied(recipients: number, missing: readonly string[]): boolean {
  return recipients === 0 && missing.length > 0;
}

/**
 * Whether the batch of answers can be sent. Destinations the draft rules forward to are not required here: the answers and
 * the destinations sent with them rewrite the rules, so an owner may remove a destination the history suggested and add
 * their own under a new id. Whether every forward has its destination is checked where it matters, before approval (the
 * Manual step), which also shows `missingDestinationsText(..., "approval")`. An emptied list under a forward rule is the
 * exception (`destinationsEmptied`): the platform would keep the destinations the owner removed.
 */
export function canSubmitAnswers(input: { status: ResearchStatus | undefined; answered: number; recipients: number; recipientsValid: boolean; missing: readonly string[] }): boolean {
  return input.status === "needs_answers" && (input.answered > 0 || input.recipients > 0) && input.recipientsValid && !destinationsEmptied(input.recipients, input.missing);
}

/**
 * The hint under the destinations when a rule forwards to an id that is not listed. While answering (`draft`) it is only
 * information, since the rules are about to be rewritten, unless no destination is listed at all (`listed`, the rows that
 * will be sent): then it says why nothing can be sent yet (`destinationsEmptied`). Before approval it is what blocks approving.
 */
export function missingDestinationsText(missing: readonly string[], when: "draft" | "approval", listed?: number): string | null {
  if (missing.length === 0) return null;
  const ids = joinWords(missing.map((id) => `“${id}”`), "and");
  const rule = missing.length === 1 ? "A rule in the draft manual forwards" : "Rules in the draft manual forward";
  if (when === "draft" && listed === 0) {
    return `${rule} to ${ids}, and no destinations are listed. Add the destination this mail should go to before you send this: an empty list does not clear the destinations, so the agent would keep the ones it had before.`;
  }
  if (when === "draft") {
    return `${rule} to ${ids}, which is not in this list. You can still send this: the agent rewrites the rules from your answers and these destinations, and before you approve, every rule that forwards must have its destination here.`;
  }
  return `${missing.length === 1 ? "A rule forwards" : "Rules forward"} to ${ids}, which ${missing.length === 1 ? "is" : "are"} not in this list. Add a destination with that id, or the manual cannot be approved.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Running: live confirmation

export const DEFAULT_DAILY_CAP = 10;
export const MAX_DAILY_CAP = 100;

/** The daily cap typed by the owner, or null when it is not a whole number from 1 to 100. */
export function parseDailyCap(value: string): number | null {
  if (!/^\d{1,3}$/.test(value.trim())) return null;
  const cap = Number(value);
  return cap >= 1 && cap <= MAX_DAILY_CAP ? cap : null;
}

/** Why going live cannot be confirmed yet, or null when it can: at least one of the version's own destinations, and a valid cap. */
export function liveProblem(version: Pick<VersionView, "recipients">, selected: readonly string[], cap: string): string | null {
  if (version.recipients.length === 0) return "This version does not forward anywhere, so it can only run in shadow mode.";
  if (selected.length === 0) return "Choose at least one destination the agent may send to.";
  const approved = new Set(version.recipients.map((recipient) => recipient.address.toLowerCase()));
  if (selected.some((address) => !approved.has(address.toLowerCase()))) return "A destination you chose is not one this version approved.";
  if (parseDailyCap(cap) === null) return `The daily limit must be a whole number from 1 to ${MAX_DAILY_CAP}.`;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Feeds and connections

/** "list:team@groups.example" becomes "Mailing list team@groups.example"; "sender:a@b.example" becomes "Sender a@b.example". */
export function describeIdentity(identity: string | null): string {
  if (identity === null) return "Not identified";
  if (identity.startsWith("list:")) return `Mailing list ${identity.slice(5)}`;
  if (identity.startsWith("sender:")) return `Sender ${identity.slice(7)}`;
  return identity;
}

const dateTimeSeconds = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

/**
 * One captured test message, in lines that tell several apart without showing any of their content: the feed it would
 * connect, that it carries this skill's code in its text (the only messages listed), when it arrived to the second, and
 * who it is from. Never the subject: a captured message is unassigned mail, and the platform shows only its metadata.
 */
export function capturedMessageText(message: Pick<CapturedMessageView, "identity" | "from" | "receivedAt">, now: Date = new Date()): { title: string; lines: string[] } {
  const at = new Date(message.receivedAt);
  const arrived = Number.isNaN(at.getTime()) ? "Arrival time unknown" : `Arrived ${dateTimeSeconds.format(at)} (${relativeTime(message.receivedAt, now)})`;
  return {
    title: describeIdentity(message.identity),
    lines: ["Carries this skill’s code in its text", arrived, `From ${message.from || "an unknown sender"}`],
  };
}

/** Why a message was kept without a decision, for the owner. Nothing was sent for it and resuming a skill does not go back for it. */
export const HELD_TEXT: Record<"arrived_while_paused" | "message_id_reused", string> = {
  arrived_while_paused: "Arrived while this skill was paused, so it was not decided on and nothing was sent. Resuming the skill does not process it. If it matters, handle the original yourself.",
  message_id_reused: "A message with the same ID but different content arrived again, so it was kept for you to read and nothing was decided or sent.",
};

/** Fewer labelled test messages than this is too few to trust a percentage from (the plan asks for at least 30 where there is that much history). */
export const REPLAY_TRUST_THRESHOLD = 30;

/** What a person (or the manual) did with a message, as a short phrase: "forwarded to a@b", "flagged for review", "skipped". */
export function actionPhrase(action: DecisionAction | null, destination: string | null): string {
  if (action === "forward") return destination ? `forward it to ${destination}` : "forward it";
  if (action === "review") return "flag it for review";
  if (action === "skip") return "skip it";
  return "do something not recorded";
}

/** The label of the choice an answer names, when the answer is a choice id of its question; null when it is free text or the question is unknown. */
export function answerLabel(question: { choices: readonly { id: string; label: string }[] } | undefined, answer: string): string | null {
  return question?.choices.find((choice) => choice.id === answer)?.label ?? null;
}

/** A rule id such as `vendor-invoice-forward` as a name the owner can read and find in the rule table: "Vendor invoice forward". */
export function ruleName(id: string): string {
  const words = id.replace(/[-_]+/g, " ").trim();
  return words === "" ? id : words.charAt(0).toUpperCase() + words.slice(1);
}

const LIVE_CHECK_TEXT: Record<string, string> = {
  recipient_is_source: "The destination is the same address the mail came from, so it was held to avoid a loop.",
  recipient_is_shared_address: "The destination is the agent’s own address, so it was held to avoid a loop.",
  recipient_not_allowed: "The destination is not on the allowed list for live mode, so it was held instead of sent.",
  paused: "The skill was paused before this could be sent, so nothing was sent.",
  mode_changed: "The skill’s mode changed while this was being decided, so it was held instead of sent.",
  generation_changed: "The skill’s settings changed while this was being decided, so it was held instead of sent.",
  version_changed: "The skill’s manual changed while this was being decided, so it was held instead of sent.",
  no_activation: "The skill is not switched on, so it was held instead of sent.",
};

/** Why the safety screen held a forward (`safety:<signal>`), whatever the rules said. The agent never forwards such mail. */
const SAFETY_TEXT: Record<string, string> = {
  payment_change: "Held for you: it announces a change of bank or payment details. Check it with the sender on a number you already know before anyone pays.",
  credentials: "Held for you: it asks for a password, a one-time code or login details, or contains one.",
  instruction_to_agent: "Held for you: it contains instructions aimed at the agent, not at you. The agent never follows them; read it before acting on it.",
  // The brief's topics are the owner's words and the ones the model inferred from their description; the owner approved them all.
  sensitive_topic: "Held for you: it touches one of the sensitive topics in this skill’s brief.",
};

/**
 * Why the agent decided what it did, in a sentence for the owner. The engine records stable codes (`no_rule`,
 * `live_check:recipient_is_source`, `conflict:a,b`); this turns each into words and never shows the code itself, except for a
 * code it does not know, which is shown as written so nothing is hidden.
 */
export function describeReason(reason: string): string {
  const colon = reason.indexOf(":");
  const code = colon === -1 ? reason : reason.slice(0, colon);
  const detail = colon === -1 ? "" : reason.slice(colon + 1);
  switch (code) {
    case "matched":
      return detail === "" ? "A rule matched." : `The rule “${ruleName(detail)}” matched.`;
    case "no_rule":
      return "No rule matched this message, so it was held for you.";
    case "loop":
      return "This looks like the agent’s own mail or an automatic reply, so it was skipped to avoid a mail loop.";
    case "attachment_only":
      return "The message is mostly an attachment, which the agent cannot read, so it was held for you.";
    case "truncated":
      return "The message was too long to read in full, so it was held for you.";
    case "malformed":
      return "The message’s headers could not be trusted (for example two From lines), so it was held for you.";
    case "conflict":
      return `Rules with the same priority disagree${detail === "" ? "" : ` (${detail.split(",").map(ruleName).join(", ")})`}, so it was held for you.`;
    case "unknown_recipient":
      return "A matching rule names a destination that is not approved, so it was held for you.";
    case "classification_unavailable":
      return `The rule “${ruleName(detail)}” needs the agent to recognise the kind of mail, and it could not tell, so it was held for you.`;
    case "live_check":
      return LIVE_CHECK_TEXT[detail] ?? "A last check before sending failed, so it was held instead of sent.";
    case "safety":
      return SAFETY_TEXT[detail] ?? "Held for you: a safety check stopped it from being forwarded.";
    case "decide_failed":
      return "The agent could not decide on this message because of an internal error, so it was held for you.";
    default:
      return reason;
  }
}

/** The guard reasons whose action is skip (policy.ts `guard()`): every other undecided reason sends the message to review. */
const SKIPPING_GUARDS: readonly string[] = ["loop"];

/**
 * The test messages that no rule decided, as sentences for the replay panel, by what happens to them: the loop guard (a
 * bounce, an automatic reply, the agent's own mail) skips, and every other reason (no rule matched, a conflict, a message
 * that is mostly an attachment or could not be read in full) sends to review. So these agree with the panel's own forward,
 * review and skip counts. `undecidedBy` is the replay's count per reason code.
 */
export function undecidedText(undecidedBy: Readonly<Record<string, number>>): string[] {
  let skipped = 0;
  let reviewed = 0;
  for (const [code, count] of Object.entries(undecidedBy)) {
    if (!Number.isFinite(count) || count <= 0) continue;
    if (SKIPPING_GUARDS.includes(code)) skipped += count;
    else reviewed += count;
  }
  const lines: string[] = [];
  if (skipped > 0) lines.push(`The loop guard skipped ${plural(skipped, "message")} before any rule: bounces, automatic replies or the agent’s own mail.`);
  if (reviewed > 0) lines.push(`No rule decided ${plural(reviewed, "message")}; ${reviewed === 1 ? "it" : "those"} would go to review.`);
  return lines;
}

/**
 * What a feed will and will not match, in words for the owner. A `sender:` feed is one person's mail: a message written by
 * anyone else in the group (a vendor, a colleague) has a different sender and never reaches the skill.
 */
export function describeFeedScope(identity: string | null): string {
  if (identity === null) return "";
  if (identity.startsWith("list:")) {
    return `Every message the mailing list ${identity.slice(5)} delivers to the agent reaches this skill. The sender names on that mail are whatever each poster wrote, so a rule that trusts a sender is only as safe as who may post to the list; forwards say "sender not verified" when nothing vouched for the name.`;
  }
  if (identity.startsWith("sender:")) {
    return `Only mail sent by ${identity.slice(7)} reaches this skill. Mail from other senders in the group, such as vendors or colleagues, does not.`;
  }
  return "";
}

/** The link only if it is an https URL, so a redirect from a service can never be a script or data URL. */
export function safeHttpsUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export const CONNECTION_CHIP: Record<ConnectionView["status"], Chip> = {
  pending: { label: "Waiting for you", tone: "warn" },
  active: { label: "Connected", tone: "ok" },
  revoked: { label: "Disconnected", tone: "muted" },
};

/** Active Gmail connections an examples search can read through. */
export function usableGmailConnections(connections: readonly ConnectionView[]): ConnectionView[] {
  return connections.filter((connection) => connection.vendor === "composio_connect" && connection.status === "active" && connection.mailbox !== null);
}

// ---------------------------------------------------------------------------------------------------------------
// Subagents

export const STAGE_NAME_TEXT: Record<SubagentStageName, string> = {
  interpret: "Reading your goal",
  research: "Studying examples",
  synthesis: "Writing the manual",
  classify: "Sorting live mail",
};

const CAPABILITY_TEXT: Record<string, string> = {
  read_evidence: "Read the example messages your rules cite.",
};

/** What a capability lets a subagent read or do, in words. */
export function capabilityText(capability: string): string {
  return CAPABILITY_TEXT[capability] ?? `Uses the "${capability}" capability.`;
}

export function subagentScopeText(subagent: Pick<SubagentView, "allSkills" | "skills">): string {
  if (subagent.allSkills) return "All your email skills";
  return subagent.skills.length === 0 ? "No skills yet" : joinWords(subagent.skills.map((skill) => skill.title), "and");
}

// ---------------------------------------------------------------------------------------------------------------
// The summary above the tabs

export type Attention = { key: "awaiting" | "effects" | "held" | "review"; text: string; tone: Tone; target: "skills" | "activity" };

/** What needs the owner right now. */
export function attentionItems(counts: { awaitingOwner: number; unknownEffects: number; heldMail?: number; reviewMail?: number }): Attention[] {
  const items: Attention[] = [];
  if (counts.awaitingOwner > 0) {
    items.push({ key: "awaiting", text: `${plural(counts.awaitingOwner, "email skill")} waiting for you`, tone: "warn", target: "skills" });
  }
  if (counts.unknownEffects > 0) {
    items.push({ key: "effects", text: `${plural(counts.unknownEffects, "send")} to check: did the mail go out?`, tone: "warn", target: "activity" });
  }
  if ((counts.reviewMail ?? 0) > 0) {
    items.push({ key: "review", text: `${plural(counts.reviewMail!, "live message")} flagged for you to review this week`, tone: "warn", target: "activity" });
  }
  if ((counts.heldMail ?? 0) > 0) {
    items.push({ key: "held", text: `${plural(counts.heldMail!, "message")} kept without a decision this week (a skill was paused, or an ID was reused)`, tone: "warn", target: "activity" });
  }
  return items;
}

// ---------------------------------------------------------------------------------------------------------------
// Activity

/**
 * What the owner narrowed Activity to. `action` is a decision's outcome (forward, review or skip); `kind` is the kind of row
 * (`decision`, `held` or `research`); empty means any.
 */
export type ActivityFilters = { skill: string; mode: string; status: string; action?: string; kind?: string };

export type ActivityKindFilter = "" | "decision" | "held" | "research";

/** The kinds of row Activity lists, for its "Show" choice. Statuses are offered only once a kind that has them is chosen. */
export const ACTIVITY_KIND_CHOICES: readonly { value: ActivityKindFilter; label: string }[] = [
  { value: "", label: "Everything" },
  { value: "decision", label: "Decisions on mail" },
  { value: "held", label: "Mail kept without a decision" },
  { value: "research", label: "Research" },
];

/** The Status value of a research run whose manual was approved (lib/platform/activity.ts `RUN_APPROVED_STATUS`). */
const RUN_APPROVED = "approved";

/** The Status option for mail kept without a decision. It is a kind of item, not a status of one. */
export const HELD_STATUS_VALUE = "held";
const EFFECT_PREFIX = "effect:";
const RUN_PREFIX = "run:";

/**
 * The value of a Status option. A send and a research run can both be failed or cancelled, so the value says which one
 * the owner chose: `effect:failed` or `run:failed`.
 */
export const effectStatusValue = (status: EffectStatus): string => `${EFFECT_PREFIX}${status}`;
export const runStatusValue = (status: ResearchStatus): string => `${RUN_PREFIX}${status}`;

/**
 * The Status choices for a kind of row: the send statuses for decisions, the run statuses (and approved) for research, and
 * none for held mail (it has no status) or for everything at once, where a status of one kind would say nothing of the rest.
 */
export function activityStatusChoices(kind: string): { value: string; label: string }[] {
  if (kind === "decision") return EFFECT_STATUSES.map((status) => ({ value: effectStatusValue(status), label: EFFECT_TEXT[status] }));
  if (kind === "research") {
    return [
      ...RESEARCH_STATUSES.map((status) => ({ value: runStatusValue(status), label: RESEARCH_TEXT[status] })),
      { value: `${RUN_PREFIX}${RUN_APPROVED}`, label: "Approved as a version" },
    ];
  }
  return [];
}

/** The kind of row the filters narrow to: the one chosen, or the one a status value implies. */
export function activityKindOf(filters: Pick<ActivityFilters, "status" | "kind">): ActivityKindFilter {
  const kind = filters.kind || parseStatusFilter(filters.status).kind || "";
  return kind === "decision" || kind === "held" || kind === "research" ? kind : "";
}

/**
 * The filters with another kind of row chosen. What does not apply to that kind is cleared: a status of another kind, the
 * outcome (decisions only), and the mode (research runs have none).
 */
export function withActivityKind(filters: ActivityFilters, kind: ActivityKindFilter): ActivityFilters {
  const statusKind = parseStatusFilter(filters.status).kind;
  return {
    ...filters,
    kind,
    status: statusKind !== undefined && statusKind === kind && activityStatusChoices(kind).some((choice) => choice.value === filters.status) ? filters.status : "",
    action: kind === "" || kind === "decision" ? filters.action : "",
    mode: kind === "research" ? "" : filters.mode,
  };
}

/** The headline and chip tone of a research row: a run whose manual was approved says so, not "Ready for review". */
export function researchActivityText(item: Pick<ResearchItem, "status" | "approvedVersion">): { title: string; tone: Tone } {
  if (item.approvedVersion !== null) return { title: `Research: approved as version ${item.approvedVersion}`, tone: "ok" };
  return { title: `Research: ${RESEARCH_TEXT[item.status]}`, tone: item.status === "failed" ? "bad" : "muted" };
}

/** Filters as the tab starts with them: a kind is always explicit, and the old held "status" becomes the held kind. */
export function normalizeActivityFilters(filters: ActivityFilters): ActivityFilters {
  return withActivityKind(filters, activityKindOf(filters));
}

/** A Status value as the route's `status` and `kind`. A bare status (no prefix) means either kind. */
export function parseStatusFilter(value: string): { status?: string; kind?: "decision" | "research" | "held" } {
  if (value === "") return {};
  if (value === HELD_STATUS_VALUE) return { kind: "held" };
  if (value.startsWith(EFFECT_PREFIX)) return { status: value.slice(EFFECT_PREFIX.length), kind: "decision" };
  if (value.startsWith(RUN_PREFIX)) return { status: value.slice(RUN_PREFIX.length), kind: "research" };
  return { status: value };
}

/** The activity filters an attention item opens the Activity tab with: the sends to check are the effects of unknown outcome. */
export function attentionActivityFilters(key: Attention["key"]): Partial<ActivityFilters> | undefined {
  if (key === "effects") return { kind: "decision", status: effectStatusValue("unknown") };
  if (key === "review") return { kind: "decision", mode: "live", action: "review" };
  if (key === "held") return { kind: "held" };
  return undefined;
}

/** The query string for the activity route: empty filters are left out. */
export function activityQuery(filters: ActivityFilters, before?: string | null, limit = 50): string {
  const params = new URLSearchParams();
  if (filters.skill !== "") params.set("skill", filters.skill);
  if (filters.mode !== "") params.set("mode", filters.mode);
  if (filters.action) params.set("action", filters.action);
  const parsed = parseStatusFilter(filters.status);
  const kind = filters.kind || parsed.kind;
  if (parsed.status !== undefined) params.set("status", parsed.status);
  if (kind) params.set("kind", kind);
  if (before) params.set("before", before);
  params.set("limit", String(limit));
  return params.toString();
}

// ---------------------------------------------------------------------------------------------------------------
// Narration

export const NO_SPEECH_TEXT = "We could not hear anything in that recording. Try again, or type the description.";

/** Why a transcript cannot be used, or null when it has words: a silent or inaudible recording comes back blank. */
export function transcriptProblem(transcript: string | null | undefined): string | null {
  return typeof transcript === "string" && transcript.trim() !== "" ? null : NO_SPEECH_TEXT;
}

// ---------------------------------------------------------------------------------------------------------------
// You: the profile, the notification settings, and the conversation log

/** The profile fields in the order the form shows them, with what each is called, what it is for, and an example. */
export const PROFILE_FIELDS: readonly { key: ProfileKey; label: string; hint: string; placeholder: string }[] = [
  { key: "address_as", label: "What to call you", hint: "How the agent addresses you.", placeholder: "Sam" },
  { key: "organisation", label: "Organisation", hint: "Where you work.", placeholder: "Acme Trading" },
  { key: "role", label: "Role", hint: "What you do there.", placeholder: "Finance manager" },
  { key: "timezone", label: "Time zone", hint: "A city or region name, such as Asia/Dubai. An offset like GMT+4 or Etc/GMT-4 is not accepted: it ignores daylight saving.", placeholder: "Asia/Dubai" },
  { key: "language", label: "Language", hint: "The language the agent answers you in.", placeholder: "English" },
  { key: "working_hours", label: "Working hours", hint: "When you are usually at work.", placeholder: "Sun to Thu, 9 to 6" },
  { key: "reply_style", label: "How you like replies", hint: "For example short, or detailed.", placeholder: "Short and plain" },
];

/** Where a profile value came from, in words the owner recognises. */
export function profileSourceText(source: ProfileFieldView["source"]): string {
  return source === "dashboard" ? "You typed this here" : "The agent picked this up from something you told it";
}

export type ProfileDrafts = Partial<Record<ProfileKey, string>>;

/** The drafts the form starts from: every field that is set, with its value. */
export function profileDraftsOf(fields: readonly Pick<ProfileFieldView, "key" | "value">[]): ProfileDrafts {
  return Object.fromEntries(fields.map((field) => [field.key, field.value]));
}

/**
 * What the owner changed: each key whose draft differs from what is saved. A new value sets it, and a blank draft of a
 * field that is set clears it (null). Keys left alone are not sent.
 */
export function profileChanges(fields: readonly Pick<ProfileFieldView, "key" | "value">[], drafts: Readonly<ProfileDrafts>): Partial<Record<ProfileKey, string | null>> {
  const saved = new Map(fields.map((field) => [field.key, field.value] as const));
  const changes: Partial<Record<ProfileKey, string | null>> = {};
  for (const { key } of PROFILE_FIELDS) {
    const draft = (drafts[key] ?? "").trim();
    const current = saved.get(key);
    if (draft === "") {
      if (current !== undefined) changes[key] = null;
    } else if (draft !== current) {
      changes[key] = draft;
    }
  }
  return changes;
}

/** What is wrong with a draft before it is sent, per key: too long, or a time zone given as an offset. The server checks the rest. */
export function profileProblems(drafts: Readonly<ProfileDrafts>, limits: Readonly<Record<ProfileKey, number>>): Partial<Record<ProfileKey, string>> {
  const problems: Partial<Record<ProfileKey, string>> = {};
  for (const { key } of PROFILE_FIELDS) {
    const value = (drafts[key] ?? "").trim();
    if (Array.from(value).length > limits[key]) problems[key] = `At most ${limits[key]} characters.`;
    else if (key === "timezone" && value !== "" && isEtcOffsetZone(value)) problems[key] = ETC_OFFSET_MESSAGE;
    else if (key === "timezone" && value !== "" && !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$|^(?:UTC|GMT)$/i.test(value)) {
      problems[key] = "Use a city or region name such as Asia/Dubai, not an offset like GMT+4.";
    }
  }
  return problems;
}

export const NOTIFY_CHANNELS: readonly { value: NotifyChannel; label: string }[] = [
  { value: "whatsapp", label: "WhatsApp" },
  { value: "email", label: "Email" },
  { value: "none", label: "Nowhere: only tell me when I ask" },
];

/**
 * The channel choices of the You tab. The email choice names the address it would use and says it is verified, or, with no
 * verified address, says where to verify one and cannot be chosen: the address is proven on the Updates tab, and a bare
 * "Email" told the owner neither which address nor whether it works.
 */
export function notifyChannelChoices(settings: Pick<OwnerSettingsView, "notifyEmail" | "notifyEmailVerified">): { value: NotifyChannel; label: string; disabled: boolean }[] {
  return NOTIFY_CHANNELS.map(({ value, label }) => {
    if (value !== "email") return { value, label, disabled: false };
    if (settings.notifyEmailVerified) return { value, label: settings.notifyEmail ? `${label} (${settings.notifyEmail}, verified)` : `${label} (verified)`, disabled: false };
    return { value, label: `${label} (verify an address in the Updates tab first)`, disabled: true };
  });
}

/** The line under the channel choice about email: where it goes, or that an address is verified on the Updates tab. */
export function notifyEmailNote(settings: Pick<OwnerSettingsView, "notifyEmail" | "notifyEmailVerified">): string {
  return settings.notifyEmailVerified && settings.notifyEmail
    ? `Email goes to ${settings.notifyEmail}, which you verified. To use another address, verify it on the Updates tab.`
    : "To get updates by email, verify your address on the Updates tab first, then choose Email here.";
}

export const WEEKDAY_CHOICES: readonly { value: Weekday; label: string }[] = [
  { value: "mon", label: "Mon" },
  { value: "tue", label: "Tue" },
  { value: "wed", label: "Wed" },
  { value: "thu", label: "Thu" },
  { value: "fri", label: "Fri" },
  { value: "sat", label: "Sat" },
  { value: "sun", label: "Sun" },
];

/** 1260 is "21:00": the value of a time input. */
export function minutesToTime(minutes: number): string {
  const clamped = Math.min(Math.max(Math.trunc(minutes), 0), 1439);
  return `${String(Math.floor(clamped / 60)).padStart(2, "0")}:${String(clamped % 60).padStart(2, "0")}`;
}

/** "21:00" is 1260; null when it is not a time of day. */
export function timeToMinutes(time: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null;
}

/** "21:00 to 09:00", or a sentence when the two are the same (no quiet hours). */
export function quietHoursText(start: number, end: number): string {
  return start === end ? "No quiet hours" : `${minutesToTime(start)} to ${minutesToTime(end)}`;
}

/**
 * What quiet hours hold, said as it is. The agent's own updates (the daily digest, the weekly review, the reminder that mail is held,
 * the nudge about a shadow skill) wait until they end; what the owner asked for does not: a reminder they set for an exact time is said at
 * that time, the digest they ask to see now is sent now, and the code that verifies their email is sent at once. The note used to say that
 * nothing went out in these hours, which an owner who asked to be reminded at 06:30 would find untrue.
 */
export const QUIET_HOURS_NOTE =
  "Your agent's own updates (the daily digest, the weekly review, nudges) wait until they end. A reminder you asked for at an exact time, a digest you ask to see now, and your email verification code still arrive.";

/** The line under the schedules: the zone the times are in, and what quiet hours and the daily limit do (see QUIET_HOURS_NOTE). */
export const schedulesNote = (zone: string): string =>
  `Times are in ${zone}. Quiet hours hold the updates your agent sends on its own, not a reminder you asked for at an exact time, and your daily limit applies to all of them.`;

export type SettingsDraft = { notifyChannel: NotifyChannel; quietStart: string; quietEnd: string; weekend: Weekday[]; dailyCap: string };

export function settingsDraftOf(settings: OwnerSettingsView): SettingsDraft {
  return {
    notifyChannel: settings.notifyChannel,
    quietStart: minutesToTime(settings.quietStart),
    quietEnd: minutesToTime(settings.quietEnd),
    weekend: [...settings.weekend],
    dailyCap: String(settings.dailyCap),
  };
}

/** What is wrong with the settings before they are sent, or null. Choosing email needs a verified address. */
export function settingsProblem(draft: SettingsDraft, settings: Pick<OwnerSettingsView, "notifyEmailVerified" | "maxDailyCap">): string | null {
  if (timeToMinutes(draft.quietStart) === null || timeToMinutes(draft.quietEnd) === null) return "Give the quiet hours as times of day.";
  if (!/^\d{1,2}$/.test(draft.dailyCap.trim()) || Number(draft.dailyCap) > settings.maxDailyCap) return `The most messages a day must be a whole number from 0 to ${settings.maxDailyCap}.`;
  if (draft.notifyChannel === "email" && !settings.notifyEmailVerified) return "Email needs an address you have verified. Verify one in the Updates tab first, or choose WhatsApp or nowhere.";
  return null;
}

/** The settings that differ from what is saved, as the PATCH body wants them; empty when nothing changed. */
export function settingsChanges(settings: OwnerSettingsView, draft: SettingsDraft): Partial<{ notifyChannel: NotifyChannel; quietStart: number; quietEnd: number; weekend: Weekday[]; dailyCap: number }> {
  const changes: ReturnType<typeof settingsChanges> = {};
  if (draft.notifyChannel !== settings.notifyChannel) changes.notifyChannel = draft.notifyChannel;
  const start = timeToMinutes(draft.quietStart);
  const end = timeToMinutes(draft.quietEnd);
  if (start !== null && start !== settings.quietStart) changes.quietStart = start;
  if (end !== null && end !== settings.quietEnd) changes.quietEnd = end;
  const order = WEEKDAY_CHOICES.map((choice) => choice.value);
  const weekend = order.filter((day) => draft.weekend.includes(day));
  if (weekend.join() !== order.filter((day) => settings.weekend.includes(day)).join()) changes.weekend = weekend;
  const cap = Number(draft.dailyCap);
  if (Number.isInteger(cap) && cap !== settings.dailyCap) changes.dailyCap = cap;
  return changes;
}

/** What each kind of turn is called in the history. */
export const TURN_KIND_TEXT: Record<OwnerTurnKind, string> = {
  goal: "What you asked for",
  answers: "Your answers",
  approval: "Approval",
  activation: "Start or pause",
  message: "Message",
  memory: "Memory note",
  profile: "About you",
  reminder: "Reminder",
  command: "Command",
};

export const TURN_CHANNEL_TEXT: Record<OwnerChannel, string> = { dashboard: "Dashboard", whatsapp: "WhatsApp" };

/** The query string for the turns route: empty parts are left out. */
export function turnsQuery(search: string, before?: string | null, limit = 30): string {
  const params = new URLSearchParams();
  if (search.trim() !== "") params.set("q", search.trim());
  if (before) params.set("before", before);
  params.set("limit", String(limit));
  return params.toString();
}

// ---------------------------------------------------------------------------------------------------------------
// Memory: what the agent remembers, and the answers and destinations it offers from it

/** What each list of memory is called, what it is for, and an example of an entry. */
export const MEMORY_TARGET_TEXT: Record<MemoryTarget, { title: string; hint: string; placeholder: string }> = {
  preferences: { title: "How you like me to work", hint: "Lasting preferences, as short instructions to the agent.", placeholder: "Ask me questions on WhatsApp" },
  notes: { title: "What I should know about your work", hint: "Facts that will still be true for your next skill.", placeholder: "Finance is finance@example.com" },
};

/** "420 of 1,500 characters used". */
export function memoryUsageText(used: number, limit: number): string {
  return `${used.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} characters used`;
}

/** What is wrong with an entry before it is sent, or null: nothing to save, or past the most one entry may hold. The server checks the rest (secrets, room). */
export function memoryDraftProblem(text: string, limit: number): string | null {
  const length = Array.from(text.replace(/\s+/g, " ").trim()).length;
  if (length === 0) return "Write something to save.";
  if (length > limit) return `At most ${limit} characters (this is ${length}). Shorten it, or save it as two entries.`;
  return null;
}

/** Why a suggestion is waiting instead of being in force: it carries something the owner never wrote themselves. */
export const PENDING_MEMORY_TEXT = "It has an address, link or number, or wording, that you did not write yourself, so no one has used it. Confirm it only if it is right.";

/** What the owner is told about adding something, or about adding something that was already there. */
export const MEMORY_OUTCOME_TEXT: Record<"added" | "pending" | "confirmed" | "duplicate" | "already_pending", string> = {
  added: "Saved.",
  pending: "Kept as a suggestion until you confirm it.",
  confirmed: "That was waiting for you. It is saved now.",
  duplicate: "That is already saved.",
  already_pending: "That is already waiting for you to confirm.",
};

/**
 * What deleting one entry does not do, said where the owner deletes it (and by `FORGET <n>` on WhatsApp, in the same words): the entry
 * goes, but the conversation is left as it is, so earlier messages and the summary of them may still mention it.
 */
export const DELETE_ENTRY_NOTE = "Earlier messages and the summary of them may still mention it. Forget everything clears those too.";

/** What a forget cleared, in a sentence: only the parts that were not empty. */
export function clearedText(cleared: ForgetResponse["cleared"]): string {
  const parts = [
    cleared.memories > 0 && plural(cleared.memories, "saved entry", "saved entries"),
    cleared.profileFields > 0 && plural(cleared.profileFields, "profile detail"),
    cleared.summaries > 0 && plural(cleared.summaries, "summary", "summaries"),
    cleared.turns > 0 && `${plural(cleared.turns, "message")} of history`,
    cleared.reminders > 0 && `${plural(cleared.reminders, "reminder")} cancelled`,
    cleared.notices > 0 && `${plural(cleared.notices, "message")} waiting to be sent stopped`,
  ].filter((part): part is string => part !== false);
  return parts.length === 0 ? "There was nothing saved." : `Cleared ${parts.join(", ")}.`;
}

/** The drafts a batch of questions starts with: the choice the agent remembered the owner making, preselected. They still submit the batch. */
export function initialAnswerDrafts(questions: readonly Pick<Question, "id" | "choices" | "remembered">[]): Record<string, AnswerDraft> {
  const drafts: Record<string, AnswerDraft> = {};
  for (const question of questions) {
    const choiceId = question.remembered?.choiceId;
    if (choiceId !== undefined && question.choices.some((choice) => choice.id === choiceId)) drafts[question.id] = { choice: choiceId };
  }
  return drafts;
}

/** The note shown beside a question whose answer was remembered, or null. */
export const rememberedNote = (question: Pick<Question, "remembered">): string | null => question.remembered?.note ?? null;

/** The destinations from the owner's other skills that are not already listed (by address), so a chip disappears once it is added. */
export function offeredDestinations(known: readonly KnownDestination[], rows: readonly Pick<RecipientRow, "address">[]): KnownDestination[] {
  const listed = new Set(rows.map((row) => row.address.trim().toLowerCase()));
  return known.filter((destination) => !listed.has(destination.address.toLowerCase()));
}

/** A new row for one of those destinations, with an id that is not used yet. Not locked: the rules refer to no id of it. */
export function rowFromKnown(known: Pick<KnownDestination, "label" | "address">, rows: readonly Pick<RecipientRow, "id">[], key: string): RecipientRow {
  const taken = new Set(rows.map((row) => row.id.trim()));
  return { key, id: suggestRecipientId(known.label, taken), address: known.address.toLowerCase(), label: known.label, locked: false };
}
