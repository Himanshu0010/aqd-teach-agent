// A fake PlatformStages for research tests: deterministic answers built from the stage input, with every input recorded
// so tests can assert what a stage was (and was not) shown. Everything is synthetic.
import * as v from "valibot";
import { ManualProposal, type Classification, type EvidenceFindings, type GoalBrief, type MemoryReviewResult, type OwnerSummaryResult, type Recipient } from "../../lib/platform/contracts";
import type {
  ClassifyInput,
  EvidenceBatchInput,
  InterpretInput,
  MemoryReviewInput,
  OwnerSummaryInput,
  PlatformStages,
  StageResult,
  SynthesisInput,
} from "../../lib/platform/stage-io";

export const BRIEF: GoalBrief = {
  objective: "Forward vendor invoices to Finance and hold anything about bank details.",
  permittedActions: ["forward", "review", "skip"],
  forbiddenActions: ["reply"],
  sources: ["Invoice group inbox"],
  sensitiveTopics: ["bank details"],
  recipientCandidates: ["Finance"],
  unknowns: [],
  assumptions: [],
};

export const ok = <T>(value: T, attemptId = "attempt-1"): StageResult<T> => ({ ok: true, value, attemptId });
export const failed = (reason: Extract<StageResult<never>, { ok: false }>["reason"] = "model_error", detail = "the model failed"): StageResult<never> => ({ ok: false, reason, detail });

export type ProposalOptions = {
  /** Add an `invoice` category and a rule that waits on it (so replay needs the classifier). */
  category?: boolean;
  /** Questions to ask. Default: three on revision 1, none after. */
  questions?: boolean;
};

const QUESTIONS = [
  { id: "q-bank-changes", prompt: "Should changes to bank details always come to you?", tradeoff: "Safer, but every such mail waits for you.", defaultOutcome: "review" as const, choices: [{ id: "always", label: "Always" }, { id: "never", label: "Never" }], affectsRules: ["bank-change"] },
  { id: "q-attachments", prompt: "What about invoices that are only an attachment?", tradeoff: "Forwarding them is quicker; reviewing them is safer.", defaultOutcome: "review" as const, choices: [{ id: "review", label: "Review" }, { id: "forward", label: "Forward" }], affectsRules: [] },
  { id: "q-new-vendors", prompt: "Should invoices from new vendors be forwarded?", tradeoff: "New vendors are rarer and riskier.", defaultOutcome: "review" as const, choices: [{ id: "review", label: "Review" }, { id: "forward", label: "Forward" }], affectsRules: ["invoice-to-finance"] },
];

/** A valid manual built from a synthesis input: it cites only evidence the input offered. */
export function proposalFor(input: SynthesisInput, options: ProposalOptions = {}): ManualProposal {
  const ids = input.evidenceIndex.map((entry) => entry.id);
  const recipients: Recipient[] = input.recipients.length > 0 ? [...input.recipients] : [{ id: "finance", address: "finance@example.com", label: "Finance", source: "historical" }];
  const cite = (from: number) => ids.slice(from, from + 2);
  const askQuestions = options.questions ?? input.revision === 1;
  return v.parse(ManualProposal, {
    brief: input.brief,
    coverage: input.coverage,
    categories: options.category ? [{ id: "invoice", description: "A vendor invoice", examples: cite(0) }] : [],
    rules: [
      { id: "bank-change", priority: 100, all: [{ type: "body_contains", terms: ["bank details"] }], action: "review", rationale: "Payment detail changes are checked by the owner.", evidenceIds: cite(0), counterexampleIds: [], support: 4 },
      options.category
        ? { id: "invoice-to-finance", priority: 80, all: [{ type: "category", id: "invoice" }, { type: "from_domain", domains: ["vendor.example.com"] }], action: "forward", recipientId: recipients[0]!.id, rationale: "Vendor invoices go to Finance.", evidenceIds: cite(1), counterexampleIds: [], support: 20 }
        : { id: "invoice-to-finance", priority: 80, all: [{ type: "from_domain", domains: ["vendor.example.com"] }], action: "forward", recipientId: recipients[0]!.id, rationale: "Vendor invoices go to Finance.", evidenceIds: cite(1), counterexampleIds: [], support: 20 },
    ],
    recipients,
    gaps: [],
    questions: askQuestions ? QUESTIONS : [],
    manualMarkdown: "Forward vendor invoices to Finance. Anything about changed bank details goes to review.",
  });
}

