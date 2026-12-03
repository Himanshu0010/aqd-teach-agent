import { stopRun } from "@/lib/runs";
import { isSafeId } from "@/lib/store";

export async function POST(_req: Request, ctx: RouteContext<"/api/runs/[id]/stop">) {
  const { id } = await ctx.params;
  const view = isSafeId(id) ? await stopRun(id) : undefined;
  if (!view) return Response.json({ error: "Run not found" }, { status: 404 });
  return Response.json(view);
}
