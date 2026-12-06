// Time in the owner's own zone (docs/platform/PERSONAL_LAYER.md, `time.ts`): which zone applies, how a moment reads there,
// when quiet hours end, whether a day is a working day, when a daily, weekday or weekly schedule fires next, and what an
// owner means by "in 2h" or "monday 9am".
//
// Everything is a pure function of its arguments: `now` is always passed in, so schedules and tests never read the clock.
// Daylight saving is handled by computing the wall time first and resolving it in the zone afterwards (never by adding 24
// hours to an instant), so "09:00 every day" stays 09:00 across a clock change. A wall time that does not exist (the hour
// a clock skips) moves forward by the length of the gap, and one that happens twice (the hour a clock repeats) takes its
// first occurrence.
import { defaultTimezone, FALLBACK_TIMEZONE } from "../config";
import type { Weekday } from "../contracts";
import { canonicalZone, isIanaZone } from "./zone";

// ---------------------------------------------------------------------------------------------------------------
// Zones

// What counts as a zone (an IANA name, never a bare UTC offset) lives in zone.ts, which the environment parsing also uses.
export { canonicalZone, isIanaZone };

/**
 * The zone that applies to an owner: their profile's `timezone`, else AQD_DEFAULT_TIMEZONE (default Asia/Dubai). Never
 * throws: a stored zone this runtime no longer knows, or a default that is misconfigured, falls back to Asia/Dubai, because a
 * schedule or a reply must not fail for want of a time zone.
 */
export function zoneFor(profileTimezone?: string | null): string {
  const own = profileTimezone ? canonicalZone(profileTimezone) : null;
  if (own) return own;
  try {
    return defaultTimezone();
  } catch {
    return FALLBACK_TIMEZONE;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading a moment in a zone

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const WEEKDAY_INDEX: Record<Weekday, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

export type LocalParts = {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 is Sunday, 6 is Saturday. */
  weekday: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(zone: string): Intl.DateTimeFormat {
  let format = formatters.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short",
    });
    formatters.set(zone, format);
  }
  return format;
}

const at = (value: Date | number): number => (typeof value === "number" ? value : value.getTime());

