// The person's reply to a question: POST { text: string }. 409 when the run is not waiting for a person.
import { answer } from "@/lib/runs";
import { requireOwner } from "@/lib/api-auth";

export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]/answer">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "run", id);
  if (user instanceof Response) return user;
  const body = (await req.json().catch(() => null)) as { text?: unknown; checkpoint?: unknown } | null;
  if (typeof body?.text !== "string" || !body.text.trim()) return Response.json({ error: "text is required." }, { status: 400 });
  if (body.checkpoint !== undefined && typeof body.checkpoint !== "string") return Response.json({ error: "Invalid question reference." }, { status: 400 });
  if (!(await answer(id, body.text.trim(), body.checkpoint))) return Response.json({ error: "This question is no longer current." }, { status: 409 });
  return Response.json({ ok: true });
}
