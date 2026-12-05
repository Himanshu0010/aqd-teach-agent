// Confirms a suggestion: POST turns a pending entry (something the agent proposed that the owner never wrote, such as an address
// from a message they forwarded) into one that is in force, if there is room for it. Until then no model has seen it. Answers
// with memory as it is now. An entry that is not pending (already confirmed, deleted, or another owner's) is 404.
import { json, withOwner } from "@/lib/platform/api";
import { confirmMemory } from "@/lib/platform/owner/memory";
import { memoryView } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function POST(req: Request, ctx: RouteContext<"/api/agent/memory/[id]/confirm">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent }) => {
    await confirmMemory(db, agent.id, id);
    return json(await memoryView(db, agent.id));
  });
}
