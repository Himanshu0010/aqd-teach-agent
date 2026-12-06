// Owner-scoped activity: what the agent decided with incoming mail, how its research runs are going, and mail it kept
// but did not decide on (mail that arrived while its skill was paused, a message ID reused with different content).
// Items carry the sender and subject of a message for context, never its text.
import { ActivationMode, DecisionAction, EffectStatus, isUuid, ResearchStatus } from "./contracts";
import type { Queryable } from "./db";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_ERROR_LENGTH = 300;
const MODES: readonly string[] = ActivationMode.options;
const ACTIONS: readonly string[] = DecisionAction.options;
/**
 * The status filter's value for a research run whose manual was approved as a version. Such a run keeps its status
 * (`ready_for_review`), so the filter derives it: `approved` matches only those runs, and `ready_for_review` only the rest.
 */
export const RUN_APPROVED_STATUS = "approved";
export type ActivityStatus = EffectStatus | ResearchStatus | typeof RUN_APPROVED_STATUS;
export const ACTIVITY_STATUSES: readonly ActivityStatus[] = [...EffectStatus.options, ...ResearchStatus.options, RUN_APPROVED_STATUS];
const STATUSES: readonly string[] = ACTIVITY_STATUSES;
const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

type ItemBase = {
  id: string;
  /** When it happened: a decision's creation, or a research run's last status change. */
  at: Date;
  /** Pass the last item's cursor as `before` to read the next page. */
  cursor: string;
  skillId: string;
  skillTitle: string;
};

export type DecisionActivity = ItemBase & {
  kind: "decision";
  mode: ActivationMode;
  action: DecisionAction;
  /** The rule that decided, or null when a guard or the default did. */
  ruleId: string | null;
  recipient: string | null;
  reason: string;
  versionNumber: number;
  /** Who the message was from and its subject; never its text. */
  from: { address: string; name: string };
  subject: string;
  /** The outbound effect this decision created, if any (live mode only). */
  effect: { id: string; status: EffectStatus } | null;
};

export type ResearchActivity = ItemBase & {
  kind: "research";
  status: ResearchStatus;
  revision: number;
  /** A short failure message, when the run failed. */
  error: string | null;
  /** The version approved from this run's manual, or null. The run itself stays `ready_for_review`. */
  approvedVersion: number | null;
};

/** Why a message was kept without a decision: nothing decides mail that arrives while the skill is paused, and a reused ID is for a person to read. */
export type HeldReason = "arrived_while_paused" | "message_id_reused";

/**
 * A message the agent received for this skill and did not decide on. It is stored with its sender and subject and appears
 * here instead of vanishing: nothing was forwarded for it, and resuming the skill does not process it, since a delayed
 * message never becomes live because of a later start. The owner still has the original.
 */
export type HeldActivity = ItemBase & {
  kind: "held";
  reason: HeldReason;
  mode: ActivationMode;
  versionNumber: number;
  from: { address: string; name: string };
  subject: string;
};

export type ActivityItem = DecisionActivity | ResearchActivity | HeldActivity;

/** How far back held mail counts toward the owner's attention: the same seven days the text of mail is kept. */
export const HELD_WINDOW_DAYS = 7;

