// Re-timing the agent's repeating schedules when the owner's time zone changes (docs/platform/PERSONAL_LAYER.md, "Integration").
//
// A series keeps its wall time ("09:00 every working day") and `next_run_at` is that wall time resolved in the owner's zone. The
// sweep works the next occurrence out from the zone as it is when a schedule fires, so a stored `next_run_at` is only wrong for
// the one occurrence that was computed under the old zone: the daily digest of a person who moved from Dubai to London would still
// arrive at 09:00 Dubai time, 05:00 for them, until it had run once. The profile calls this in the transaction that changes the zone,
// so a schedule is never seen in the new zone with a time of the old one, and a failure leaves the zone as it was.
//
// This file imports nothing of the profile or of the schedules (it is imported by the profile, which schedules.ts imports):
// the zone and the owner's weekend are passed in.
import type { Weekday } from "../contracts";
import type { Queryable } from "../db";
import { nextOccurrence, recurrenceOf, type ScheduleShape } from "./time";

type SeriesRow = { id: string; kind: string; repeat: ScheduleShape["repeat"]; local_time: number; weekday: number | null; created_by: "system" | "owner"; next_run_at: Date };

/**
 * Moves the next run of each of the agent's active series (system schedules, and reminders the owner asked to repeat) to its next
 * occurrence after `now` in `zone`. A one-off reminder is left alone: it is an instant the owner named ("tomorrow at 9" was
 * read in the zone they had then). So is a schedule that is paused, done or cancelled, and one that is due now (its occurrence
 * was made in the old zone, and the sweep says it and works the next one out in the new zone). Returns how many were moved.
 *
 * Scoped to one agent, and meant to run inside the transaction that changed the zone.
 */
export async function retimeSchedules(tx: Queryable, input: { agentId: string; zone: string; weekend: readonly Weekday[]; now?: Date }): Promise<number> {
  const now = input.now ?? new Date();
  const { rows } = await tx.query<SeriesRow>(
    `select id, kind, repeat, local_time, weekday, created_by, next_run_at from agent_schedules
     where agent_id = $1 and status = 'active' and repeat is not null and local_time is not null and next_run_at > $2
     order by id
     for update`,
    [input.agentId, now],
  );
  let moved = 0;
  for (const row of rows) {
    const recurrence = recurrenceOf({ kind: row.kind, repeat: row.repeat, localTime: row.local_time, weekday: row.weekday, createdBy: row.created_by }, input.weekend);
    if (recurrence === null) continue;
    const next = nextOccurrence(recurrence, now, input.zone);
    if (next.getTime() === row.next_run_at.getTime()) continue;
    await tx.query("update agent_schedules set next_run_at = $3, updated_at = $4 where id = $1 and agent_id = $2", [row.id, input.agentId, next, now]);
    moved++;
  }
  return moved;
}
