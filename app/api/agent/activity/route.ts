// What the agent did: decisions (with the sender and subject of the message, never its text) and research run status
// changes, newest first. GET ?skill=<id>&mode=<shadow|live|paused>&status=<effect or run status>&before=<cursor>&limit=<n>.
// Empty parameters are ignored. A skill that is not the caller's matches nothing.
import * as v from "valibot";
import { ActivationMode, EffectStatus, ResearchStatus } from "@/lib/platform/contracts";
import { listActivity } from "@/lib/platform/activity";
import { json, withOwner } from "@/lib/platform/api";
import { activityItem, type ActivityResponse } from "@/lib/platform/views";

export const runtime = "nodejs";

const DEFAULT_LIMIT = 50;
// The cursor format listActivity hands out: a microsecond UTC timestamp and the item's id.
const CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const Query = v.strictObject({
  skill: v.optional(v.pipe(v.string(), v.maxLength(100))),
  mode: v.optional(ActivationMode),
  status: v.optional(v.picklist([...EffectStatus.options, ...ResearchStatus.options])),
  before: v.optional(v.pipe(v.string(), v.regex(CURSOR, "Not a cursor from a previous page."))),
  limit: v.optional(v.pipe(v.string(), v.regex(/^\d{1,3}$/), v.transform(Number), v.minValue(1), v.maxValue(200))),
});

export async function GET(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const params: Record<string, string> = {};
    for (const [key, value] of new URL(req.url).searchParams) if (value !== "") params[key] = value;
    const query = v.parse(Query, params);
    const limit = query.limit ?? DEFAULT_LIMIT;
    const items = (
      await listActivity(db, agent.id, { skillId: query.skill, mode: query.mode, status: query.status, before: query.before, limit })
    ).map(activityItem);
    return json({ items, next: items.length === limit ? (items[items.length - 1]?.cursor ?? null) : null } satisfies ActivityResponse);
  });
}
