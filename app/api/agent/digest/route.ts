// The digest the dashboard's "Today" card shows: GET ?period=day|week. `day` (the default) is what the agent did on the owner's
// local day so far, `week` the last seven days with the weekly view's additions (rules that decided nothing, the senders of
// mail that matched no rule, a suggestion for each skill, how long each shadow skill has been shadowing). Everything is counted
// by the database and worded by code: no model writes it, and reading it sends nothing. Only the caller's own agent is read, and
// only what it did: a held message is its subject, the sender's domain and the reason, never its text or the sender's address.
import * as v from "valibot";
import { json, withOwner } from "@/lib/platform/api";
import { buildDigestView, type DigestPeriod } from "@/lib/platform/owner/digest";

export const runtime = "nodejs";

const Query = v.strictObject({ period: v.optional(v.picklist(["day", "week"])) });

export async function GET(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const params: Record<string, string> = {};
    for (const [key, value] of new URL(req.url).searchParams) if (value !== "") params[key] = value;
    const query = v.parse(Query, params);
    const period: DigestPeriod = query.period ?? "day";
    return json(await buildDigestView(db, agent.id, period));
  });
}
