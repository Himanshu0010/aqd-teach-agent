import { store } from "@/lib/store";
import { toView } from "@/lib/runner";

export async function GET(_req: Request, ctx: RouteContext<"/api/runs/[id]">) {
  const { id } = await ctx.params;
  const run = store.runs.get(id);
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
  return Response.json(toView(run));
}
