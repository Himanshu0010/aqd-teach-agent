import { getRunView } from "@/lib/runs";
import { isSafeId } from "@/lib/store";

export async function GET(_req: Request, ctx: RouteContext<"/api/runs/[id]">) {
  const { id } = await ctx.params;
  const view = isSafeId(id) ? await getRunView(id) : undefined;
  if (!view) return Response.json({ error: "Run not found" }, { status: 404 });
  return Response.json(view);
}
