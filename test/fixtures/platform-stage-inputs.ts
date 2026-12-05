// Stage inputs and model results for the platform stage tests. Everything is synthetic: example.com addresses, made-up
// senders, and ids that look like the opaque aliases the platform hands to a model.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import * as v from "valibot";
import { ManualProposal, type Classification, type EvidenceFindings, type GoalBrief, type MemoryReviewResult, type OwnerSummaryResult, type Recipient } from "../../lib/platform/contracts";
import { enqueueJob } from "../../lib/platform/jobs";
import { createEmailSkill } from "../../lib/platform/skills";
import type {
  ClassifyInput,
  EvidenceBatchInput,
  EvidencePacketItem,
  InterpretInput,
  MemoryReviewInput,
  OwnerStageScope,
  OwnerSummaryInput,
  StageAttachments,
  StageScope,
  SynthesisInput,
} from "../../lib/platform/stage-io";
import { newAgent, FINANCE, manualFixture } from "../helpers/platform-fixtures";
import { normalizedMail } from "./mail";

export const NO_ATTACHMENTS: StageAttachments = { agentRevision: 0, attachments: [] };

export type StageSeed = { agentId: string; skillId: string; jobId: string; scope: StageScope };

/** An agent, one email skill, and one job of `kind`: what a stage attempt hangs off. */
export async function seedStageJob(pool: pg.Pool, kind: "mail.decide" | "research.evidence" | "research.synthesize" | "research.interpret" = "mail.decide"): Promise<StageSeed> {
  const agent = await newAgent(pool);
  const skill = await createEmailSkill(pool, agent.id, { title: "Invoice triage", goal: "Route invoices to Finance." }, `owner:${agent.ownerId}`);
  const refId = randomUUID();
  const job =
    kind === "mail.decide"
      ? await enqueueJob(pool, { kind, agentId: agent.id, refId, payload: { eventId: randomUUID() } })
      : kind === "research.evidence"
        ? await enqueueJob(pool, { kind, agentId: agent.id, refId, payload: { runId: randomUUID(), batchIndex: 0, evidenceIds: [randomUUID()] } })
        : kind === "research.synthesize"
          ? await enqueueJob(pool, { kind, agentId: agent.id, refId, payload: { runId: randomUUID(), revision: 1 } })
          : await enqueueJob(pool, { kind, agentId: agent.id, refId, payload: { runId: randomUUID() } });
  return { agentId: agent.id, skillId: skill.id, jobId: job.id, scope: { agentId: agent.id, skillId: skill.id, jobId: job.id } };
}

export const brief = (overrides: Partial<GoalBrief> = {}): GoalBrief => ({
  objective: "Route vendor invoices to Finance and send anything unusual to me.",
  permittedActions: ["forward", "review", "skip"],
  forbiddenActions: ["reply"],
  sources: ["Invoice group inbox"],
  sensitiveTopics: ["changed bank details"],
  recipientCandidates: ["Finance"],
  unknowns: [],
  assumptions: [],
  ...overrides,
});

export const CATEGORIES: ClassifyInput["categories"] = [
  { id: "invoice", description: "A vendor invoice asking for payment", examples: ["ev-1"] },
  { id: "statement", description: "A periodic account statement, not asking for payment", examples: ["ev-2"] },
];

export function classifyInput(scope: StageScope, overrides: Partial<ClassifyInput> = {}): ClassifyInput {
  return { scope, eventId: randomUUID(), versionId: randomUUID(), mail: normalizedMail(), categories: CATEGORIES, ...overrides };
}

export const evidenceItem = (id: string, overrides: Partial<EvidencePacketItem> = {}): EvidencePacketItem => ({
  id,
  threadKey: `thread-${id}`,
  receivedAt: "2026-02-10T09:00:00.000Z",
  from: "billing@vendor.example.com",
  to: ["finance-team@example.org"],
  subject: `Invoice ${id}`,
  excerpt: `Please pay invoice ${id} within thirty days.`,
  hasAttachments: false,
  observed: { action: "forward", destination: "finance@example.com", basis: "sent_copy" },
  ...overrides,
});

export const reviewerAttachment = (stage: "research" | "synthesis" | "both" = "both", overrides: Partial<StageAttachments["attachments"][number]> = {}): StageAttachments["attachments"][number] => ({
  id: randomUUID(),
  templateId: "evidence-reviewer",
  templateVersion: 1,
  displayName: "Reviewer",
  stages: stage === "both" ? ["research", "synthesis"] : [stage],
  revision: 1,
  ...overrides,
});

export function researchInput(scope: StageScope, overrides: Partial<EvidenceBatchInput> = {}): EvidenceBatchInput {
  return {
    scope,
    runId: randomUUID(),
    batchId: "batch-0",
    brief: brief(),
    items: [evidenceItem("ev-1"), evidenceItem("ev-2"), evidenceItem("ev-3", { subject: "New bank details", observed: { action: "review", destination: null, basis: "labelled" } })],
    attachments: NO_ATTACHMENTS,
    ...overrides,
  };
}

