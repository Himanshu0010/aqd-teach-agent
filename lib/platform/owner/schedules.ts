// How the agent comes back to its owner on its own (docs/platform/PERSONAL_LAYER.md, `schedules.ts`): the system schedules every
// agent with a running skill gets (a daily digest, a weekly review, a reminder that mail is held, a nudge when a shadow skill
// looks ready), the reminders the owner asked for, the sweep that finds what is due, and the `schedule.run` job that says it.
//
// An occurrence runs exactly once. The sweep takes due schedules with `for update skip locked`, moves each one on to its next
// occurrence and queues one `schedule.run` job for the occurrence it was due for, all in one transaction, so two workers sweeping
// at the same moment divide the schedules between them and never queue the same occurrence twice (the job's `ref_id`,
// `scheduleId:occurrence`, is the second lock). A series that fell behind (a worker that was down) does not replay what it missed:
// an occurrence more than six hours late is skipped, and the next one is computed from now. A one-off reminder is still said, late.
//
// All times are the owner's wall clock in their zone, so "09:00" stays 09:00 across a daylight saving change (time.ts).
//
// Traces (docs/platform/ARCHITECTURE.md, "Logs and traces"): a one-off reminder's occurrence runs under the trace of the turn that
// asked for it, so "remind me at 5" can be followed from the WhatsApp message to the notice that said it; every occurrence of a
// series gets a trace of its own (enqueueJob makes one), since a daily digest is not the consequence of whatever created it.
//
// The handler decides whether and where to say it, in this order: what there is to say (nothing: record nothing); who to say it
// to (no usable handle: record it as suppressed, so the dashboard shows it); quiet hours (an occurrence that is not `exact` waits
// until they end, by handing the job back with a later `run_after`); the daily cap (a one-off waits for tomorrow, a series skips
// this one). What it says is built in code (schedule-content.ts); what leaves is a notice (notices.ts).
//
// Logs: `schedule.due` (the sweep queued an occurrence), `schedule.ran` (its notices were recorded), `schedule.held` (quiet hours or
// the daily cap: the job comes back later), `schedule.skipped` (with the reason: missed, paused, cancelled, gone, daily_cap,
// nothing_to_say) and `schedule.updated`. Ids, kinds, times and codes: never a reminder's note.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { currentTraceId, log, newTraceId, withLogContext } from "../../log";
import { getAgent } from "../agents";
import { isUuid, parseJobPayload, type Weekday } from "../contracts";
import { inTransaction, withTransaction, type Queryable } from "../db";
import { deferJob, enqueueJob, type Job } from "../jobs";
import { dashboardHomeUrl } from "../whatsapp";
import { buildDigestFacts, renderDigest } from "./digest";
import { insertNotice, queueOwnerNotice, resolveDestination, startOfLocalDay, type QueueNoticeResult } from "./notices";
import { getOwnerSettings, ownerZone } from "./profile";
import { buildScheduleContent } from "./schedule-content";
import { afterQuietHours, firstWorkingWeekday, formatLocalDate, isQuiet, localParts, nextOccurrence, recurrenceOf, wallTimeToInstant } from "./time";

export type ScheduleKind = "daily_digest" | "weekly_review" | "review_reminder" | "shadow_check" | "reminder";
export type SystemScheduleKind = Exclude<ScheduleKind, "reminder">;
export type ScheduleStatus = "active" | "paused" | "done" | "cancelled";
export type ScheduleRepeat = "daily" | "weekdays" | "weekly";

export type Schedule = {
  id: string;
  agentId: string;
  kind: ScheduleKind;
  status: ScheduleStatus;
  repeat: ScheduleRepeat | null;
  /** Minutes since the owner's local midnight; null for a one-off. */
  localTime: number | null;
  /** For a weekly schedule: 0 Sunday to 6 Saturday. A system weekly review follows the owner's weekend instead (see `recurrenceOf`). */
  weekday: number | null;
  /** Said at exactly this time even in quiet hours: what the owner asked for by the minute. */
  exact: boolean;
  /** The words of a reminder, as the owner wrote them. */
  note: string | null;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  runs: number;
  createdBy: "system" | "owner";
  sourceTurnId: string | null;
  createdAt: Date;
};

