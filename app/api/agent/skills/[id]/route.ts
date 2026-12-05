// One email skill: the draft, its newest research run, versions, activation, and bindings (GET); title and goal (PATCH).
import { UpdateSkillInput } from "@/lib/platform/contracts";
import { json, readJsonBody, requireEmailSkill, withOwner } from "@/lib/platform/api";
import { updateSkill } from "@/lib/platform/skills";
import { emailSkillDetail } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function GET(req: Request, ctx: RouteContext<"/api/agent/skills/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent }) => json(await emailSkillDetail(db, agent, id)));
}

export async function PATCH(req: Request, ctx: RouteContext<"/api/agent/skills/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    await requireEmailSkill(db, agent.id, id);
    const input = await readJsonBody(req, UpdateSkillInput);
    await updateSkill(db, agent.id, id, input, actor);
    return json(await emailSkillDetail(db, agent, id));
  });
}
