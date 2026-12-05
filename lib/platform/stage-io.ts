// Inputs and outputs of the four platform Flue stages (docs/platform/ARCHITECTURE.md, "Flue stage contract").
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
  ManualProposal,
  NormalizedMail,
  ObservedOutcome,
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
  attachments: StageAttachments,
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
});
export type ClassifyInput = v.InferOutput<typeof ClassifyInput>;
export type ClassifyOutput = Classification;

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
  /** Stops the model work of a cancelled job (the real runner implements it; a test double may not). Returns how many attempts it cancelled. */
  cancelJobAttempts?(jobId: string, agentId: string): Promise<number>;
}