/** The calendar date and clock reading of an instant in a zone. Throws a RangeError for an invalid instant or zone. */
export function localParts(instant: Date | number, zone: string): LocalParts {
  const parts: Record<string, string> = {};
  for (const part of formatterFor(zone).formatToParts(at(instant))) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_NAMES.indexOf(parts.weekday as (typeof WEEKDAY_NAMES)[number]),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "Tue 10 Nov 2026, 14:05 (Asia/Dubai)": how the owner reads a moment. */
export function formatLocal(instant: Date | number, zone: string): string {
  const p = localParts(instant, zone);
  return `${WEEKDAY_NAMES[p.weekday]} ${p.day} ${MONTH_NAMES[p.month - 1]} ${p.year}, ${pad(p.hour)}:${pad(p.minute)} (${zone})`;
}

/** "Tue 14:05": a moment of the recent past, where the date and zone are already clear. */
export function formatLocalBrief(instant: Date | number, zone: string): string {
  const p = localParts(instant, zone);
  return `${WEEKDAY_NAMES[p.weekday]} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** "Tue 10 Nov 2026": the owner's local day. */
export function formatLocalDate(instant: Date | number, zone: string): string {
  const p = localParts(instant, zone);
  return `${WEEKDAY_NAMES[p.weekday]} ${p.day} ${MONTH_NAMES[p.month - 1]} ${p.year}`;
}

/** The owner's local date as 2026-11-10, for keys and comparisons. */
export function localDateKey(instant: Date | number, zone: string): string {
  const p = localParts(instant, zone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Minutes since local midnight (0 to 1439). */
export function localMinutes(instant: Date | number, zone: string): number {
  const p = localParts(instant, zone);
  return p.hour * 60 + p.minute;
}

/** "21:00" for 1260: a time of day stored as minutes. */
export function formatMinutes(minutes: number): string {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** The offset of a zone from UTC at an instant, in minutes (Dubai is 240). */
function offsetMinutes(instant: number, zone: string): number {
  const p = localParts(instant, zone);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((wall - Math.floor(instant / 1000) * 1000) / 60_000);
}

export type WallTime = { year: number; month: number; day: number; hour: number; minute: number };

/**
 * The instant at which a zone's clock reads this date and time. A time the clock skips (spring forward) lands as many
 * minutes after it as the gap is long, so 02:30 in a skipped 02:00 to 03:00 hour is 03:30; a time the clock repeats (fall
 * back) is its first occurrence.
 */
export function wallTimeToInstant(wall: WallTime, zone: string): Date {
  const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0);
  const day = 24 * 60 * 60 * 1000;
  // The offsets in force a day either side bound the ones that can apply at the wall time (a change never comes twice a day).
  const offsets = [...new Set([offsetMinutes(naive - day, zone), offsetMinutes(naive + day, zone)])];
  // A candidate is right when the zone's clock, read at that instant, shows the requested wall time.
  const valid = offsets.map((offset) => naive - offset * 60_000).filter((instant) => sameWall(localParts(instant, zone), wall));
  if (valid.length > 0) return new Date(Math.min(...valid));
  // In a gap: no instant reads this time. The offset from before the gap puts it past the gap, by the gap's length.
  return new Date(naive - offsets[0]! * 60_000);
}

function sameWall(p: LocalParts, wall: WallTime): boolean {
  return p.year === wall.year && p.month === wall.month && p.day === wall.day && p.hour === wall.hour && p.minute === wall.minute;
}

/** The calendar date `days` after (or before) a date. Calendar arithmetic in UTC, so a clock change never moves it. */
function addDays(date: { year: number; month: number; day: number }, days: number): { year: number; month: number; day: number } {
  const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
}

// ---------------------------------------------------------------------------------------------------------------
// Quiet hours, weekends

/** The quiet window, as minutes since local midnight. It wraps midnight when `start` is after `end`; equal means none. */
export type QuietHours = { start: number; end: number };

/** Whether the owner's clock is inside their quiet hours at this instant. */
export function isQuiet(instant: Date | number, zone: string, quiet: QuietHours): boolean {
  if (quiet.start === quiet.end) return false;
  const m = localMinutes(instant, zone);
  return quiet.start < quiet.end ? m >= quiet.start && m < quiet.end : m >= quiet.start || m < quiet.end;
}

/** The next time the owner's clock reads `minutes` of the day, strictly after `after`. */
export function nextLocalTime(after: Date | number, zone: string, minutes: number): Date {
  const start = localParts(after, zone);
  for (let ahead = 0; ahead < 3; ahead++) {
    const date = addDays(start, ahead);
    const candidate = wallTimeToInstant({ ...date, hour: Math.floor(minutes / 60), minute: minutes % 60 }, zone);
    if (candidate.getTime() > at(after)) return candidate;
  }
  throw new RangeError("No next local time found.");
}

/**
 * Where a message that must not disturb the owner may go: the same instant outside quiet hours, and inside them, the moment
 * quiet hours end.
 */
export function afterQuietHours(instant: Date | number, zone: string, quiet: QuietHours): Date {
  return isQuiet(instant, zone, quiet) ? nextLocalTime(instant, zone, quiet.end) : new Date(at(instant));
}

export const weekdayIndex = (day: Weekday): number => WEEKDAY_INDEX[day];

/** Whether the owner's local day is one of their weekend days. */
export function isWeekend(instant: Date | number, zone: string, weekend: readonly Weekday[]): boolean {
  const day = localParts(instant, zone).weekday;
  return weekend.some((name) => WEEKDAY_INDEX[name] === day);
}

export const isWorkingDay = (instant: Date | number, zone: string, weekend: readonly Weekday[]): boolean => !isWeekend(instant, zone, weekend);

/** The weekday number (0 Sunday to 6 Saturday) of the first working day of a week that starts on Monday: Monday unless it is a weekend day. */
export function firstWorkingWeekday(weekend: readonly Weekday[]): number {
  const blocked = new Set(weekend.map((name) => WEEKDAY_INDEX[name]));
  for (const day of [1, 2, 3, 4, 5, 6, 0]) if (!blocked.has(day)) return day;
  return 1; // Every day is a weekend day: there is no working day, so schedules fall back to Monday.
}

// ---------------------------------------------------------------------------------------------------------------
// Schedules

export type Recurrence = {
  repeat: "daily" | "weekdays" | "weekly";
  /** Minutes since local midnight. */
  localTime: number;
  /** For `weekly`: 0 Sunday to 6 Saturday. */
  weekday?: number;
  /** For `weekdays`: the days that are not working days. */
  weekend?: readonly Weekday[];
};

/**
 * The next moment a recurring schedule fires, strictly after `after`, at its wall time in the owner's zone. `weekdays` skips
 * the owner's weekend days (and is `daily` for an owner who marked all seven); `weekly` fires on its weekday.
 */
export function nextOccurrence(recurrence: Recurrence, after: Date | number, zone: string): Date {
  const start = localParts(after, zone);
  const hour = Math.floor(recurrence.localTime / 60);
  const minute = recurrence.localTime % 60;
  const blocked = new Set((recurrence.weekend ?? []).map((name) => WEEKDAY_INDEX[name]));
  const everyDayBlocked = blocked.size >= 7;
  // At most a week and a day ahead: the first matching day is within seven days, and today's time may already have passed.
  for (let ahead = 0; ahead <= 8; ahead++) {
    const date = addDays(start, ahead);
    const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
    if (recurrence.repeat === "weekly" && weekday !== (recurrence.weekday ?? 1)) continue;
    if (recurrence.repeat === "weekdays" && !everyDayBlocked && blocked.has(weekday)) continue;
    const candidate = wallTimeToInstant({ ...date, hour, minute }, zone);
    if (candidate.getTime() > at(after)) return candidate;
  }
  throw new RangeError("No next occurrence found.");
}

/** What `recurrenceOf` reads of a schedule: whether it repeats, when, and who made it. */
export type ScheduleShape = {
  kind: string;
  repeat: Recurrence["repeat"] | null;
  /** Minutes since the owner's local midnight; null for a one-off. */
  localTime: number | null;
  weekday: number | null;
  createdBy: "system" | "owner";
};

/**
 * The recurrence of a schedule, or null for a one-off. A system weekly review follows the owner's weekend (the first working day
 * of the week, Monday unless it is a weekend day) rather than a weekday stored once, so changing the weekend moves it.
 */
export function recurrenceOf(schedule: ScheduleShape, weekend: readonly Weekday[]): Recurrence | null {
  if (schedule.repeat === null || schedule.localTime === null) return null;
  const weekday =
    schedule.repeat !== "weekly" ? undefined : schedule.createdBy === "system" && schedule.kind === "weekly_review" ? firstWorkingWeekday(weekend) : (schedule.weekday ?? 1);
  return { repeat: schedule.repeat, localTime: schedule.localTime, ...(weekday === undefined ? {} : { weekday }), weekend };
}

// ---------------------------------------------------------------------------------------------------------------
// What the owner meant: "in 2h", "tomorrow 09:00", "monday 9am", an ISO time

const UNIT_MS: Record<string, number> = {
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};
const WEEKDAY_WORDS: Record<string, number> = {
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3, thursday: 4, thu: 4, thur: 4, thurs: 4, friday: 5, fri: 5, saturday: 6, sat: 6,
};

/** "9", "9am", "9:30 pm", "21:15" as minutes since midnight, or null. Without am or pm the hour is on the 24-hour clock. */
function clockMinutes(text: string): number | null {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(text.trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = match[2] === undefined ? 0 : Number(match[2]);
  if (minute > 59) return null;
  if (match[3] !== undefined) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (match[3] === "pm" ? 12 : 0);
  } else if (hour > 23) {
    return null;
  }
  return hour * 60 + minute;
}

const validDate = (year: number, month: number, day: number): boolean => {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
};

/**
 * Reads when the owner meant, or null when it is not a time this function understands (it never throws and never guesses):
 *
 * - `in 30m`, `in 2h`, `in 3d`, `in 1 week` (minutes, hours, days, weeks after `now`);
 * - `today 17:00` and `tomorrow 9am`, in the owner's zone;
 * - `monday 9am`, `next friday 14:30`: the next such day and time after `now`;
 * - an ISO time with its offset (`2026-11-10T09:00:00+04:00`, or `Z`);
 * - an ISO date and time without an offset (`2026-11-10 09:00`), read as the owner's own clock.
 */
export function parseWhen(input: string, context: { now: Date; zone: string }): Date | null {
  const { now, zone } = context;
  const text = input.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  if (text === "" || text.length > 80) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})[t ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?\s*(z|[+-]\d{2}(?::?\d{2})?)?$/.exec(text);
  if (iso) {
    const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map((i) => Number(iso[i]));
    const second = iso[6] === undefined ? 0 : Number(iso[6]);
    if (!validDate(year!, month!, day!) || hour! > 23 || minute! > 59 || second > 59) return null;
    const offset = iso[7];
    if (offset === undefined) return wallTimeToInstant({ year: year!, month: month!, day: day!, hour: hour!, minute: minute! }, zone);
    let minutes = 0;
    if (offset !== "z") {
      const parts = /^([+-])(\d{2}):?(\d{2})?$/.exec(offset)!;
      if (Number(parts[2]) > 14 || Number(parts[3] ?? 0) > 59) return null;
      minutes = (parts[1] === "-" ? -1 : 1) * (Number(parts[2]) * 60 + Number(parts[3] ?? 0));
    }
    return new Date(Date.UTC(year!, month! - 1, day!, hour!, minute!, second) - minutes * 60_000);
  }

  const relative = /^in (\d{1,4}) ?([a-z]+)$/.exec(text);
  if (relative) {
    const unit = UNIT_MS[relative[2]!];
    return unit === undefined ? null : new Date(now.getTime() + Number(relative[1]) * unit);
  }

  const dayTime = /^(today|tomorrow)(?: at)? (.+)$/.exec(text);
  if (dayTime) {
    const minutes = clockMinutes(dayTime[2]!);
    if (minutes === null) return null;
    const date = addDays(localParts(now, zone), dayTime[1] === "tomorrow" ? 1 : 0);
    return wallTimeToInstant({ ...date, hour: Math.floor(minutes / 60), minute: minutes % 60 }, zone);
  }

  const named = /^(?:(?:next|on) )?([a-z]+)(?: at)? (.+)$/.exec(text);
  if (named && WEEKDAY_WORDS[named[1]!] !== undefined) {
    const minutes = clockMinutes(named[2]!);
    if (minutes === null) return null;
    return nextOccurrence({ repeat: "weekly", weekday: WEEKDAY_WORDS[named[1]!]!, localTime: minutes }, now, zone);
  }
  return null;
}

/**
 * Whether a moment is within what a request may ask for: `past` when it is not after `now`, `too_soon` when it is closer
 * than `minMs`, `too_far` when it is further than `maxMs`; null when it is acceptable.
 */
export function whenProblem(when: Date, now: Date, bounds: { minMs: number; maxMs: number }): "past" | "too_soon" | "too_far" | null {
  const ahead = when.getTime() - now.getTime();
  if (Number.isNaN(ahead) || ahead <= 0) return "past";
  if (ahead < bounds.minMs) return "too_soon";
  if (ahead > bounds.maxMs) return "too_far";
  return null;
}

/**
 * Whether the time of a paging cursor (`2026-11-10T10:00:00.123456Z`: what `to_char(created_at at time zone 'UTC', ...)` writes) is a
 * real moment that PostgreSQL will take back: not month 13, not 30 February, not hour 25, not year 0. A cursor is checked by its shape
 * first, and a hand-made one can have the shape and still fail in the `::timestamptz` cast, which is a 500 and not the 400 it deserves.
 */
export function isCursorTimestamp(text: string): boolean {
  const match = /^(\d{4})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.exec(text);
  if (match === null || Number(match[1]) < 1) return false;
  const seconds = text.slice(0, 19);
  const parsed = new Date(`${seconds}.000Z`);
  // A date that JavaScript normalises (30 February becomes 2 March) is not the date that was written.
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(seconds);
}
