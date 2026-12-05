// One email skill: the draft, its newest research run, versions, activation, and bindings (GET); title and goal (PATCH).
import { UpdateSkillInput } from "@/lib/platform/contracts";
import { json, readJsonBody, requireEmailSkill, withOwner } from "@/lib/platform/api";
import { recordGoalTurn } from "@/lib/platform/owner/record";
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
    const skill = await updateSkill(db, agent.id, id, input, actor);
    // The words the owner changed (the title, the goal, or both), in their conversation log. Never fails the edit.
    await recordGoalTurn(db, skill, { only: [...(input.title === undefined ? [] : (["title"] as const)), ...(input.goal === undefined ? [] : (["goal"] as const))] });
    return json(await emailSkillDetail(db, agent, id));
  });
}
