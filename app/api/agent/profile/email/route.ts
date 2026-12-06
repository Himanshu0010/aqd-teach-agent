// Email for updates, step one: POST { address } sends a six-digit code to that address, which has to be typed back (see ./verify) before it can
// be used. At most three codes an hour; the code works for fifteen minutes and a new one replaces the last. It is the one message the agent
// sends to an address that is not proved yet, so it goes only to the address typed here. Answers with when the code runs out.
import * as v from "valibot";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { startEmailVerification } from "@/lib/platform/owner/email-verification";
import type { EmailChallengeView } from "@/lib/platform/owner/updates-view";

export const runtime = "nodejs";

const Body = v.strictObject({ address: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(320)) });

export async function POST(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const { address } = await readJsonBody(req, Body);
    const started = await startEmailVerification(db, agent.id, address);
    return json({ address: started.address, expiresAt: started.expiresAt.toISOString(), sendsLeft: started.sendsLeft } satisfies EmailChallengeView);
  });
}
