// Fixtures for the owner-scoped repository tests. They build state through the real repository functions wherever
// one exists, so the tests exercise the same paths production does.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import * as v from "valibot";
import { enrollmentCode } from "../../lib/platform/activations";
import { ensurePersonalAgent, getAgent, type PersonalAgent } from "../../lib/platform/agents";
import { ManualProposal, type NormalizedMail, type Recipient } from "../../lib/platform/contracts";
import { EVALUATOR_VERSION } from "../../lib/platform/policy";
import { approveVersion, createEmailSkill, getSkill, proposalDigest, transitionAuthoring, type Skill, type SkillVersion } from "../../lib/platform/skills";
import { normalizedMail } from "../fixtures/mail";

// Approvals in these fixtures record the real evaluator version, as the dashboard will.
export { EVALUATOR_VERSION };

export const FINANCE: Recipient = { id: "finance", address: "finance@example.com", label: "Finance", source: "owner" };
export const AUDIT: Recipient = { id: "audit", address: "audit@example.com", label: "Audit", source: "historical" };

/** A valid, fully answered manual that forwards invoices to FINANCE. */
export function manualFixture(recipients: readonly Recipient[] = [FINANCE]): ManualProposal {
  return v.parse(ManualProposal, {
    brief: {
      objective: "Route vendor invoices to Finance",
      permittedActions: ["forward", "review", "skip"],
      forbiddenActions: ["reply"],
      sources: ["Invoice group inbox"],
      sensitiveTopics: ["bank details"],
      recipientCandidates: ["Finance"],
      unknowns: [],
      assumptions: [],
    },
    coverage: { acquired: 120, eligible: 100, labelled: 80, unmatched: 10, excluded: 20 },
    categories: [{ id: "invoice", description: "A vendor invoice", examples: ["ev-1"] }],
    rules: [
      {
        id: "bank-change", priority: 100, all: [{ type: "body_contains", terms: ["bank details", "new account"] }], action: "review",
        rationale: "Payment detail changes are verified by the owner.", evidenceIds: ["ev-1"], counterexampleIds: [], support: 4,
      },
      {
        id: "invoice-to-finance", priority: 80,
        all: [{ type: "category", id: "invoice" }, { type: "from_domain", domains: ["vendor.example.com"] }],
        action: "forward", recipientId: recipients[0]?.id ?? FINANCE.id,
        rationale: "Ordinary invoices go to Finance.", evidenceIds: ["ev-1", "ev-2"], counterexampleIds: [], support: 30,
      },
      {
        id: "auto-reports", priority: 60, all: [{ type: "auto_generated" }], action: "skip",
        rationale: "Delivery reports need no action.", evidenceIds: ["ev-3"], counterexampleIds: [], support: 12,
      },
    ],
    recipients,
    gaps: [],
    questions: [],
    manualMarkdown: "Forward ordinary vendor invoices to Finance. Anything about changed bank details goes to review.",
  });
}

export const newAgent = (pool: pg.Pool, label = "owner"): Promise<PersonalAgent> => ensurePersonalAgent(pool, `${label}-${randomUUID()}`);

export type ReviewedRun = { skill: Skill; runId: string; manual: ManualProposal; recipients: Recipient[]; revision: number };

/** An email skill in `ready_for_review` with a research run holding a reviewed proposal. */
export async function seedReviewedRun(
  pool: pg.Pool,
  agent: PersonalAgent,
  options: { skill?: Skill; recipients?: readonly Recipient[]; title?: string; revision?: number } = {},
): Promise<ReviewedRun> {
  const recipients = [...(options.recipients ?? [FINANCE])];
  const manual = manualFixture(recipients);
  const revision = options.revision ?? 1;
  // An existing skill is re-read: the object the caller holds may predate its latest transitions.
  let skill = options.skill
    ? (await getSkill(pool, agent.id, options.skill.id))!
    : await createEmailSkill(pool, agent.id, { title: options.title ?? "Invoice triage", goal: "Route invoices to Finance." }, `owner:${agent.ownerId}`);
  if (skill.authoringState === "draft" || skill.authoringState === "approved") skill = await transitionAuthoring(pool, agent.id, skill.id, "researching");
  skill = await transitionAuthoring(pool, agent.id, skill.id, "ready_for_review");
  const { rows } = await pool.query<{ id: string }>(
    `insert into research_runs (agent_id, skill_id, revision, status, proposal, recipients)
     values ($1, $2, $3, 'ready_for_review', $4::jsonb, $5::jsonb) returning id`,
    [agent.id, skill.id, revision, JSON.stringify(manual), JSON.stringify(recipients)],
  );
  return { skill, runId: rows[0]!.id, manual, recipients, revision };
}

