import { requireOwner } from "@/lib/api-auth";
import { takeOverRun } from "@/lib/runs";

export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]/takeover">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "run", id);
  if (user instanceof Response) return user;
  const run = await takeOverRun(id);
  if (!run) return Response.json({ error: "The browser is unavailable or the agent is still starting." }, { status: 409 });
  return Response.json(run, { headers: { "cache-control": "no-store" } });
}
