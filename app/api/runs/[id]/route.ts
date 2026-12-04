import { getRunView } from "@/lib/runs";
import { requireOwner } from "@/lib/api-auth";

export async function GET(req: Request, ctx: RouteContext<"/api/runs/[id]">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "run", id);
  if (user instanceof Response) return user;
  const view = await getRunView(id);
  if (!view) return Response.json({ error: "Run not found" }, { status: 404 });
  return Response.json(view, { headers: { "cache-control": "no-store" } });
}
