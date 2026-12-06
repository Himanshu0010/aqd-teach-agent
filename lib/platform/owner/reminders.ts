// Reminders the owner asks for (docs/platform/PERSONAL_LAYER.md, "Owner reminders"): "remind me tomorrow at 9 to call Sam", said
// on WhatsApp (the chat model returns a `remind` decision, selection.ts) or added on the dashboard's Updates tab.
//
// A reminder is a row of `agent_schedules` of kind `reminder`, made by the owner and `exact` (said at the minute they asked for, quiet
// hours or not). It is the owner's own words, so it is held to what memory is held to: the note passes `refusalFor` (no secret, code
// or card number, nothing aimed at the agent), and one made by a turn that began before the owner's last forget is refused.
//
// The model only proposes the words and the time. Code reads the time in the owner's zone (time.ts) and decides:
// - what it cannot read, or that is already past, or closer than five minutes, or further than ninety days, is refused with a reply that says
//   which, in the owner's own clock;
// - at most twenty reminders wait at a time;
// - the same note at the same minute again is the reminder that is already there, not a second one.
//
// The owner can always see them (`REMINDERS`) and stop them (`CANCEL REMINDERS`, and the dashboard). `cancelOwnerReminders` is also what
// forgetting everything calls.
import * as v from "valibot";
import { currentTraceId, log } from "../../log";
import { isUuid } from "../contracts";
import { inTransaction, type Queryable } from "../db";
import { cancelJobs } from "../jobs";
import { OWNER_NOTICE_RETENTION_DAYS } from "../retention";
import { registerOwnerCommand, type OwnerCommand } from "./commands";
import { getOwnerSettings, ownerZone } from "./profile";
import { ownWordsCheck } from "./own-words";
import { cleanText, refusalFor } from "./refusals";
import { recurrenceOf, SCHEDULE_COLUMNS, toSchedule, type Schedule, type ScheduleRepeat, type ScheduleRow } from "./schedules";
import { formatLocal, localParts, nextOccurrence, parseWhen, whenProblem } from "./time";
import { recordOwnerTurnSafely } from "./turns";

export const REMINDER_NOTE_MAX = 500;
export const MAX_ACTIVE_REMINDERS = 20;
export const REMINDER_MIN_AHEAD_MS = 5 * 60_000;
export const REMINDER_MAX_AHEAD_MS = 90 * 24 * 60 * 60_000;

/** What a reminder's time may look like, as the owner is told when theirs cannot be read. */
export const TIME_FORMS = `"in 30m", "in 2h", "in 3d", "tomorrow 9am", "today 17:00", "monday 14:30", or a date and time such as 2026-11-10 09:00`;

const Repeat = v.picklist(["daily", "weekdays", "weekly"]);

export type ReminderErrorCode =
  | "empty"
  | "too_long"
  | "refused"
  | "not_own_words"
  | "unreadable_time"
  | "past"
  | "too_soon"
  | "too_far"
  | "too_many"
  | "invalid_repeat"
  | "forgotten"
  | "not_found";

