// One attached subagent: PATCH renames it, changes its stages or the skills it serves, or enables or disables it (any
// change bumps the agent's revision, so approvals reviewed before it must be reviewed again); DELETE removes it.
// Another owner's attachment is as missing as one that never existed (404).
import { UpdateAttachmentInput } from "@/lib/platform/contracts";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { listTemplates, removeAttachment, updateAttachment } from "@/lib/platform/subagents";
import { skillTitles, subagentView } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function PATCH(req: Request, ctx: RouteContext<"/api/agent/subagents/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    const input = await readJsonBody(req, UpdateAttachmentInput);
    const attachment = await updateAttachment(db, agent.id, id, input, actor);
    return json(subagentView(attachment, listTemplates(), await skillTitles(db, agent.id)));
  });
}

export async function DELETE(req: Request, ctx: RouteContext<"/api/agent/subagents/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    await removeAttachment(db, agent.id, id, actor);
    return json({ ok: true });
  });
}
