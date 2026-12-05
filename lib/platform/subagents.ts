// Subagent templates and the owner's attachments of them. Every attachment change bumps the agent revision in the same
// transaction, so approvals and in-flight stage attempts frozen with an older revision cannot use a stale attachment.
import * as v from "valibot";
import { audit } from "./audit";
import { bumpAgentRevision, AgentNotFoundError } from "./agents";
import { AttachSubagentInput, isUuid, UpdateAttachmentInput, type SubagentStageName } from "./contracts";
import { inTransaction, type Queryable } from "./db";

export class AttachmentNotFoundError extends Error {
  override name = "AttachmentNotFoundError";
  constructor() {
    super("Subagent attachment not found.");
  }
}

/** The request names a template, stage, or skill that cannot be used. */
export class SubagentValidationError extends Error {
  override name = "SubagentValidationError";
}

/** The agent already has this template attached. */
export class SubagentConflictError extends Error {
  override name = "SubagentConflictError";
}

// ---------------------------------------------------------------------------------------------------------------
// Templates

export type SubagentTemplate = {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  /** What the subagent may do. Enforced by the tools mounted for it, never by the model. */
  readonly capabilities: readonly string[];
  readonly allowedStages: readonly SubagentStageName[];
  /** Copied into an attachment's `scope` when it is attached. */
  readonly defaultScope: Readonly<Record<string, unknown>>;
};

const EVIDENCE_REVIEWER: SubagentTemplate = Object.freeze({
  id: "evidence-reviewer",
  version: 1,
  name: "Evidence reviewer",
  description: "Checks contradictions, missing example types, and weak rules during research.",
  capabilities: Object.freeze(["read_evidence"]),
  allowedStages: Object.freeze<SubagentStageName[]>(["research", "synthesis"]),
  defaultScope: Object.freeze({ evidence: "cited_by_rules" }),
});

/** The vetted templates an owner can attach. Custom subagent definitions are not supported yet. */
export const SUBAGENT_TEMPLATES: readonly SubagentTemplate[] = Object.freeze([EVIDENCE_REVIEWER]);

export function listTemplates(): readonly SubagentTemplate[] {
  return SUBAGENT_TEMPLATES;
}

// ---------------------------------------------------------------------------------------------------------------
// Attachments