/** A reminder that cannot be made (or found). The message is the reply the owner reads, in the owner's own words and clock, and never repeats a refused note. */
export class ReminderError extends Error {
  override name = "ReminderError";
  constructor(
    readonly code: ReminderErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type CreateReminderInput = {
  agentId: string;
  /** When, as the owner said it (parsed in their zone): "in 2h", "tomorrow 09:00", an ISO time. */
  at: string;
  note: string;
  repeat?: ScheduleRepeat | null;
  /**
   * The turn the owner said it in (WhatsApp). A turn that began before the owner's last forget makes no reminder, and neither does one
   * the forget deleted. The note was written by a model from that message, so an address, link or phone number in it that the owner
   * never wrote is refused (`not_own_words`): a reminder is said later, in the agent's own voice, and must not carry one of those in.
   */
  sourceTurnId?: string | null;
  /** The owner's own account phone, which counts as theirs without their saying it (see ownWordsCheck). Read when the note is checked. */
  phone?: string;
  /**
   * The message the note was worded from, as it arrived. When the turn for it could not be recorded (`sourceTurnId` is missing) this is
   * what the owner said, and the note is still checked against it: a failure to log a message must not be a way past the check. A note
   * with neither a turn nor a message is the owner's own typing (the dashboard) and is not checked.
   */
  message?: string;
  /**
   * When the request that asked for this began. A forget that happened at or after it refuses the reminder, whether or not a turn
   * was recorded for it (the dashboard records none until the reminder is made).
   */
  startedAt?: Date;
  now?: Date;
};

export type ReminderResult = {
  reminder: Schedule;
  /** False when the same note at the same minute was already there. */
  created: boolean;
  zone: string;
  /** The first time it will be said, as the owner reads it. */
  whenText: string;
};

/** Characters as the database counts them (an emoji is one). */
const characterCount = (text: string): number => Array.from(text).length;

/**
 * Makes a reminder for the owner, or says why it cannot be made (ReminderError, whose message is the reply). The checks and the
 * write are one unit under a lock on the agent's row: a forget (which updates that row) waits for a reminder in flight, and one
 * that starts after it sees the new `forgot_at`. Logs `reminder.created` (the schedule, how it repeats, how far ahead) or
 * `reminder.refused` (the refusal's code), never the note.
 */
export async function createOwnerReminder(db: Queryable, input: CreateReminderInput): Promise<ReminderResult> {
  try {
    const result = await createReminder(db, input);
    log.info("reminder.created", {
      scheduleId: result.reminder.id,
      created: result.created,
      repeat: result.reminder.repeat,
      exact: result.reminder.exact,
      sourceTurnId: result.reminder.sourceTurnId,
      aheadMs: result.reminder.nextRunAt === null ? null : result.reminder.nextRunAt.getTime() - (input.now ?? new Date()).getTime(),
    });
    return result;
  } catch (error) {
    if (error instanceof ReminderError) log.info("reminder.refused", { reason: error.code });
    throw error;
  }
}

async function createReminder(db: Queryable, input: CreateReminderInput): Promise<ReminderResult> {
  const now = input.now ?? new Date();
  const note = cleanText(input.note);
  if (note === "") throw new ReminderError("empty", "What should I remind you about?");
  if (characterCount(note) > REMINDER_NOTE_MAX) {
    throw new ReminderError("too_long", `A reminder can be at most ${REMINDER_NOTE_MAX} characters (this is ${characterCount(note)}). Shorten it and ask again.`);
  }
  const refusal = refusalFor(note);
  if (refusal) throw new ReminderError("refused", `I can't keep that as a reminder. ${refusal.message}`);
  const repeatParsed = input.repeat === undefined || input.repeat === null ? ({ success: true, output: null } as const) : v.safeParse(Repeat, input.repeat);
  if (!repeatParsed.success) throw new ReminderError("invalid_repeat", "A reminder can repeat daily, on working days, or weekly.");
  const repeat = repeatParsed.output;

  const [zone, settings] = await Promise.all([ownerZone(db, input.agentId), getOwnerSettings(db, input.agentId)]);
  const at = parseWhen(input.at, { now, zone });
  const clock = formatLocal(now, zone);
  if (at === null) throw new ReminderError("unreadable_time", `I couldn't read that time. Tell me when with something like ${TIME_FORMS}. It is ${clock} for you now.`);
  const problem = whenProblem(at, now, { minMs: REMINDER_MIN_AHEAD_MS, maxMs: REMINDER_MAX_AHEAD_MS });
  if (problem === "past") throw new ReminderError("past", `That time has already passed: it is ${clock} for you now. Tell me a time in the future.`);
  if (problem === "too_soon") throw new ReminderError("too_soon", `I set reminders at least 5 minutes ahead; it is ${clock} for you now.`);
  if (problem === "too_far") throw new ReminderError("too_far", "I can set a reminder up to 90 days ahead. Ask me again nearer the time.");

  // A series keeps its wall time; one on working days starts on the first working day at or after what was asked.
  const local = localParts(at, zone);
  const localTime = local.hour * 60 + local.minute;
  const recurrence = repeat === null ? null : recurrenceOf({ kind: "reminder", repeat, localTime, weekday: local.weekday, createdBy: "owner" }, settings.weekend);
  // The series' wall time is a whole minute but `at` need not be ("in 2h" at 14:00:30 is 16:00:30), so the first occurrence is looked for from
  // the start of `at`'s minute: from `at` itself the 16:00:00 of today would already be past, and the first one would slip to tomorrow.
  const first = recurrence === null ? at : nextOccurrence(recurrence, new Date(Math.floor(at.getTime() / 60_000) * 60_000 - 1), zone);
  const minute = new Date(Math.floor(first.getTime() / 60_000) * 60_000);

  const sourceTurnId = input.sourceTurnId !== undefined && input.sourceTurnId !== null && isUuid(input.sourceTurnId) ? input.sourceTurnId : null;
  return inTransaction(db, async (tx) => {
    // Stale when the owner forgot at or after the request began, or when the turn it came from is not there after the last forget: a
    // forget deletes the conversation log, so a turn that is gone (and an agent that has forgotten) means the words were forgotten.
    const locked = await tx.query<{ stale: boolean }>(
      `select (a.forgot_at is not null and (
                ($2::timestamptz is not null and a.forgot_at >= $2::timestamptz)
                or ($3::uuid is not null and not exists (select 1 from owner_turns t where t.id = $3::uuid and t.agent_id = a.id and t.created_at > a.forgot_at))
              )) as stale
       from personal_agents a where a.id = $1 for no key update`,
      [input.agentId, input.startedAt ?? null, sourceTurnId],
    );
    if (locked.rowCount !== 1) throw new ReminderError("not_found", "I couldn't find your agent.");
    if (locked.rows[0]!.stale) throw new ReminderError("forgotten", "You asked me to forget everything after you said that, so I did not keep the reminder. Ask me again if you still want it.");
    const wordedFromMessage = sourceTurnId !== null || input.message !== undefined;
    const said = { ...(sourceTurnId === null ? {} : { turnId: sourceTurnId }), ...(input.message === undefined ? {} : { ownWords: [input.message.slice(0, 8000)] }), ...(input.phone === undefined ? {} : { phone: input.phone }) };
    if (wordedFromMessage && (await ownWordsCheck(tx, input.agentId, note, said)) !== "ok") {
      throw new ReminderError("not_own_words", "I can't keep that as a reminder: it has an address, link or phone number that you did not write. Say it in your own words and ask again.");
    }

    const same = await tx.query<ScheduleRow>(
      `select ${SCHEDULE_COLUMNS} from agent_schedules
       where agent_id = $1 and kind = 'reminder' and status = 'active' and note = $2
         and next_run_at >= $3 and next_run_at < $3 + interval '1 minute' and repeat is not distinct from $4`,
      [input.agentId, note, minute, repeat],
    );
    if (same.rows[0]) return { reminder: toSchedule(same.rows[0]), created: false, zone, whenText: formatLocal(first, zone) };

    const active = await tx.query<{ n: number }>("select count(*)::int as n from agent_schedules where agent_id = $1 and kind = 'reminder' and status = 'active'", [input.agentId]);
    if (active.rows[0]!.n >= MAX_ACTIVE_REMINDERS) {
      throw new ReminderError("too_many", `You already have ${MAX_ACTIVE_REMINDERS} reminders waiting. Send CANCEL REMINDERS, or let some pass, then ask again.`);
    }
    const sourceTurn = await tx.query<{ id: string }>("select id from owner_turns where id = $1 and agent_id = $2", [input.sourceTurnId ?? null, input.agentId]);
    const { rows } = await tx.query<ScheduleRow>(
      `insert into agent_schedules (agent_id, kind, status, repeat, local_time, weekday, exact, note, next_run_at, created_by, source_turn_id, created_at, updated_at, trace_id)
       values ($1, 'reminder', 'active', $2, $3, $4, true, $5, $6, 'owner', $7, $8, $8, $9)
       returning ${SCHEDULE_COLUMNS}`,
      [input.agentId, repeat, repeat === null ? null : localTime, repeat === "weekly" ? local.weekday : null, note, first, sourceTurn.rows[0]?.id ?? null, now, currentTraceId()],
    );
    return { reminder: toSchedule(rows[0]!), created: true, zone, whenText: formatLocal(first, zone) };
  });
}

const REPEAT_WORDS: Record<ScheduleRepeat, string> = { daily: "every day", weekdays: "on every working day", weekly: "every week" };

/** What the owner is told when a reminder is set: "I'll remind you Tue 10 Nov 2026, 14:05 (Asia/Dubai): call Sam". A series says it repeats. */
export function reminderReply(result: ReminderResult, options: { channelNote?: string } = {}): string {
  const { reminder } = result;
  const lines = [`I'll remind you ${result.whenText}: ${reminder.note ?? ""}`];
  if (reminder.repeat !== null) lines[0] += ` (and then ${REPEAT_WORDS[reminder.repeat]})`;
  if (options.channelNote) lines.push(options.channelNote);
  return lines.join("\n");
}

/** A warning for a reminder that has nowhere to go: the owner turned the agent's own messages off. Undefined when it will reach them. */
export async function undeliverableNote(db: Queryable, agentId: string): Promise<string | undefined> {
  const settings = await getOwnerSettings(db, agentId);
  if (settings.dailyCap === 0) return "Your daily limit of messages from me is 0, so I will not be able to send it. You can change that in the Updates tab of your dashboard.";
  if (settings.notifyChannel === "none") return "You have told me not to message you on my own, so I will not be able to send it. You can change that in your dashboard.";
  return undefined;
}

/**
 * Keeps a reminder the owner added on the dashboard in their conversation log, as a `reminder` turn of their own words, and links the reminder to
 * it. Best-effort: the reminder is made either way. (A reminder asked for on WhatsApp is already in the log, as the message that asked.)
 */
export async function recordReminderTurn(db: Queryable, result: ReminderResult): Promise<void> {
  if (!result.created || result.reminder.note === null) return;
  const turn = await recordOwnerTurnSafely(db, { agentId: result.reminder.agentId, channel: "dashboard", kind: "reminder", ownerText: `Remind me ${result.whenText}: ${result.reminder.note}` });
  if (turn) await db.query("update agent_schedules set source_turn_id = $3 where id = $1 and agent_id = $2", [result.reminder.id, result.reminder.agentId, turn.id]).catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------------------------
// Looking at them and stopping them

/** The owner's reminders that are still waiting, soonest first. */
export async function listOwnerReminders(db: Queryable, agentId: string): Promise<Schedule[]> {
  const { rows } = await db.query<ScheduleRow>(
    `select ${SCHEDULE_COLUMNS} from agent_schedules where agent_id = $1 and kind = 'reminder' and status = 'active' order by next_run_at, id`,
    [agentId],
  );
  return rows.map(toSchedule);
}

/** What a reminder notice that was stopped before it went says in the ledger, in place of the owner's words. */
export const CANCELLED_REMINDER_BODY = "A reminder that was cancelled before it was sent.";
/** What every reminder notice says once the owner has forgotten everything: the ledger keeps the notice, never the words. */
export const FORGOTTEN_REMINDER_BODY = "(forgotten)";

/** Queued occurrences of reminders that were cancelled (a one-off is `done` once its job is queued), so a cancelled reminder is not said. */
async function cancelQueuedOccurrences(tx: Queryable, agentId: string, scheduleIds: readonly string[]): Promise<void> {
  if (scheduleIds.length === 0) return;
  const { rows } = await tx.query<{ id: string }>(
    "select id from jobs where agent_id = $1 and kind = 'schedule.run' and status = 'queued' and payload ->> 'scheduleId' = any($2::text[])",
    [agentId, [...scheduleIds]],
  );
  if (rows.length > 0) await cancelJobs(tx, { jobIds: rows.map((row) => row.id), agentId });
}

/**
 * Stops the reminder notices that were made but have not gone (`queued`: a bot that is not running, an email held by the outbound stop)
 * and takes the owner's words out of them. Cancelling a reminder means it is not said, and a notice already recorded would be. One
 * that is `sending` is already out of our hands. `scheduleIds` null means every reminder of the agent.
 */
async function stopQueuedReminderNotices(tx: Queryable, agentId: string, scheduleIds: readonly string[] | null, now: Date): Promise<void> {
  await tx.query(
    `update owner_notices set status = 'suppressed', last_error = 'cancelled', body = $3, subject = null, lease_until = null, updated_at = $4
     where agent_id = $1 and kind = 'reminder' and status = 'queued' and ($2::uuid[] is null or schedule_id = any($2::uuid[]))`,
    [agentId, scheduleIds === null ? null : [...scheduleIds], CANCELLED_REMINDER_BODY, now],
  );
}

/**
 * Cancels one of the agent's reminders. A reminder that is not this agent's, is not a reminder, or has already been said or
 * cancelled is "not found": the same words for all of them. A notice that was made for it and has not gone yet is stopped too, and so are
 * the occurrences of a series that are queued. (A one-off whose occurrence is already queued is `done`, not waiting, so it is not found
 * here: `cancelOwnerReminders` is what stops those.)
 */
export async function cancelOwnerReminder(db: Queryable, agentId: string, scheduleId: string, options: { now?: Date } = {}): Promise<Schedule> {
  const now = options.now ?? new Date();
  const notFound = new ReminderError("not_found", "That reminder was not found. It may have been said or cancelled already.");
  if (!isUuid(scheduleId)) throw notFound;
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<ScheduleRow>(
      `update agent_schedules set status = 'cancelled', updated_at = $3
       where id = $1 and agent_id = $2 and kind = 'reminder' and status = 'active'
       returning ${SCHEDULE_COLUMNS}`,
      [scheduleId, agentId, now],
    );
    if (!rows[0]) throw notFound;
    await cancelQueuedOccurrences(tx, agentId, [scheduleId]);
    await stopQueuedReminderNotices(tx, agentId, [scheduleId], now);
    log.info("reminder.cancelled", { scheduleId, reminders: 1 });
    return toSchedule(rows[0]);
  });
}

/**
 * Cancels every reminder of the agent and returns how many were waiting. A one-off whose occurrence is already queued (but not yet said)
 * is stopped as well, so a reminder cancelled a moment before it was due is not said, and so is a reminder notice that was made and has
 * not gone. Forgetting everything calls this too, so it also takes the owner's words out of every reminder the agent holds (the waiting
 * ones, and the ones already said): they are the owner's words, a cancelled reminder is never listed again, and nothing reads them back.
 */
export async function cancelOwnerReminders(db: Queryable, agentId: string, options: { now?: Date } = {}): Promise<number> {
  const now = options.now ?? new Date();
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      "update agent_schedules set status = 'cancelled', updated_at = $2 where agent_id = $1 and kind = 'reminder' and status = 'active' returning id",
      [agentId, now],
    );
    // Reminders already queued for their last occurrence are `done`: stop those that have not run yet.
    const queued = await tx.query<{ id: string }>(
      `select j.id from jobs j join agent_schedules s on s.id::text = j.payload ->> 'scheduleId' and s.agent_id = j.agent_id
       where j.agent_id = $1 and j.kind = 'schedule.run' and j.status = 'queued' and s.kind = 'reminder'`,
      [agentId],
    );
    if (queued.rows.length > 0) await cancelJobs(tx, { jobIds: queued.rows.map((row) => row.id), agentId });
    await stopQueuedReminderNotices(tx, agentId, null, now);
    await tx.query("update agent_schedules set note = null, source_turn_id = null where agent_id = $1 and kind = 'reminder' and (note is not null or source_turn_id is not null)", [agentId]);
    log.info("reminder.cancelled", { reminders: rows.length, queuedOccurrences: queued.rows.length });
    return rows.length;
  });
}

