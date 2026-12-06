// The stage runner: keyed, recoverable Flue stage attempts (docs/platform/ARCHITECTURE.md, "Flue stage contract").
//
// Every stage call freezes an attempt row in PostgreSQL (input digest, agent revision, a deterministic idempotency key,
// and the Flue instance id derived from the attempt id) before anything is sent to Flue. The message goes out with
// that key, so a retry after a crash converges on the same Flue submission instead of paying for a second model call;
// the receipt (instance uid and submission id) is saved before the read begins, so any process can re-attach. A result
// is the last write of the stage's data part, validated with Valibot, then checked against the frozen input (ids must
// come from it), and committed with a compare-and-set on `status = 'dispatched'`, so a cancelled or superseded attempt
// never commits.
//
// Runs only in the platform worker: it boots the platform Flue runtime (lib/platform/flue.ts) on first use.
//
// Each call logs under the job's trace (docs/platform/ARCHITECTURE.md, "Logs and traces"): `stage.started` (stage, attempt id, the
// attempt's number for this input, whether it continues an open attempt, the model, the budget) and `stage.finished` (outcome,
// duration, the model actually called, turns, tokens and estimated cost, and for an invalid result which check refused it and the
// schema paths that failed, never the values). A call answered by an attempt that had already settled logs `stage.finished` with
// `cached: true` and no model call.
import { randomUUID } from "node:crypto";
import { AgentInstanceExistsError, AgentInstanceNotFoundError, AgentRunError, FlueError, init, type AgentReply, type DispatchReceipt } from "@flue/runtime";
import * as v from "valibot";
import { currentTraceId, log } from "../log";
import { PLATFORM_AGENT_NAMES, STAGE_PARTS, STAGE_SIGNAL_TYPE, type PlatformAgentName } from "../../agents/platform/common";
import { reviewerAttachmentFor } from "../../agents/platform/evidence-reviewer";
import { isAttachmentStillCurrent, type AttachmentChecker } from "./attachment-check";
import {
  Classification,
  EvidenceFindings,
  GoalBrief,
  ManualProposal,
  MemoryReviewResult,
  OwnerSummaryResult,
  type StageAttemptStatus,
  type StageName,
} from "./contracts";
import type { Queryable } from "./db";
import { digestOf, sha256Hex } from "./digest";
import { platformModels } from "./config";
import { forgetStageUsage, platformAgent, stageModel, stageUsage, startPlatformFlue, type StageUsage } from "./flue";
import {
  ClassifyInput,
  EvidenceBatchInput,
  InterpretInput,
  MemoryReviewInput,
  OwnerSummaryInput,
  SynthesisInput,
  type PlatformStages,
  type StageAttachments,
  type StageResult,
} from "./stage-io";
import { handlesIn } from "./owner/own-words";
import { isAttachmentCurrent } from "./subagents";

export { setAttachmentChecker } from "./attachment-check";

// ---------------------------------------------------------------------------------------------------------------
// Public surface

/** How long one call waits for a stage to settle. A timeout stops only the wait; the attempt keeps running. */
export type StageBudgets = Record<StageName, number>;

export const DEFAULT_STAGE_BUDGETS: Readonly<StageBudgets> = Object.freeze({
  classify: 25_000,
  research: 4 * 60_000,
  synthesis: 6 * 60_000,
  interpret: 2 * 60_000,
  memory_review: 90_000,
  owner_summary: 3 * 60_000,
});

/** The most characters a stage's model-facing input may render to (about 150k tokens). Callers send smaller batches. */
const MAX_BODY_CHARS = 600_000;

/** What a finished call reports to the optional `onStage` observer: timings and outcomes, never content. */
export type StageEvent = {
  stage: StageName;
  attemptId: string;
  /** `settled`, or the failure reason of the call. */
  outcome: "settled" | Extract<StageResult<never>, { ok: false }>["reason"];
  /** True when the call re-attached to an attempt that had already been dispatched. */
  reattached: boolean;
  durationMs: number;
  /** The model the attempt called (or is configured to call); absent when no model was involved. */
  model?: string;
  /** What the model used for the attempt in this process; absent when it made no call here. */
  usage?: StageUsage;
};

/** Which check refused a result, and where: schema paths only, never the rejected values. */
type Diagnosis = { check?: "schema" | "acceptance" | "finalize"; issuePaths?: string[] };

/** A path segment as a log line may carry it: a field name or an index. A record key the model chose could be any text, so it is `*`. */
const PATH_SEGMENT = /^[A-Za-z0-9_-]{1,40}$/;
const issuePaths = (issues: readonly v.BaseIssue<unknown>[]): string[] =>
  issues.slice(0, 10).map(
    (issue) =>
      issue.path
        // Valibot reports a record's entries as `object` paths, so a key is kept only when it has the shape of a field name.
        ?.map((item) => (PATH_SEGMENT.test(String(item.key)) && item.type !== "map" && item.type !== "unknown" ? String(item.key) : "*"))
        .join(".")
        .slice(0, 120) || "result",
  );

/** The model a stage is configured with (PLATFORM_MODEL and its per-stage overrides), for the line written before any call is made. */
function configuredModel(stage: StageName): string | undefined {
  try {
    const models = platformModels();
    const byStage: Record<StageName, string> = {
      interpret: models.default,
      research: models.default,
      synthesis: models.synth,
      classify: models.classify,
      memory_review: models.memory,
      owner_summary: models.summary,
    };
    return byStage[stage];
  } catch {
    return undefined;
  }
}

export type PlatformStagesOptions = {
  db: Queryable;
  budgets?: Partial<StageBudgets>;
  now?: () => Date;
  onStage?: (event: StageEvent) => void;
};

