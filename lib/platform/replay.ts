// Replaying a manual over the evidence that was held out from research (docs/platform/ARCHITECTURE.md, "Jobs": replay).
//
// A fresh simulation classifies the held-out messages with the classify stage, but only where a category rule could
// change the outcome, and records each classification with the decision it leads to. A policy replay then decides every
// held-out message again from those saved classifications with the pure evaluator, which proves the decisions repeat
// and gives the metrics the owner sees: per-rule counts, how many messages would be forwarded, forward precision and
// agreement against what people actually did, the review rate, and the disagreements (evidence ids only). Both run
// against a research run's proposal or an approved version. Every query is constrained by agent_id.
import * as v from "valibot";
import { agentEmailAddress } from "./config";
import { Classification, isUuid, ManualProposal, type Decision, type ObservedBasis, type ObservedOutcome, type Recipient } from "./contracts";
import { inTransaction, type Queryable } from "./db";
import { digestOf } from "./digest";
import { holdoutItems, toNormalizedMail, type EvidenceRef } from "./evidence";
import { evaluate, needsClassification, screensSensitiveTopics, type PolicyContext, type PolicyVersion } from "./policy";
import type { ClassifyInput, PlatformStages } from "./stage-io";

const DEFAULT_CLASSIFY_CONCURRENCY = 4;
/** Observed outcomes with these bases are ground truth; `inferred` and `unknown` are not. */
const AUTHORITATIVE_BASES: readonly ObservedBasis[] = ["labelled", "sent_copy", "owner_verified"];

/** What to replay: a research run's proposal, or an approved version (over the held-out evidence of the run behind it). */
export type ReplaySubject = { runId: string } | { versionId: string };

export class ReplayError extends Error {
  override name = "ReplayError";
}

/** The classify stage reported that the work was cancelled or superseded; the replay stopped and stored nothing. */
export class ReplayInterruptedError extends Error {
  override name = "ReplayInterruptedError";
}

type Subject = {
  kind: "run" | "version";
  id: string;
  skillId: string;
  policy: PolicyVersion;
  sourceId: string;
};

/** Everything that depends on the shape of the stored Classification: kept with the decision it led to. */
export type FreshPrediction = {
  decision: Decision;
  classification: Classification | null;
  /** `not_needed`: no category rule could change the outcome; `used`: the classifier answered; `failed`: it did not. */
  classifier: "not_needed" | "used" | "failed";
  failure?: string;
};

export type FreshSimulationResult = { items: number; classified: number; failed: number; needed: number };

export type ReplayMetrics = {
  /** Held-out messages replayed. */
  items: number;
  /** Of those, messages whose observed outcome is ground truth (labelled, a sent copy, or owner verified). */
  labelled: number;
  wouldForward: number;
  wouldReview: number;
  wouldSkip: number;
  /** Review decisions over all items, or null with no items. */
  reviewRate: number | null;
  /** For each rule: messages it matched (any priority) and messages it decided. */
  perRule: Record<string, { matched: number; decided: number }>;
  /** Messages no rule decided, by reason code (`no_rule`, `conflict`, `attachment_only`, ...). */
  undecidedBy: Record<string, number>;
  /** Over labelled items: how often the decision equals what was done (action, and destination for a forward). */
  agreement: { compared: number; agreed: number; rate: number | null };
  /** Over would-forward items that are labelled: how many were forwarded to that destination in fact. */
  forwardPrecision: { predicted: number; correct: number; rate: number | null };
  /** Would-forward items with no ground truth, so precision cannot judge them. */
  wouldForwardUnlabelled: number;
  /** Evidence ids of labelled items whose decision differs from what was done. */
  disagreements: string[];
  /** What the manual would do with each disagreeing message (at most MAX_DISAGREEMENT_DETAILS), so the owner can compare it with what was done. Absent in results stored before it existed. */
  disagreementDecisions?: { evidenceId: string; action: Decision["action"]; ruleId: string | null; recipient: string | null; reason: string }[];
  /** Labelled would-forward items where the destination was not compared because where the message actually went is not a destination the owner approved. */
  destinationNotGraded?: number;
  /** Messages that needed a classification and how it went. */
  classification: { needed: number; used: number; missing: number };
};

