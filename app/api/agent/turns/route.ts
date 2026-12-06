// The owner's conversation log: everything they told their agent, on the dashboard or WhatsApp, newest first, with what the
// agent replied. GET ?q=<words>&kind=<goal|answers|approval|activation|message|memory|profile|reminder>&before=<cursor>&limit=<n>.
// `q` searches what they said and what the agent replied. Only the caller's own agent is read, and only what came after their
// last forget. Empty parameters are ignored.
import * as v from "valibot";
import { OwnerTurnKind } from "@/lib/platform/contracts";
import { json, withOwner } from "@/lib/platform/api";
import { isTurnCursor, listOwnerTurns } from "@/lib/platform/owner/turns";
import { turnView, type TurnsResponse } from "@/lib/platform/views";

export const runtime = "nodejs";

const DEFAULT_LIMIT = 30;

const Query = v.strictObject({
  // A NUL cannot be in a PostgreSQL text value at all: it would reach the search and fail there (22021) as a 500.
  q: v.optional(v.pipe(v.string(), v.maxLength(200), v.check((text) => !text.includes("\u0000"), "The search cannot contain a NUL character."))),
  kind: v.optional(OwnerTurnKind),
  before: v.optional(v.pipe(v.string(), v.check(isTurnCursor, "Not a cursor from a previous page."))),
  limit: v.optional(v.pipe(v.string(), v.regex(/^\d{1,3}$/), v.transform(Number), v.minValue(1), v.maxValue(100))),
});

export async function GET(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const params: Record<string, string> = {};
    for (const [key, value] of new URL(req.url).searchParams) if (value !== "") params[key] = value;
    const query = v.parse(Query, params);
    const limit = query.limit ?? DEFAULT_LIMIT;
    const items = (await listOwnerTurns(db, agent.id, { limit, before: query.before, kind: query.kind, query: query.q })).map(turnView);
    return json({ items, next: items.length === limit ? (items[items.length - 1]?.cursor ?? null) : null } satisfies TurnsResponse);
  });
}
