import { approve } from "@/lib/runner";

export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]/approve">) {
  const { id } = await ctx.params;
  const { ok } = (await req.json().catch(() => ({}))) as { ok?: boolean };
  if (!approve(id, !!ok)) return Response.json({ error: "This run is not waiting for approval" }, { status: 409 });
  return Response.json({ ok: !!ok });
}
