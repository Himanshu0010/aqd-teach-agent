// One memory entry: PATCH { text } rewrites it (what the owner types is their own word, so a suggestion they edit is confirmed by
// editing it); DELETE removes it, which is also how a suggestion is dismissed. Both answer with memory as it is now. Another
// owner's entry is as missing as one that never existed (404).
import { MemoryEditInput } from "@/lib/platform/contracts";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { deleteMemory, editMemory, MemoryNotFoundError } from "@/lib/platform/owner/memory";
import { recordMemoryTurn } from "@/lib/platform/owner/record";
import { memoryView } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function PATCH(req: Request, ctx: RouteContext<"/api/agent/memory/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent }) => {
    const input = await readJsonBody(req, MemoryEditInput);
    const entry = await editMemory(db, agent.id, id, input.text);
    await recordMemoryTurn(db, agent.id, entry.text);
    return json(await memoryView(db, agent.id));
  });
}

export async function DELETE(req: Request, ctx: RouteContext<"/api/agent/memory/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent }) => {
    if (!(await deleteMemory(db, agent.id, id))) throw new MemoryNotFoundError();
    return json(await memoryView(db, agent.id));
  });
}
