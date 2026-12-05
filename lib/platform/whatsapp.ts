// What WhatsApp needs from the personal agent platform: the sender's own agent, and a status-only view of that agent's
// email skills. Nothing here changes an email skill. Approval, setup, activation and pausing are dashboard actions,
// and every query is constrained by the agent resolved from the verified sender, so a number only ever sees its own.
import { findUserByPhone } from "../auth";
import { ensurePersonalAgent, type PersonalAgent } from "./agents";
import { isUuid, type ActivationMode, type AuthoringState } from "./contracts";
import { getPlatformPool, isPlatformConfigured, type Queryable } from "./db";

/** An agent's WhatsApp catalog is bounded: the model is shown every entry. Oldest skills first, so entries never shuffle. */
export const MAX_EMAIL_SKILLS = 50;

export type DecisionCounts = { forward: number; review: number; skip: number };

export type EmailSkillSummary = {
  id: string;
  title: string;
  goal: string;
  authoringState: AuthoringState;
  /** The activation's mode, or null when the skill has never been activated. */
  mode: ActivationMode | null;
  /** The approved version the activation runs, or null when the skill has never been activated. */
  versionNumber: number | null;
  /** Decisions made for this skill in the last 24 hours, in any mode. */
  last24h: DecisionCounts;
  /** Where the owner opens this skill, or undefined when no secure public URL is configured. */
  dashboardUrl: string | undefined;
};

/**
 * The link to a skill (and optionally one of its runs) in the dashboard. It needs `AQD_PUBLIC_URL` to be an https URL
 * without credentials; otherwise there is no link, and replies say to open the dashboard without one.
 */
export function dashboardUrl(skillId: string, runId?: string): string | undefined {
  try {
    const url = new URL(process.env.AQD_PUBLIC_URL ?? "");
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    url.searchParams.set("skill", skillId);
    if (runId) url.searchParams.set("run", runId);
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

/** The dashboard's home page, when `AQD_PUBLIC_URL` is a secure URL (same rule as `dashboardUrl`); otherwise undefined and replies say to open the dashboard. */
export function dashboardHomeUrl(): string | undefined {
  try {
    const url = new URL(process.env.AQD_PUBLIC_URL ?? "");
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * The personal agent of the person who owns this verified WhatsApp number, provisioned on first use. Returns null when
 * the platform database is not configured (the legacy browser path then runs unchanged) and for a number that has no
 * account, which is never provisioned. Pass `db` to use a specific database handle instead of the configured pool.
 */
export async function personalAgentForPhone(phone: string, db?: Queryable): Promise<PersonalAgent | null> {
  if (db === undefined && !isPlatformConfigured()) return null;
  const user = await findUserByPhone(phone);
  if (!user) return null;
  return ensurePersonalAgent(db ?? getPlatformPool(), user.id);
}

type SummaryRow = {
  id: string;
  title: string;
  goal: string;
  authoring_state: AuthoringState;
  mode: ActivationMode | null;
  version_number: number | null;
  forward: number;
  review: number;
  skip: number;
};

// One statement for the whole catalog. The counts come from a lateral subquery per skill, so a skill with no activation
// or no decisions still appears (with zeros), and every table is joined on agent_id as well as its own key.
const SUMMARIES_SQL = `
select s.id, s.title, s.goal, s.authoring_state, a.mode, v.version as version_number,
       coalesce(c.forward, 0) as forward, coalesce(c.review, 0) as review, coalesce(c.skip, 0) as skip
from skills s
left join activations a on a.skill_id = s.id and a.agent_id = s.agent_id
left join skill_versions v on v.id = a.version_id and v.skill_id = s.id and v.agent_id = s.agent_id
left join lateral (
  select count(*) filter (where d.action = 'forward')::int as forward,
         count(*) filter (where d.action = 'review')::int as review,
         count(*) filter (where d.action = 'skip')::int as skip
  from decisions d
  where d.agent_id = s.agent_id and d.skill_id = s.id and d.created_at >= now() - interval '24 hours'
) c on true
where s.agent_id = $1 and s.kind = 'email_triage'
order by s.created_at, s.id
limit ${MAX_EMAIL_SKILLS}`;

/**
 * Status summaries for every email skill of one agent, oldest first. Read-only and scoped to the agent; an id that is
 * not an agent id returns nothing. Counts are over the last 24 hours by the database clock.
 */
export async function emailSkillSummaries(agentId: string, db?: Queryable): Promise<EmailSkillSummary[]> {
  if (!isUuid(agentId)) return [];
  const { rows } = await (db ?? getPlatformPool()).query<SummaryRow>(SUMMARIES_SQL, [agentId]);
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    goal: row.goal,
    authoringState: row.authoring_state,
    mode: row.mode,
    versionNumber: row.version_number,
    last24h: { forward: row.forward, review: row.review, skip: row.skip },
    dashboardUrl: dashboardUrl(row.id),
  }));
}

/**
 * The email skills of the person who owns this verified number: their personal agent's skills and nobody else's.
 * Empty when the platform is not configured or the number has no account.
 */
export async function emailSkillsForPhone(phone: string, db?: Queryable): Promise<EmailSkillSummary[]> {
  const agent = await personalAgentForPhone(phone, db);
  return agent ? emailSkillSummaries(agent.id, db) : [];
}

const MODE_TEXT: Record<ActivationMode, string> = {
  paused: "Paused (it is not handling mail)",
  shadow: "Shadow mode (it logs what it would do and sends nothing)",
  live: "Live",
};

const SETUP_TEXT: Record<AuthoringState, string> = {
  draft: "Draft, not set up yet",
  researching: "Studying your examples, not started",
  needs_answers: "Waiting for your answers, not started",
  ready_for_review: "Waiting for your review, not started",
  approved: "Approved, not started",
};

function counts({ forward, review, skip }: DecisionCounts): string {
  if (forward + review + skip === 0) return "no mail decided";
  return `${forward} forward, ${review} review, ${skip} skip`;
}

/**
 * The one-line status WhatsApp shows for an email skill, for example
 * "Live, version 2. Last 24 hours: 3 forward, 1 review, 8 skip." Built from the stored state only, never from model text.
 */
export function emailSkillStatus(skill: Pick<EmailSkillSummary, "authoringState" | "mode" | "versionNumber" | "last24h">): string {
  if (skill.mode === null) return `${SETUP_TEXT[skill.authoringState]}.`;
  const version = skill.versionNumber === null ? "" : `, version ${skill.versionNumber}`;
  const revision = skill.authoringState === "approved" ? "" : " A newer revision is waiting in the dashboard.";
  return `${MODE_TEXT[skill.mode]}${version}. Last 24 hours: ${counts(skill.last24h)}.${revision}`;
}
