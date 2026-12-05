// The signed-in person's personal agent: the profile, a summary of what it holds, and what the deployment can do.
// Provisions the agent on first use and mirrors the person's taught browser procedures into its catalog.
import { json, withOwner } from "@/lib/platform/api";
import { agentView } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function GET(req: Request) {
  return withOwner(
    req,
    async ({ db, agent, isOperator, isGmailOwner, browserProcedures }) => json(await agentView(db, agent, { isOperator, isGmailOwner, browserProcedureIds: [...browserProcedures.keys()] })),
    { syncBrowserSkills: true },
  );
}
