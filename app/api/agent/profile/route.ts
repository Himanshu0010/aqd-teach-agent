// You: GET answers with what the agent knows about the owner (the profile, each value with where it came from) and how it
// reaches them (the notification settings); PATCH { fields?: { key: value | null }, settings?: { ... } } changes them. A string
// sets a profile value and null clears it. The fields and the settings are applied together or not at all, so a refused
// setting (email before it is verified) does not leave the profile half changed. A dashboard write is the owner's own word: it
// is kept as a `profile` turn in their conversation log.
import { ProfilePatchInput } from "@/lib/platform/contracts";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { withTransaction } from "@/lib/platform/db";
import { updateOwnerSettings, updateProfileFromDashboard } from "@/lib/platform/owner/profile";
import { profileView } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function GET(req: Request) {
  return withOwner(req, async ({ db, agent }) => json(await profileView(db, agent.id)));
}

export async function PATCH(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const input = await readJsonBody(req, ProfilePatchInput);
    await withTransaction(db, async (tx) => {
      if (input.settings !== undefined) await updateOwnerSettings(tx, agent.id, input.settings);
      if (input.fields !== undefined) await updateProfileFromDashboard(tx, agent.id, input.fields);
    });
    return json(await profileView(db, agent.id));
  });
}
