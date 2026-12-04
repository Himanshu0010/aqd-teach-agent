import { stopRun } from "@/lib/runs";
import { requireOwner } from "@/lib/api-auth";

export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]/stop">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "run", id);
  if (user instanceof Response) return user;
  const view = await stopRun(id);
  if (!view) return Response.json({ error: "Run not found" }, { status: 404 });
  return Response.json(view);
}
