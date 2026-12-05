// The owner's answers, in one go: POST { answers: { questionId: choiceId | text }, recipients: [{ id, address, label }],
// runId? }. The answers apply to the skill's newest run unless `runId` names one (a run that is no longer the newest is
// refused). The agent writes the next revision of the manual from them.
import * as v from "valibot";
import { AnswersInput, Uuid } from "@/lib/platform/contracts";
import { json, readJsonBody, requireEmailSkill, withOwner } from "@/lib/platform/api";
import { recordAnswersTurn } from "@/lib/platform/owner/record";
import { askedQuestionsOf, latestResearchRun, submitAnswers } from "@/lib/platform/research";
import { ResearchRunNotFoundError } from "@/lib/platform/skills";
import { researchView } from "@/lib/platform/views";

export const runtime = "nodejs";

const Body = v.strictObject({ runId: v.optional(Uuid), ...AnswersInput.entries });

export async function POST(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/answers">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    await requireEmailSkill(db, agent.id, id);
    const body = await readJsonBody(req, Body);
    const runId = body.runId ?? (await latestResearchRun(db, agent.id, id))?.id;
    if (runId === undefined) throw new ResearchRunNotFoundError();
    const run = await submitAnswers(db, { agentId: agent.id, skillId: id, runId, answers: body.answers, recipients: body.recipients, actor });
    // The owner's answers, read next to the questions they answered, in their conversation log. Never fails the submit.
    await recordAnswersTurn(db, { agentId: agent.id, skillId: id, runId: run.id, answers: body.answers, questions: askedQuestionsOf(run) });
    return json(await researchView(db, agent, run));
  });
}