export function synthesisInput(scope: StageScope, overrides: Partial<SynthesisInput> = {}): SynthesisInput {
  return {
    scope,
    runId: randomUUID(),
    revision: 1,
    brief: brief(),
    findings: [
      {
        patterns: [{ id: "invoices-to-finance", description: "Vendor invoices were forwarded to Finance.", evidenceIds: ["ev-1", "ev-2"], counterexampleIds: [], support: 2 }],
        exceptions: [{ id: "bank-change", description: "A bank detail change went to review.", evidenceIds: ["ev-3"], counterexampleIds: [], support: 1 }],
        gaps: [],
        outcomeNotes: [],
      },
    ],
    evidenceIndex: [
      { id: "ev-1", subject: "Invoice ev-1", from: "billing@vendor.example.com", observed: { action: "forward", destination: "finance@example.com", basis: "sent_copy" } },
      { id: "ev-2", subject: "Invoice ev-2", from: "billing@vendor.example.com", observed: { action: "forward", destination: "Finance <finance@example.com>", basis: "sent_copy" } },
      { id: "ev-3", subject: "New bank details", from: "billing@vendor.example.com", observed: { action: "review", destination: null, basis: "labelled" } },
    ],
    coverage: { acquired: 120, eligible: 100, labelled: 80, unmatched: 10, excluded: 20 },
    previousQuestions: [],
    previousRules: [],
    answers: {},
    recipients: [FINANCE],
    attachments: NO_ATTACHMENTS,
    ...overrides,
  };
}

export const interpretInput = (scope: StageScope, overrides: Partial<InterpretInput> = {}): InterpretInput => ({
  scope,
  runId: randomUUID(),
  title: "Invoice triage",
  goal: "Forward vendor invoices to Finance, and show me anything about bank details.",
  narration: "I get invoices in the group inbox. Finance wants the normal ones. Never reply to anyone.",
  ...overrides,
});

/** The input of a memory review of one owner turn: the owner's words, what is remembered already, and the profile. */
export const memoryReviewInput = (scope: OwnerStageScope, overrides: Partial<MemoryReviewInput> = {}): MemoryReviewInput => ({
  scope,
  turn: {
    id: randomUUID(),
    kind: "answers",
    ownerText: "Send me questions on WhatsApp.\nFinance is finance@acme.test.",
    contextText: "How should bank detail changes be handled?",
    skillTitle: "Invoice triage",
  },
  memory: { preferences: [{ id: randomUUID(), text: "Keep manuals short." }], notes: [] },
  profile: [{ key: "address_as", value: "Sam" }],
  ...overrides,
});

/** The input of a summary of the owner turns since the previous summary. */
export const ownerSummaryInput = (scope: OwnerStageScope, overrides: Partial<OwnerSummaryInput> = {}): OwnerSummaryInput => ({
  scope,
  previous: { text: "Sam runs finance at Acme.", uptoAt: "2026-11-09T10:00:00.000Z" },
  turns: [
    { at: "2026-11-10T09:00:00.000Z", channel: "dashboard", kind: "goal", said: "Triage the invoice group inbox." },
    { at: "2026-11-10T09:30:00.000Z", channel: "whatsapp", kind: "message", said: "How is it going?", replied: "Shadow mode, 3 decisions so far." },
  ],
  ...overrides,
});

// ---------------------------------------------------------------------------------------------------------------
// What a well-behaved model records

export const memoryReview = (overrides: Partial<MemoryReviewResult> = {}): MemoryReviewResult => ({
  preferences: [{ action: "add", content: "Ask me questions on WhatsApp." }],
  notes: [{ action: "add", content: "Finance is finance@acme.test." }],
  profile: [{ key: "address_as", value: "Sam" }],
  ...overrides,
});

export const ownerSummary = (overrides: Partial<OwnerSummaryResult> = {}): OwnerSummaryResult => ({
  text: "Who: Sam runs finance at Acme.\nWhat we have set up: Invoice triage in shadow mode.",
  ...overrides,
});

export const classification = (overrides: Partial<Classification> = {}): Classification => ({
  categories: ["invoice"],
  observations: ["Asks for payment of invoice 1."],
  abstain: false,
  reason: "A vendor invoice.",
  ...overrides,
});

export const findings = (overrides: Partial<EvidenceFindings> = {}): EvidenceFindings => ({
  patterns: [{ id: "invoices-to-finance", description: "Invoices from the vendor were forwarded to Finance.", evidenceIds: ["ev-1", "ev-2"], counterexampleIds: [], support: 2 }],
  exceptions: [{ id: "bank-change", description: "A change of bank details was sent to review.", evidenceIds: ["ev-3"], counterexampleIds: [], support: 1 }],
  gaps: [],
  outcomeNotes: ["Forwards are inferred from sent copies."],
  ...overrides,
});

/** The three first-pass questions, each affecting the given rules (the default fixture rule unless told otherwise). */
export const questionsFor = (affectsRules: string[] = ["invoice-to-finance"]) =>
  ["bank-details", "attachments", "wider-distribution"].map((id) => ({
    id,
    prompt: `How should ${id} be handled?`,
    tradeoff: "Review is safe but slower.",
    defaultOutcome: "review" as const,
    choices: [{ id: "review", label: "Send to me" }, { id: "forward", label: "Forward" }],
    affectsRules,
  }));

/** A valid first-pass proposal for `synthesisInput`: three questions, a forward rule to Finance, evidence from the index. */
export function manual(overrides: Record<string, unknown> = {}, recipients: readonly Recipient[] = [FINANCE]): ManualProposal {
  return v.parse(ManualProposal, { ...manualFixture(recipients), questions: questionsFor(), ...overrides });
}
