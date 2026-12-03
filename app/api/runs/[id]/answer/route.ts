// The person's reply to a question: POST { text: string }. 409 when the run is not waiting for a person.
import { answer } from "@/lib/runs";
import { isSafeId } from "@/lib/store";

export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]/answer">) {
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => null)) as { text?: unknown } | null;
  if (!isSafeId(id)) return Response.json({ error: "Run not found" }, { status: 404 });
  if (typeof body?.text !== "string" || !body.text.trim()) return Response.json({ error: "text is required." }, { status: 400 });
  if (!(await answer(id, body.text.trim()))) return Response.json({ error: "This run is not waiting for an answer." }, { status: 409 });
  return Response.json({ ok: true });
}
