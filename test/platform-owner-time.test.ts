// The owner's own time (lib/platform/owner/time.ts): which zone applies, how a moment reads there, quiet hours, weekends and
// working days, when a schedule fires next across daylight saving, what "in 2h" or "monday 9am" mean, and the bounds a request
// may ask for. Pure: every function takes `now`, so nothing here reads the clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  afterQuietHours,
  canonicalZone,
  firstWorkingWeekday,
  formatLocal,
  formatLocalBrief,
  formatLocalDate,
  formatMinutes,
  isCursorTimestamp,
  isIanaZone,
  isQuiet,
  isWeekend,
  isWorkingDay,
  localDateKey,
  localMinutes,
  localParts,
  nextLocalTime,
  nextOccurrence,
  parseWhen,
  wallTimeToInstant,
  whenProblem,
  zoneFor,
} from "../lib/platform/owner/time";
import { ETC_OFFSET_MESSAGE, isEtcOffsetZone } from "../lib/platform/owner/zone";

const DUBAI = "Asia/Dubai";
const NEW_YORK = "America/New_York";
const iso = (date: Date | null) => date?.toISOString() ?? null;

function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): T {
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return fn();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Zones

test("canonicalZone accepts IANA names, puts their capitals right, and refuses offsets and anything else", () => {
  assert.equal(canonicalZone("Asia/Dubai"), "Asia/Dubai");
  assert.equal(canonicalZone("  europe/london "), "Europe/London");
  assert.equal(canonicalZone("america/argentina/buenos_aires"), "America/Argentina/Buenos_Aires");
  assert.equal(canonicalZone("ASIA/DUBAI"), "Asia/Dubai");
  assert.equal(canonicalZone("utc"), "UTC");
  assert.equal(canonicalZone("GMT"), "GMT");
  // Etc/GMT+N and Etc/GMT-N are offsets, with the sign reversed (Etc/GMT-4 is UTC+4): refused like GMT+4, with a message that says why.
  for (const refused of ["Etc/GMT-4", "Etc/GMT+4", "Etc/GMT+5", "Etc/GMT-14", "Etc/GMT+0", "etc/gmt-4", "ETC/GMT+12", " Etc/GMT-4 "]) {
    assert.equal(canonicalZone(refused), null, refused);
    assert.equal(isIanaZone(refused), false, refused);
    assert.equal(isEtcOffsetZone(refused), true, refused);
  }
  for (const kept of ["Etc/UTC", "Asia/Dubai", "Africa/Abidjan", "UTC", "GMT"]) assert.equal(isEtcOffsetZone(kept), false, kept);
  assert.match(ETC_OFFSET_MESSAGE, /reverse of what you would expect.*city you are in, such as Asia\/Dubai/);
  assert.equal(canonicalZone("Asia/Kolkata"), "Asia/Kolkata", "a name ICU renamed keeps the owner's spelling");
  for (const refused of ["GMT+4", "UTC+4", "UTC-05:00", "+04:00", "-0500", "4", "Dubai", "Gulf Standard Time", "Mars/Olympus", "Asia/Dubay", "Asia/Dubai; drop table", "", "   ", "Asia//Dubai", "/Asia/Dubai"]) {
    assert.equal(canonicalZone(refused), null, JSON.stringify(refused));
    assert.equal(isIanaZone(refused), false);
  }
  assert.equal(isIanaZone("Europe/Paris"), true);
});

test("zoneFor is the profile's zone, else AQD_DEFAULT_TIMEZONE, else Asia/Dubai, and never throws", () => {
  withEnv({ AQD_DEFAULT_TIMEZONE: undefined }, () => {
    assert.equal(zoneFor(undefined), "Asia/Dubai");
    assert.equal(zoneFor(null), "Asia/Dubai");
    assert.equal(zoneFor(""), "Asia/Dubai");
    assert.equal(zoneFor("europe/london"), "Europe/London");
    assert.equal(zoneFor("GMT+4"), "Asia/Dubai", "an offset stored by something else is not a zone");
    assert.equal(zoneFor("Mars/Olympus"), "Asia/Dubai", "a zone this runtime does not know");
  });
  withEnv({ AQD_DEFAULT_TIMEZONE: "Asia/Kolkata" }, () => {
    assert.equal(zoneFor(undefined), "Asia/Kolkata");
    assert.equal(zoneFor("Europe/London"), "Europe/London", "the profile wins");
  });
  withEnv({ AQD_DEFAULT_TIMEZONE: "not a zone" }, () => assert.equal(zoneFor(undefined), "Asia/Dubai", "a misconfigured default must not fail a schedule"));
});

// ---------------------------------------------------------------------------------------------------------------
// Reading a moment in a zone

test("a moment reads in the owner's zone: parts, the long form, the brief form, the date, minutes, and the date key", () => {
  const instant = new Date("2026-11-10T10:05:00Z");
  assert.deepEqual(localParts(instant, DUBAI), { year: 2026, month: 11, day: 10, hour: 14, minute: 5, second: 0, weekday: 2 });
  assert.equal(formatLocal(instant, DUBAI), "Tue 10 Nov 2026, 14:05 (Asia/Dubai)");
  assert.equal(formatLocal(instant, NEW_YORK), "Tue 10 Nov 2026, 05:05 (America/New_York)");
  assert.equal(formatLocalBrief(instant, DUBAI), "Tue 14:05");
  assert.equal(formatLocalDate(instant, DUBAI), "Tue 10 Nov 2026");
  assert.equal(localMinutes(instant, DUBAI), 14 * 60 + 5);
  assert.equal(localDateKey(instant, DUBAI), "2026-11-10");
  assert.equal(formatMinutes(1260), "21:00");
  assert.equal(formatMinutes(5), "00:05");
});

test("the local date can differ from the UTC date, and midnight reads as 00:00 and not 24:00", () => {
  const late = new Date("2026-11-10T21:30:00Z");
  assert.equal(localDateKey(late, DUBAI), "2026-11-11");
  assert.equal(formatLocal(late, DUBAI), "Wed 11 Nov 2026, 01:30 (Asia/Dubai)");
  const midnight = new Date("2026-11-10T20:00:00Z");
  assert.equal(localParts(midnight, DUBAI).hour, 0);
  assert.equal(formatLocal(midnight, DUBAI), "Wed 11 Nov 2026, 00:00 (Asia/Dubai)");
  assert.equal(localDateKey(new Date("2026-01-01T03:00:00Z"), NEW_YORK), "2025-12-31");
});

// ---------------------------------------------------------------------------------------------------------------
// Daylight saving

test("a wall time is resolved in the zone: no change in Dubai, an hour of difference either side of a clock change in New York", () => {
  assert.equal(iso(wallTimeToInstant({ year: 2026, month: 11, day: 10, hour: 9, minute: 0 }, DUBAI)), "2026-11-10T05:00:00.000Z");
  // New York is on standard time (UTC-5) on 7 March 2026 and on daylight time (UTC-4) from 8 March.
  assert.equal(iso(wallTimeToInstant({ year: 2026, month: 3, day: 7, hour: 9, minute: 0 }, NEW_YORK)), "2026-03-07T14:00:00.000Z");
  assert.equal(iso(wallTimeToInstant({ year: 2026, month: 3, day: 9, hour: 9, minute: 0 }, NEW_YORK)), "2026-03-09T13:00:00.000Z");
});

test("a wall time the clock skips moves forward by the gap, and one it repeats takes its first occurrence", () => {
  // 02:30 on 8 March 2026 does not exist in New York: the clock jumps from 02:00 to 03:00.
  const skipped = wallTimeToInstant({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, NEW_YORK);
  assert.equal(iso(skipped), "2026-03-08T07:30:00.000Z");
  assert.equal(formatLocal(skipped, NEW_YORK), "Sun 8 Mar 2026, 03:30 (America/New_York)");
  // 01:30 on 1 November 2026 happens twice: first as daylight time, then as standard time.
  const repeated = wallTimeToInstant({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NEW_YORK);
  assert.equal(iso(repeated), "2026-11-01T05:30:00.000Z");
  // London springs forward on 29 March 2026: 01:30 does not exist there either.
  assert.equal(iso(wallTimeToInstant({ year: 2026, month: 3, day: 29, hour: 1, minute: 30 }, "Europe/London")), "2026-03-29T01:30:00.000Z");
  assert.equal(formatLocal(new Date("2026-03-29T01:30:00Z"), "Europe/London"), "Sun 29 Mar 2026, 02:30 (Europe/London)");
});

test("a daily schedule keeps its wall time across a clock change: 09:00 stays 09:00, never a fixed 24 hours later", () => {
  const nine = { repeat: "daily" as const, localTime: 9 * 60 };
  const saturday = new Date("2026-03-07T15:00:00Z"); // 10:00 in New York, after that day's 09:00
  const sunday = nextOccurrence(nine, saturday, NEW_YORK);
  assert.equal(iso(sunday), "2026-03-08T13:00:00.000Z", "09:00 daylight time is 13:00 UTC; 24 hours after a 14:00 UTC firing would have been 14:00 UTC");
  assert.equal(formatLocal(sunday, NEW_YORK), "Sun 8 Mar 2026, 09:00 (America/New_York)");
  assert.equal(iso(nextOccurrence(nine, sunday, NEW_YORK)), "2026-03-09T13:00:00.000Z");
  // And back in the autumn.
  const autumn = nextOccurrence(nine, new Date("2026-10-31T14:00:00Z"), NEW_YORK);
  assert.equal(iso(autumn), "2026-11-01T14:00:00.000Z", "the clock goes back at 02:00 that day, so 09:00 is standard time (UTC-5)");
  assert.equal(formatLocal(autumn, NEW_YORK), "Sun 1 Nov 2026, 09:00 (America/New_York)");
});

// ---------------------------------------------------------------------------------------------------------------
// Schedules

test("nextOccurrence is strictly after the moment given: today if its time is still ahead, else the next day", () => {
  const nine = { repeat: "daily" as const, localTime: 9 * 60 };
  assert.equal(iso(nextOccurrence(nine, new Date("2026-11-10T03:00:00Z"), DUBAI)), "2026-11-10T05:00:00.000Z", "07:00 in Dubai: today at 09:00");
  assert.equal(iso(nextOccurrence(nine, new Date("2026-11-10T05:00:00Z"), DUBAI)), "2026-11-11T05:00:00.000Z", "exactly 09:00: the next one, never the same instant");
  assert.equal(iso(nextOccurrence(nine, new Date("2026-11-10T05:00:01Z"), DUBAI)), "2026-11-11T05:00:00.000Z");
  assert.equal(iso(nextOccurrence({ repeat: "daily", localTime: 0 }, new Date("2026-11-10T19:59:00Z"), DUBAI)), "2026-11-10T20:00:00.000Z", "midnight is 00:00 of the next local day");
  assert.equal(iso(nextOccurrence({ repeat: "daily", localTime: 1439 }, new Date("2026-11-10T19:58:00Z"), DUBAI)), "2026-11-10T19:59:00.000Z", "23:59 local");
});

test("weekday schedules skip the owner's weekend, whichever days they are", () => {
  const nine = { repeat: "weekdays" as const, localTime: 9 * 60 };
  // Thursday 12 November 2026, 20:00 in Dubai.
  const thursdayEvening = new Date("2026-11-12T16:00:00Z");
  assert.equal(formatLocal(thursdayEvening, DUBAI), "Thu 12 Nov 2026, 20:00 (Asia/Dubai)");
  // The default weekend is Saturday and Sunday: Friday 13 November is a working day.
  assert.equal(formatLocal(nextOccurrence({ ...nine, weekend: ["sat", "sun"] }, thursdayEvening, DUBAI), DUBAI), "Fri 13 Nov 2026, 09:00 (Asia/Dubai)");
  // A Friday and Saturday weekend: the next working day is Sunday 15 November.
  assert.equal(formatLocal(nextOccurrence({ ...nine, weekend: ["fri", "sat"] }, thursdayEvening, DUBAI), DUBAI), "Sun 15 Nov 2026, 09:00 (Asia/Dubai)");
  // From Friday evening with the default weekend: Monday 16 November.
  const fridayEvening = new Date("2026-11-13T16:00:00Z");
  assert.equal(formatLocal(nextOccurrence({ ...nine, weekend: ["sat", "sun"] }, fridayEvening, DUBAI), DUBAI), "Mon 16 Nov 2026, 09:00 (Asia/Dubai)");
  // No weekend at all: every day.
  assert.equal(formatLocal(nextOccurrence({ ...nine, weekend: [] }, fridayEvening, DUBAI), DUBAI), "Sat 14 Nov 2026, 09:00 (Asia/Dubai)");
  // Seven weekend days leave no working day: the schedule still fires, daily, rather than never.
  assert.equal(formatLocal(nextOccurrence({ ...nine, weekend: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }, fridayEvening, DUBAI), DUBAI), "Sat 14 Nov 2026, 09:00 (Asia/Dubai)");
});

test("weekday uses the owner's own days, so a moment that is Friday in UTC can already be Saturday for them", () => {
  const lateFridayUtc = new Date("2026-11-13T21:00:00Z"); // 01:00 on Saturday in Dubai
  assert.equal(isWeekend(lateFridayUtc, DUBAI, ["sat", "sun"]), true);
  assert.equal(isWorkingDay(lateFridayUtc, DUBAI, ["sat", "sun"]), false);
  assert.equal(isWeekend(lateFridayUtc, "UTC", ["sat", "sun"]), false);
  // A custom weekend.
  assert.equal(isWeekend(new Date("2026-11-13T08:00:00Z"), DUBAI, ["fri", "sat"]), true, "Friday");
  assert.equal(isWeekend(new Date("2026-11-15T08:00:00Z"), DUBAI, ["fri", "sat"]), false, "Sunday");
  assert.equal(isWorkingDay(new Date("2026-11-15T08:00:00Z"), DUBAI, ["fri", "sat"]), true);
  assert.equal(isWeekend(new Date("2026-11-11T08:00:00Z"), DUBAI, []), false);
});

test("weekly schedules fire on their weekday (0 is Sunday), at their wall time", () => {
  const mondayHalfNine = { repeat: "weekly" as const, weekday: 1, localTime: 9 * 60 + 30 };
  const tuesday = new Date("2026-11-10T08:00:00Z");
  assert.equal(formatLocal(nextOccurrence(mondayHalfNine, tuesday, DUBAI), DUBAI), "Mon 16 Nov 2026, 09:30 (Asia/Dubai)");
  const mondayMorning = new Date("2026-11-16T04:00:00Z"); // 08:00 on the Monday
  assert.equal(formatLocal(nextOccurrence(mondayHalfNine, mondayMorning, DUBAI), DUBAI), "Mon 16 Nov 2026, 09:30 (Asia/Dubai)", "later the same day");
  const mondayNoon = new Date("2026-11-16T08:00:00Z");
  assert.equal(formatLocal(nextOccurrence(mondayHalfNine, mondayNoon, DUBAI), DUBAI), "Mon 23 Nov 2026, 09:30 (Asia/Dubai)", "that day's time has passed: next week");
  assert.equal(formatLocal(nextOccurrence({ repeat: "weekly", weekday: 0, localTime: 600 }, tuesday, DUBAI), DUBAI), "Sun 15 Nov 2026, 10:00 (Asia/Dubai)");
});

test("the first working day of the week is Monday unless the weekend takes it", () => {
  assert.equal(firstWorkingWeekday(["sat", "sun"]), 1);
  assert.equal(firstWorkingWeekday(["fri", "sat"]), 1);
  assert.equal(firstWorkingWeekday(["mon"]), 2);
  assert.equal(firstWorkingWeekday(["mon", "tue"]), 3);
  assert.equal(firstWorkingWeekday(["mon", "tue", "wed", "thu", "fri", "sat"]), 0, "Sunday");
  assert.equal(firstWorkingWeekday(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]), 1, "no working day: Monday, so a schedule still has a day");
});

test("nextLocalTime is the next time the clock reads a time of day, strictly after", () => {
  assert.equal(iso(nextLocalTime(new Date("2026-11-10T03:00:00Z"), DUBAI, 9 * 60)), "2026-11-10T05:00:00.000Z");
  assert.equal(iso(nextLocalTime(new Date("2026-11-10T05:00:00Z"), DUBAI, 9 * 60)), "2026-11-11T05:00:00.000Z");
});

// ---------------------------------------------------------------------------------------------------------------
// Quiet hours

const NIGHT = { start: 21 * 60, end: 9 * 60 };

test("quiet hours that cross midnight cover the evening and the early morning, including their start and excluding their end", () => {
  // Dubai is UTC+4: 17:00Z is 21:00 there.
  const cases: [string, boolean][] = [
    ["2026-11-10T16:59:00Z", false], // 20:59
    ["2026-11-10T17:00:00Z", true], // 21:00, the start is quiet
    ["2026-11-10T19:00:00Z", true], // 23:00
    ["2026-11-10T20:00:00Z", true], // 00:00
    ["2026-11-10T22:00:00Z", true], // 02:00
    ["2026-11-11T04:59:00Z", true], // 08:59
    ["2026-11-11T05:00:00Z", false], // 09:00, the end is not
    ["2026-11-11T08:00:00Z", false], // 12:00
  ];
  for (const [utc, quiet] of cases) assert.equal(isQuiet(new Date(utc), DUBAI, NIGHT), quiet, utc);
});

test("quiet hours inside one day, and equal start and end meaning none", () => {
  const lunch = { start: 13 * 60, end: 15 * 60 };
  assert.equal(isQuiet(new Date("2026-11-10T09:00:00Z"), DUBAI, lunch), true, "13:00");
  assert.equal(isQuiet(new Date("2026-11-10T10:59:00Z"), DUBAI, lunch), true, "14:59");
  assert.equal(isQuiet(new Date("2026-11-10T11:00:00Z"), DUBAI, lunch), false, "15:00");
  assert.equal(isQuiet(new Date("2026-11-10T08:59:00Z"), DUBAI, lunch), false, "12:59");
  for (const utc of ["2026-11-10T00:00:00Z", "2026-11-10T12:00:00Z", "2026-11-10T20:00:00Z"]) assert.equal(isQuiet(new Date(utc), DUBAI, { start: 540, end: 540 }), false, utc);
});

test("a time inside quiet hours moves to when they end, and one outside stays where it is", () => {
  const evening = new Date("2026-11-10T19:00:00Z"); // 23:00 Tuesday in Dubai
  assert.equal(formatLocal(afterQuietHours(evening, DUBAI, NIGHT), DUBAI), "Wed 11 Nov 2026, 09:00 (Asia/Dubai)");
  const small = new Date("2026-11-10T22:00:00Z"); // 02:00 Wednesday
  assert.equal(formatLocal(afterQuietHours(small, DUBAI, NIGHT), DUBAI), "Wed 11 Nov 2026, 09:00 (Asia/Dubai)", "the same morning, not the next");
  const noon = new Date("2026-11-10T08:00:00Z");
  assert.equal(afterQuietHours(noon, DUBAI, NIGHT).getTime(), noon.getTime());
  assert.notEqual(afterQuietHours(noon, DUBAI, NIGHT), noon, "a new value, never the argument itself");
  const exactlyEnd = new Date("2026-11-11T05:00:00Z");
  assert.equal(afterQuietHours(exactlyEnd, DUBAI, NIGHT).getTime(), exactlyEnd.getTime());
});

test("quiet hours follow the owner's clock across a clock change", () => {
  // New York, quiet from 21:00 to 09:00. The night of 7 to 8 March loses an hour at 02:00.
  const saturdayNight = new Date("2026-03-08T05:30:00Z"); // 00:30 EST, before the change
  assert.equal(isQuiet(saturdayNight, NEW_YORK, NIGHT), true);
  assert.equal(iso(afterQuietHours(saturdayNight, NEW_YORK, NIGHT)), "2026-03-08T13:00:00.000Z", "09:00 daylight time");
  const afterChange = new Date("2026-03-08T08:00:00Z"); // 04:00 EDT
  assert.equal(isQuiet(afterChange, NEW_YORK, NIGHT), true);
  assert.equal(iso(afterQuietHours(afterChange, NEW_YORK, NIGHT)), "2026-03-08T13:00:00.000Z");
});

// ---------------------------------------------------------------------------------------------------------------
// What the owner means

// Tuesday 10 November 2026, 14:05 in Dubai (10:05 UTC).
const NOW = new Date("2026-11-10T10:05:00Z");
const when = (text: string, zone = DUBAI, now = NOW) => iso(parseWhen(text, { now, zone }));

test("relative times count from now: minutes, hours, days and weeks, in several spellings", () => {
  assert.equal(when("in 30m"), "2026-11-10T10:35:00.000Z");
  assert.equal(when("in 2h"), "2026-11-10T12:05:00.000Z");
  assert.equal(when("in 3d"), "2026-11-13T10:05:00.000Z");
  assert.equal(when("in 1 week"), "2026-11-17T10:05:00.000Z");
  assert.equal(when("In 45 Minutes"), "2026-11-10T10:50:00.000Z");
  assert.equal(when("  in   2  hours "), "2026-11-10T12:05:00.000Z");
  assert.equal(when("in 90 min"), "2026-11-10T11:35:00.000Z");
  assert.equal(when("in 1 day"), "2026-11-11T10:05:00.000Z");
  assert.equal(when("in 0m"), "2026-11-10T10:05:00.000Z", "zero is a time: the bounds, not the parser, say it is too soon");
});

test("today and tomorrow take a time of day in the owner's zone, on either clock", () => {
  assert.equal(when("tomorrow 09:00"), "2026-11-11T05:00:00.000Z");
  assert.equal(when("tomorrow at 9am"), "2026-11-11T05:00:00.000Z");
  assert.equal(when("Tomorrow 9:30 PM"), "2026-11-11T17:30:00.000Z");
  assert.equal(when("tomorrow 12am"), "2026-11-10T20:00:00.000Z", "12am is midnight");
  assert.equal(when("tomorrow 12pm"), "2026-11-11T08:00:00.000Z", "12pm is noon");
  assert.equal(when("tomorrow 21:15"), "2026-11-11T17:15:00.000Z");
  assert.equal(when("tomorrow 9"), "2026-11-11T05:00:00.000Z");
  assert.equal(when("today 17:00"), "2026-11-10T13:00:00.000Z");
  assert.equal(when("tomorrow 09:00", NEW_YORK), "2026-11-11T14:00:00.000Z", "the same words in another zone");
  // "tomorrow" is the owner's tomorrow: at 01:30 on Wednesday in Dubai it is already Thursday that is tomorrow.
  assert.equal(when("tomorrow 09:00", DUBAI, new Date("2026-11-10T21:30:00Z")), "2026-11-12T05:00:00.000Z");
});

test("a weekday and a time mean the next such moment after now", () => {
  assert.equal(when("monday 9am"), "2026-11-16T05:00:00.000Z");
  assert.equal(when("next friday 14:30"), "2026-11-13T10:30:00.000Z");
  assert.equal(when("on Sunday at 8pm"), "2026-11-15T16:00:00.000Z");
  assert.equal(when("tue 17:00"), "2026-11-10T13:00:00.000Z", "later today");
  assert.equal(when("tuesday 9am"), "2026-11-17T05:00:00.000Z", "today's 09:00 has passed: next Tuesday");
  assert.equal(when("wed 9am"), "2026-11-11T05:00:00.000Z");
  assert.equal(when("saturday 10:00"), "2026-11-14T06:00:00.000Z");
});

test("an ISO time with an offset is that moment; without one it is the owner's own clock", () => {
  assert.equal(when("2026-11-10T09:00:00+04:00"), "2026-11-10T05:00:00.000Z");
  assert.equal(when("2026-11-10T09:00:00Z"), "2026-11-10T09:00:00.000Z");
  assert.equal(when("2026-11-10T09:00:00-05:00"), "2026-11-10T14:00:00.000Z");
  assert.equal(when("2026-11-10T09:00:00+0400"), "2026-11-10T05:00:00.000Z");
  assert.equal(when("2026-11-10 09:00 +04:00"), "2026-11-10T05:00:00.000Z");
  assert.equal(when("2026-11-10T09:00:00.500Z"), "2026-11-10T09:00:00.000Z");
  assert.equal(when("2026-11-10T09:00"), "2026-11-10T05:00:00.000Z", "no offset: Dubai's clock");
  assert.equal(when("2026-11-10 09:00", NEW_YORK), "2026-11-10T14:00:00.000Z");
  assert.equal(when("2026-03-08T02:30", NEW_YORK), "2026-03-08T07:30:00.000Z", "a time the clock skips moves forward");
});

test("what is not a time is null: it never throws and never guesses", () => {
  const bad = [
    "", "   ", "soon", "later", "in a while", "in 5 parsecs", "in -5m", "in 5", "in m", "in 12345m", "5 minutes", "now", "tomorrow", "tomorrow 25:00",
    "tomorrow 13pm", "tomorrow 0am", "tomorrow 9:60", "tomorrow nine", "monday", "funday 9am", "2026-02-30T09:00:00Z", "2026-13-01T09:00:00Z",
    "2026-11-10T24:00:00Z", "2026-11-10T09:60:00Z", "2026-11-10T09:00:00+25:00", "2026-11-10", "10/11/2026 9am", "x".repeat(500), "in 5m; drop table",
    "tomorrow 09:00 and then monday", "next next friday 9am",
  ];
  for (const text of bad) assert.equal(when(text), null, JSON.stringify(text.slice(0, 40)));
});

test("bounds say a moment is past, too soon, too far, or fine", () => {
  const bounds = { minMs: 5 * 60_000, maxMs: 90 * 86_400_000 };
  const from = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
  assert.equal(whenProblem(from(-1), NOW, bounds), "past");
  assert.equal(whenProblem(from(0), NOW, bounds), "past");
  assert.equal(whenProblem(from(60_000), NOW, bounds), "too_soon");
  assert.equal(whenProblem(from(5 * 60_000 - 1), NOW, bounds), "too_soon");
  assert.equal(whenProblem(from(5 * 60_000), NOW, bounds), null, "exactly the minimum is allowed");
  assert.equal(whenProblem(from(90 * 86_400_000), NOW, bounds), null, "exactly the maximum is allowed");
  assert.equal(whenProblem(from(90 * 86_400_000 + 1), NOW, bounds), "too_far");
  assert.equal(whenProblem(new Date("not a date"), NOW, bounds), "past");
  assert.equal(whenProblem(parseWhen("in 3m", { now: NOW, zone: DUBAI })!, NOW, bounds), "too_soon");
  assert.equal(whenProblem(parseWhen("in 400d", { now: NOW, zone: DUBAI })!, NOW, bounds), "too_far");
  assert.equal(whenProblem(parseWhen("tomorrow 9am", { now: NOW, zone: DUBAI })!, NOW, bounds), null);
});

test("the time of a paging cursor must be a real moment, not only have the shape of one", () => {
  for (const ok of ["2026-11-10T10:00:00.123456Z", "2024-02-29T23:59:59.999999Z", "0001-01-01T00:00:00.000000Z", "9999-12-31T23:59:59.000001Z"]) assert.equal(isCursorTimestamp(ok), true, ok);
  for (const bad of ["9999-99-99T99:99:99.000000Z", "2026-02-30T00:00:00.000000Z", "2025-02-29T00:00:00.000000Z", "0000-01-01T00:00:00.000000Z", "2026-13-01T00:00:00.000000Z", "2026-00-10T00:00:00.000000Z", "2026-11-31T00:00:00.000000Z", "2026-11-10T24:00:00.000000Z", "2026-11-10T10:60:00.000000Z", "2026-11-10T10:00:60.000000Z", "2026-11-10T10:00:00Z", "2026-11-10 10:00:00.000000Z", "", "nope"]) {
    assert.equal(isCursorTimestamp(bad), false, bad);
  }
});
