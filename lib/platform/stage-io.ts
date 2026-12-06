// Inputs and outputs of the platform Flue stages (docs/platform/ARCHITECTURE.md, "Flue stage contract").
//
// These are the seams between the stage runner (lib/platform/stages.ts), the research orchestration
// (lib/platform/research.ts), and the mail decision path (lib/platform/decide.ts). Callers build a stage input
// from trusted database rows; the stage freezes it, sends a bounded rendering to the model, validates the
// structured result against the same input (ids must come from the input), and returns it. A `null` result
// means the stage failed, timed out, or was superseded, and callers fall back to review or a retry.
import * as v from "valibot";
import {
  Category,
  Classification,
  Coverage,
  DecisionAction,
  EvidenceFindings,
  EvidenceId,
  GoalBrief,
  IsoTimestamp,
  ManualProposal,
  MemoryReviewResult,
  NormalizedMail,
  ObservedOutcome,
  OwnerChannel,
  OwnerSummaryResult,
  OwnerTurnKind,
  ProfileKey,
  Recipient,
  Uuid,
} from "./contracts";

const text = (max: number) => v.pipe(v.string(), v.maxLength(max));

/** The subagent attachments frozen into a stage attempt (the shape `attachmentSnapshot` returns). */
export const StageAttachments = v.object({
  agentRevision: v.pipe(v.number(), v.integer(), v.minValue(0)),
  attachments: v.pipe(
    v.array(
      v.object({
        id: Uuid,
        templateId: text(64),
        templateVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
        displayName: text(120),
        stages: v.array(text(32)),
        revision: v.pipe(v.number(), v.integer(), v.minValue(0)),
      }),
    ),
    v.maxLength(10),
  ),
});
export type StageAttachments = v.InferOutput<typeof StageAttachments>;

/** Who and what a stage attempt works for. Every stage tool re-resolves these in code before reading data. */
export const StageScope = v.object({
  agentId: Uuid,
  skillId: Uuid,
  jobId: Uuid,
});
export type StageScope = v.InferOutput<typeof StageScope>;

/**
 * Who an owner-level stage (memory review, summary) works for: the agent and the job. `skillId` is the skill the turn belongs
 * to when it has one; a WhatsApp message and a summary of many turns belong to the owner, not to a skill, so it may be absent.
 * The stage runner only needs the agent and the job.
 */
export const OwnerStageScope = v.object({
  agentId: Uuid,
  jobId: Uuid,
  skillId: v.optional(Uuid),
});
export type OwnerStageScope = v.InferOutput<typeof OwnerStageScope>;

// ---------------------------------------------------------------------------------------------------------------
// interpret: owner narration -> GoalBrief

export const InterpretInput = v.object({
  scope: StageScope,
  runId: Uuid,
  title: text(120),
  goal: text(4000),
  narration: v.optional(text(20_000)),
  /** Answers the owner already gave on an earlier revision, keyed by question id. */
  answers: v.optional(v.record(v.string(), text(2000))),
  /**
   * What the agent remembers about the owner (`renderOwnerContext(..., 'interpret')`, at most 12,000 characters), or absent when
   * it knows nothing. Context for the brief, never authority: the stage's prompt lets it add assumptions and sensitive topics and
   * nothing else (docs/platform/PERSONAL_LAYER.md, "Using memory when a skill is set up").
   */
  owner: v.optional(text(12_000)),
});
export type InterpretInput = v.InferOutput<typeof InterpretInput>;
export type InterpretOutput = GoalBrief;

// ---------------------------------------------------------------------------------------------------------------
// research: one frozen evidence batch -> EvidenceFindings

/** One historical message as the model sees it: bounded, sanitized, and with only the observed outcome basis. */
export const EvidencePacketItem = v.object({
  id: EvidenceId,
  threadKey: text(200),
  receivedAt: v.nullable(text(40)),
  from: text(320),
  to: v.pipe(v.array(text(320)), v.maxLength(20)),
  subject: text(500),
  excerpt: text(2000),
  hasAttachments: v.boolean(),
  observed: ObservedOutcome,
});
export type EvidencePacketItem = v.InferOutput<typeof EvidencePacketItem>;