export const ACTIVITY_KINDS = ["decision", "research", "held"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export type ActivityFilter = {
  skillId?: string;
  /** Decisions made in this mode. Research items have no mode, so they are left out. */
  mode?: ActivationMode;
  /**
   * A decision's effect status or a research run's status (or `approved`, a run whose manual was approved). `failed` and
   * `cancelled` exist for both; `kind` tells them apart.
   */
  status?: ActivityStatus;
  /** Only decisions, only research runs, or only held mail. Without it all are listed. */
  kind?: ActivityKind;
  /** Decisions with this outcome. Research runs and held mail have none, so they are left out. */
  action?: DecisionAction;
  /** At most 200; defaults to 50. */
  limit?: number;
  /** The `cursor` of the last item of the previous page. */
  before?: string;
};

type ActivityRow = {
  kind: "decision" | "research" | "held";
  id: string;
  at: Date;
  cursor: string;
  skill_id: string;
  skill_title: string;
  mode: ActivationMode | null;
  action: DecisionAction | null;
  rule_id: string | null;
  recipient: string | null;
  reason: string | null;
  version_number: number | null;
  from_address: string | null;
  from_name: string | null;
  subject: string | null;
  effect_id: string | null;
  effect_status: EffectStatus | null;
  run_status: ResearchStatus | null;
  revision: number | null;
  error: string | null;
  held_reason: HeldReason | null;
  approved_version: number | null;
};

const CURSOR_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

// Mail the agent kept for a skill and did not decide on: it arrived while the skill was paused (no job is queued then), or
// it reused a message ID with different content (stored as a conflict, no job). A decision is recorded for everything else
// that is admitted, including the mail whose decision job failed (decide.ts, `recordFailedDecisions`).
const HELD_SQL = `not exists (select 1 from decisions d where d.event_id = e.id)
     and ((e.status = 'admitted' and e.mode = 'paused') or e.status = 'duplicate_conflict')`;
const HELD_REASON_SQL = `case when e.status = 'duplicate_conflict' then 'message_id_reused' else 'arrived_while_paused' end`;

// One statement over all three sources. Each branch is filtered by agent, pages with the cursor, and takes at most `limit`
// rows from its own index before the merge, so a long history is not read in full. Timestamps are formatted to the
// microsecond for the cursor, because a JavaScript Date would round them and a page boundary could skip rows.
const ACTIVITY_SQL = `
select * from (
  (select 'decision' as kind, d.id, d.created_at as at,
          to_char(d.created_at at time zone 'UTC', ${CURSOR_FORMAT}) as cursor,
          d.skill_id, s.title as skill_title, d.mode, d.action, d.rule_id, d.recipient, d.reason,
          v.version as version_number,
          e.mail -> 'from' ->> 'address' as from_address, e.mail -> 'from' ->> 'name' as from_name, e.mail ->> 'subject' as subject,
          o.id as effect_id, o.status as effect_status,
          null::text as run_status, null::int as revision, null::text as error, null::text as held_reason, null::int as approved_version
   from decisions d
   join skills s on s.id = d.skill_id and s.agent_id = d.agent_id
   join skill_versions v on v.id = d.version_id and v.agent_id = d.agent_id
   join inbound_events e on e.id = d.event_id and e.agent_id = d.agent_id
   left join lateral (
     select effect.id, effect.status from outbox_effects effect
     where effect.decision_id = d.id and effect.agent_id = d.agent_id
     order by effect.created_at desc, effect.id desc limit 1
   ) o on true
   where d.agent_id = $1
     and ($2::uuid is null or d.skill_id = $2)
     and ($3::text is null or d.mode = $3)
     and ($4::text is null or o.status = $4)
     and ($5::timestamptz is null or (d.created_at, d.id) < ($5::timestamptz, $6::uuid))
     and ($8::text is null or $8 = 'decision')
     and ($9::text is null or d.action = $9)
   order by d.created_at desc, d.id desc
   limit $7)
  union all
  (select 'research', r.id, r.updated_at,
          to_char(r.updated_at at time zone 'UTC', ${CURSOR_FORMAT}),
          r.skill_id, s.title, null, null, null, null, null, null, null, null, null, null, null,
          r.status, r.revision, r.error, null, approved.version
   from research_runs r
   join skills s on s.id = r.skill_id and s.agent_id = r.agent_id
   left join lateral (
     select v.version from skill_versions v
     where v.research_run_id = r.id and v.agent_id = r.agent_id
     order by v.version limit 1
   ) approved on true
   where r.agent_id = $1
     and ($2::uuid is null or r.skill_id = $2)
     and $3::text is null
     and ($4::text is null or (case when approved.version is not null then '${RUN_APPROVED_STATUS}' else r.status end) = $4)
     and ($5::timestamptz is null or (r.updated_at, r.id) < ($5::timestamptz, $6::uuid))
     and ($8::text is null or $8 = 'research')
     and $9::text is null
   order by r.updated_at desc, r.id desc
   limit $7)
  union all
  (select 'held', e.id, e.received_at,
          to_char(e.received_at at time zone 'UTC', ${CURSOR_FORMAT}),
          e.skill_id, s.title, e.mode, null, null, null, null,
          v.version,
          e.mail -> 'from' ->> 'address', e.mail -> 'from' ->> 'name', e.mail ->> 'subject',
          null, null, null, null, null,
          ${HELD_REASON_SQL}, null
   from inbound_events e
   join skills s on s.id = e.skill_id and s.agent_id = e.agent_id
   join skill_versions v on v.id = e.version_id and v.agent_id = e.agent_id
   where e.agent_id = $1
     and ${HELD_SQL}
     and ($2::uuid is null or e.skill_id = $2)
     and ($3::text is null or e.mode = $3)
     and $4::text is null
     and ($5::timestamptz is null or (e.received_at, e.id) < ($5::timestamptz, $6::uuid))
     and ($8::text is null or $8 = 'held')
     and $9::text is null
   order by e.received_at desc, e.id desc
   limit $7)
) activity
order by activity.at desc, activity.id desc
limit $7`;

/**
 * The agent's decisions and research runs, newest first, filtered and paged. A research run appears once, at its
 * latest status change. Everything is scoped to the agent; a malformed skill id matches nothing.
 */
export async function listActivity(db: Queryable, agentId: string, filter: ActivityFilter = {}): Promise<ActivityItem[]> {
  const limit = filter.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new RangeError(`limit must be an integer from 1 to ${MAX_LIMIT}.`);
  if (filter.mode !== undefined && !MODES.includes(filter.mode)) throw new Error(`Unknown mode "${filter.mode}".`);
  if (filter.status !== undefined && !STATUSES.includes(filter.status)) throw new Error(`Unknown status "${filter.status}".`);
  if (filter.kind !== undefined && !ACTIVITY_KINDS.includes(filter.kind)) throw new Error(`Unknown kind "${filter.kind}".`);
  if (filter.action !== undefined && !ACTIONS.includes(filter.action)) throw new Error(`Unknown action "${filter.action}".`);
  let before: [string, string] | [null, null] = [null, null];
  if (filter.before !== undefined) {
    const match = CURSOR.exec(filter.before);
    if (!match) throw new Error("Invalid activity cursor.");
    before = [match[1]!, match[2]!];
  }
  if (filter.skillId !== undefined && !isUuid(filter.skillId)) return [];

  const { rows } = await db.query<ActivityRow>(ACTIVITY_SQL, [
    agentId, filter.skillId ?? null, filter.mode ?? null, filter.status ?? null, before[0], before[1], limit, filter.kind ?? null, filter.action ?? null,
  ]);
  return rows.map(toItem);
}

function toItem(row: ActivityRow): ActivityItem {
  const base = { id: row.id, at: row.at, cursor: `${row.cursor}|${row.id}`, skillId: row.skill_id, skillTitle: row.skill_title };
  if (row.kind === "research") {
    return { ...base, kind: "research", status: row.run_status!, revision: row.revision!, error: row.error?.slice(0, MAX_ERROR_LENGTH) ?? null, approvedVersion: row.approved_version };
  }
  if (row.kind === "held") {
    return {
      ...base,
      kind: "held",
      reason: row.held_reason!,
      mode: row.mode!,
      versionNumber: row.version_number!,
      from: { address: row.from_address ?? "", name: row.from_name ?? "" },
      subject: row.subject ?? "",
    };
  }
  return {
    ...base,
    kind: "decision",
    mode: row.mode!,
    action: row.action!,
    ruleId: row.rule_id,
    recipient: row.recipient,
    reason: row.reason!,
    versionNumber: row.version_number!,
    from: { address: row.from_address ?? "", name: row.from_name ?? "" },
    subject: row.subject ?? "",
    effect: row.effect_id === null ? null : { id: row.effect_id, status: row.effect_status! },
  };
}

/** How many messages of the agent are held in the last HELD_WINDOW_DAYS days (see HeldActivity). */
export async function countHeldMail(db: Queryable, agentId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `select count(*)::int as n from inbound_events e
     where e.agent_id = $1 and ${HELD_SQL} and e.received_at > now() - $2 * interval '1 day'`,
    [agentId, HELD_WINDOW_DAYS],
  );
  return rows[0]!.n;
}

/**
 * Decisions in the last HELD_WINDOW_DAYS days that sent a live message to the owner for review: a message the agent would
 * not forward on its own, and the owner has to look at. Shadow reviews are not counted, since nothing real depends on them.
 */
export async function countLiveReviews(db: Queryable, agentId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from decisions where agent_id = $1 and mode = 'live' and action = 'review' and created_at > now() - $2 * interval '1 day'",
    [agentId, HELD_WINDOW_DAYS],
  );
  return rows[0]!.n;
}
