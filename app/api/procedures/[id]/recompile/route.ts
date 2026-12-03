// Rebuild a procedure's instructions from its saved demo (steps + narration). Takes a while: one LLM run.
import { recompile } from "@/lib/procedures";
import { isSafeId } from "@/lib/store";

export const maxDuration = 300;

export async function POST(_req: Request, ctx: RouteContext<"/api/procedures/[id]/recompile">) {
  const { id } = await ctx.params;
  if (!isSafeId(id)) return Response.json({ error: "Bad procedure id" }, { status: 400 });
  try {
    return Response.json(await recompile(id));
  } catch (e) {
    return Response.json({ error: String((e as Error).message || e) }, { status: 500 });
  }
}
