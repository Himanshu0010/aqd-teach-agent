// Personal agents: one per owner. Provisioning, lookup, the capability revision counter, and the projection of
// existing browser procedures into the skill catalog.
import { isUuid } from "./contracts";
import { inTransaction, type Queryable } from "./db";
import { skillFromRow, type Skill, type SkillRow } from "./skills";

export class AgentNotFoundError extends Error {
  override name = "AgentNotFoundError";
  constructor() {
    super("Personal agent not found.");
  }
}

export type PersonalAgent = {
  id: string;
  ownerId: string;
  displayName: string;
  /** Bumps on every attachment or capability change; approvals and in-flight stage attempts are pinned to it. */
  revision: number;
  createdAt: Date;
  updatedAt: Date;
};

type AgentRow = {
  id: string;
  owner_id: string;
  display_name: string;
  revision: number;
  created_at: Date;
  updated_at: Date;
};

const DEFAULT_DISPLAY_NAME = "Personal agent";
const MAX_DISPLAY_NAME = 80;

function toAgent(row: AgentRow): PersonalAgent {
  return { id: row.id, ownerId: row.owner_id, displayName: row.display_name, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at };
}

/**
 * The owner's personal agent, created on first use. Safe under concurrent first use: the insert does nothing when the
 * owner already has an agent, and the select runs as its own statement so it sees the winner's committed row.
 * An existing agent keeps its display name.
 */
export async function ensurePersonalAgent(db: Queryable, ownerId: string, displayName?: string): Promise<PersonalAgent> {
  if (!ownerId.trim()) throw new Error("An owner id is required to provision a personal agent.");
  const name = (displayName ?? DEFAULT_DISPLAY_NAME).trim();
  if (!name || name.length > MAX_DISPLAY_NAME) throw new Error(`An agent display name must be 1 to ${MAX_DISPLAY_NAME} characters.`);
  await db.query("insert into personal_agents (owner_id, display_name) values ($1, $2) on conflict (owner_id) do nothing", [ownerId, name]);
  const agent = await getAgentByOwner(db, ownerId);
  if (!agent) throw new Error("Personal agent provisioning did not produce an agent.");
  return agent;
}

export async function getAgentByOwner(db: Queryable, ownerId: string): Promise<PersonalAgent | null> {
  const { rows } = await db.query<AgentRow>("select * from personal_agents where owner_id = $1", [ownerId]);
  return rows[0] ? toAgent(rows[0]) : null;
}

export async function getAgent(db: Queryable, agentId: string): Promise<PersonalAgent | null> {
  if (!isUuid(agentId)) return null;
  const { rows } = await db.query<AgentRow>("select * from personal_agents where id = $1", [agentId]);
  return rows[0] ? toAgent(rows[0]) : null;
}

/** What changed, recorded with each revision. Never mail content. */
export type AgentChange = { kind: string } & Record<string, unknown>;

/**
 * Advances the agent's revision by one and records why. Call it in the same transaction as the change it describes
 * (given a pool it opens its own). The row lock serializes concurrent bumps, so revisions are gapless.
 * Returns the new revision.
 */
export async function bumpAgentRevision(db: Queryable, agentId: string, change: AgentChange, actor: string): Promise<number> {
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ revision: number }>(
      "update personal_agents set revision = revision + 1, updated_at = now() where id = $1 returning revision",
      [agentId],
    );
    if (!rows[0]) throw new AgentNotFoundError();
    await tx.query("insert into agent_revisions (agent_id, revision, change, actor) values ($1, $2, $3::jsonb, $4)", [
      agentId,
      rows[0].revision,
      JSON.stringify(change),
      actor,
    ]);
    return rows[0].revision;
  });
}

export type LegacyProcedure = { id: string; title: string; goal: string };

/**
 * Mirrors existing browser procedures into the agent's skill catalog as `browser_legacy` skills keyed by procedure id.
 * Idempotent: unchanged procedures are not written, changed titles and goals refresh, and nothing is ever deleted.
 * The caller passes only procedures it has already verified belong to this agent's owner.
 * Returns the catalog entries for the given procedures, in the given order.
 */
export async function syncLegacySkills(db: Queryable, agentId: string, procedures: readonly LegacyProcedure[]): Promise<Skill[]> {
  if (procedures.length === 0) return [];
  const ids = procedures.map((procedure) => procedure.id);
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicate !== undefined) throw new Error(`Procedure id "${duplicate}" appears more than once.`);
  if (ids.some((id) => !id.trim())) throw new Error("Every procedure needs an id.");
  await db.query(
    `insert into skills (agent_id, kind, title, goal, legacy_procedure_id)
     select $1, 'browser_legacy', procedure.title, procedure.goal, procedure.id
     from unnest($2::text[], $3::text[], $4::text[]) as procedure (id, title, goal)
     on conflict (agent_id, legacy_procedure_id) do update
       set title = excluded.title, goal = excluded.goal, updated_at = now()
       where skills.title is distinct from excluded.title or skills.goal is distinct from excluded.goal`,
    [agentId, ids, procedures.map((procedure) => procedure.title), procedures.map((procedure) => procedure.goal)],
  );
  const { rows } = await db.query<SkillRow>("select * from skills where agent_id = $1 and legacy_procedure_id = any($2::text[])", [agentId, ids]);
  const byProcedure = new Map(rows.map((row) => [row.legacy_procedure_id, row]));
  return ids.map((id) => skillFromRow(byProcedure.get(id)!));
}