export interface PlatformStagesRunner extends PlatformStages {
  /**
   * Deliberately cancels an attempt: marks it `superseded` (so it can never commit) and aborts its Flue instance.
   * Returns false when the attempt is not one of this agent's open attempts.
   */
  cancelAttempt(attemptId: string, agentId: string): Promise<boolean>;
  /**
   * Deliberately cancels every open attempt of one job (a cancelled research run): each is marked `superseded` and its Flue
   * instance aborted, so the model stops working for a result nobody wants. Returns how many attempts it cancelled.
   */
  cancelJobAttempts(jobId: string, agentId: string): Promise<number>;
}

/** A caller handed the runner an input that breaks its bounds. A caller bug, never a model failure. */
export class StageInputError extends Error {
  override name = "StageInputError";
}

/** Worker wiring for the reviewer's attachment check: asks PostgreSQL whether the frozen attachment is still current. */
export function attachmentCheckerFor(db: Queryable): AttachmentChecker {
  return ({ agentId, attachmentId, revision, stage }) => isAttachmentCurrent(db, agentId, attachmentId, revision, stage);
}

/** The idempotency key of attempt number `seq` (1-based) for this job, stage and input. */
export function attemptKey(stage: StageName, jobId: string, inputDigest: string, seq: number): string {
  return sha256Hex(`${stage}|${jobId}|${inputDigest}|${seq}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Checks of a result against the frozen input. Each returns a short problem, or null when every id is legitimate.

const MAX_PROBLEM_LENGTH = 400;
const listOf = (ids: readonly string[]) => ids.slice(0, 5).join(", ") + (ids.length > 5 ? ", ..." : "");
const joined = (problems: readonly string[]) => (problems.length === 0 ? null : problems.join("; ").slice(0, MAX_PROBLEM_LENGTH));

/** Category ids may only come from the pinned version's categories. */
export function classificationProblem(input: ClassifyInput, result: Classification): string | null {
  const allowed = new Set(input.categories.map((category) => category.id));
  const unknown = result.categories.filter((id) => !allowed.has(id));
  return unknown.length === 0 ? null : `unknown category ids: ${listOf(unknown)}`;
}

/**
 * Every evidence and counterexample id of every finding must be an item of the batch, and a pattern or an exception must
 * cite at least one item: a regularity nothing shows is not a finding. A gap is what the batch cannot show, so it may cite none.
 */
export function findingsProblem(input: EvidenceBatchInput, result: EvidenceFindings): string | null {
  const batch = new Set(input.items.map((item) => item.id));
  const problems: string[] = [];
  for (const [kind, findings] of [["pattern", result.patterns], ["exception", result.exceptions], ["gap", result.gaps]] as const) {
    for (const finding of findings) {
      const unknown = [...finding.evidenceIds, ...finding.counterexampleIds].filter((id) => !batch.has(id));
      if (unknown.length > 0) problems.push(`${kind} "${finding.id}" cites evidence outside the batch: ${listOf(unknown)}`);
      if (kind !== "gap" && finding.evidenceIds.length === 0) problems.push(`${kind} "${finding.id}" cites no evidence`);
    }
  }
  return joined(problems);
}

/** Commit-time form of research findings: `support` is the platform's count of the items a finding cites, not the model's claim. */
export function settleFindings(result: EvidenceFindings): EvidenceFindings {
  const counted = (findings: EvidenceFindings["patterns"]) => findings.map((finding) => ({ ...finding, support: finding.evidenceIds.length }));
  return { ...result, patterns: counted(result.patterns), exceptions: counted(result.exceptions), gaps: counted(result.gaps) };
}

/**
 * The brief is the hard limit of every later stage, so it must keep the two safeguards the interpret prompt demands:
 * handing a message to the owner stays possible, and replying to anyone stays forbidden.
 */
export function briefProblem(brief: GoalBrief): string | null {
  const problems: string[] = [];
  if (!brief.permittedActions.includes("review")) problems.push('the brief must permit "review"');
  if (!brief.forbiddenActions.some((action) => action.trim().toLowerCase() === "reply")) problems.push('the brief must forbid "reply"');
  return joined(problems);
}

/** The address inside `Name <address>`, or the whole value, lowercased. */
const addressOf = (destination: string): string => {
  const bracketed = /<([^<>]+)>/.exec(destination);
  return (bracketed?.[1] ?? destination).trim().toLowerCase();
};

/**
 * The addresses the owner typed in this skill's goal or narration, in lower case: the only destinations a proposal may name as the
 * owner's (`source: "owner"`) besides the recipients they approved. Read in code from the frozen text, never from the model, so an
 * address the model invented, completed or took from memory or mail is not among them.
 */
export function goalAddresses(goal: SynthesisInput["goal"]): Set<string> {
  if (goal === undefined) return new Set();
  return new Set([goal.text, goal.narration ?? ""].flatMap((text) => handlesIn(text).emails));
}

/**
 * A proposal may cite only evidence of the index, use only the actions and recipients the owner allowed, ground every rule
 * that moves mail away from the owner (forward, skip) in at least one item, leave every unanswered question defaulting to
 * review, and ask 3 to 7 questions on the first pass. A review rule may cite nothing: it is the safe outcome, and the
 * safety rules (bank details, sensitive attachments) are wanted even when the history holds no example. Cross-references
 * inside the proposal (categories, recipient ids, rule ids) are the ManualProposal schema's job and are already enforced
 * when this runs.
 */
export function manualProblem(input: SynthesisInput, proposal: ManualProposal): string | null {
  const problems: string[] = [];
  const indexed = new Set(input.evidenceIndex.map((item) => item.id));
  for (const rule of proposal.rules) {
    const unknown = [...rule.evidenceIds, ...rule.counterexampleIds].filter((id) => !indexed.has(id));
    if (unknown.length > 0) problems.push(`rule "${rule.id}" cites evidence outside the index: ${listOf(unknown)}`);
  }
  for (const category of proposal.categories) {
    const unknown = category.examples.filter((id) => !indexed.has(id));
    if (unknown.length > 0) problems.push(`category "${category.id}" cites examples outside the index: ${listOf(unknown)}`);
  }

  const permitted = new Set<string>(input.brief.permittedActions);
  for (const rule of proposal.rules) {
    if (!permitted.has(rule.action)) problems.push(`rule "${rule.id}" uses the action "${rule.action}", which the brief does not permit`);
    if (rule.action !== "review" && rule.evidenceIds.length === 0) problems.push(`rule "${rule.id}" uses the action "${rule.action}" without citing any evidence`);
  }
  for (const question of proposal.questions) {
    if (question.defaultOutcome !== "review") problems.push(`question "${question.id}" defaults to "${question.defaultOutcome}"; an unanswered question defaults to review`);
  }
  const widened = proposal.brief.permittedActions.filter((action) => !permitted.has(action));
  if (widened.length > 0) problems.push(`the brief was widened with ${listOf(widened)}`);
  const lifted = input.brief.forbiddenActions.filter((action) => !proposal.brief.forbiddenActions.includes(action));
  if (lifted.length > 0) problems.push(`forbidden actions were dropped: ${listOf(lifted)}`);

  // A destination is one the owner approved, one the history shows mail going to (`historical`), or one the owner typed in this
  // skill's goal (`owner`). Each is checked against what the attempt froze: the model can propose, never invent or complete one.
  const approved = new Map(input.recipients.map((recipient) => [recipient.id, recipient] as const));
  const observed = new Set(input.evidenceIndex.flatMap((item) => (item.observed.destination === null ? [] : [addressOf(item.observed.destination)])));
  const named = goalAddresses(input.goal);
  for (const recipient of proposal.recipients) {
    const given = approved.get(recipient.id);
    if (given !== undefined) {
      if (given.address !== recipient.address || given.source !== recipient.source) {
        problems.push(`recipient "${recipient.id}" differs from the approved recipient`);
      }
    } else if (recipient.source === "owner") {
      if (!named.has(recipient.address)) problems.push(`recipient "${recipient.id}" is neither an approved recipient nor an address the owner wrote in the goal`);
    } else if (!observed.has(recipient.address)) {
      problems.push(`recipient "${recipient.id}" is neither an approved recipient nor a destination observed in the evidence`);
    }
  }

  const firstPass = input.previousQuestions.length === 0 && Object.keys(input.answers).length === 0;
  if (firstPass && proposal.questions.length < 3) problems.push("the first pass needs 3 to 7 questions");
  problems.push(...rememberedProblems(input, proposal));
  return joined(problems);
}

/**
 * A question may say which answer the owner gave before (`remembered`), and the page preselects it. What it points at must be
 * what the stage was shown: a memory entry or an earlier skill that is in the owner context the attempt froze (`memoryIds`,
 * `recallSkillIds`), and a choice that is one of the question's own. With no owner context both lists are empty, so nothing can
 * be remembered. The check is in code because a preselected answer is a statement about what the owner said.
 */
export function rememberedProblems(input: Pick<SynthesisInput, "memoryIds" | "recallSkillIds">, proposal: Pick<ManualProposal, "questions">): string[] {
  const memories = new Set(input.memoryIds ?? []);
  const skills = new Set(input.recallSkillIds ?? []);
  const problems: string[] = [];
  for (const question of proposal.questions) {
    const remembered = question.remembered;
    if (remembered === undefined) continue;
    if (remembered.memoryId !== undefined && !memories.has(remembered.memoryId)) problems.push(`question "${question.id}" remembers a memory entry that is not in the owner context`);
    if (remembered.skillId !== undefined && !skills.has(remembered.skillId)) problems.push(`question "${question.id}" remembers an earlier skill that is not in the owner context`);
    if (remembered.choiceId !== undefined && !question.choices.some((choice) => choice.id === remembered.choiceId)) {
      problems.push(`question "${question.id}" remembers a choice that is not one of its choices`);
    }
  }
  return problems;
}

/**
 * Commit-time form of a validated proposal. The numbers the platform can count replace the model's: coverage comes from
 * the input, and a rule's `support` is the number of items it cites. Reviewer notes survive only when the reviewer the
 * attempt froze is still enabled now.
 */
export async function finalizeManual(input: SynthesisInput, proposal: ManualProposal): Promise<ManualProposal> {
  const settled: ManualProposal = {
    ...proposal,
    coverage: { ...input.coverage },
    rules: proposal.rules.map((rule) => ({ ...rule, support: rule.evidenceIds.length })),
  };
  if (settled.reviewerNotes === undefined) return settled;
  const attachment = reviewerAttachmentFor("synthesis", input.attachments);
  const current =
    attachment !== undefined &&
    (await isAttachmentStillCurrent({ agentId: input.scope.agentId, attachmentId: attachment.id, revision: attachment.revision, stage: "synthesis" }));
  if (current) return settled;
  const { reviewerNotes: _dropped, ...withoutNotes } = settled;
  return withoutNotes;
}

// ---------------------------------------------------------------------------------------------------------------
// The four stages, as data. `run` below is the only code that talks to PostgreSQL and Flue.

/** What every attempt hangs off: the agent and the job. A skill id is not needed (an owner-level stage has none). */
type AttemptScope = { agentId: string; jobId: string };

type StageSpec<I, O> = {
  stage: StageName;
  agentName: PlatformAgentName;
  inputSchema: v.GenericSchema<unknown, I>;
  outputSchema: v.GenericSchema<unknown, O>;
  scope(input: I): AttemptScope;
  attachments(input: I): StageAttachments | undefined;
  /** The frozen opaque ids (and, for the reviewer, the packet) the agent reads with `useInitialData`. */
  initialData(input: I, attemptId: string): Record<string, unknown>;
  /** The bounded, model-facing rendering of the input. Never contains the opaque scope ids. */
  body(input: I): Record<string, unknown>;
  /** Ids against the frozen input. A problem makes the result invalid. */
  problem(input: I, output: O): string | null;
  /** Commit-time adjustments of a validated result (attachment-dependent parts). */
  finalize?(input: I, output: O): Promise<O>;
};

const classifySpec: StageSpec<ClassifyInput, Classification> = {
  stage: "classify",
  agentName: PLATFORM_AGENT_NAMES.classify,
  inputSchema: ClassifyInput,
  outputSchema: Classification,
  scope: (input) => input.scope,
  attachments: () => undefined,
  initialData: (input, attemptId) => ({
    attemptId,
    scope: input.scope,
    eventId: input.eventId,
    versionId: input.versionId,
    categoryIds: input.categories.map((category) => category.id),
  }),
  body: (input) => ({
    task: "classify_message",
    mail: {
      from: input.mail.from,
      to: input.mail.to,
      cc: input.mail.cc,
      replyTo: input.mail.replyTo,
      subject: input.mail.subject,
      date: input.mail.date,
      text: input.mail.text,
      attachments: input.mail.attachments,
      headers: input.mail.headers,
      truncated: input.mail.truncated,
      malformed: input.mail.malformed,
    },
    categories: input.categories.map(({ id, description }) => ({ id, description })),
    ...(input.sensitiveTopics === undefined ? {} : { sensitiveTopics: input.sensitiveTopics }),
  }),
  problem: classificationProblem,
};

const researchSpec: StageSpec<EvidenceBatchInput, EvidenceFindings> = {
  stage: "research",
  agentName: PLATFORM_AGENT_NAMES.research,
  inputSchema: EvidenceBatchInput,
  outputSchema: EvidenceFindings,
  scope: (input) => input.scope,
  attachments: (input) => input.attachments,
  initialData: (input, attemptId) => ({
    attemptId,
    scope: input.scope,
    runId: input.runId,
    batchId: input.batchId,
    evidence: input.items,
    attachments: input.attachments,
  }),
  body: (input) => ({ task: "research_batch", batchId: input.batchId, brief: input.brief, items: input.items }),
  problem: findingsProblem,
  finalize: async (_input, result) => settleFindings(result),
};

/** The owner's answers read next to their questions: a choice id becomes its label, and text is passed as written. */
export function answeredQuestions(input: Pick<SynthesisInput, "previousQuestions" | "answers">): { id: string; prompt: string; tradeoff?: string; answer: string; choice?: string }[] {
  const asked = new Map(input.previousQuestions.map((question) => [question.id, question] as const));
  return Object.entries(input.answers).map(([id, answer]) => {
    const question = asked.get(id);
    const choice = question?.choices?.find((candidate) => candidate.id === answer);
    return {
      id,
      prompt: question?.prompt ?? id,
      ...(question?.tradeoff === undefined ? {} : { tradeoff: question.tradeoff }),
      answer,
      ...(choice === undefined ? {} : { choice: choice.label }),
    };
  });
}

const synthesisSpec: StageSpec<SynthesisInput, ManualProposal> = {
  stage: "synthesis",
  agentName: PLATFORM_AGENT_NAMES.synthesis,
  inputSchema: SynthesisInput,
  outputSchema: ManualProposal,
  scope: (input) => input.scope,
  attachments: (input) => input.attachments,
  initialData: (input, attemptId) => ({
    attemptId,
    scope: input.scope,
    runId: input.runId,
    revision: input.revision,
    evidence: input.evidenceIndex,
    recipients: input.recipients,
    attachments: input.attachments,
  }),
  body: (input) => ({
    task: "synthesize_manual",
    revision: input.revision,
    // What the agent remembers about the owner, or absent: context for the questions, labelled as data in the prompt.
    owner: input.owner,
    brief: input.brief,
    findings: input.findings,
    evidenceIndex: input.evidenceIndex,
    coverage: input.coverage,
    previousQuestions: input.previousQuestions,
    answers: input.answers,
    // Each answer next to the question it answers and, when it is a choice id, the label of that choice.
    answered: answeredQuestions(input),
    previousRules: input.previousRules,
    recipients: input.recipients,
    // The owner's own description of the task, and the addresses in it the code found: the only owner-named destinations allowed.
    ...(input.goal === undefined ? {} : { goal: input.goal, goalAddresses: [...goalAddresses(input.goal)] }),
  }),
  problem: manualProblem,
  finalize: finalizeManual,
};

const interpretSpec: StageSpec<InterpretInput, GoalBrief> = {
  stage: "interpret",
  agentName: PLATFORM_AGENT_NAMES.interpret,
  inputSchema: InterpretInput,
  outputSchema: GoalBrief,
  scope: (input) => input.scope,
  attachments: () => undefined,
  initialData: (input, attemptId) => ({ attemptId, scope: input.scope, runId: input.runId }),
  body: (input) => ({ task: "interpret_goal", title: input.title, goal: input.goal, narration: input.narration, answers: input.answers, owner: input.owner }),
  problem: (_input, brief) => briefProblem(brief),
};

/**
 * The two owner-level stages work on what the owner said, never on mail, and mount no subagent (`attachments` is always
 * undefined, so an attempt freezes agent revision 0). A result is checked by schema only: a memory operation's `old_text` is
 * free text that code matches against the stored entries, and a profile key is already a closed set in the schema. What the
 * result may do is decided later, in code, by the gates of the memory and summary writers.
 */
const memoryReviewSpec: StageSpec<MemoryReviewInput, MemoryReviewResult> = {
  stage: "memory_review",
  agentName: PLATFORM_AGENT_NAMES.memory_review,
  inputSchema: MemoryReviewInput,
  outputSchema: MemoryReviewResult,
  scope: (input) => input.scope,
  attachments: () => undefined,
  initialData: (input, attemptId) => ({ attemptId, scope: input.scope, turnId: input.turn.id }),
  body: (input) => ({ task: "review_memory", turn: input.turn, memory: input.memory, profile: input.profile }),
  problem: () => null,
};

const ownerSummarySpec: StageSpec<OwnerSummaryInput, OwnerSummaryResult> = {
  stage: "owner_summary",
  agentName: PLATFORM_AGENT_NAMES.owner_summary,
  inputSchema: OwnerSummaryInput,
  outputSchema: OwnerSummaryResult,
  scope: (input) => input.scope,
  attachments: () => undefined,
  initialData: (input, attemptId) => ({ attemptId, scope: input.scope }),
  body: (input) => ({ task: "summarize_owner_conversation", previous: input.previous, turns: input.turns }),
  problem: () => null,
};

// ---------------------------------------------------------------------------------------------------------------
// Attempt rows

type AttemptRow = {
  id: string;
  job_id: string;
  agent_id: string;
  attachment_revision: number;
  stage: StageName;
  flue_agent: string;
  instance_id: string;
  idempotency_key: string;
  input_digest: string;
  receipt: unknown;
  status: StageAttemptStatus;
  result: unknown;
  error: string | null;
};

const ATTEMPT_COLUMNS =
  "id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, receipt, status, result, error";

const Receipt = v.object({ uid: v.string(), submissionId: v.pipe(v.string(), v.minLength(1)) });
type Receipt = v.InferOutput<typeof Receipt>;

const receiptOf = (row: Pick<AttemptRow, "receipt">): Receipt | null => {
  const parsed = v.safeParse(Receipt, row.receipt);
  return parsed.success ? parsed.output : null;
};

const isUniqueViolation = (error: unknown): boolean => (error as { code?: string } | null)?.code === "23505";

type Failure = Extract<StageResult<never>, { ok: false }>;
type FailureReason = Failure["reason"];
const FAILURE_REASONS: readonly FailureReason[] = ["timeout", "invalid_result", "missing_result", "model_error", "superseded", "cancelled"];

/** A failed attempt stores `reason: detail`, so a call that loses a race to a twin can report the twin's outcome. */
const failureText = (reason: FailureReason, detail: string) => `${reason}: ${detail}`.slice(0, 500);
function failureFrom(error: string | null): { reason: FailureReason; detail: string } {
  const match = /^([a-z_]+): ([\s\S]*)$/.exec(error ?? "");
  const reason = FAILURE_REASONS.find((candidate) => candidate === match?.[1]);
  return reason && match ? { reason, detail: match[2]! } : { reason: "model_error", detail: error ?? "The attempt failed." };
}

/** Flue error types are lowercase snake_case codes; anything else is not safe to copy into a row. */
const SAFE_CODE = /^[a-z][a-z0-9_.-]{0,63}$/;
const SAFE_SUBMISSION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const codeOf = (value: unknown): string | undefined => (typeof value === "string" && SAFE_CODE.test(value) ? value : undefined);

/**
 * A fixed-form reason for a failed model run, built only from structured fields: Flue's error type and the submission id.
 * The text of the error is never stored or returned. For `operation_failed` it is the provider's own message, which can
 * quote the prompt (so the mail) or echo a key, and no redaction list can promise to catch every shape of secret. The
 * full text stays in the Flue runtime, in the settlement record of the submission named here.
 */
function reasonOf(error: unknown): string {
  const err = error as { type?: unknown; cause?: { type?: unknown } | string | null; submissionId?: unknown } | null;
  const type = codeOf(typeof err?.cause === "object" ? err.cause?.type : undefined) ?? codeOf(err?.type);
  const submission = typeof err?.submissionId === "string" && SAFE_SUBMISSION_ID.test(err.submissionId) ? err.submissionId : undefined;
  return `the model call failed${type ? ` (${type})` : ""}; the provider's message is not kept here, see the Flue runtime${submission ? ` under ${submission}` : ""}`;
}

/** What Flue refused, by type and status only: its message can quote the request, which carries the evidence. */
function refusalReason(error: FlueError): string {
  const status = (error as { status?: unknown }).status;
  return `Flue refused the stage request (${codeOf(error.type) ?? "unknown"}${typeof status === "number" ? `, status ${status}` : ""}).`;
}

/**
 * What a schema rejected, without the rejected values: they are the model's words (or the input's) and can quote the
 * mail. Valibot's messages end in the value (`... but received "<value>"`, `Invalid UUID: Received "<value>"`), so
 * everything from "received" on is cut, and the path says where.
 */
export function schemaProblem(issues: readonly v.BaseIssue<unknown>[]): string {
  return issues
    .slice(0, 5)
    .map((issue) => `${issue.path?.map((item) => String(item.key)).join(".") || "result"}: ${issue.message.replace(/:? (?:but )?[Rr]eceived\b[\s\S]*$/, "")}`)
    .join("; ")
    .slice(0, 300);
}

/** A 4xx FlueError is a request Flue refused (a conflicting key, invalid initial data): retrying the same request cannot succeed. */
const isRefusal = (error: unknown): error is FlueError => {
  const status = (error as { status?: unknown } | null)?.status;
  return error instanceof FlueError && typeof status === "number" && status >= 400 && status < 500;
};

// ---------------------------------------------------------------------------------------------------------------

type Settled<O> = { kind: "settled"; row: AttemptRow; value: O };
/** An attempt to run: `seq` is its number among this job's attempts for the same input (2 and up are retries), `fresh` that this call froze it. */
type Open = { kind: "open"; row: AttemptRow; seq: number; fresh: boolean };

export function createPlatformStages(options: PlatformStagesOptions): PlatformStagesRunner {
  const { db } = options;
  const budgets: StageBudgets = { ...DEFAULT_STAGE_BUDGETS, ...options.budgets };
  const now = options.now ?? (() => new Date());

  const query = <T extends Record<string, unknown>>(sql: string, params: unknown[]) => db.query<T>(sql, params);

  async function listAttempts(scope: AttemptScope, stage: StageName, inputDigest: string): Promise<AttemptRow[]> {
    const { rows } = await query<AttemptRow>(
      `select ${ATTEMPT_COLUMNS} from stage_attempts
       where job_id = $1 and agent_id = $2 and stage = $3 and input_digest = $4
       order by created_at desc, id`,
      [scope.jobId, scope.agentId, stage, inputDigest],
    );
    return rows;
  }

  async function readAttempt(agentId: string, attemptId: string): Promise<AttemptRow | null> {
    const { rows } = await query<AttemptRow>(`select ${ATTEMPT_COLUMNS} from stage_attempts where id = $1 and agent_id = $2`, [attemptId, agentId]);
    return rows[0] ?? null;
  }

  /** The settled result of an earlier attempt, a still-open attempt to continue, or a freshly frozen one. */
  async function acquire<I, O>(spec: StageSpec<I, O>, scope: AttemptScope, input: I, inputDigest: string): Promise<Settled<O> | Open> {
    for (let tries = 0; tries < 3; tries += 1) {
      const rows = await listAttempts(scope, spec.stage, inputDigest);
      for (const row of rows) {
        if (row.status !== "settled") continue;
        const stored = v.safeParse(spec.outputSchema, row.result);
        if (stored.success) return { kind: "settled", row, value: stored.output };
      }
      const openIndex = rows.findIndex((row) => row.status === "frozen" || row.status === "dispatched");
      if (openIndex !== -1) return { kind: "open", row: rows[openIndex]!, seq: rows.length - openIndex, fresh: false };

      const attemptId = randomUUID();
      try {
        const { rows: inserted } = await query<AttemptRow>(
          `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, trace_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           returning ${ATTEMPT_COLUMNS}`,
          [
            attemptId,
            scope.jobId,
            scope.agentId,
            spec.attachments(input)?.agentRevision ?? 0,
            spec.stage,
            spec.agentName,
            `${spec.stage}-${attemptId}`,
            attemptKey(spec.stage, scope.jobId, inputDigest, rows.length + 1),
            inputDigest,
            currentTraceId(),
          ],
        );
        return { kind: "open", row: inserted[0]!, seq: rows.length + 1, fresh: true };
      } catch (error) {
        // A concurrent call froze the same attempt number first: look again and continue its attempt.
        if (!isUniqueViolation(error)) throw error;
      }
    }
    throw new Error(`Could not freeze a ${spec.stage} stage attempt: the attempt rows keep changing.`);
  }

  /** The compare-and-set found nothing to update: report what actually happened to the attempt. */
  async function lost<O>(row: AttemptRow, parse: (result: unknown) => O | undefined): Promise<StageResult<O>> {
    const current = await readAttempt(row.agent_id, row.id);
    if (current?.status === "settled") {
      // A concurrent call for the same attempt committed first: its result is this call's result.
      const value = parse(current.result);
      if (value !== undefined) return { ok: true, value, attemptId: row.id };
    }
    if (current?.status === "failed") return { ok: false, ...failureFrom(current.error), attemptId: row.id };
    return { ok: false, reason: "superseded", detail: "This attempt was superseded before it could commit.", attemptId: row.id };
  }

  /** Marks the attempt failed unless something else already ended it; returns what the caller should report. */
  async function fail<O>(row: AttemptRow, parse: (result: unknown) => O | undefined, reason: FailureReason, detail: string): Promise<StageResult<O>> {
    const { rowCount } = await query(
      `update stage_attempts set status = 'failed', error = $3, updated_at = $4
       where id = $1 and agent_id = $2 and status in ('frozen', 'dispatched')`,
      [row.id, row.agent_id, failureText(reason, detail), now()],
    );
    return rowCount === 1 ? { ok: false, reason, detail, attemptId: row.id } : lost(row, parse);
  }

  async function abortInstance(agentName: string, instanceId: string): Promise<void> {
    if (!Object.values(PLATFORM_AGENT_NAMES).includes(agentName as PlatformAgentName)) return;
    try {
      await startPlatformFlue();
      await init(platformAgent(agentName as PlatformAgentName), { id: instanceId }).abort();
    } catch {
      // Nothing was running, or the instance was never contacted: there is nothing to stop.
    }
  }

  async function run<I, O>(spec: StageSpec<I, O>, raw: unknown): Promise<StageResult<O>> {
    const started = now().getTime();
    const parsed = v.safeParse(spec.inputSchema, raw);
    if (!parsed.success) throw new StageInputError(`Invalid ${spec.stage} stage input: ${schemaProblem(parsed.issues)}`);
    const input = parsed.output;
    const scope = spec.scope(input);
    const inputDigest = digestOf(input);
    const messageBody = JSON.stringify(spec.body(input));
    if (messageBody.length > MAX_BODY_CHARS) {
      throw new StageInputError(`The ${spec.stage} stage input renders to ${messageBody.length} characters; the limit is ${MAX_BODY_CHARS}. Send smaller batches.`);
    }

    await startPlatformFlue();
    const acquired = await acquire(spec, scope, input, inputDigest);
    if (acquired.kind === "settled") {
      return report(spec, acquired.row.id, { ok: true, value: acquired.value, attemptId: acquired.row.id }, true, started, { cached: true });
    }
    const row = acquired.row;
    const reattached = receiptOf(row) !== null;
    const configured = configuredModel(spec.stage);
    log.info("stage.started", {
      stage: spec.stage,
      attemptId: row.id,
      stageAttempt: acquired.seq,
      resumed: !acquired.fresh,
      reattached,
      ...(configured === undefined ? {} : { model: configured }),
      budgetMs: budgets[spec.stage],
    });
    const diagnosis: Diagnosis = {};
    const outcome = await execute(spec, input, row, messageBody, diagnosis);
    const usage = await recordUsage(row, outcome);
    return report(spec, row.id, outcome, reattached, started, { model: usage.model ?? configured, usage: usage.usage, diagnosis });
  }

  /**
   * Writes what the model used for the attempt (counts, tokens, estimated cost, model time) next to it, never any content, and
   * returns it with the model the instance called, for the stage's log line. An attempt that is only waiting (a timeout) keeps its
   * running total; a finished one is written and forgotten. Best effort: measuring must never change what a stage returns.
   */
  async function recordUsage<O>(row: AttemptRow, outcome: StageResult<O>): Promise<{ usage?: StageUsage; model?: string }> {
    const usage = stageUsage(row.instance_id);
    const model = stageModel(row.instance_id);
    try {
      if (usage !== undefined) await query("update stage_attempts set usage = $3::jsonb where id = $1 and agent_id = $2", [row.id, row.agent_id, JSON.stringify(usage)]);
      if (outcome.ok || outcome.reason !== "timeout") forgetStageUsage(row.instance_id);
    } catch {
      // The database was unreachable for a moment, or the column is not there yet: the attempt itself is already settled.
    }
    return { ...(usage === undefined ? {} : { usage }), ...(model === undefined ? {} : { model }) };
  }

  type ReportExtra = { cached?: boolean; model?: string; usage?: StageUsage; diagnosis?: Diagnosis };

  /** Tells the observer, and logs `stage.finished`: a warning for a timeout or a failure, an error for a result the checks refused. */
  function report<I, O>(spec: StageSpec<I, O>, attemptId: string, result: StageResult<O>, reattached: boolean, started: number, extra: ReportExtra = {}): StageResult<O> {
    const outcome = result.ok ? ("settled" as const) : result.reason;
    const durationMs = now().getTime() - started;
    try {
      const { usage, model, diagnosis } = extra;
      const fields = {
        stage: spec.stage,
        attemptId,
        outcome,
        reattached,
        durationMs,
        ...(extra.cached ? { cached: true } : {}),
        ...(model === undefined ? {} : { model }),
        ...(usage === undefined
          ? {}
          : {
              turns: usage.turns,
              failedTurns: usage.failedTurns,
              inputTokens: usage.input,
              outputTokens: usage.output,
              cacheReadTokens: usage.cacheRead,
              cacheWriteTokens: usage.cacheWrite,
              totalTokens: usage.totalTokens,
              costUsd: usage.cost,
              modelMs: usage.modelMs,
            }),
        ...(diagnosis?.check === undefined ? {} : { check: diagnosis.check }),
        ...(diagnosis?.issuePaths === undefined ? {} : { issuePaths: diagnosis.issuePaths }),
      };
      if (outcome === "settled") log.info("stage.finished", fields);
      else if (outcome === "invalid_result" || outcome === "missing_result") log.error("stage.finished", fields);
      else log.warn("stage.finished", fields);
    } catch {
      // Logging never changes a stage's outcome.
    }
    try {
      options.onStage?.({
        stage: spec.stage,
        attemptId,
        outcome,
        reattached,
        durationMs,
        ...(extra.model === undefined ? {} : { model: extra.model }),
        ...(extra.usage === undefined ? {} : { usage: extra.usage }),
      });
    } catch {
      // An observer must never change a stage's outcome.
    }
    return result;
  }

  async function execute<I, O>(spec: StageSpec<I, O>, input: I, row: AttemptRow, messageBody: string, diagnosis: Diagnosis): Promise<StageResult<O>> {
    const agent = platformAgent(spec.agentName);
    const parseSettled = (result: unknown): O | undefined => {
      const stored = v.safeParse(spec.outputSchema, result);
      return stored.success ? stored.output : undefined;
    };

    let receipt = receiptOf(row);
    if (!receipt) {
      const request = {
        message: {
          kind: "signal" as const,
          type: STAGE_SIGNAL_TYPE,
          body: messageBody,
          attributes: { jobId: row.job_id, attemptId: row.id },
        },
        initialData: spec.initialData(input, row.id),
        idempotencyKey: row.idempotency_key,
      };
      let dispatched: DispatchReceipt;
      try {
        try {
          dispatched = await init(agent, { id: row.instance_id, uid: null }).dispatch(request);
        } catch (error) {
          if (!(error instanceof AgentInstanceExistsError)) throw error;
          // An earlier call (or a crash after dispatch, before the receipt was saved) already created the instance.
          // The identical request under the same key converges on its submission instead of running a second turn.
          dispatched = await init(agent, { id: row.instance_id }).dispatch(request);
        }
      } catch (error) {
        if (isRefusal(error)) return fail(row, parseSettled, "model_error", refusalReason(error));
        throw error;
      }
      const { rows } = await query<{ receipt: unknown }>(
        `update stage_attempts set status = 'dispatched', receipt = coalesce(receipt, $3::jsonb), updated_at = $4
         where id = $1 and agent_id = $2 and status in ('frozen', 'dispatched')
         returning receipt`,
        [row.id, row.agent_id, JSON.stringify({ uid: dispatched.uid, submissionId: dispatched.submissionId }), now()],
      );
      const saved = rows[0] ? receiptOf(rows[0]) : null;
      if (!saved) {
        // Cancelled while we dispatched: make sure the late submission does not keep running.
        await abortInstance(row.flue_agent, row.instance_id);
        return lost(row, parseSettled);
      }
      receipt = saved;
    }

    const budget = budgets[spec.stage];
    const signal = AbortSignal.timeout(budget);
    let reply: AgentReply;
    try {
      reply = await init(agent, { id: row.instance_id }).read(receipt.submissionId, { signal });
    } catch (error) {
      // Our wait ended; the attempt did not. A later call with the same input re-attaches to the same submission.
      if (signal.aborted) {
        return { ok: false, reason: "timeout", detail: `The ${spec.stage} stage did not settle within ${Math.round(budget / 1000)}s; the attempt keeps running.`, attemptId: row.id };
      }
      if (error instanceof AgentRunError) {
        if (error.outcome === "aborted") {
          const current = await readAttempt(row.agent_id, row.id);
          if (current?.status === "superseded") return lost(row, parseSettled);
          return fail(row, parseSettled, "cancelled", "The Flue submission was aborted.");
        }
        return fail(row, parseSettled, "model_error", reasonOf(error));
      }
      if (error instanceof AgentInstanceNotFoundError) {
        return fail(row, parseSettled, "model_error", "The Flue instance of this attempt no longer exists, so its submission cannot settle.");
      }
      throw error;
    }

    // Exactly the last write of the stage's data part counts; an earlier write the model overwrote does not.
    const raw = reply.data[STAGE_PARTS[spec.stage]]?.at(-1);
    if (raw === undefined) return fail(row, parseSettled, "missing_result", `The model finished without calling the ${spec.stage} result tool.`);
    const checked = v.safeParse(spec.outputSchema, raw);
    if (!checked.success) {
      Object.assign(diagnosis, { check: "schema", issuePaths: issuePaths(checked.issues) } satisfies Diagnosis);
      return fail(row, parseSettled, "invalid_result", `The result does not match its schema: ${schemaProblem(checked.issues)}`);
    }
    const problem = spec.problem(input, checked.output);
    if (problem !== null) {
      // The problem names ids the model cited, which can be anything it wrote: the log line says only which kind of check refused it.
      diagnosis.check = "acceptance";
      return fail(row, parseSettled, "invalid_result", problem);
    }

    // The committed value must parse again: a settled result is replayed through the same schema (see `acquire`).
    const finalized = v.safeParse(spec.outputSchema, spec.finalize ? await spec.finalize(input, checked.output) : checked.output);
    if (!finalized.success) {
      Object.assign(diagnosis, { check: "finalize", issuePaths: issuePaths(finalized.issues) } satisfies Diagnosis);
      return fail(row, parseSettled, "invalid_result", `The settled result does not match its schema: ${schemaProblem(finalized.issues)}`);
    }
    const value = finalized.output;
    const { rowCount } = await query(
      `update stage_attempts set status = 'settled', result = $3::jsonb, error = null, updated_at = $4
       where id = $1 and agent_id = $2 and status = 'dispatched'`,
      [row.id, row.agent_id, JSON.stringify(value), now()],
    );
    return rowCount === 1 ? { ok: true, value, attemptId: row.id } : lost(row, parseSettled);
  }

  return {
    interpret: (input) => run(interpretSpec, input),
    researchBatch: (input) => run(researchSpec, input),
    synthesize: (input) => run(synthesisSpec, input),
    classify: (input) => run(classifySpec, input),
    memoryReview: (input) => run(memoryReviewSpec, input),
    ownerSummary: (input) => run(ownerSummarySpec, input),
    async cancelAttempt(attemptId, agentId) {
      const { rows } = await query<{ flue_agent: string; instance_id: string }>(
        `update stage_attempts set status = 'superseded', error = 'cancelled: the attempt was cancelled', updated_at = $3
         where id = $1 and agent_id = $2 and status in ('frozen', 'dispatched')
         returning flue_agent, instance_id`,
        [attemptId, agentId, now()],
      );
      if (!rows[0]) return false;
      await abortInstance(rows[0].flue_agent, rows[0].instance_id);
      return true;
    },
    async cancelJobAttempts(jobId, agentId) {
      const { rows } = await query<{ flue_agent: string; instance_id: string }>(
        `update stage_attempts set status = 'superseded', error = 'cancelled: the job was cancelled', updated_at = $3
         where job_id = $1 and agent_id = $2 and status in ('frozen', 'dispatched')
         returning flue_agent, instance_id`,
        [jobId, agentId, now()],
      );
      await Promise.all(rows.map((row) => abortInstance(row.flue_agent, row.instance_id)));
      return rows.length;
    },
  };
}
