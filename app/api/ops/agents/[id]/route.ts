// GET /api/ops/agents/[id]: one agent by its id or its owner's id (lib/platform/ops.ts `opsAgent`): skills with mode and version, schedules,
// memory counts, pending notices, last activity and recent traces; the owner masked, no names, titles or text. Off (404) unless AQD_OPS_TOKEN
// is set, and 401 without the bearer token (lib/platform/ops-http.ts).
import { opsAgent } from "@/lib/platform/ops";
import { opsRoute } from "@/lib/platform/ops-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: RouteContext<"/api/ops/agents/[id]">) {
  const { id } = await ctx.params;
  return opsRoute(req, "/api/ops/agents/[id]", (db) => opsAgent(db, id));
}