export type ScheduleRow = {
  id: string;
  agent_id: string;
  kind: ScheduleKind;
  status: ScheduleStatus;
  repeat: ScheduleRepeat | null;
  local_time: number | null;
  weekday: number | null;
  exact: boolean;
  note: string | null;
  next_run_at: Date | null;
  last_run_at: Date | null;
  runs: number;
  created_by: "system" | "owner";
  source_turn_id: string | null;
  created_at: Date;
};

export const SCHEDULE_COLUMNS = "id, agent_id, kind, status, repeat, local_time, weekday, exact, note, next_run_at, last_run_at, runs, created_by, source_turn_id, created_at";

export const toSchedule = (row: ScheduleRow): Schedule => ({
  id: row.id,
  agentId: row.agent_id,
  kind: row.kind,
  status: row.status,
  repeat: row.repeat,
  localTime: row.local_time,
  weekday: row.weekday,
  exact: row.exact,
  note: row.note,
  nextRunAt: row.next_run_at,
  lastRunAt: row.last_run_at,
  runs: row.runs,
  createdBy: row.created_by,
  sourceTurnId: row.source_turn_id,
  createdAt: row.created_at,
});

/** A schedule change that is refused. The message is written for the owner. */
export class ScheduleError extends Error {
  override name = "ScheduleError";
  constructor(
    readonly code: "not_found" | "not_system" | "invalid_time",
    message: string,
  ) {
    super(message);
  }
}

/** The system schedules and when each fires (PERSONAL_LAYER.md, PR D): in the owner's local time, on their working days where it says so. */
export const SYSTEM_SCHEDULES: Readonly<Record<SystemScheduleKind, { repeat: ScheduleRepeat; localTime: number }>> = Object.freeze({
  daily_digest: { repeat: "weekdays", localTime: 9 * 60 },
  weekly_review: { repeat: "weekly", localTime: 9 * 60 + 30 },
  review_reminder: { repeat: "weekdays", localTime: 14 * 60 },
  shadow_check: { repeat: "daily", localTime: 10 * 60 },
});

export const SYSTEM_KINDS = Object.keys(SYSTEM_SCHEDULES) as SystemScheduleKind[];

/** A series occurrence this much later than it was due is skipped, not said (a worker that was down must not wake the owner with yesterday's digest). */
export const MISSED_AFTER_MS = 6 * 60 * 60_000;
/** The most a one-off can be pushed back by the daily cap before it is recorded as suppressed instead. */
const MAX_CAP_DEFER_MS = 3 * 24 * 60 * 60_000;
const DEFAULT_SWEEP_LIMIT = 20;

// `recurrenceOf` lives in time.ts (the profile re-times schedules when the owner's zone changes, and schedules.ts imports the profile);
// it is re-exported here, where it was first defined.
export { recurrenceOf };

// ---------------------------------------------------------------------------------------------------------------
// Reading

export async function getSchedule(db: Queryable, agentId: string, scheduleId: string): Promise<Schedule | null> {
  if (!isUuid(scheduleId)) return null;
  const { rows } = await db.query<ScheduleRow>(`select ${SCHEDULE_COLUMNS} from agent_schedules where id = $1 and agent_id = $2`, [scheduleId, agentId]);
  return rows[0] ? toSchedule(rows[0]) : null;
}