export const EvidenceBatchInput = v.object({
  scope: StageScope,
  runId: Uuid,
  batchId: text(80),
  brief: GoalBrief,
  items: v.pipe(v.array(EvidencePacketItem), v.minLength(1), v.maxLength(25)),
  attachments: StageAttachments,
});
export type EvidenceBatchInput = v.InferOutput<typeof EvidenceBatchInput>;
export type EvidenceBatchOutput = EvidenceFindings;

// ---------------------------------------------------------------------------------------------------------------
// synthesis: accepted findings + answers -> ManualProposal

export const SynthesisInput = v.object({
  scope: StageScope,
  runId: Uuid,
  revision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  brief: GoalBrief,
  findings: v.pipe(v.array(EvidenceFindings), v.maxLength(40)),
  /** Every evidence id the proposal may cite, with just enough to label it. */
  evidenceIndex: v.pipe(
    v.array(v.object({ id: EvidenceId, subject: text(500), from: text(320), observed: ObservedOutcome })),
    v.maxLength(500),
  ),
  /** The platform's own counts, bounded exactly as the manual stores them, so a settled result always parses again. */
  coverage: Coverage,
  /** Questions from the previous revision and the owner's answers to them (empty on the first pass). */
  previousQuestions: v.pipe(
    v.array(
      v.object({
        id: text(64),
        prompt: text(500),
        /** What each choice risks, and the choices, so an answer that is a choice id can be read as the choice it names. */
        tradeoff: v.optional(text(500)),
        choices: v.optional(v.pipe(v.array(v.object({ id: text(64), label: text(120) })), v.maxLength(6))),
      }),
    ),
    v.maxLength(30),
  ),
  /** The rules of the manual being revised (empty on the first pass): keep the ones the answers do not change, with their ids. */
  previousRules: v.optional(
    v.pipe(v.array(v.object({ id: text(64), priority: v.number(), action: DecisionAction, recipientId: v.optional(text(64)) })), v.maxLength(40)),
    [],
  ),
  answers: v.record(v.string(), text(2000)),
  /** Destinations the owner approved with their answers. Forward rules may only use these (or historical candidates on the first pass). */
  recipients: v.pipe(v.array(Recipient), v.maxLength(20)),
  /**
   * The skill's goal as the owner wrote it (`skills.goal`) and their reviewed narration, frozen with the attempt. An address that
   * appears in it word for word may be proposed as a destination with source `owner` (`manualProblem`, `goalAddresses`): the owner
   * typed it for this very task. Never memory and never mail, which cannot name a destination. Absent in inputs built before it existed.
   */
  goal: v.optional(v.object({ text: text(4000), narration: v.optional(text(20_000)) })),
  attachments: StageAttachments,
  /**
   * What the agent remembers about the owner (`renderOwnerContext(..., 'synthesis')`: memory entries and earlier skills, each
   * opening with its id in brackets), or absent when it knows nothing. Context for the questions, never authority: it cannot add
   * a destination, widen an action or settle a disclosure question (docs/platform/PERSONAL_LAYER.md).
   */
  owner: v.optional(text(12_000)),
  /**
   * The ids the owner context shows, frozen with the attempt: the memory entries and the earlier skills a question's `remembered`
   * may cite. The runner refuses a `remembered` that names an id outside these lists (`manualProblem`).
   */
  memoryIds: v.optional(v.pipe(v.array(Uuid), v.maxLength(80))),
  recallSkillIds: v.optional(v.pipe(v.array(Uuid), v.maxLength(10))),
});
export type SynthesisInput = v.InferOutput<typeof SynthesisInput>;
export type SynthesisOutput = ManualProposal;

// ---------------------------------------------------------------------------------------------------------------
// classify: one admitted message under a pinned version -> Classification

