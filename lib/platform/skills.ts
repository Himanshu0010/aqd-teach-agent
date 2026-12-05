// Email skills: the authoring state machine, immutable approved versions, and Flue-compatible SKILL.md rendering.
// Every query is constrained by agent_id; an id that is malformed or belongs to another agent is "not found".
import * as v from "valibot";
import { audit } from "./audit";
import {
  CreateSkillInput,
  isUuid,
  ManualProposal,
  Recipient,
  UpdateSkillInput,
  type AuthoringState,
  type Predicate,
  type SkillKind,
} from "./contracts";
import { inTransaction, type Queryable } from "./db";
import { digestOf } from "./digest";

export class SkillNotFoundError extends Error {
  override name = "SkillNotFoundError";
  constructor() {
    super("Email skill not found.");
  }
}

export class AuthoringTransitionError extends Error {
  override name = "AuthoringTransitionError";
  constructor(
    readonly from: AuthoringState,
    readonly to: AuthoringState,
    hint?: string,
  ) {
    super(`Cannot move a skill from ${from} to ${to}.${hint ? ` ${hint}` : ""}`);
  }
}

export class ResearchRunNotFoundError extends Error {
  override name = "ResearchRunNotFoundError";
  constructor() {
    super("Research run not found for this skill.");
  }
}

/** The manual changed, or the agent's capabilities did, after the owner reviewed it. They must review the current version. */
export class StaleApprovalError extends Error {
  override name = "StaleApprovalError";
}

/** The stored proposal cannot be approved as it stands. */
export class InvalidProposalError extends Error {
  override name = "InvalidProposalError";
}

// ---------------------------------------------------------------------------------------------------------------
// Rows and types

export type SkillIntent = { text?: string; narration?: string };

export type Skill = {
  id: string;
  agentId: string;
  kind: SkillKind;
  title: string;
  goal: string;
  authoringState: AuthoringState;
  /** Set exactly for `browser_legacy` skills: the procedure this entry mirrors. */
  legacyProcedureId: string | null;
  /** The raw description the owner gave, or their reviewed narration. Empty for browser skills. */
  intent: SkillIntent;
  createdAt: Date;
  updatedAt: Date;
};

export type SkillRow = {
  id: string;
  agent_id: string;
  kind: SkillKind;
  title: string;
  goal: string;
  authoring_state: AuthoringState;
  legacy_procedure_id: string | null;
  intent: SkillIntent;
  created_at: Date;
  updated_at: Date;
};

