// Research for a skill: POST { action: 'start' } begins a new run (the agent interprets the goal), { action:
// 'confirm_scope', runId, scope } picks where the examples come from once the run is waiting for it, and { action:
// 'cancel', runId } stops a run that is still working. The scope is `{ source: { kind: 'import' } }` or
// `{ source: { kind: 'gmail', connectionId, query, after, before, maxMessages } }`; the bare source is accepted too.
import * as v from "valibot";
import { ResearchScopeInput, ResearchSource, Uuid } from "@/lib/platform/contracts";
import { json, readJsonBody, requireEmailSkill, withOwner } from "@/lib/platform/api";
import { recordGoalTurn } from "@/lib/platform/owner/record";
import { cancelResearch, confirmScope, startResearch } from "@/lib/platform/research";
import { researchView } from "@/lib/platform/views";

export const runtime = "nodejs";

const Scope = v.pipe(
  v.union([ResearchScopeInput, ResearchSource]),
  v.transform((scope): ResearchScopeInput => ("source" in scope ? scope : { source: scope })),
);

const Body = v.variant("action", [
  v.strictObject({ action: v.literal("start") }),
  v.strictObject({ action: v.literal("confirm_scope"), runId: Uuid, scope: Scope }),
  v.strictObject({ action: v.literal("cancel"), runId: Uuid }),
]);

export async function POST(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/research">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    const skill = await requireEmailSkill(db, agent.id, id);
    const body = await readJsonBody(req, Body);
    switch (body.action) {
      case "start": {
        const run = await startResearch(db, { agentId: agent.id, skillId: id, actor });
        // A skill that has a reviewed narration tells the agent its words again; the log keeps them once (skipIfSame).
        if (skill.intent.narration !== undefined) await recordGoalTurn(db, skill, { narration: true, runId: run.id, skipIfSame: true });
        return json(await researchView(db, agent, run), 201);
      }
      case "confirm_scope":
        return json(await researchView(db, agent, await confirmScope(db, { agentId: agent.id, skillId: id, runId: body.runId, scope: body.scope, actor })));
      case "cancel":
        return json(await researchView(db, agent, await cancelResearch(db, { agentId: agent.id, skillId: id, runId: body.runId, actor })));
    }
  });
}
