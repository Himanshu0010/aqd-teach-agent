// The agent's skills: GET lists browser skills (with the link into the existing browser flow) and email skills; POST
// creates an email skill and starts the agent interpreting it in the same transaction, so a skill never exists
// without its first research run.
import { CreateSkillInput } from "@/lib/platform/contracts";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { withTransaction } from "@/lib/platform/db";
import { recordGoalTurn } from "@/lib/platform/owner/record";
import { startResearch } from "@/lib/platform/research";
import { createEmailSkill } from "@/lib/platform/skills";
import { emailSkillDetail, skillList, type SkillListResponse } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function GET(req: Request) {
  return withOwner(
    req,
    async ({ db, agent, browserProcedures }) => json({ skills: await skillList(db, agent.id, browserProcedures) } satisfies SkillListResponse),
    { syncBrowserSkills: true },
  );
}

export async function POST(req: Request) {
  return withOwner(req, async ({ db, agent, actor }) => {
    const input = await readJsonBody(req, CreateSkillInput);
    const skill = await withTransaction(db, async (client) => {
      const created = await createEmailSkill(client, agent.id, input, actor);
      await startResearch(client, { agentId: agent.id, skillId: created.id, actor });
      return created;
    });
    // What the owner told the agent goes in their conversation log once the skill exists; a failure to log never fails the create.
    await recordGoalTurn(db, skill, { narration: true });
    return json(await emailSkillDetail(db, agent, skill.id), 201);
  });
}