export type PolicyReplayResult = {
  metrics: ReplayMetrics;
  /** True when every decision repeated: a second evaluation and, where a fresh simulation exists, its saved prediction. */
  repeatable: boolean;
  /** Evidence ids whose decision differed between evaluations; empty when repeatable. */
  unstable: string[];
};

// ---------------------------------------------------------------------------------------------------------------
// Subjects

async function resolveSubject(db: Queryable, agentId: string, subject: ReplaySubject): Promise<Subject> {
  if ("runId" in subject) {
    if (!isUuid(subject.runId)) throw new ReplayError("Research run not found.");
    const { rows } = await db.query<{ skill_id: string; proposal: unknown; recipients: Recipient[]; source_id: string | null }>(
      "select skill_id, proposal, recipients, source_id from research_runs where id = $1 and agent_id = $2",
      [subject.runId, agentId],
    );
    const run = rows[0];
    if (!run) throw new ReplayError("Research run not found.");
    if (run.source_id === null) throw new ReplayError("The research run has no evidence source.");
    const proposal = v.safeParse(ManualProposal, run.proposal);
    if (!proposal.success) throw new ReplayError("The research run has no valid proposal to replay.");
    // Forward rules resolve against the proposed destinations plus any the owner has since added.
    const owner = Array.isArray(run.recipients) ? run.recipients : [];
    const recipients = [...proposal.output.recipients.filter((candidate) => !owner.some((entry) => entry.id === candidate.id)), ...owner];
    return {
      kind: "run",
      id: subject.runId,
      skillId: run.skill_id,
      sourceId: run.source_id,
      policy: { rules: proposal.output.rules, categories: proposal.output.categories, recipients, sensitiveTopics: proposal.output.brief.sensitiveTopics },
    };
  }
  if (!isUuid(subject.versionId)) throw new ReplayError("Skill version not found.");
  const { rows } = await db.query<{ skill_id: string; manual: unknown; recipients: Recipient[]; source_id: string | null }>(
    `select v.skill_id, v.manual, v.recipients, r.source_id
     from skill_versions v join research_runs r on r.id = v.research_run_id and r.agent_id = v.agent_id
     where v.id = $1 and v.agent_id = $2`,
    [subject.versionId, agentId],
  );
  const version = rows[0];
  if (!version) throw new ReplayError("Skill version not found.");
  if (version.source_id === null) throw new ReplayError("The version's research run has no evidence source.");
  const manual = v.safeParse(ManualProposal, version.manual);
  if (!manual.success) throw new ReplayError("The version's manual is not valid.");
  return {
    kind: "version",
    id: subject.versionId,
    skillId: version.skill_id,
    sourceId: version.source_id,
    policy: { rules: manual.output.rules, categories: manual.output.categories, recipients: version.recipients, sensitiveTopics: manual.output.brief.sensitiveTopics },
  };
}

const hasCategoryRules = (policy: PolicyVersion): boolean =>
  policy.categories.length > 0 && policy.rules.some((rule) => rule.all.some((predicate) => predicate.type === "category"));

function context(sharedAddress: string | undefined): PolicyContext {
  return { sharedAddress: sharedAddress ?? agentEmailAddress() ?? "" };
}

