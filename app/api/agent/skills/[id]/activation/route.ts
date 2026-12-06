// Start, shadow, live, or pause: POST { mode, versionId, allowedRecipients?, dailyCap? } sets the skill's activation to
// an approved version. Shadow only logs what the skill would do. Going live needs the destinations the owner confirms,
// a subset of the version's approved recipients. Answers with the activation, whose `generation` bumps on every change.
import { ActivationInput } from "@/lib/platform/contracts";
import { ApiError, json, readJsonBody, requireEmailSkill, withOwner } from "@/lib/platform/api";
import { getActivation, setActivation } from "@/lib/platform/activations";
import { refreshSkillRecallSafely } from "@/lib/platform/owner/recall";
import { recordActivationTurn } from "@/lib/platform/owner/record";
import { ensureDefaultSchedules } from "@/lib/platform/owner/schedules";
import { log } from "@/lib/log";
import { failureFields } from "@/lib/platform/owner/turns";
import { getVersion } from "@/lib/platform/skills";
import { activationView } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function POST(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/activation">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    const skill = await requireEmailSkill(db, agent.id, id);
    const body = await readJsonBody(req, ActivationInput);
    // A version of another skill or another owner is as missing as one that never existed.
    const version = await getVersion(db, agent.id, body.versionId);
    if (version === null || version.skillId !== id) throw new ApiError(404, "not_found", "Version not found.");
    const previous = await getActivation(db, agent.id, id);
    const activation = await setActivation(db, {
      agentId: agent.id,
      skillId: id,
      mode: body.mode,
      versionId: body.versionId,
      allowedRecipients: body.allowedRecipients,
      dailyCap: body.dailyCap,
      actor,
    });
    // A change of mode (or of the version it runs) goes in the owner's conversation log, rendered by the system. Never fails the change.
    await recordActivationTurn(db, skill, {
      mode: activation.mode,
      versionId: activation.versionId,
      version: version.version,
      previous: previous === null ? null : { mode: previous.mode, versionId: previous.versionId },
    });
    // The skill's recall says which mode it is in: rebuilt on every change. Never fails the change.
    await refreshSkillRecallSafely(db, agent.id, id);
    // The first skill that runs (shadow or live) gives the agent its default schedules: the daily digest and the rest. Best-effort, like
    // the log above: the worker also gives them to any agent that is running and lacks them, so a failure here is only a delay.
    if (activation.mode !== "paused") {
      try {
        await ensureDefaultSchedules(db, agent.id);
      } catch (error) {
        log.warn("schedules.defaults_failed", failureFields(error));
      }
    }
    log.info("activation.changed", {
      skillId: id,
      versionId: activation.versionId,
      mode: activation.mode,
      previousMode: previous?.mode ?? null,
      generation: activation.generation,
      recipients: activation.allowedRecipients.length,
      dailyCap: activation.dailyCap,
    });
    return json(await activationView(db, agent.id, activation));
  });
}
