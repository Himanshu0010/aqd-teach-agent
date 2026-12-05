// Owner-scoped activity: what the agent decided with incoming mail, and how its research runs are going.
// Items carry the sender and subject of a decided message for context, never its text.
import { ActivationMode, EffectStatus, isUuid, ResearchStatus, type DecisionAction } from "./contracts";
import type { Queryable } from "./db";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_ERROR_LENGTH = 300;
const MODES: readonly string[] = ActivationMode.options;
const STATUSES: readonly string[] = [...EffectStatus.options, ...ResearchStatus.options];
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
};

export type ActivityItem = DecisionActivity | ResearchActivity;

export const ACTIVITY_KINDS = ["decision", "research"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export type ActivityFilter = {
  skillId?: string;
  /** Decisions made in this mode. Research items have no mode, so they are left out. */
  mode?: ActivationMode;
  /** A decision's effect status or a research run's status. `failed` and `cancelled` exist for both; `kind` tells them apart. */
  status?: EffectStatus | ResearchStatus;
  /** Only decisions, or only research runs. Without it both are listed. */
  kind?: ActivityKind;
  /** At most 200; defaults to 50. */
  limit?: number;
  /** The `cursor` of the last item of the previous page. */
  before?: string;
};

type ActivityRow = {
  kind: "decision" | "research";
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
};

const CURSOR_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

// One statement over both sources. Each branch is filtered by agent, pages with the cursor, and takes at most `limit`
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
          null::text as run_status, null::int as revision, null::text as error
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
   order by d.created_at desc, d.id desc
   limit $7)
  union all
  (select 'research', r.id, r.updated_at,
          to_char(r.updated_at at time zone 'UTC', ${CURSOR_FORMAT}),
          r.skill_id, s.title, null, null, null, null, null, null, null, null, null, null, null,
          r.status, r.revision, r.error
   from research_runs r
   join skills s on s.id = r.skill_id and s.agent_id = r.agent_id
   where r.agent_id = $1
     and ($2::uuid is null or r.skill_id = $2)
     and $3::text is null
     and ($4::text is null or r.status = $4)
     and ($5::timestamptz is null or (r.updated_at, r.id) < ($5::timestamptz, $6::uuid))
     and ($8::text is null or $8 = 'research')
   order by r.updated_at desc, r.id desc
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
  let before: [string, string] | [null, null] = [null, null];
  if (filter.before !== undefined) {
    const match = CURSOR.exec(filter.before);
    if (!match) throw new Error("Invalid activity cursor.");
    before = [match[1]!, match[2]!];
  }
  if (filter.skillId !== undefined && !isUuid(filter.skillId)) return [];

  const { rows } = await db.query<ActivityRow>(ACTIVITY_SQL, [
    agentId, filter.skillId ?? null, filter.mode ?? null, filter.status ?? null, before[0], before[1], limit, filter.kind ?? null,
  ]);
  return rows.map(toItem);
}

function toItem(row: ActivityRow): ActivityItem {
  const base = { id: row.id, at: row.at, cursor: `${row.cursor}|${row.id}`, skillId: row.skill_id, skillTitle: row.skill_title };
  if (row.kind === "research") {
    return { ...base, kind: "research", status: row.run_status!, revision: row.revision!, error: row.error?.slice(0, MAX_ERROR_LENGTH) ?? null };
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
