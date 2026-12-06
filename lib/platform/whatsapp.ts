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

/**
 * What became of the live forwards, read from each one's outbox effect: sent; still queued (waiting for the sender, or authorized and
 * being sent); outcome unknown (a send that never reported back); or not sent (stopped by the daily cap, a pause, the global stop or a
 * change of version or recipients, refused as failed, or cancelled). A live forward is only ever said to be forwarded once it was sent.
 */
export type ForwardOutcomes = { sent: number; queued: number; unknown: number; notSent: number };

export type EmailSkillSummary = {
  id: string;
  title: string;
  goal: string;
  authoringState: AuthoringState;
  /** The activation's mode, or null when the skill has never been activated. */
  mode: ActivationMode | null;
  /** The approved version the activation runs, or null when the skill has never been activated. */
  versionNumber: number | null;
  /**
   * Decisions made for this skill in the last 24 hours, split by the mode each was made in: what it did while live, and what it only
   * logged that it would have done while in shadow mode. A skill moved between the two within the day has both. `live.forward` counts
   * the live forward decisions; `liveForwards` says what became of them, since a decision to forward is not a sent email.
   */
  last24h: { live: DecisionCounts; shadow: DecisionCounts; liveForwards: ForwardOutcomes };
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
  live_forward: number;
  live_review: number;
  live_skip: number;
  forwards_sent: number;
  forwards_queued: number;
  forwards_unknown: number;
  forwards_not_sent: number;
  shadow_forward: number;
  shadow_review: number;
  shadow_skip: number;
};

