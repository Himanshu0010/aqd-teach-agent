// Email for updates, step two: POST { code } with the six digits that were sent. A right code makes the address the owner's notification
// address (and lets them choose email as their channel); a wrong one uses one of five tries, and the fifth uses the code up. Answers with the
// profile, so the dashboard shows the verified address.
import * as v from "valibot";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { verifyEmailCode } from "@/lib/platform/owner/email-verification";
import { profileView } from "@/lib/platform/views";

export const runtime = "nodejs";

const Body = v.strictObject({ code: v.pipe(v.string(), v.trim(), v.maxLength(20)) });

export async function POST(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const { code } = await readJsonBody(req, Body);
    await verifyEmailCode(db, agent.id, code);
    return json(await profileView(db, agent.id));
  });
}
