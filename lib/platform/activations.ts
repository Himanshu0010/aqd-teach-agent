// Activations (paused, shadow, or live, pinned to one approved version) and the trigger bindings that route an
// enrolled mail source to a skill. Every owner-facing query is constrained by agent_id.
import * as v from "valibot";
import { audit } from "./audit";
import { ActivationMode, EmailAddress, isUuid, NormalizedMail, SourceIdentity, SourceKind } from "./contracts";
import { agentEmailAddress } from "./config";
import { inTransaction, type Queryable } from "./db";
import { sha256Hex } from "./digest";
import { SkillNotFoundError } from "./skills";

export class ActivationError extends Error {
  override name = "ActivationError";
}

/** The feed is already enrolled by an enabled binding. Deliberately says nothing about who owns it. */
export class FeedAlreadyEnrolledError extends Error {
  override name = "FeedAlreadyEnrolledError";
  constructor() {
    super("This feed is already enrolled.");
  }
}

/** The captured test message that a feed is enrolled from is missing, is not this skill's, or names no feed. */
export class EnrollmentProofError extends Error {
  override name = "EnrollmentProofError";
}

export class BindingNotFoundError extends Error {
  override name = "BindingNotFoundError";
  constructor() {
    super("Trigger binding not found.");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Activations

export type Activation = {
  skillId: string;
  agentId: string;
  versionId: string;
  mode: ActivationMode;
  /** Bumps on every change to the mode, version, recipients, or cap; events and effects are pinned to it. */
  generation: number;
  allowedRecipients: string[];
  dailyCap: number;
  updatedBy: string;
  updatedAt: Date;
};

type ActivationRow = {
  skill_id: string;
  agent_id: string;
  version_id: string;
  mode: ActivationMode;
  generation: number;
  allowed_recipients: string[];
  daily_cap: number;
  updated_by: string;
  updated_at: Date;
};

function toActivation(row: ActivationRow): Activation {
  return {
    skillId: row.skill_id,
    agentId: row.agent_id,
    versionId: row.version_id,
    mode: row.mode,
    generation: row.generation,
    allowedRecipients: row.allowed_recipients,
    dailyCap: row.daily_cap,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

export async function getActivation(db: Queryable, agentId: string, skillId: string): Promise<Activation | null> {
  if (!isUuid(skillId)) return null;
  const { rows } = await db.query<ActivationRow>("select * from activations where skill_id = $1 and agent_id = $2", [skillId, agentId]);
  return rows[0] ? toActivation(rows[0]) : null;
}

export type SetActivationInput = {
  agentId: string;
  skillId: string;
  mode: ActivationMode;
  versionId: string;
  /** Where a live skill may forward. Required and non-empty to go live; otherwise omitted keeps the current list. */
  allowedRecipients?: readonly string[];
  /** Omitted keeps the current cap (10 for a new activation). */
  dailyCap?: number;
  actor: string;
};

const Recipients = v.pipe(v.array(EmailAddress), v.maxLength(20));
const DailyCap = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100));

/**
 * Creates or changes a skill's activation. The version must be an approved version of this skill. Going live needs
 * recipients the owner confirmed: a non-empty subset of the version's approved recipients, never the shared agent
 * address. The generation increments when anything changes; saving the same configuration again changes nothing, so it
 * cannot invalidate work pinned to the current generation. Audited.
 */
export async function setActivation(db: Queryable, input: SetActivationInput): Promise<Activation> {
  const { agentId, skillId, versionId, mode, actor } = input;
  v.parse(ActivationMode, mode);
  if (!actor.trim()) throw new Error("An activation change needs an actor.");
  if (input.dailyCap !== undefined) v.parse(DailyCap, input.dailyCap);
  const requested = input.allowedRecipients === undefined ? undefined : [...new Set(v.parse(Recipients, input.allowedRecipients))];
  if (mode === "live" && (requested === undefined || requested.length === 0)) {
    throw new ActivationError("Going live requires the allowed recipients to be confirmed.");
  }
  if (!isUuid(skillId)) throw new SkillNotFoundError();

  return inTransaction(db, async (tx) => {
    // Locking the skill serializes changes to its activation and bindings, and proves the agent owns an email skill.
    const skill = await tx.query("select 1 from skills where id = $1 and agent_id = $2 and kind = 'email_triage' for no key update", [skillId, agentId]);
    if (skill.rowCount !== 1) throw new SkillNotFoundError();

    const version = isUuid(versionId)
      ? await tx.query<{ version: number; recipients: { address?: string }[] }>(
          "select version, recipients from skill_versions where id = $1 and skill_id = $2 and agent_id = $3",
          [versionId, skillId, agentId],
        )
      : undefined;
    if (!version?.rows[0]) throw new ActivationError("The version is not an approved version of this skill.");

    if (requested !== undefined && requested.length > 0) {
      await assertRecipientsAllowed(tx, agentId, skillId, version.rows[0], requested);
    }

    const current = await tx.query<ActivationRow>("select * from activations where skill_id = $1 and agent_id = $2 for update", [skillId, agentId]);
    const existing = current.rows[0] ? toActivation(current.rows[0]) : null;
    const allowedRecipients = (requested ?? existing?.allowedRecipients ?? []).slice().sort();
    const dailyCap = input.dailyCap ?? existing?.dailyCap ?? 10;

    if (existing === null) {
      const { rows } = await tx.query<ActivationRow>(
        `insert into activations (skill_id, agent_id, version_id, mode, allowed_recipients, daily_cap, updated_by)
         values ($1, $2, $3, $4, $5::text[], $6, $7) returning *`,
        [skillId, agentId, versionId, mode, allowedRecipients, dailyCap, actor],
      );
      const created = toActivation(rows[0]!);
      await auditActivation(tx, created, actor, null);
      return created;
    }

    const unchanged =
      existing.mode === mode &&
      existing.versionId === versionId &&
      existing.dailyCap === dailyCap &&
      existing.allowedRecipients.length === allowedRecipients.length &&
      [...existing.allowedRecipients].sort().every((address, index) => address === allowedRecipients[index]);
    if (unchanged) return existing;

    const { rows } = await tx.query<ActivationRow>(
      `update activations set version_id = $3, mode = $4, allowed_recipients = $5::text[], daily_cap = $6, updated_by = $7,
         generation = generation + 1, updated_at = now()
       where skill_id = $1 and agent_id = $2 returning *`,
      [skillId, agentId, versionId, mode, allowedRecipients, dailyCap, actor],
    );
    const updated = toActivation(rows[0]!);
    await auditActivation(tx, updated, actor, existing);
    return updated;
  });
}

async function assertRecipientsAllowed(
  db: Queryable,
  agentId: string,
  skillId: string,
  version: { version: number; recipients: { address?: string }[] },
  requested: readonly string[],
): Promise<void> {
  const approved = new Set(version.recipients.flatMap((recipient) => (recipient.address ? [recipient.address.toLowerCase()] : [])));
  const outside = requested.filter((address) => !approved.has(address));
  if (outside.length > 0) {
    throw new ActivationError(`Version ${version.version} did not approve ${outside.join(", ")} as a recipient.`);
  }
  const sharedAddresses = new Set<string>();
  const configured = agentEmailAddress();
  if (configured) sharedAddresses.add(configured);
  const { rows } = await db.query<{ shared_address: string }>(
    "select distinct shared_address from trigger_bindings where agent_id = $1 and skill_id = $2 and enabled",
    [agentId, skillId],
  );
  for (const row of rows) sharedAddresses.add(row.shared_address);
  const looping = requested.filter((address) => sharedAddresses.has(address));
  if (looping.length > 0) {
    throw new ActivationError(`${looping.join(", ")} is the shared agent address; forwarding to it would loop.`);
  }
}

function auditActivation(db: Queryable, activation: Activation, actor: string, previous: Activation | null): Promise<void> {
  return audit(db, {
    agentId: activation.agentId,
    actor,
    operation: "activation.set",
    target: activation.skillId,
    detail: {
      mode: activation.mode,
      versionId: activation.versionId,
      generation: activation.generation,
      allowedRecipients: activation.allowedRecipients,
      dailyCap: activation.dailyCap,
      previous: previous && { mode: previous.mode, versionId: previous.versionId, generation: previous.generation },
    },
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Trigger bindings

export type TriggerBinding = {
  id: string;
  agentId: string;
  skillId: string;
  sharedAddress: string;
  sourceIdentity: string;
  sourceKind: SourceKind;
  /** Written by the platform when it enrolled the feed: the captured message that proved it. No mail content. */
  verification: Record<string, unknown>;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
};

type BindingRow = {
  id: string;
  agent_id: string;
  skill_id: string;
  shared_address: string;
  source_identity: string;
  source_kind: SourceKind;
  verification: Record<string, unknown>;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
};

function toBinding(row: BindingRow): TriggerBinding {
  return {
    id: row.id,
    agentId: row.agent_id,
    skillId: row.skill_id,
    sharedAddress: row.shared_address,
    sourceIdentity: row.source_identity,
    sourceKind: row.source_kind,
    verification: row.verification,
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * The code that marks a message as this skill's enrollment test message: `aqd-enroll-` and 24 hex characters derived
 * from the agent and skill ids. The owner puts it in the text (body) of a message that reaches the shared address
 * through the feed to enroll, and the dashboard shows it to them. Ingress keeps the mail of an unassigned message that
 * carries a code of this form, so that it can be enrolled from.
 */
export function enrollmentCode(agentId: string, skillId: string): string {
  return `aqd-enroll-${sha256Hex(`aqd-enroll\n${agentId}\n${skillId}`).slice(0, 24)}`;
}

export type EnrollBindingInput = {
  agentId: string;
  skillId: string;
  /** The captured test message to enroll from: an unassigned inbound event that carries the skill's enrollment code. */
  eventId: string;
};

type CapturedMessageRow = { id: string; shared_address: string; source_identity: string | null; mail: unknown; received_at: Date };

/**
 * Enrolls the feed a captured test message arrived through. The owner never names a feed: the platform enrolls the
 * identity that ingress authenticated for the message, at the address it was delivered to, so owning a feed means being
 * able to get a message with the skill's enrollment code through it. The message must be an unassigned event (nobody
 * has enrolled that feed yet) whose text carries `enrollmentCode(agentId, skillId)` (the Subject does not count: a replayer can place one above a signed copy); otherwise
 * EnrollmentProofError, with one answer for a missing, foreign, or unmarked message. Enrolling the same feed for the
 * same skill again returns the existing binding. A feed that any other enabled binding holds is rejected with
 * FeedAlreadyEnrolledError.
 */
export async function enrollBinding(db: Queryable, input: EnrollBindingInput, actor: string): Promise<TriggerBinding> {
  const { agentId, skillId, eventId } = input;
  if (!isUuid(skillId)) throw new SkillNotFoundError();

  return inTransaction(db, async (tx) => {
    const skill = await tx.query("select 1 from skills where id = $1 and agent_id = $2 and kind = 'email_triage' for no key update", [skillId, agentId]);
    if (skill.rowCount !== 1) throw new SkillNotFoundError();

    const captured = await capturedTestMessage(tx, agentId, skillId, eventId);
    const sharedAddress = v.parse(EmailAddress, captured.shared_address);
    const identity = v.safeParse(SourceIdentity, captured.source_identity);
    if (!identity.success) {
      throw new EnrollmentProofError("The test message did not authenticate as a list or a sender, so it does not identify a feed. Check how it was sent and try again.");
    }
    const sourceIdentity = identity.output;
    const sourceKind = sourceIdentity.startsWith("list:") ? "list" : "sender";
    const verification = { method: "captured_message", eventId: captured.id, receivedAt: captured.received_at.toISOString() };

    const { rows } = await tx.query<BindingRow>(
      `insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind, verification)
       values ($1, $2, $3, $4, $5, $6::jsonb)
       on conflict (shared_address, source_identity) where enabled do nothing
       returning *`,
      [agentId, skillId, sharedAddress, sourceIdentity, sourceKind, JSON.stringify(verification)],
    );
    if (!rows[0]) {
      const mine = await tx.query<BindingRow>(
        "select * from trigger_bindings where shared_address = $1 and source_identity = $2 and enabled and agent_id = $3 and skill_id = $4",
        [sharedAddress, sourceIdentity, agentId, skillId],
      );
      if (mine.rows[0]) return toBinding(mine.rows[0]);
      throw new FeedAlreadyEnrolledError();
    }
    const binding = toBinding(rows[0]);
    await audit(tx, { agentId, actor, operation: "binding.enroll", target: binding.id, detail: { skillId, sourceIdentity, sharedAddress, eventId: captured.id } });
    return binding;
  });
}

/** The unassigned event `eventId`, provided it carries this skill's enrollment code in its text. */
async function capturedTestMessage(db: Queryable, agentId: string, skillId: string, eventId: string): Promise<CapturedMessageRow> {
  const found = isUuid(eventId)
    ? await db.query<CapturedMessageRow>(
        "select id, shared_address, source_identity, mail, received_at from inbound_events where id = $1 and status = 'unassigned' and agent_id is null",
        [eventId],
      )
    : undefined;
  const row = found?.rows[0];
  const mail = row ? v.safeParse(NormalizedMail, row.mail) : undefined;
  const code = enrollmentCode(agentId, skillId);
  if (!row || !mail?.success || !mail.output.text.toLowerCase().includes(code)) {
    throw new EnrollmentProofError(`No captured test message carries this skill's enrollment code (${code}). Send one through the feed and try again.`);
  }
  return row;
}

/** The skill's bindings, newest first. Disabled ones are history and are listed only on request. */
export async function listBindings(db: Queryable, agentId: string, skillId: string, options: { includeDisabled?: boolean } = {}): Promise<TriggerBinding[]> {
  if (!isUuid(skillId)) return [];
  const { rows } = await db.query<BindingRow>(
    "select * from trigger_bindings where agent_id = $1 and skill_id = $2 and (enabled or $3) order by created_at desc, id",
    [agentId, skillId, options.includeDisabled === true],
  );
  return rows.map(toBinding);
}

/**
 * Retires a binding. If its skill is shadowing or live, the activation is paused in the same transaction (generation
 * incremented), so nothing keeps acting after its feed was retired; the owner re-arms it deliberately. Disabling an
 * already disabled binding changes nothing.
 */
export async function disableBinding(db: Queryable, agentId: string, bindingId: string, actor: string): Promise<TriggerBinding> {
  if (!isUuid(bindingId)) throw new BindingNotFoundError();
  return inTransaction(db, async (tx) => {
    const found = await tx.query<{ skill_id: string }>("select skill_id from trigger_bindings where id = $1 and agent_id = $2", [bindingId, agentId]);
    if (!found.rows[0]) throw new BindingNotFoundError();
    // Same lock order as setActivation: the skill first.
    await tx.query("select 1 from skills where id = $1 and agent_id = $2 for no key update", [found.rows[0].skill_id, agentId]);
    const { rows } = await tx.query<BindingRow>(
      "update trigger_bindings set enabled = false, updated_at = now() where id = $1 and agent_id = $2 and enabled returning *",
      [bindingId, agentId],
    );
    if (!rows[0]) {
      const retired = await tx.query<BindingRow>("select * from trigger_bindings where id = $1 and agent_id = $2", [bindingId, agentId]);
      return toBinding(retired.rows[0]!);
    }
    const paused = await tx.query<{ generation: number }>(
      `update activations set mode = 'paused', generation = generation + 1, updated_by = $3, updated_at = now()
       where skill_id = $1 and agent_id = $2 and mode <> 'paused' returning generation`,
      [rows[0].skill_id, agentId, actor],
    );
    await audit(tx, {
      agentId,
      actor,
      operation: "binding.disable",
      target: bindingId,
      detail: { skillId: rows[0].skill_id, pausedActivation: paused.rowCount === 1, generation: paused.rows[0]?.generation ?? null },
    });
    return toBinding(rows[0]);
  });
}

export type BindingResolution =
  | { status: "matched"; binding: TriggerBinding }
  | { status: "none" }
  | { status: "contested"; count: number };

/**
 * Resolves the enabled binding for mail delivered to `sharedAddress` from the verified source `candidates`. Used by
 * admission before an owner is known, so it is not agent-scoped. Exactly one match is a match; more than one is
 * contested and nothing is routed.
 */
export async function resolveBinding(db: Queryable, sharedAddress: string, candidates: readonly string[]): Promise<BindingResolution> {
  const identities = [...new Set(candidates.map((candidate) => candidate.trim().toLowerCase()))];
  if (identities.length === 0) return { status: "none" };
  const { rows } = await db.query<BindingRow>(
    "select * from trigger_bindings where shared_address = $1 and source_identity = any($2::text[]) and enabled order by id",
    [sharedAddress.trim().toLowerCase(), identities],
  );
  if (rows.length === 0) return { status: "none" };
  if (rows.length > 1) return { status: "contested", count: rows.length };
  return { status: "matched", binding: toBinding(rows[0]!) };
}