export const ClassifyInput = v.object({
  scope: StageScope,
  eventId: Uuid,
  versionId: Uuid,
  mail: NormalizedMail,
  /** The pinned version's categories. The result may only name these ids. */
  categories: v.pipe(v.array(Category), v.minLength(1), v.maxLength(20)),
  /**
   * The sensitive topics of the version's brief, when the version has a classifier and its brief names some (policy.ts,
   * `screensSensitiveTopics`): the result then also says whether the message touches one (`sensitive`), and a forward it flags
   * is held for review. Absent otherwise.
   */
  sensitiveTopics: v.optional(v.pipe(v.array(text(200)), v.maxLength(20))),
});
export type ClassifyInput = v.InferOutput<typeof ClassifyInput>;
export type ClassifyOutput = Classification;

// ---------------------------------------------------------------------------------------------------------------
// memory_review: one owner turn + what is already remembered -> what to remember (docs/platform/PERSONAL_LAYER.md, PR B)

const MemoryEntryInput = v.object({ id: Uuid, text: text(400) });

export const MemoryReviewInput = v.object({
  scope: OwnerStageScope,
  /** The turn being reviewed: the owner's own words, and what the agent had shown them (context, never own words). */
  turn: v.object({
    id: Uuid,
    kind: v.picklist(["goal", "answers", "message"]),
    ownerText: v.pipe(v.string(), v.minLength(1), v.maxLength(4000)),
    contextText: v.optional(text(2000)),
    skillTitle: v.optional(text(200)),
  }),
  /** The active entries only, with ids. Pending entries are never shown to a model. */
  memory: v.object({
    preferences: v.pipe(v.array(MemoryEntryInput), v.maxLength(40)),
    notes: v.pipe(v.array(MemoryEntryInput), v.maxLength(40)),
  }),
  profile: v.pipe(v.array(v.object({ key: ProfileKey, value: text(120) })), v.maxLength(7)),
});
export type MemoryReviewInput = v.InferOutput<typeof MemoryReviewInput>;
export type MemoryReviewOutput = MemoryReviewResult;

// ---------------------------------------------------------------------------------------------------------------
// owner_summary: previous summary + the turns since -> the new rolling summary

export const OwnerSummaryInput = v.object({
  scope: OwnerStageScope,
  /** The summary this one folds in, or null for the first. */
  previous: v.nullable(v.object({ text: text(8000), uptoAt: IsoTimestamp })),
  turns: v.pipe(
    v.array(
      v.object({
        at: IsoTimestamp,
        channel: OwnerChannel,
        kind: OwnerTurnKind,
        said: text(3000),
        context: v.optional(text(3000)),
        replied: v.optional(text(3000)),
      }),
    ),
    v.minLength(1),
    v.maxLength(100),
  ),
});
export type OwnerSummaryInput = v.InferOutput<typeof OwnerSummaryInput>;
export type OwnerSummaryOutput = OwnerSummaryResult;

// ---------------------------------------------------------------------------------------------------------------
// The functions the stage runner exposes. research.ts and decide.ts depend on this interface, not on Flue.

export type StageResult<T> =
  | { ok: true; value: T; attemptId: string }
  | { ok: false; reason: "timeout" | "invalid_result" | "missing_result" | "model_error" | "superseded" | "cancelled"; detail: string; attemptId?: string };

export interface PlatformStages {
  interpret(input: InterpretInput): Promise<StageResult<InterpretOutput>>;
  researchBatch(input: EvidenceBatchInput): Promise<StageResult<EvidenceBatchOutput>>;
  synthesize(input: SynthesisInput): Promise<StageResult<SynthesisOutput>>;
  classify(input: ClassifyInput): Promise<StageResult<ClassifyOutput>>;
  memoryReview(input: MemoryReviewInput): Promise<StageResult<MemoryReviewOutput>>;
  ownerSummary(input: OwnerSummaryInput): Promise<StageResult<OwnerSummaryOutput>>;
  /** Stops the model work of a cancelled job (the real runner implements it; a test double may not). Returns how many attempts it cancelled. */
  cancelJobAttempts?(jobId: string, agentId: string): Promise<number>;
}