/** The agent's system schedules (in their usual order) and the reminders that are still waiting (soonest first). Another agent's are never in it. */
export async function listSchedules(db: Queryable, agentId: string): Promise<Schedule[]> {
  const { rows } = await db.query<ScheduleRow>(
    `select ${SCHEDULE_COLUMNS} from agent_schedules where agent_id = $1 and (created_by = 'system' or status = 'active')`,
    [agentId],
  );
  const order = (schedule: Schedule): number => (schedule.createdBy === "system" ? SYSTEM_KINDS.indexOf(schedule.kind as SystemScheduleKind) : SYSTEM_KINDS.length);
  return rows
    .map(toSchedule)
    .sort((a, b) => order(a) - order(b) || (a.nextRunAt?.getTime() ?? Infinity) - (b.nextRunAt?.getTime() ?? Infinity) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------------------------------------------
// The default schedules

/**
 * Gives the agent its system schedules once it has an email skill running (shadow or live), and returns the kinds it created.
 * Nothing is created before then, and an owner's choice survives: a schedule that is already there (paused, or moved to another
 * time) is left alone. Safe to call again and from two places at once (the unique index decides).
 */
export async function ensureDefaultSchedules(db: Queryable, agentId: string, options: { now?: Date } = {}): Promise<SystemScheduleKind[]> {
  const now = options.now ?? new Date();
  const running = await db.query("select 1 from activations where agent_id = $1 and mode in ('shadow', 'live') limit 1", [agentId]);
  if (running.rowCount === 0) return [];
  const [zone, settings] = await Promise.all([ownerZone(db, agentId), getOwnerSettings(db, agentId)]);
  const created: SystemScheduleKind[] = [];
  for (const kind of SYSTEM_KINDS) {
    const { repeat, localTime } = SYSTEM_SCHEDULES[kind];
    const weekday = repeat === "weekly" ? firstWorkingWeekday(settings.weekend) : null;
    const next = nextOccurrence({ repeat, localTime, ...(weekday === null ? {} : { weekday }), weekend: settings.weekend }, now, zone);
    const { rowCount } = await db.query(
      `insert into agent_schedules (agent_id, kind, status, repeat, local_time, weekday, exact, created_by, next_run_at, created_at, updated_at, trace_id)
       values ($1, $2, 'active', $3, $4, $5, false, 'system', $6, $7, $7, $8)
       on conflict (agent_id, kind) where created_by = 'system' do nothing`,
      [agentId, kind, repeat, localTime, weekday, next, now, currentTraceId()],
    );
    if (rowCount === 1) created.push(kind);
  }
  return created;
}

/**
 * Gives every agent that has a skill running and lacks a system schedule its defaults. The activation route does this when a skill
 * starts; this sweep is for agents that were running before schedules existed, and for a route that could not. At most `limit` agents a pass.
 */
export async function ensureDefaultSchedulesForAll(db: Queryable, options: { now?: Date; limit?: number } = {}): Promise<number> {
  const { rows } = await db.query<{ agent_id: string }>(
    `select a.agent_id from (select distinct agent_id from activations where mode in ('shadow', 'live')) a
     where (select count(*) from agent_schedules s where s.agent_id = a.agent_id and s.created_by = 'system') < $1
     limit $2`,
    [SYSTEM_KINDS.length, options.limit ?? 50],
  );
  let created = 0;
  for (const row of rows) created += (await ensureDefaultSchedules(db, row.agent_id, options.now === undefined ? {} : { now: options.now })).length;
  return created;
}

export type SchedulePatch = {
  /** `false` pauses it; `true` starts it again from its next occurrence. */
  enabled?: boolean;
  /** Minutes since local midnight. */
  localTime?: number;
};

/**
 * Pauses, resumes or moves one of the agent's system schedules (a reminder is cancelled and made again instead). The next occurrence is
 * worked out again from now when the schedule is running and its time or state changed.
 */
export async function updateSystemSchedule(db: Queryable, agentId: string, scheduleId: string, patch: SchedulePatch, options: { now?: Date } = {}): Promise<Schedule> {
  const now = options.now ?? new Date();
  if (patch.localTime !== undefined && (!Number.isInteger(patch.localTime) || patch.localTime < 0 || patch.localTime > 1439)) {
    throw new ScheduleError("invalid_time", "A time of day is from 00:00 to 23:59.");
  }
  if (!isUuid(scheduleId)) throw new ScheduleError("not_found", "That schedule was not found.");
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<ScheduleRow>(`select ${SCHEDULE_COLUMNS} from agent_schedules where id = $1 and agent_id = $2 for update`, [scheduleId, agentId]);
    if (!rows[0]) throw new ScheduleError("not_found", "That schedule was not found.");
    const current = toSchedule(rows[0]);
    if (current.createdBy !== "system") throw new ScheduleError("not_system", "A reminder cannot be changed. Cancel it and add another.");
    const status: ScheduleStatus = patch.enabled === undefined ? current.status : patch.enabled ? "active" : "paused";
    const localTime = patch.localTime ?? current.localTime;
    const moved = localTime !== current.localTime;
    let next = current.nextRunAt;
    if (status === "active" && (current.status !== "active" || moved || next === null)) {
      const [zone, settings] = await Promise.all([ownerZone(tx, agentId), getOwnerSettings(tx, agentId)]);
      const recurrence = recurrenceOf({ ...current, localTime }, settings.weekend);
      next = recurrence === null ? current.nextRunAt : nextOccurrence(recurrence, now, zone);
    }
    const updated = await tx.query<ScheduleRow>(
      `update agent_schedules set status = $3, local_time = $4, next_run_at = $5, updated_at = $6 where id = $1 and agent_id = $2 returning ${SCHEDULE_COLUMNS}`,
      [scheduleId, agentId, status, localTime, next, now],
    );
    log.info("schedule.updated", { scheduleId, scheduleKind: current.kind, status, previousStatus: current.status, moved });
    return toSchedule(updated.rows[0]!);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The due sweep

export type SweepCounts = {
  /** Occurrences queued as `schedule.run` jobs. */
  enqueued: number;
  /** Series occurrences that were too late to say and were skipped. */
  skipped: number;
};

/**
 * Finds the schedules that are due and queues what they are due for, in one transaction. For each (oldest due first, at most
 * `limit`): the schedule is locked (`for update skip locked`, so a second sweeper at the same moment takes others), moved on to its
 * next occurrence after now (`next_run_at`, `runs`, `last_run_at`), and one `schedule.run` job is queued for the occurrence it was
 * due for, with `ref_id = scheduleId:occurrence`. A one-off reminder becomes `done` once its job is queued. A series occurrence more
 * than six hours late is skipped: it is moved on and nothing is queued.
 */
export async function sweepDueSchedules(db: pg.Pool, options: { now?: Date; limit?: number } = {}): Promise<SweepCounts> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? DEFAULT_SWEEP_LIMIT;
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<ScheduleRow & { trace_id: string | null }>(
      `select ${SCHEDULE_COLUMNS}, trace_id from agent_schedules
       where status = 'active' and next_run_at <= $1
       order by next_run_at, id
       limit $2
       for update skip locked`,
      [now, limit],
    );
    const owners = new Map<string, { zone: string; weekend: readonly Weekday[] }>();
    const counts: SweepCounts = { enqueued: 0, skipped: 0 };
    for (const row of rows) {
      const schedule = toSchedule(row);
      const due = schedule.nextRunAt!;
      let owner = owners.get(schedule.agentId);
      if (owner === undefined) {
        owner = { zone: await ownerZone(tx, schedule.agentId), weekend: (await getOwnerSettings(tx, schedule.agentId)).weekend };
        owners.set(schedule.agentId, owner);
      }
      const recurrence = recurrenceOf(schedule, owner.weekend);
      if (recurrence !== null && now.getTime() - due.getTime() > MISSED_AFTER_MS) {
        await tx.query("update agent_schedules set next_run_at = $3, updated_at = $4 where id = $1 and agent_id = $2", [schedule.id, schedule.agentId, nextOccurrence(recurrence, now, owner.zone), now]);
        log.info("schedule.skipped", { scheduleId: schedule.id, agentId: schedule.agentId, scheduleKind: schedule.kind, reason: "missed", lateMs: now.getTime() - due.getTime() });
        counts.skipped++;
        continue;
      }
      const occurrence = due.toISOString();
      // A one-off is said under the trace of the turn that asked for it; a series occurrence gets a new trace. The `schedule.due` and
      // `job.enqueued` lines are written under that trace too (the sweep serves no request of its own), so `logs --trace` finds them.
      const traceId = recurrence === null && row.trace_id !== null ? row.trace_id : (currentTraceId() ?? newTraceId());
      await withLogContext({ traceId, agentId: schedule.agentId }, async () => {
        log.info("schedule.due", { scheduleId: schedule.id, agentId: schedule.agentId, scheduleKind: schedule.kind, occurrence, repeats: recurrence !== null });
        await enqueueJob(tx, { kind: "schedule.run", agentId: schedule.agentId, refId: `${schedule.id}:${occurrence}`, payload: { scheduleId: schedule.id, occurrence }, traceId });
      });
      if (recurrence === null) {
        await tx.query("update agent_schedules set status = 'done', runs = runs + 1, last_run_at = $3, updated_at = $3 where id = $1 and agent_id = $2", [schedule.id, schedule.agentId, now]);
      } else {
        await tx.query(
          "update agent_schedules set next_run_at = $3, runs = runs + 1, last_run_at = $4, updated_at = $4 where id = $1 and agent_id = $2",
          [schedule.id, schedule.agentId, nextOccurrence(recurrence, now, owner.zone), now],
        );
      }
      counts.enqueued++;
    }
    return counts;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// "Send today's digest now"

/**
 * Sends the owner their digest for the local day so far, now, for testing: it ignores quiet hours (the owner asked) and the
 * "nothing to say" rule (a quiet day is still a message, so the channel can be seen working) but not the daily cap, so it cannot be
 * used to flood the owner. Goes through the same ledger and destination as a scheduled digest. Returns what the notice did.
 */
export async function sendDigestNow(db: Queryable, agentId: string, options: { now?: Date } = {}): Promise<Exclude<QueueNoticeResult, { status: "gone" }>> {
  const now = options.now ?? new Date();
  const [zone, destination] = await Promise.all([ownerZone(db, agentId), resolveDestination(db, agentId)]);
  const facts = await buildDigestFacts(db, agentId, { from: startOfLocalDay(now, zone), to: now });
  const home = dashboardHomeUrl();
  const rendered = renderDigest(facts, { channel: destination.channel === "email" ? "email" : "whatsapp", localDate: formatLocalDate(now, zone), ...(home === undefined ? {} : { dashboardUrl: home }) });
  return queueOwnerNotice(db, {
    agentId,
    kind: "daily_digest",
    dedupeKey: `digest_now:${agentId}:${randomUUID()}`,
    subject: rendered.subject,
    body: rendered.body,
    destination,
    now,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The `schedule.run` job

export type ScheduleRunOptions = { now?: () => Date };

/** Tomorrow, at the minute of the day quiet hours end: where a one-off that the daily cap held back goes. */
function tomorrowAt(now: Date, zone: string, minutes: number): Date {
  const tomorrow = localParts(new Date(startOfLocalDay(now, zone).getTime() + 25 * 60 * 60_000), zone);
  return wallTimeToInstant({ year: tomorrow.year, month: tomorrow.month, day: tomorrow.day, hour: Math.floor(minutes / 60), minute: minutes % 60 }, zone);
}

/**
 * Runs one occurrence: says what the schedule has to say, to the owner, if it may be said now. Everything is scoped to the job's agent.
 * Returns `done` in every case: a held occurrence is handed back to the queue with a later `run_after` (without spending an attempt),
 * and running the same occurrence again records nothing more (the dedupe key is the occurrence).
 */
export async function handleScheduleRun(db: pg.Pool, job: Job, options: ScheduleRunOptions = {}): Promise<"done"> {
  if (job.kind !== "schedule.run") throw new Error(`handleScheduleRun cannot run a ${job.kind} job.`);
  const { scheduleId, occurrence } = parseJobPayload("schedule.run", job.payload);
  const now = (options.now ?? (() => new Date()))();
  const schedule = await getSchedule(db, job.agentId, scheduleId);
  const skipped = (reason: string) => {
    log.info("schedule.skipped", { scheduleId, scheduleKind: schedule?.kind ?? null, occurrence, reason });
    return "done" as const;
  };
  // Cancelled or paused after the occurrence was queued: the owner no longer wants it. A one-off is `done` from the moment it was queued.
  if (schedule === null) return skipped("gone");
  if (schedule.status === "paused" || schedule.status === "cancelled") return skipped(schedule.status);
  if (schedule.status === "done" && schedule.kind !== "reminder") return skipped("done");

  const agent = await getAgent(db, job.agentId);
  if (agent === null) return skipped("no_agent");
  const [settings, zone, destination] = await Promise.all([getOwnerSettings(db, agent.id), ownerZone(db, agent.id), resolveDestination(db, agent.id)]);
  const occurredAt = new Date(occurrence);
  const contents = await buildScheduleContent({
    db,
    agentId: agent.id,
    scheduleId: schedule.id,
    kind: schedule.kind,
    note: schedule.note,
    occurrence: occurredAt,
    now,
    zone,
    recurrence: recurrenceOf(schedule, settings.weekend),
    channel: destination.channel === "email" ? "email" : "whatsapp",
  });
  // A quiet result (nothing happened, nothing is waiting) records nothing.
  if (contents.length === 0) return skipped("nothing_to_say");

  // Quiet hours wait for their end, unless the owner asked for this minute. With nowhere to send it there is nothing to disturb.
  const quiet = { start: settings.quietStart, end: settings.quietEnd };
  if (destination.channel !== "none" && !schedule.exact && isQuiet(now, zone, quiet)) {
    const until = afterQuietHours(now, zone, quiet);
    log.info("schedule.held", { scheduleId, scheduleKind: schedule.kind, occurrence, reason: "quiet_hours", heldUntil: until });
    await deferJob(db, job, until);
    return "done";
  }

  const about = { scheduleId, scheduleKind: schedule.kind, occurrence, channel: destination.channel, notices: contents.length };
  for (const content of contents) {
    const input = { agentId: agent.id, scheduleId: schedule.id, kind: schedule.kind, dedupeKey: `${schedule.id}:${occurrence}${content.suffix}`, subject: content.subject, body: content.body, destination, now };
    const result = await queueOwnerNotice(db, input);
    if (result.status !== "capped") continue;
    // The cap holds a series occurrence back for good (the next one is a day or a week away), and a one-off until tomorrow, up to a limit.
    if (schedule.repeat !== null) return skipped("daily_cap");
    if (now.getTime() - occurredAt.getTime() > MAX_CAP_DEFER_MS) {
      const notice = await insertNotice(db, { ...input, channel: "none", destination: null, status: "suppressed", lastError: "daily_cap" });
      log.info("notice.suppressed", { noticeKind: schedule.kind, scheduleId, noticeId: notice?.id ?? null, reason: "daily_cap" });
      return skipped("daily_cap");
    }
    const until = tomorrowAt(now, zone, settings.quietEnd);
    log.info("schedule.held", { scheduleId, scheduleKind: schedule.kind, occurrence, reason: "daily_cap", heldUntil: until });
    await deferJob(db, job, until);
    return "done";
  }
  log.info("schedule.ran", about);
  return "done";
}
