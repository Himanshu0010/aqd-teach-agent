// Start, shadow, live, or pause: POST { mode, versionId, allowedRecipients?, dailyCap? } sets the skill's activation to
// an approved version. Shadow only logs what the skill would do. Going live needs the destinations the owner confirms,
// a subset of the version's approved recipients. Answers with the activation, whose `generation` bumps on every change.
import { ActivationInput } from "@/lib/platform/contracts";
import { ApiError, json, readJsonBody, requireEmailSkill, withOwner } from "@/lib/platform/api";
import { setActivation } from "@/lib/platform/activations";
import { getVersion } from "@/lib/platform/skills";
import { activationView } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function POST(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/activation">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    await requireEmailSkill(db, agent.id, id);
    const body = await readJsonBody(req, ActivationInput);
    // A version of another skill or another owner is as missing as one that never existed.
    const version = await getVersion(db, agent.id, body.versionId);
    if (version === null || version.skillId !== id) throw new ApiError(404, "not_found", "Version not found.");
    const activation = await setActivation(db, {
      agentId: agent.id,
      skillId: id,
      mode: body.mode,
      versionId: body.versionId,
      allowedRecipients: body.allowedRecipients,
      dailyCap: body.dailyCap,
      actor,
    });
    return json(await activationView(db, agent.id, activation));
  });
}
