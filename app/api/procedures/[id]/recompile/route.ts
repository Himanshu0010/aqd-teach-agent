// Rebuild a procedure's instructions from its saved demo (steps + narration). Takes a while: one LLM run.
// 404: no such session. 409: it has nothing to rebuild from. 500: the model failed (the message says why).
import { CompileInputError, ProcedureConflictError, ProcedureNotFoundError, recompile } from "@/lib/procedures";
import { isSafeId } from "@/lib/store";

export const maxDuration = 300;

export async function POST(_req: Request, ctx: RouteContext<"/api/procedures/[id]/recompile">) {
  const { id } = await ctx.params;
  if (!isSafeId(id)) return Response.json({ error: "Bad procedure id" }, { status: 400 });
  try {
    return Response.json(await recompile(id));
  } catch (e) {
    const error = String((e as Error).message || e);
    if (e instanceof ProcedureNotFoundError) return Response.json({ error }, { status: 404 });
    if (e instanceof ProcedureConflictError || e instanceof CompileInputError) return Response.json({ error }, { status: 409 });
    return Response.json({ error }, { status: 500 });
  }
}