export function skillFromRow(row: SkillRow): Skill {
  return {
    id: row.id,
    agentId: row.agent_id,
    kind: row.kind,
    title: row.title,
    goal: row.goal,
    authoringState: row.authoring_state,
    legacyProcedureId: row.legacy_procedure_id,
    intent: row.intent,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** One immutable, approved version of an email skill. The database rejects any update or delete of these rows. */
export type SkillVersion = {
  id: string;
  skillId: string;
  agentId: string;
  version: number;
  manual: ManualProposal;
  recipients: Recipient[];
  skillMd: string;
  evaluatorVersion: string;
  researchRunId: string;
  capabilityRevision: number;
  digest: string;
  approvedBy: string;
  approvedAt: Date;
};

type VersionRow = {
  id: string;
  skill_id: string;
  agent_id: string;
  version: number;
  manual: ManualProposal;
  recipients: Recipient[];
  skill_md: string;
  evaluator_version: string;
  research_run_id: string;
  capability_revision: number;
  digest: string;
  approved_by: string;
  approved_at: Date;
};

// Stored values were validated before they were written, so they are read back without re-parsing.
function versionFromRow(row: VersionRow): SkillVersion {
  return {
    id: row.id,
    skillId: row.skill_id,
    agentId: row.agent_id,
    version: row.version,
    manual: row.manual,
    recipients: row.recipients,
    skillMd: row.skill_md,
    evaluatorVersion: row.evaluator_version,
    researchRunId: row.research_run_id,
    capabilityRevision: row.capability_revision,
    digest: row.digest,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Skills

/** A new email skill in `draft`. The goal is kept as the raw intent so later edits can be compared with it. */
export async function createEmailSkill(db: Queryable, agentId: string, input: CreateSkillInput, actor: string): Promise<Skill> {
  const { title, goal, narration } = v.parse(CreateSkillInput, input);
  const intent: SkillIntent = narration === undefined ? { text: goal } : { text: goal, narration };
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<SkillRow>(
      "insert into skills (agent_id, kind, title, goal, intent) values ($1, 'email_triage', $2, $3, $4::jsonb) returning *",
      [agentId, title, goal, JSON.stringify(intent)],
    );
    const skill = skillFromRow(rows[0]!);
    await audit(tx, { agentId, actor, operation: "skill.create", target: skill.id, detail: { title } });
    return skill;
  });
}

/** A skill of either kind, or null when it does not exist or belongs to another agent. */
export async function getSkill(db: Queryable, agentId: string, skillId: string): Promise<Skill | null> {
  if (!isUuid(skillId)) return null;
  const { rows } = await db.query<SkillRow>("select * from skills where id = $1 and agent_id = $2", [skillId, agentId]);
  return rows[0] ? skillFromRow(rows[0]) : null;
}

/** Every skill of the agent, browser and email, newest first. */
export async function listSkills(db: Queryable, agentId: string): Promise<Skill[]> {
  const { rows } = await db.query<SkillRow>("select * from skills where agent_id = $1 order by created_at desc, id", [agentId]);
  return rows.map(skillFromRow);
}

/** Renames or re-words an email skill. Approved versions keep the text they were approved with. */
export async function updateSkill(db: Queryable, agentId: string, skillId: string, input: UpdateSkillInput, actor: string): Promise<Skill> {
  const { title, goal } = v.parse(UpdateSkillInput, input);
  if (!isUuid(skillId)) throw new SkillNotFoundError();
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<SkillRow>(
      `update skills set title = coalesce($3, title), goal = coalesce($4, goal), updated_at = now()
       where id = $1 and agent_id = $2 and kind = 'email_triage' returning *`,
      [skillId, agentId, title ?? null, goal ?? null],
    );
    if (!rows[0]) throw new SkillNotFoundError();
    await audit(tx, {
      agentId,
      actor,
      operation: "skill.update",
      target: skillId,
      detail: { fields: [title !== undefined && "title", goal !== undefined && "goal"].filter(Boolean) },
    });
    return skillFromRow(rows[0]);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Authoring state machine

/**
 * Authoring runs `draft -> researching -> needs_answers -> ready_for_review -> approved`. Answers or an edit send a skill
 * back to `researching`, and an approved skill returns to `researching` for a new revision while its prior version
 * stays active. Synthesis with nothing left to ask goes straight from `researching` to `ready_for_review`.
 */
const AUTHORING_TRANSITIONS: Readonly<Record<AuthoringState, readonly AuthoringState[]>> = {
  draft: ["researching"],
  researching: ["needs_answers", "ready_for_review"],
  needs_answers: ["researching", "ready_for_review"],
  ready_for_review: ["researching", "approved"],
  approved: ["researching"],
};

const statesBefore = (to: AuthoringState): AuthoringState[] =>
  (Object.keys(AUTHORING_TRANSITIONS) as AuthoringState[]).filter((from) => AUTHORING_TRANSITIONS[from].includes(to));

/**
 * Moves an email skill to `to` if the state machine allows it from its current state, atomically (compare and set).
 * `approved` is reachable only through approveVersion, so an approved skill always has a version.
 */
export async function transitionAuthoring(db: Queryable, agentId: string, skillId: string, to: AuthoringState): Promise<Skill> {
  return advance(db, agentId, skillId, to, to === "approved" ? [] : statesBefore(to));
}

async function advance(db: Queryable, agentId: string, skillId: string, to: AuthoringState, from: readonly AuthoringState[]): Promise<Skill> {
  if (isUuid(skillId)) {
    const { rows } = await db.query<SkillRow>(
      `update skills set authoring_state = $3, updated_at = now()
       where id = $1 and agent_id = $2 and kind = 'email_triage' and authoring_state = any($4::text[]) returning *`,
      [skillId, agentId, to, from],
    );
    if (rows[0]) return skillFromRow(rows[0]);
  }
  const current = await getSkill(db, agentId, skillId);
  if (current?.kind !== "email_triage") throw new SkillNotFoundError();
  throw new AuthoringTransitionError(current.authoringState, to, from.length === 0 ? "A skill is approved by approving a research run (approveVersion)." : undefined);
}

// ---------------------------------------------------------------------------------------------------------------
// Approval and versions

const ApprovedRecipients = v.pipe(v.array(Recipient), v.maxLength(20));

export type ProposalDigestInput = {
  manual: unknown;
  recipients: unknown;
  evaluatorVersion: string;
  capabilityRevision: number;
};

/**
 * The digest an owner approves: the exact manual, the approved recipients, the policy evaluator, and the agent's
 * capability revision. The manual and recipients are validated and normalized first, so the stored JSON and its
 * parsed form always digest the same. The dashboard shows it and approveVersion recomputes it.
 */
export function proposalDigest(input: ProposalDigestInput): string {
  return digestOf({
    manual: v.parse(ManualProposal, input.manual),
    recipients: v.parse(ApprovedRecipients, input.recipients),
    evaluatorVersion: input.evaluatorVersion,
    capabilityRevision: input.capabilityRevision,
  });
}

export type ApproveVersionInput = {
  agentId: string;
  skillId: string;
  runId: string;
  /** The research run revision the owner reviewed. */
  revision: number;
  /** The digest the owner reviewed (proposalDigest of what they saw). */
  expectedDigest: string;
  approvedBy: string;
  evaluatorVersion: string;
};

/**
 * Approves a reviewed research run as the skill's next immutable version.
 *
 * The skill is first moved `ready_for_review -> approved` with a compare and set, which also locks it: nothing can
 * change the reviewed run or start another approval until this transaction ends. The run must be the skill's newest
 * and must not have produced a version yet, so a stale tab or a replayed request cannot approve a superseded run or
 * mint a second version from one. The digest is then recomputed from the run's proposal and recipients and the agent's
 * current capability revision, so an approval is rejected if the manual was revised or a subagent attachment changed
 * after the owner looked. A new revision of an approved skill is a new research run. Given a client, any throw leaves
 * the caller's transaction needing a rollback.
 */
export async function approveVersion(db: Queryable, input: ApproveVersionInput): Promise<SkillVersion> {
  const { agentId, skillId, runId, approvedBy, evaluatorVersion } = input;
  if (!approvedBy.trim()) throw new Error("An approval needs the approving identity.");
  if (!evaluatorVersion.trim()) throw new Error("An approval needs the evaluator version.");
  if (!isUuid(runId)) throw new ResearchRunNotFoundError();
  return inTransaction(db, async (tx) => {
    const skill = await advance(tx, agentId, skillId, "approved", ["ready_for_review"]);

    const runs = await tx.query<{ status: string; revision: number; proposal: unknown; recipients: unknown; newest: boolean; approved_version: number | null }>(
      `select r.status, r.revision, r.proposal, r.recipients,
              r.id = (select id from research_runs where skill_id = $2 and agent_id = $3 order by created_at desc, id desc limit 1) as newest,
              (select version from skill_versions where skill_id = $2 and research_run_id = r.id) as approved_version
       from research_runs r where r.id = $1 and r.skill_id = $2 and r.agent_id = $3`,
      [runId, skillId, agentId],
    );
    const run = runs.rows[0];
    if (!run) throw new ResearchRunNotFoundError();
    if (run.approved_version !== null) {
      throw new StaleApprovalError(`This research run was already approved as version ${run.approved_version}; review the skill's current run instead.`);
    }
    if (!run.newest) throw new StaleApprovalError("A newer research run exists for this skill; review that run before approving.");
    if (run.status !== "ready_for_review") throw new StaleApprovalError(`The research run is ${run.status}, not ready for review.`);
    if (run.revision !== input.revision) {
      throw new StaleApprovalError(`The manual is now at revision ${run.revision}, not revision ${input.revision}; review it again before approving.`);
    }
    const manual = parseStored(ManualProposal, run.proposal, "proposal");
    const recipients = parseStored(ApprovedRecipients, run.recipients, "recipients");
    for (const rule of manual.rules) {
      if (rule.recipientId !== undefined && !recipients.some((recipient) => recipient.id === rule.recipientId)) {
        throw new InvalidProposalError(`Rule "${rule.id}" forwards to recipient "${rule.recipientId}", which is not among the approved recipients.`);
      }
    }

    // A share lock holds the revision steady until commit: a concurrent attach, update, or remove waits for this approval.
    const agents = await tx.query<{ revision: number }>("select revision from personal_agents where id = $1 for share", [agentId]);
    if (!agents.rows[0]) throw new SkillNotFoundError();
    const capabilityRevision = agents.rows[0].revision;
    const digest = proposalDigest({ manual, recipients, evaluatorVersion, capabilityRevision });
    if (digest !== input.expectedDigest) {
      throw new StaleApprovalError("The manual or the agent's capabilities changed since it was reviewed; review it again before approving.");
    }

    const next = await tx.query<{ version: number }>("select coalesce(max(version), 0) + 1 as version from skill_versions where skill_id = $1", [skillId]);
    const version = next.rows[0]!.version;
    const { rows } = await tx.query<VersionRow>(
      `insert into skill_versions
         (skill_id, agent_id, version, manual, recipients, skill_md, evaluator_version, research_run_id, capability_revision, digest, approved_by)
       values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11) returning *`,
      [
        skillId, agentId, version, JSON.stringify(manual), JSON.stringify(recipients), renderSkillMd(skill, manual, recipients, version),
        evaluatorVersion, runId, capabilityRevision, digest, approvedBy,
      ],
    );
    const created = versionFromRow(rows[0]!);
    await audit(tx, {
      agentId,
      actor: approvedBy,
      operation: "skill.approve",
      target: skillId,
      detail: { versionId: created.id, version, runId, revision: input.revision, digest, capabilityRevision, evaluatorVersion },
    });
    return created;
  });
}

function parseStored<TSchema extends v.GenericSchema>(schema: TSchema, value: unknown, what: string): v.InferOutput<TSchema> {
  const result = v.safeParse(schema, value);
  if (!result.success) throw new InvalidProposalError(`The stored ${what} is invalid: ${v.summarize(result.issues)}`);
  return result.output;
}

/** Every approved version of a skill, newest first. Empty when the skill is not the agent's. */
export async function listVersions(db: Queryable, agentId: string, skillId: string): Promise<SkillVersion[]> {
  if (!isUuid(skillId)) return [];
  const { rows } = await db.query<VersionRow>("select * from skill_versions where skill_id = $1 and agent_id = $2 order by version desc", [skillId, agentId]);
  return rows.map(versionFromRow);
}

export async function getVersion(db: Queryable, agentId: string, versionId: string): Promise<SkillVersion | null> {
  if (!isUuid(versionId)) return null;
  const { rows } = await db.query<VersionRow>("select * from skill_versions where id = $1 and agent_id = $2", [versionId, agentId]);
  return rows[0] ? versionFromRow(rows[0]) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// SKILL.md

const FLUE_SKILL_NAME_MAX = 64;
const FALLBACK_SLUG = "email-skill";

/** The Agent Skills name of a version: a kebab slug of the title plus `-v<version>`, at most 64 characters. */
export function skillVersionName(title: string, version: number): string {
  const suffix = `-v${version}`;
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, FLUE_SKILL_NAME_MAX - suffix.length)
    .replace(/-+$/, "");
  return `${slug || FALLBACK_SLUG}${suffix}`;
}

/**
 * The readable, Flue-compatible SKILL.md for one version: frontmatter, the goal, the manual, a rule table, and the
 * approved recipients. It presents the approved policy to a model; the policy engine enforces it.
 */
export function renderSkillMd(skill: { title: string; goal: string }, manual: ManualProposal, recipients: readonly Recipient[], version: number): string {
  const title = oneLine(skill.title);
  const description = `Follow the approved operating manual for "${title}" (version ${version}) when handling its mail.`;
  const rules = [...manual.rules].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  const recipientLabel = (id: string) => {
    const recipient = recipients.find((candidate) => candidate.id === id);
    return recipient ? `${recipient.label} <${recipient.address}>` : id;
  };
  const sections = [
    `# ${title} (version ${version})`,
    skill.goal.trim(),
    `## Operating manual\n\n${manual.manualMarkdown.trim()}`,
    manual.categories.length > 0 ? `## Categories\n\n${manual.categories.map((category) => `- ${category.id}: ${oneLine(category.description)}`).join("\n")}` : "",
    [
      "## Decision rules",
      "Higher priority wins. Rules that tie with different outcomes, and mail that matches no rule, go to review.",
      [
        "| Priority | Conditions | Action | Recipient |",
        "| --- | --- | --- | --- |",
        ...rules.map((rule) =>
          `| ${rule.priority} | ${cell(rule.all.map(describePredicate).join(" AND "))} | ${rule.action} | ${rule.recipientId === undefined ? "-" : cell(recipientLabel(rule.recipientId))} |`),
        "| Default | No rule matches, or the situation is uncertain | review | - |",
      ].join("\n"),
    ].join("\n\n"),
    `## Approved recipients\n\n${recipients.length > 0 ? recipients.map((recipient) => `- ${oneLine(recipient.label)} <${recipient.address}> (${recipient.id})`).join("\n") : "None. This version cannot forward mail."}`,
  ];
  return `---\nname: ${skillVersionName(title, version)}\ndescription: ${JSON.stringify(description)}\n---\n\n${sections.filter(Boolean).join("\n\n")}\n`;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const cell = (text: string) => oneLine(text).replace(/\|/g, "\\|");
const quoted = (terms: readonly string[]) => terms.map((term) => JSON.stringify(term)).join(", ");

function describePredicate(predicate: Predicate): string {
  switch (predicate.type) {
    case "from_domain":
      return `From domain is one of ${predicate.domains.join(", ")}`;
    case "from_address":
      return `From address is one of ${predicate.addresses.join(", ")}`;
    case "subject_contains":
      return `Subject contains any of ${quoted(predicate.terms)}`;
    case "body_contains":
      return `Body contains any of ${quoted(predicate.terms)}`;
    case "has_attachment":
      return predicate.value ? "Has an attachment" : "Has no attachment";
    case "header_present":
      return `Header ${predicate.name} is present`;
    case "auto_generated":
      return "Automatically generated (auto-submitted, bulk, auto-reply, or delivery status mail)";
    case "category":
      return `Classified as ${predicate.id}`;
  }
}