/** The digest an owner would have been shown for this run at the agent's current revision. */
export async function digestFor(pool: pg.Pool, agent: PersonalAgent, run: ReviewedRun): Promise<string> {
  const current = await getAgent(pool, agent.id);
  return proposalDigest({ manual: run.manual, recipients: run.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: current!.revision });
}

export async function approveRun(pool: pg.Pool, agent: PersonalAgent, run: ReviewedRun): Promise<SkillVersion> {
  return approveVersion(pool, {
    agentId: agent.id,
    skillId: run.skill.id,
    runId: run.runId,
    revision: run.revision,
    expectedDigest: await digestFor(pool, agent, run),
    approvedBy: `owner:${agent.ownerId}`,
    evaluatorVersion: EVALUATOR_VERSION,
  });
}

/** An agent with one email skill and its first approved version. */
export async function seedApproved(pool: pg.Pool, options: { agent?: PersonalAgent; recipients?: readonly Recipient[]; title?: string } = {}) {
  const agent = options.agent ?? (await newAgent(pool));
  const run = await seedReviewedRun(pool, agent, options);
  const version = await approveRun(pool, agent, run);
  return { agent, skill: run.skill, run, version };
}

export type CapturedTestMessage = {
  /** What ingress authenticated the message as; null when no check passed. Default `list:invoices.example.com`. */
  sourceIdentity?: string | null;
  /** The address it was delivered to. Default `agent@agents.example.com`. */
  sharedAddress?: string;
  /** The enrollment code it carries. Default the code of `seed`'s skill; null for a message without one. */
  code?: string | null;
  /** Where the code sits. Default the subject. */
  codeIn?: "subject" | "text";
  /** The event's status. Default `unassigned`. */
  status?: "unassigned" | "contested" | "rejected";
  /** The parsed message; the code is appended to its subject or text. Default a generic message. */
  message?: NormalizedMail;
  /** Store no mail, as for an unassigned message that carried no code. */
  mail?: null;
};

/**
 * An inbound event as ingress records a test message sent through a feed nobody has enrolled: unassigned, with the mail
 * (carrying the skill's enrollment code) and the identity the message authenticated as. Returns the event id.
 */
export async function captureTestMessage(
  pool: pg.Pool,
  seed: { agent: Pick<PersonalAgent, "id">; skill: Pick<Skill, "id"> },
  options: CapturedTestMessage = {},
): Promise<string> {
  const code = options.code === undefined ? enrollmentCode(seed.agent.id, seed.skill.id) : options.code;
  const marker = code === null ? "" : ` ${code}`;
  const message = options.message ?? normalizedMail();
  const mail =
    options.mail === null ? null : options.codeIn === "text" ? { ...message, text: `${message.text}\n${marker}` } : { ...message, subject: `${message.subject}${marker}` };
  const { rows } = await pool.query<{ id: string }>(
    `insert into inbound_events (delivery_key, shared_address, source_identity, status, content_hash, mail)
     values ($1, $2, $3, $4, $5, $6::jsonb) returning id`,
    [
      randomUUID(),
      options.sharedAddress ?? "agent@agents.example.com",
      options.sourceIdentity === undefined ? "list:invoices.example.com" : options.sourceIdentity,
      options.status ?? "unassigned",
      "0".repeat(64),
      mail === null ? null : JSON.stringify(mail),
    ],
  );
  return rows[0]!.id;
}
