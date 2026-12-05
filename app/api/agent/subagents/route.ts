// Specialist subagents on the agent. GET shows the vetted templates and what is attached (what each can read, in which
// stages, for which skills); POST attaches one: { templateId, displayName, allowedStages, skillIds }. `skillIds: null`
// (the default) serves every skill.
import { AttachSubagentInput } from "@/lib/platform/contracts";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { attachSubagent, listAttachments, listTemplates } from "@/lib/platform/subagents";
import { skillTitles, subagentTemplateView, subagentView, type SubagentsResponse } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function GET(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const [attachments, titles] = await Promise.all([listAttachments(db, agent.id), skillTitles(db, agent.id)]);
    const templates = listTemplates();
    return json({
      templates: templates.map((template) => subagentTemplateView(template, attachments.some((attachment) => attachment.templateId === template.id))),
      attachments: attachments.map((attachment) => subagentView(attachment, templates, titles)),
    } satisfies SubagentsResponse);
  });
}

export async function POST(req: Request) {
  return withOwner(req, async ({ db, agent, actor }) => {
    const input = await readJsonBody(req, AttachSubagentInput);
    const attachment = await attachSubagent(db, agent.id, input, actor);
    return json(subagentView(attachment, listTemplates(), await skillTitles(db, agent.id)), 201);
  });
}