// One statement for the whole catalog. The counts come from a lateral subquery per skill, so a skill with no activation
// or no decisions still appears (with zeros), and every table is joined on agent_id as well as its own key. A decision counts
// by the mode it was made in, not the skill's mode now: anything not made live only logged what it would have done. A live forward
// is split by the status of its outbox effect (decide.ts writes exactly one with the decision, so the join never repeats a decision):
// only a sent effect is a forwarded email; one suppressed (daily cap, pause, global stop, recipients), failed or cancelled, and a
// forward with no effect at all, was not sent.
const SUMMARIES_SQL = `
select s.id, s.title, s.goal, s.authoring_state, a.mode, v.version as version_number,
       coalesce(c.live_forward, 0) as live_forward, coalesce(c.live_review, 0) as live_review, coalesce(c.live_skip, 0) as live_skip,
       coalesce(c.forwards_sent, 0) as forwards_sent, coalesce(c.forwards_queued, 0) as forwards_queued,
       coalesce(c.forwards_unknown, 0) as forwards_unknown, coalesce(c.forwards_not_sent, 0) as forwards_not_sent,
       coalesce(c.shadow_forward, 0) as shadow_forward, coalesce(c.shadow_review, 0) as shadow_review, coalesce(c.shadow_skip, 0) as shadow_skip
from skills s
left join activations a on a.skill_id = s.id and a.agent_id = s.agent_id
left join skill_versions v on v.id = a.version_id and v.skill_id = s.id and v.agent_id = s.agent_id
left join lateral (
  select count(*) filter (where d.mode = 'live' and d.action = 'forward')::int as live_forward,
         count(*) filter (where d.mode = 'live' and d.action = 'forward' and o.status = 'sent')::int as forwards_sent,
         count(*) filter (where d.mode = 'live' and d.action = 'forward' and o.status in ('pending', 'authorized'))::int as forwards_queued,
         count(*) filter (where d.mode = 'live' and d.action = 'forward' and o.status = 'unknown')::int as forwards_unknown,
         count(*) filter (where d.mode = 'live' and d.action = 'forward'
                            and coalesce(o.status, 'none') not in ('sent', 'pending', 'authorized', 'unknown'))::int as forwards_not_sent,
         count(*) filter (where d.mode = 'live' and d.action = 'review')::int as live_review,
         count(*) filter (where d.mode = 'live' and d.action = 'skip')::int as live_skip,
         count(*) filter (where d.mode <> 'live' and d.action = 'forward')::int as shadow_forward,
         count(*) filter (where d.mode <> 'live' and d.action = 'review')::int as shadow_review,
         count(*) filter (where d.mode <> 'live' and d.action = 'skip')::int as shadow_skip
  from decisions d
  left join outbox_effects o on o.decision_id = d.id and o.agent_id = d.agent_id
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
    last24h: {
      live: { forward: row.live_forward, review: row.live_review, skip: row.live_skip },
      shadow: { forward: row.shadow_forward, review: row.shadow_review, skip: row.shadow_skip },
      liveForwards: { sent: row.forwards_sent, queued: row.forwards_queued, unknown: row.forwards_unknown, notSent: row.forwards_not_sent },
    },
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

// Each mode says in its own words whether the skill handles mail, so the reply around the status never has to (and never contradicts it).
const MODE_TEXT: Record<ActivationMode, string> = {
  paused: "Paused (it is not handling mail)",
  shadow: "Shadow mode (it logs what it would do and sends nothing)",
  live: "Live (it handles mail on its own)",
};

const SETUP_TEXT: Record<AuthoringState, string> = {
  draft: "Draft, not set up yet",
  researching: "Studying your examples, not started",
  needs_answers: "Waiting for your answers, not started",
  ready_for_review: "Waiting for your review, not started",
  approved: "Approved, not started",
};

const decided = ({ forward, review, skip }: DecisionCounts) => forward + review + skip > 0;

const forwards = (count: number, what: string) => `${count} ${count === 1 ? "forward" : "forwards"} ${what}`;

/**
 * The live decisions as done. A forward reads as forwarded only once its email was sent; the others say where they are (still queued,
 * outcome unknown, or not sent because the outbox stopped it or it failed), so a forward the outbox never sent never reads as done.
 */
function liveDay(live: DecisionCounts, { sent, queued, unknown, notSent }: ForwardOutcomes): string {
  const parts = [`${sent} forwarded`];
  if (queued > 0) parts.push(forwards(queued, "still queued"));
  if (unknown > 0) parts.push(forwards(unknown, "with an unknown outcome"));
  if (notSent > 0) parts.push(forwards(notSent, "not sent (stopped or failed)"));
  return [...parts, `${live.review} flagged for review`, `${live.skip} skipped`].join(", ");
}

/**
 * The day's decisions: what was done live, and what shadow mode only logged that it would have done, worded so that a shadow
 * decision never reads as done. A paused skill decides nothing, so whatever it decided in the day was before the pause.
 */
function lastDay({ live, shadow, liveForwards }: EmailSkillSummary["last24h"], mode: ActivationMode): string {
  const parts: string[] = [];
  if (decided(live)) parts.push(liveDay(live, liveForwards));
  if (decided(shadow)) parts.push(`would have forwarded ${shadow.forward}, flagged ${shadow.review} for review and skipped ${shadow.skip} (shadow mode, nothing sent)`);
  if (parts.length === 0) return "Last 24 hours: no mail decided.";
  return `Last 24 hours${mode === "paused" ? ", before it was paused" : ""}: ${parts.join("; ")}.`;
}

/**
 * The one-line status WhatsApp shows for an email skill, for example "Live (it handles mail on its own), version 2. Last 24 hours:
 * 3 forwarded, 1 flagged for review, 8 skipped." Built from the stored state only, never from model text.
 */
export function emailSkillStatus(skill: Pick<EmailSkillSummary, "authoringState" | "mode" | "versionNumber" | "last24h">): string {
  if (skill.mode === null) return `${SETUP_TEXT[skill.authoringState]}.`;
  const version = skill.versionNumber === null ? "" : `, version ${skill.versionNumber}`;
  const revision = skill.authoringState === "approved" ? "" : " A newer revision is waiting in the dashboard.";
  return `${MODE_TEXT[skill.mode]}${version}. ${lastDay(skill.last24h, skill.mode)}${revision}`;
}
