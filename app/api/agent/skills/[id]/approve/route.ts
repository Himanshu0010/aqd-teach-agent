// Sign-off: POST { runId, revision, digest } approves the reviewed manual as the skill's next immutable version. The
// digest is the one the research view showed; the server recomputes it from the stored manual, the approved
// destinations, the evaluator, and the agent's current capabilities, and refuses (409) if anything moved since.
import { ApproveInput } from "@/lib/platform/contracts";
import { json, readJsonBody, requireEmailSkill, withOwner } from "@/lib/platform/api";
import { getActivation } from "@/lib/platform/activations";
import { enqueueJob } from "@/lib/platform/jobs";
import { refreshSkillRecallSafely } from "@/lib/platform/owner/recall";
import { recordApprovalTurn } from "@/lib/platform/owner/record";
import { EVALUATOR_VERSION } from "@/lib/platform/policy";
import { getResearchRun } from "@/lib/platform/research";
import { approveVersion, ResearchRunNotFoundError } from "@/lib/platform/skills";
import { versionView } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function POST(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/approve">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    const skill = await requireEmailSkill(db, agent.id, id);
    const body = await readJsonBody(req, ApproveInput);
    // A run of another skill or another owner is as missing as one that never existed, whatever state the skill is in.
    if ((await getResearchRun(db, agent.id, id, body.runId)) === null) throw new ResearchRunNotFoundError();
    const version = await approveVersion(db, {
      agentId: agent.id,
      skillId: id,
      runId: body.runId,
      revision: body.revision,
      expectedDigest: body.digest,
      approvedBy: actor,
      evaluatorVersion: EVALUATOR_VERSION,
    });
    // Fresh simulation (read-only): classify the held-out examples with the pinned model under the new version and
    // record drift against the saved decisions and the owner's labels. Idempotent per version.
    await enqueueJob(db, { kind: "replay.fresh", agentId: agent.id, refId: version.id, payload: { versionId: version.id } });
    // The approval goes in the owner's conversation log (rendered by the system, not their words). Never fails the approval.
    await recordApprovalTurn(db, skill, version);
    // What the next skill's research can say "last time you said..." about. Rebuilt from the approved version; never fails the approval.
    await refreshSkillRecallSafely(db, agent.id, id);
    return json(versionView(version, await getActivation(db, agent.id, id)), 201);
  });
}
