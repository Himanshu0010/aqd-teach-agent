// Forget everything: POST { confirm: true } clears what the agent remembers about the owner, with the same effect as FORGET ALL on
// WhatsApp: its memory, the profile fields, the summaries, the skill recalls and the whole conversation log, and the reminders
// are cancelled. Skills, approvals, activations and the audit trail stay. Anything written from words said before this moment is
// refused from now on. Answers with the counts of what was cleared.
import { ForgetInput } from "@/lib/platform/contracts";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { forgetEverything } from "@/lib/platform/owner/forget";
import type { ForgetResponse } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function POST(req: Request) {
  return withOwner(req, async ({ db, agent, actor }) => {
    await readJsonBody(req, ForgetInput);
    return json({ cleared: await forgetEverything(db, agent.id, actor) } satisfies ForgetResponse);
  });
}
