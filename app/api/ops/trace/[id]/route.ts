// GET /api/ops/trace/[id]: what one trace id, row id, Message-ID or job reference led to, as one timeline, or an agent's recent traces
// (lib/platform/ops.ts `opsTrace`). Read-only and content-free; off (404) unless AQD_OPS_TOKEN is set, and 401 without the bearer token
// (lib/platform/ops-http.ts). Nothing found is a 404 too, once the token was right.
import { opsTrace } from "@/lib/platform/ops";
import { opsRoute } from "@/lib/platform/ops-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: RouteContext<"/api/ops/trace/[id]">) {
  const { id } = await ctx.params;
  return opsRoute(req, "/api/ops/trace/[id]", async (db) => {
    const trace = await opsTrace(db, id);
    return trace.kind === "not_found" ? null : trace;
  });
}
