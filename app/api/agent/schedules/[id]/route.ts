// One reminder. POST to the id `new` adds one: { at, note, repeat? }, where `at` is a time as the owner would say it ("in 2h", "tomorrow 9am",
// "2026-11-10 09:00", read in their own zone) and `repeat` is daily, weekdays or weekly. The same rules as asking on WhatsApp: at least five minutes
// ahead and at most ninety days, at most twenty waiting, a note that passes the secrets check, and the same note at the same minute is the reminder
// already there (200 instead of 201). DELETE cancels a reminder of the caller's own; a reminder that is not theirs, has been said, or never
// existed is 404, and the agent's own schedules are paused from PATCH /api/agent/schedules, not deleted.
import * as v from "valibot";
import { json, ApiError, readJsonBody, withOwner } from "@/lib/platform/api";
import { cancelOwnerReminder, createOwnerReminder, recordReminderTurn } from "@/lib/platform/owner/reminders";
import { scheduleView } from "@/lib/platform/owner/updates-view";
import { ownerZone } from "@/lib/platform/owner/profile";

export const runtime = "nodejs";

const NewReminder = v.strictObject({
  at: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  note: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000)),
  repeat: v.optional(v.nullable(v.picklist(["daily", "weekdays", "weekly"]))),
});

export async function POST(req: Request, ctx: RouteContext<"/api/agent/schedules/[id]">) {
  const { id } = await ctx.params;
  // A forget after the owner pressed "Add" refuses the reminder: there is no turn to compare with until it has been made.
  const startedAt = new Date();
  return withOwner(req, async ({ db, agent }) => {
    if (id !== "new") throw new ApiError(404, "not_found", "That schedule was not found.");
    const input = await readJsonBody(req, NewReminder);
    const result = await createOwnerReminder(db, { agentId: agent.id, at: input.at, note: input.note, repeat: input.repeat ?? null, startedAt });
    await recordReminderTurn(db, result);
    return json(scheduleView(result.reminder, result.zone), result.created ? 201 : 200);
  });
}

export async function DELETE(req: Request, ctx: RouteContext<"/api/agent/schedules/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent }) => {
    const cancelled = await cancelOwnerReminder(db, agent.id, id);
    return json(scheduleView(cancelled, await ownerZone(db, agent.id)));
  });
}
