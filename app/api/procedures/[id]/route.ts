import { getProcedure } from "@/lib/procedures";

export async function GET(_req: Request, ctx: RouteContext<"/api/procedures/[id]">) {
  const { id } = await ctx.params;
  const detail = await getProcedure(id);
  if (!detail) return Response.json({ error: "Procedure not found" }, { status: 404 });
  return Response.json(detail);
}
