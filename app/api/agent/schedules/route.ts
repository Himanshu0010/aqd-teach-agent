// Updates: GET lists what the agent comes back about on its own, the system schedules (the daily digest, the weekly review, the reminder
// that mail is held, the nudge when a shadow skill looks ready) and the reminders that are waiting, with the times in the owner's zone.
// PATCH { id, enabled?, localTime? } pauses, resumes or moves one of the agent's own schedules (a reminder is cancelled and made again
// instead). Answers with the whole list. Only the caller's own agent is read or changed; another owner's id is as missing as one that never existed.
import * as v from "valibot";
import { Uuid } from "@/lib/platform/contracts";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { updateSystemSchedule } from "@/lib/platform/owner/schedules";
import { schedulesView } from "@/lib/platform/owner/updates-view";

export const runtime = "nodejs";

const Patch = v.pipe(
  v.strictObject({
    id: Uuid,
    enabled: v.optional(v.boolean()),
    /** Minutes since local midnight (0 to 1439). */
    localTime: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1439))),
  }),
  v.check((input) => input.enabled !== undefined || input.localTime !== undefined, "Provide enabled or localTime to change."),
);

export async function GET(req: Request) {
  return withOwner(req, async ({ db, agent }) => json(await schedulesView(db, agent.id)));
}

export async function PATCH(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const { id, ...patch } = await readJsonBody(req, Patch);
    await updateSystemSchedule(db, agent.id, id, {
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.localTime === undefined ? {} : { localTime: patch.localTime }),
    });
    return json(await schedulesView(db, agent.id));
  });
}
