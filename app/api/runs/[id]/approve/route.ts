// The person's decision on a pending approval: POST { ok: boolean }. 409 when the run is not waiting for one.
import { approve } from "@/lib/runs";
import { requireOwner } from "@/lib/api-auth";

export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]/approve">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "run", id);
  if (user instanceof Response) return user;
  const body = (await req.json().catch(() => null)) as { ok?: unknown } | null;
  if (typeof body?.ok !== "boolean") return Response.json({ error: "ok (true or false) is required." }, { status: 400 });
  if (!(await approve(id, body.ok))) return Response.json({ error: "This run is not waiting for an approval." }, { status: 409 });
  return Response.json({ ok: true });
}