export type StageHooks = {
  interpret?: (input: InterpretInput) => StageResult<GoalBrief> | Promise<StageResult<GoalBrief>>;
  researchBatch?: (input: EvidenceBatchInput) => StageResult<EvidenceFindings> | Promise<StageResult<EvidenceFindings>>;
  synthesize?: (input: SynthesisInput) => StageResult<ManualProposal> | Promise<StageResult<ManualProposal>>;
  classify?: (input: ClassifyInput) => StageResult<Classification> | Promise<StageResult<Classification>>;
  memoryReview?: (input: MemoryReviewInput) => StageResult<MemoryReviewResult> | Promise<StageResult<MemoryReviewResult>>;
  ownerSummary?: (input: OwnerSummaryInput) => StageResult<OwnerSummaryResult> | Promise<StageResult<OwnerSummaryResult>>;
  proposal?: ProposalOptions;
};

/** Answers every stage deterministically unless a hook overrides it. Inputs are kept as the stage received them. */
export class FakeStages implements PlatformStages {
  readonly interpretInputs: InterpretInput[] = [];
  readonly researchInputs: EvidenceBatchInput[] = [];
  readonly synthesisInputs: SynthesisInput[] = [];
  readonly classifyInputs: ClassifyInput[] = [];
  readonly memoryReviewInputs: MemoryReviewInput[] = [];
  readonly ownerSummaryInputs: OwnerSummaryInput[] = [];

  constructor(private readonly hooks: StageHooks = {}) {}

  async interpret(input: InterpretInput): Promise<StageResult<GoalBrief>> {
    this.interpretInputs.push(structuredClone(input));
    return this.hooks.interpret ? this.hooks.interpret(input) : ok(BRIEF);
  }

  async researchBatch(input: EvidenceBatchInput): Promise<StageResult<EvidenceFindings>> {
    this.researchInputs.push(structuredClone(input));
    if (this.hooks.researchBatch) return this.hooks.researchBatch(input);
    const ids = input.items.map((item) => item.id);
    return ok({
      patterns: [{ id: "vendor-invoices", description: "Vendor invoices are forwarded to Finance.", evidenceIds: ids.slice(0, 2), counterexampleIds: [], support: ids.length }],
      exceptions: [],
      gaps: [],
      outcomeNotes: [],
    });
  }

  async synthesize(input: SynthesisInput): Promise<StageResult<ManualProposal>> {
    this.synthesisInputs.push(structuredClone(input));
    return this.hooks.synthesize ? this.hooks.synthesize(input) : ok(proposalFor(input, this.hooks.proposal));
  }

  async classify(input: ClassifyInput): Promise<StageResult<Classification>> {
    this.classifyInputs.push(structuredClone(input));
    if (this.hooks.classify) return this.hooks.classify(input);
    return ok({ categories: input.categories.slice(0, 1).map((category) => category.id), observations: [], abstain: false, reason: "Looks like an invoice." });
  }

  async memoryReview(input: MemoryReviewInput): Promise<StageResult<MemoryReviewResult>> {
    this.memoryReviewInputs.push(structuredClone(input));
    return this.hooks.memoryReview ? this.hooks.memoryReview(input) : ok({ preferences: [], notes: [], profile: [] });
  }

  async ownerSummary(input: OwnerSummaryInput): Promise<StageResult<OwnerSummaryResult>> {
    this.ownerSummaryInputs.push(structuredClone(input));
    return this.hooks.ownerSummary ? this.hooks.ownerSummary(input) : ok({ text: "Nothing to summarise." });
  }

  /** Everything the stages other than classify were shown, as one string, for "never saw this" assertions. */
  researchTranscript(): string {
    return JSON.stringify([this.interpretInputs, this.researchInputs, this.synthesisInputs]);
  }
}