export type SubagentAttachment = {
  id: string;
  agentId: string;
  templateId: string;
  templateVersion: number;
  displayName: string;
  allowedStages: SubagentStageName[];
  scope: Record<string, unknown>;
  /** The skills the subagent may serve; null means every skill. */
  skillIds: string[] | null;
  enabled: boolean;
  /** Bumps on every change to this attachment. */
  revision: number;
  removedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type AttachmentRow = {
  id: string;
  agent_id: string;
  template_id: string;
  template_version: number;
  display_name: string;
  allowed_stages: SubagentStageName[];
  scope: Record<string, unknown>;
  skill_ids: string[] | null;
  enabled: boolean;
  revision: number;
  removed_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

function toAttachment(row: AttachmentRow): SubagentAttachment {
  return {
    id: row.id,
    agentId: row.agent_id,
    templateId: row.template_id,
    templateVersion: row.template_version,
    displayName: row.display_name,
    allowedStages: row.allowed_stages,
    scope: row.scope,
    skillIds: row.skill_ids,
    enabled: row.enabled,
    revision: row.revision,
    removedAt: row.removed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The agent's attachments that have not been removed, enabled or not, oldest first. */
export async function listAttachments(db: Queryable, agentId: string): Promise<SubagentAttachment[]> {
  const { rows } = await db.query<AttachmentRow>(
    "select * from subagent_attachments where agent_id = $1 and removed_at is null order by created_at, id",
    [agentId],
  );
  return rows.map(toAttachment);
}

/** Attaches a template. One live attachment per template per agent. Bumps the agent revision. */
export async function attachSubagent(db: Queryable, agentId: string, input: AttachSubagentInput, actor: string): Promise<SubagentAttachment> {
  const { templateId, displayName, allowedStages, skillIds } = v.parse(AttachSubagentInput, input);
  const template = SUBAGENT_TEMPLATES.find((candidate) => candidate.id === templateId);
  if (!template) throw new SubagentValidationError(`Unknown subagent template "${templateId}".`);
  assertStagesAllowed(template, allowedStages);
  return inTransaction(db, async (tx) => {
    await assertSkillsOwned(tx, agentId, skillIds);
    const { rows } = await tx.query<AttachmentRow>(
      `insert into subagent_attachments (agent_id, template_id, template_version, display_name, allowed_stages, scope, skill_ids)
       values ($1, $2, $3, $4, $5::text[], $6::jsonb, $7::uuid[])
       on conflict (agent_id, template_id) where removed_at is null do nothing
       returning *`,
      [agentId, template.id, template.version, displayName, allowedStages, JSON.stringify(template.defaultScope), skillIds],
    );
    if (!rows[0]) throw new SubagentConflictError(`${template.name} is already attached; change or remove the existing attachment.`);
    const attachment = toAttachment(rows[0]);
    await bumpAgentRevision(tx, agentId, { kind: "subagent.attach", attachmentId: attachment.id, templateId: template.id }, actor);
    await audit(tx, {
      agentId,
      actor,
      operation: "subagent.attach",
      target: attachment.id,
      detail: { templateId: template.id, templateVersion: template.version, stages: allowedStages, skillIds },
    });
    return attachment;
  });
}

/**
 * Renames, re-scopes, or enables or disables an attachment. A change bumps the attachment's revision and the agent's;
 * a request that changes nothing does neither, so it cannot invalidate work in flight.
 */
export async function updateAttachment(db: Queryable, agentId: string, attachmentId: string, input: UpdateAttachmentInput, actor: string): Promise<SubagentAttachment> {
  const changes = v.parse(UpdateAttachmentInput, input);
  if (!isUuid(attachmentId)) throw new AttachmentNotFoundError();
  return inTransaction(db, async (tx) => {
    const current = await tx.query<AttachmentRow>(
      "select * from subagent_attachments where id = $1 and agent_id = $2 and removed_at is null for update",
      [attachmentId, agentId],
    );
    if (!current.rows[0]) throw new AttachmentNotFoundError();
    const attachment = toAttachment(current.rows[0]);

    const next = {
      displayName: changes.displayName ?? attachment.displayName,
      allowedStages: changes.allowedStages ?? attachment.allowedStages,
      skillIds: changes.skillIds === undefined ? attachment.skillIds : changes.skillIds,
      enabled: changes.enabled ?? attachment.enabled,
    };
    const changed = [
      next.displayName !== attachment.displayName && "displayName",
      !sameSet(next.allowedStages, attachment.allowedStages) && "allowedStages",
      !sameScope(next.skillIds, attachment.skillIds) && "skillIds",
      next.enabled !== attachment.enabled && "enabled",
    ].filter((field): field is string => field !== false);
    if (changed.length === 0) return attachment;

    if (changed.includes("allowedStages")) {
      const template = SUBAGENT_TEMPLATES.find((candidate) => candidate.id === attachment.templateId);
      if (!template) throw new SubagentValidationError(`Subagent template "${attachment.templateId}" is no longer available.`);
      assertStagesAllowed(template, next.allowedStages);
    }
    if (changed.includes("skillIds")) await assertSkillsOwned(tx, agentId, next.skillIds);

    const { rows } = await tx.query<AttachmentRow>(
      `update subagent_attachments
       set display_name = $3, allowed_stages = $4::text[], skill_ids = $5::uuid[], enabled = $6, revision = revision + 1, updated_at = now()
       where id = $1 and agent_id = $2 returning *`,
      [attachmentId, agentId, next.displayName, next.allowedStages, next.skillIds, next.enabled],
    );
    await bumpAgentRevision(tx, agentId, { kind: "subagent.update", attachmentId, changed }, actor);
    await audit(tx, { agentId, actor, operation: "subagent.update", target: attachmentId, detail: { changed } });
    return toAttachment(rows[0]!);
  });
}

/** Removes an attachment softly: it is disabled and stamped `removed_at`, and its row stays for the audit trail. */
export async function removeAttachment(db: Queryable, agentId: string, attachmentId: string, actor: string): Promise<void> {
  if (!isUuid(attachmentId)) throw new AttachmentNotFoundError();
  await inTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ template_id: string }>(
      `update subagent_attachments set removed_at = now(), enabled = false, revision = revision + 1, updated_at = now()
       where id = $1 and agent_id = $2 and removed_at is null returning template_id`,
      [attachmentId, agentId],
    );
    if (!rows[0]) throw new AttachmentNotFoundError();
    await bumpAgentRevision(tx, agentId, { kind: "subagent.remove", attachmentId, templateId: rows[0].template_id }, actor);
    await audit(tx, { agentId, actor, operation: "subagent.remove", target: attachmentId, detail: { templateId: rows[0].template_id } });
  });
}

export type AttachmentSnapshot = {
  agentRevision: number;
  attachments: {
    id: string;
    templateId: string;
    templateVersion: number;
    displayName: string;
    stages: SubagentStageName[];
    revision: number;
  }[];
};

type SnapshotRow = {
  agent_revision: number;
  id: string | null;
  template_id: string | null;
  template_version: number | null;
  display_name: string | null;
  allowed_stages: SubagentStageName[] | null;
  revision: number | null;
};

/**
 * What a stage may mount: the enabled, non-removed attachments that cover the stage and the skill, with the agent
 * revision they were read at. Both come from one statement, so they are consistent. A stage attempt freezes this.
 */
export async function attachmentSnapshot(db: Queryable, agentId: string, scope: { stage: SubagentStageName; skillId: string }): Promise<AttachmentSnapshot> {
  const { rows } = await db.query<SnapshotRow>(
    `select agent.revision as agent_revision, attachment.id, attachment.template_id, attachment.template_version,
            attachment.display_name, attachment.allowed_stages, attachment.revision
     from personal_agents agent
     left join subagent_attachments attachment
       on attachment.agent_id = agent.id and attachment.removed_at is null and attachment.enabled
      and $2::text = any(attachment.allowed_stages)
      and (attachment.skill_ids is null or $3::uuid = any(attachment.skill_ids))
     where agent.id = $1
     order by attachment.created_at, attachment.id`,
    [agentId, scope.stage, scope.skillId],
  );
  if (!rows[0]) throw new AgentNotFoundError();
  const attachments: AttachmentSnapshot["attachments"] = [];
  for (const row of rows) {
    // The left join yields one all-null attachment row when nothing covers the stage.
    if (row.id === null) continue;
    attachments.push({
      id: row.id,
      templateId: row.template_id!,
      templateVersion: row.template_version!,
      displayName: row.display_name!,
      stages: row.allowed_stages!,
      revision: row.revision!,
    });
  }
  return { agentRevision: rows[0].agent_revision, attachments };
}

/** Whether an attachment is still enabled, not removed, at the revision a stage froze, and still covers the stage. For commit-time checks. */
export async function isAttachmentCurrent(db: Queryable, agentId: string, attachmentId: string, attachmentRevision: number, stage: SubagentStageName): Promise<boolean> {
  if (!isUuid(attachmentId)) return false;
  const { rowCount } = await db.query(
    `select 1 from subagent_attachments
     where id = $1 and agent_id = $2 and removed_at is null and enabled and revision = $3 and $4::text = any(allowed_stages)`,
    [attachmentId, agentId, attachmentRevision, stage],
  );
  return rowCount === 1;
}

// ---------------------------------------------------------------------------------------------------------------

function assertStagesAllowed(template: SubagentTemplate, stages: readonly SubagentStageName[]): void {
  const denied = stages.filter((stage) => !template.allowedStages.includes(stage));
  if (denied.length > 0) {
    throw new SubagentValidationError(`${template.name} cannot run in ${denied.join(", ")}; it supports ${template.allowedStages.join(", ")}.`);
  }
}

async function assertSkillsOwned(db: Queryable, agentId: string, skillIds: readonly string[] | null): Promise<void> {
  if (skillIds === null || skillIds.length === 0) return;
  const { rows } = await db.query<{ id: string }>("select id from skills where agent_id = $1 and id = any($2::uuid[])", [agentId, skillIds]);
  if (rows.length !== new Set(skillIds).size) throw new SubagentValidationError("Every skill must be one of your skills.");
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((item) => b.includes(item));
const sameScope = (a: readonly string[] | null, b: readonly string[] | null) => (a === null || b === null ? a === b : sameSet(a, b));