/**
 * Removes the reminders that were said or cancelled more than the notices' retention ago (90 days), once nothing in the ledger points at them.
 * A reminder's words are the owner's, and the row is no use after its notices are gone; only the notice ledger and the owner's own log
 * were bounded before. Returns how many were removed.
 */
export async function purgeSpentReminders(db: Queryable, now: Date = new Date()): Promise<number> {
  const { rowCount } = await db.query(
    `delete from agent_schedules s
     where s.kind = 'reminder' and s.status in ('done', 'cancelled') and s.updated_at <= $1::timestamptz - $2 * interval '1 day'
       and not exists (select 1 from owner_notices n where n.schedule_id = s.id and n.agent_id = s.agent_id)`,
    [now, OWNER_NOTICE_RETENTION_DAYS],
  );
  return rowCount ?? 0;
}

// ---------------------------------------------------------------------------------------------------------------
// WhatsApp commands: REMINDERS and CANCEL REMINDERS

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** The reminders as the owner reads them, one per line, with the local time and the repeat. */
export function remindersText(reminders: readonly Schedule[], zone: string): string {
  if (reminders.length === 0) return "No reminders scheduled.";
  return [
    `Your reminders (${reminders.length}):`,
    ...reminders.map((reminder, index) => {
      const repeat = reminder.repeat === null ? "" : ` (${reminder.repeat === "weekdays" ? "working days" : reminder.repeat})`;
      return `${index + 1}. ${formatLocal(reminder.nextRunAt!, zone)}${repeat}: ${reminder.note ?? ""}`;
    }),
    "Send CANCEL REMINDERS to cancel them all.",
  ].join("\n");
}

export const remindersCommand: OwnerCommand = {
  name: "reminders",
  match: (text) => text === "REMINDERS",
  help: "REMINDERS: list what I will remind you about.",
  logAs: "[reminders shown]",
  async run({ db, agent }) {
    return remindersText(await listOwnerReminders(db, agent.id), await ownerZone(db, agent.id));
  },
};

export const cancelRemindersCommand: OwnerCommand = {
  name: "cancel-reminders",
  match: (text) => text === "CANCEL REMINDERS",
  help: "CANCEL REMINDERS: cancel all your reminders.",
  async run({ db, agent, now }) {
    const cancelled = await cancelOwnerReminders(db, agent.id, { now });
    return cancelled === 0 ? "No reminders scheduled." : `Cancelled ${plural(cancelled, "reminder")}.`;
  },
};

registerOwnerCommand(remindersCommand);
registerOwnerCommand(cancelRemindersCommand);
