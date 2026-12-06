// Updates: GET ?before=<cursor>&limit=<n> lists what the agent has sent its owner on its own, newest first, each with what became of it
// (queued, sent, unknown, failed, or suppressed with the reason), and how it reaches them (the channel, the address they verified, the
// code that is waiting, what today's limit has used). A verification code is never in it. Only the caller's own agent is read.
import * as v from "valibot";
import { json, withOwner } from "@/lib/platform/api";
import { isNoticeCursor } from "@/lib/platform/owner/notices";
import { noticesView } from "@/lib/platform/owner/updates-view";

export const runtime = "nodejs";

const Query = v.strictObject({
  before: v.optional(v.pipe(v.string(), v.check(isNoticeCursor, "Not a cursor from a previous page."))),
  limit: v.optional(v.pipe(v.string(), v.regex(/^\d{1,3}$/), v.transform(Number), v.minValue(1), v.maxValue(100))),
});

export async function GET(req: Request) {
  return withOwner(req, async ({ db, agent, user }) => {
    const params: Record<string, string> = {};
    for (const [key, value] of new URL(req.url).searchParams) if (value !== "") params[key] = value;
    const query = v.parse(Query, params);
    return json(await noticesView(db, agent.id, user.phone, { ...(query.limit === undefined ? {} : { limit: query.limit }), ...(query.before === undefined ? {} : { before: query.before }) }));
  });
}