/** The address of a destination as history recorded it: `Finance <finance@example.com>` and `finance@example.com` are one. */
const addressOfDestination = (value: string): string => (/<([^<>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();

/** The most disagreeing messages whose decision is stored with the metrics. */
const MAX_DISAGREEMENT_DETAILS = 50;

/**
 * The ground-truth judgement of one decision. `comparable` is false when what was done is not known for sure. A forward is
 * judged on its action and its destination, except when `destinations` (the addresses the manual may forward to) is given
 * and where the message actually went is not among them: the owner chose another destination than history used, so the
 * destination cannot match by construction and only the action is judged. `destinationGraded` says whether it was.
 */
export function judge(decision: Decision, observed: ObservedOutcome, destinations?: ReadonlySet<string>): { comparable: boolean; agrees: boolean; destinationGraded: boolean } {
  if (observed.action === null || !AUTHORITATIVE_BASES.includes(observed.basis)) return { comparable: false, agrees: true, destinationGraded: false };
  const went = observed.action === "forward" && observed.destination !== null ? addressOfDestination(observed.destination) : null;
  const graded = went !== null && (destinations === undefined || destinations.has(went));
  const sameDestination = !graded || decision.recipient === went;
  return { comparable: true, agrees: decision.action === observed.action && sameDestination, destinationGraded: graded };
}

const approvedDestinations = (policy: PolicyVersion): ReadonlySet<string> => new Set(policy.recipients.map((recipient) => recipient.address.trim().toLowerCase()));

// ---------------------------------------------------------------------------------------------------------------
// Fresh simulation

export type FreshSimulationInput = ReplaySubject & {
  agentId: string;
  /** Only `classify` is used, and only when a category rule could change an outcome. */
  stages: Pick<PlatformStages, "classify">;
  /**
   * The job this work runs under: the classify stage records its attempts against it. For a run's pre-approval
   * simulation the stage input carries the research run id as `versionId`, since no version exists yet.
   */
  jobId: string;
  sharedAddress?: string;
  concurrency?: number;
  /** Aborts when the job's lease is gone (it was cancelled, or taken over): no further message is classified and nothing is written. */
  signal?: AbortSignal;
  /** Asked before the items are stored: false means the work is no longer wanted (the run was cancelled or superseded), so nothing is written. */
  stillWanted?: () => Promise<boolean>;
};

/**
 * Classifies the held-out messages where a category rule could change the outcome (a manual with no category rules
 * never calls the classifier), decides each one, and stores a `fresh` replay item per message with the classification and
 * the decision it led to. A classify failure is recorded and treated as no classification, which policy turns into
 * review; a cancelled or superseded one stops the simulation (ReplayInterruptedError) before anything is stored.
 * Replaces the subject's earlier fresh items. The held-out messages go to the classifier, never to a research stage.
 */
export async function freshSimulation(db: Queryable, input: FreshSimulationInput): Promise<FreshSimulationResult> {
  const subject = await resolveSubject(db, input.agentId, input);
  const ctx = context(input.sharedAddress);
  const items = await holdoutItems(db, input.agentId, { sourceId: subject.sourceId });
  const classifiable = hasCategoryRules(subject.policy);

  const predictions = await mapLimit(items, input.concurrency ?? DEFAULT_CLASSIFY_CONCURRENCY, async (ref): Promise<FreshPrediction> => {
    if (input.signal?.aborted) throw new ReplayInterruptedError("The work was cancelled.");
    const mail = toNormalizedMail(ref);
    if (!classifiable || !needsClassification(subject.policy, mail, ctx)) {
      return { decision: evaluate(subject.policy, mail, null, ctx), classification: null, classifier: "not_needed" };
    }
    const result = await input.stages.classify(classifyInput(input, subject, ref, mail));
    if (result.ok) return { decision: evaluate(subject.policy, mail, result.value, ctx), classification: result.value, classifier: "used" };
    if (result.reason === "cancelled" || result.reason === "superseded") throw new ReplayInterruptedError(`Classification was ${result.reason}.`);
    return { decision: evaluate(subject.policy, mail, null, ctx), classification: null, classifier: "failed", failure: `${result.reason}: ${result.detail}`.slice(0, 200) };
  });

  if (input.signal?.aborted || (input.stillWanted !== undefined && !(await input.stillWanted()))) throw new ReplayInterruptedError("The work is no longer wanted.");
  await replaceItems(db, input.agentId, subject, "fresh", items.map((ref, index) => ({ ref, predicted: predictions[index]! })));
  const used = predictions.filter((prediction) => prediction.classifier === "used").length;
  const failed = predictions.filter((prediction) => prediction.classifier === "failed").length;
  return { items: items.length, classified: used, failed, needed: used + failed };
}

function classifyInput(input: FreshSimulationInput, subject: Subject, ref: EvidenceRef, mail: ReturnType<typeof toNormalizedMail>): ClassifyInput {
  return {
    scope: { agentId: input.agentId, skillId: subject.skillId, jobId: input.jobId },
    eventId: ref.id,
    versionId: subject.id,
    mail,
    categories: [...subject.policy.categories],
    ...(screensSensitiveTopics(subject.policy) ? { sensitiveTopics: [...(subject.policy.sensitiveTopics ?? [])] } : {}),
  };
}

/** Runs `fn` over `items` with at most `limit` in flight, keeping the results in order. The first failure stops new work. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: unknown;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index]!);
      } catch (error) {
        failed = true;
        failure = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw failure;
  return results;
}

// ---------------------------------------------------------------------------------------------------------------
// Policy replay

export type PolicyReplayInput = ReplaySubject & { agentId: string; sharedAddress?: string; signal?: AbortSignal; stillWanted?: () => Promise<boolean> };

/**
 * Decides every held-out message again with the pure evaluator and the classifications a fresh simulation saved,
 * stores a `policy` replay item per message (replacing the earlier ones), and returns the metrics. The decisions are
 * evaluated twice and compared with the saved fresh predictions, so `repeatable` is evidence that the same inputs give
 * the same decisions. A message that needs a classification that was never saved is decided without one, which is review.
 */
export async function policyReplay(db: Queryable, input: PolicyReplayInput): Promise<PolicyReplayResult> {
  const subject = await resolveSubject(db, input.agentId, input);
  const ctx = context(input.sharedAddress);
  const items = await holdoutItems(db, input.agentId, { sourceId: subject.sourceId });
  const saved = await savedPredictions(db, input.agentId, subject);

  const unstable: string[] = [];
  let needed = 0;
  let used = 0;
  let missing = 0;
  const rows = items.map((ref) => {
    const mail = toNormalizedMail(ref);
    const prediction = saved.get(ref.id);
    const classification = prediction?.classification ?? null;
    const decision = evaluate(subject.policy, mail, classification, ctx);
    const again = evaluate(subject.policy, mail, classification, ctx);
    if (digestOf(decision) !== digestOf(again) || (prediction !== undefined && digestOf(prediction.decision) !== digestOf(decision))) unstable.push(ref.id);
    if (needsClassification(subject.policy, mail, ctx)) {
      needed++;
      if (classification === null) missing++;
      else used++;
    }
    return { ref, decision, predicted: { decision, classification } };
  });

  if (input.signal?.aborted || (input.stillWanted !== undefined && !(await input.stillWanted()))) throw new ReplayInterruptedError("The work is no longer wanted.");
  await replaceItems(db, input.agentId, subject, "policy", rows.map((row) => ({ ref: row.ref, predicted: row.predicted })));
  const metrics = summarizeReplay(rows.map((row) => ({ evidenceId: row.ref.id, decision: row.decision, observed: row.ref.observed })), { needed, used, missing }, approvedDestinations(subject.policy));
  return { metrics, repeatable: unstable.length === 0, unstable };
}

async function savedPredictions(db: Queryable, agentId: string, subject: Subject): Promise<Map<string, FreshPrediction>> {
  const { rows } = await db.query<{ evidence_id: string; predicted: FreshPrediction }>(
    `select evidence_id, predicted from replay_items
     where agent_id = $1 and kind = 'fresh' and ${subject.kind === "run" ? "research_run_id" : "version_id"} = $2`,
    [agentId, subject.id],
  );
  return new Map(rows.map((row) => [row.evidence_id, row.predicted]));
}

type ReplayRow = { ref: EvidenceRef; predicted: unknown };

/** Replaces a subject's items of one kind with `rows`, atomically. */
async function replaceItems(db: Queryable, agentId: string, subject: Subject, kind: "fresh" | "policy", rows: readonly ReplayRow[]): Promise<void> {
  const column = subject.kind === "run" ? "research_run_id" : "version_id";
  await inTransaction(db, async (tx) => {
    // Two replays of one subject must not interleave their delete and insert.
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`aqd.replay:${subject.id}:${kind}`]);
    await tx.query(`delete from replay_items where agent_id = $1 and kind = $2 and ${column} = $3`, [agentId, kind, subject.id]);
    for (const { ref, predicted } of rows) {
      const decision = (predicted as { decision: Decision }).decision;
      const { agrees } = judge(decision, ref.observed, approvedDestinations(subject.policy));
      await tx.query(
        `insert into replay_items (agent_id, skill_id, ${column}, evidence_id, kind, predicted, expected, agrees)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)`,
        [agentId, subject.skillId, subject.id, ref.id, kind, JSON.stringify(predicted), JSON.stringify(ref.observed), agrees],
      );
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Metrics

export type ReplayOutcome = { evidenceId: string; decision: Decision; observed: ObservedOutcome };

const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000);
const reasonCode = (reason: string): string => reason.split(":", 1)[0]!;

/** The metrics of a set of replayed decisions. Pure, so the arithmetic can be checked on its own. */
export function summarizeReplay(
  outcomes: readonly ReplayOutcome[],
  classification: ReplayMetrics["classification"] = { needed: 0, used: 0, missing: 0 },
  destinations?: ReadonlySet<string>,
): ReplayMetrics {
  const perRule: ReplayMetrics["perRule"] = {};
  const undecidedBy: Record<string, number> = {};
  const disagreements: string[] = [];
  const disagreementDecisions: NonNullable<ReplayMetrics["disagreementDecisions"]> = [];
  let destinationNotGraded = 0;
  let labelled = 0;
  let wouldForward = 0;
  let wouldReview = 0;
  let wouldSkip = 0;
  let agreed = 0;
  let forwardLabelled = 0;
  let forwardCorrect = 0;
  let forwardUnlabelled = 0;

  for (const { evidenceId, decision, observed } of outcomes) {
    for (const ruleId of decision.matchedRuleIds) (perRule[ruleId] ??= { matched: 0, decided: 0 }).matched++;
    if (decision.ruleId !== null) (perRule[decision.ruleId] ??= { matched: 0, decided: 0 }).decided++;
    else undecidedBy[reasonCode(decision.reason)] = (undecidedBy[reasonCode(decision.reason)] ?? 0) + 1;

    if (decision.action === "forward") wouldForward++;
    else if (decision.action === "review") wouldReview++;
    else wouldSkip++;

    const verdict = judge(decision, observed, destinations);
    if (verdict.comparable) {
      labelled++;
      if (verdict.agrees) agreed++;
      else {
        disagreements.push(evidenceId);
        if (disagreementDecisions.length < MAX_DISAGREEMENT_DETAILS) {
          disagreementDecisions.push({ evidenceId, action: decision.action, ruleId: decision.ruleId, recipient: decision.recipient, reason: decision.reason.slice(0, 120) });
        }
      }
      if (decision.action === "forward" && observed.action === "forward" && observed.destination !== null && !verdict.destinationGraded) destinationNotGraded++;
    }
    if (decision.action === "forward") {
      if (verdict.comparable) {
        forwardLabelled++;
        if (verdict.agrees) forwardCorrect++;
      } else {
        forwardUnlabelled++;
      }
    }
  }
  return {
    items: outcomes.length,
    labelled,
    wouldForward,
    wouldReview,
    wouldSkip,
    reviewRate: ratio(wouldReview, outcomes.length),
    perRule,
    undecidedBy,
    agreement: { compared: labelled, agreed, rate: ratio(agreed, labelled) },
    forwardPrecision: { predicted: forwardLabelled, correct: forwardCorrect, rate: ratio(forwardCorrect, forwardLabelled) },
    wouldForwardUnlabelled: forwardUnlabelled,
    disagreements,
    disagreementDecisions,
    destinationNotGraded,
    classification,
  };
}
