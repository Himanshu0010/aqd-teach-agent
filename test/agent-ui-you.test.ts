// The pure helpers behind the You tab (app/components/agent/format.ts): the profile form's drafts and changes, the settings
// form, and the history's labels. No React, no DOM, no fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NotifyChannel, OwnerChannel, OwnerTurnKind, ProfileKey, Weekday } from "../lib/platform/contracts";
import type { OwnerSettingsView, ProfileFieldView } from "../lib/platform/views";
import {
  minutesToTime,
  NOTIFY_CHANNELS,
  PROFILE_FIELDS,
  profileChanges,
  profileDraftsOf,
  profileProblems,
  profileSourceText,
  QUIET_HOURS_NOTE,
  quietHoursText,
  schedulesNote,
  settingsChanges,
  settingsDraftOf,
  settingsProblem,
  timeToMinutes,
  TURN_CHANNEL_TEXT,
  TURN_KIND_TEXT,
  turnsQuery,
  WEEKDAY_CHOICES,
} from "../app/components/agent/format";

const LIMITS = { address_as: 40, organisation: 120, role: 60, timezone: 40, language: 40, working_hours: 80, reply_style: 80 } as const;
const field = (key: ProfileFieldView["key"], value: string, source: ProfileFieldView["source"] = "dashboard"): ProfileFieldView => ({ key, value, source, updatedAt: "2026-11-10T10:00:00.000Z" });
const SETTINGS: OwnerSettingsView = { notifyChannel: "whatsapp", notifyEmail: null, notifyEmailVerified: false, quietStart: 1260, quietEnd: 540, weekend: ["sat", "sun"], dailyCap: 6, maxDailyCap: 20 };

test("the form has a field for every profile key, once, with a label, a hint and an example", () => {
  assert.deepEqual(PROFILE_FIELDS.map((entry) => entry.key).sort(), [...ProfileKey.options].sort());
  assert.equal(new Set(PROFILE_FIELDS.map((entry) => entry.key)).size, PROFILE_FIELDS.length);
  for (const entry of PROFILE_FIELDS) assert.ok(entry.label && entry.hint && entry.placeholder, entry.key);
  assert.match(PROFILE_FIELDS.find((entry) => entry.key === "timezone")!.hint, /offset like GMT\+4 or Etc\/GMT-4 is not accepted/);
});

test("every kind of turn, channel and notification choice has words, and the choices are the platform's own", () => {
  for (const kind of OwnerTurnKind.options) assert.ok(TURN_KIND_TEXT[kind], kind);
  for (const channel of OwnerChannel.options) assert.ok(TURN_CHANNEL_TEXT[channel], channel);
  assert.deepEqual(NOTIFY_CHANNELS.map((choice) => choice.value).sort(), [...NotifyChannel.options].sort());
  assert.deepEqual(WEEKDAY_CHOICES.map((choice) => choice.value), [...Weekday.options], "in the order of the week");
});

test("a value says where it came from in words the owner recognises", () => {
  assert.match(profileSourceText("dashboard"), /You typed this/);
  assert.match(profileSourceText("review"), /picked this up from something you told it/);
});

test("the form starts from what is saved, and sends only what changed: a new value sets, a blank one clears, an untouched one is not sent", () => {
  const saved = [field("address_as", "Sam"), field("role", "CFO"), field("language", "Arabic", "review")];
  const drafts = profileDraftsOf(saved);
  assert.deepEqual(drafts, { address_as: "Sam", role: "CFO", language: "Arabic" });
  assert.deepEqual(profileChanges(saved, drafts), {}, "nothing edited, nothing to send");
  assert.deepEqual(profileChanges(saved, { ...drafts, role: "COO" }), { role: "COO" });
  assert.deepEqual(profileChanges(saved, { ...drafts, role: "  " }), { role: null }, "a blank box clears a saved value");
  assert.deepEqual(profileChanges(saved, { ...drafts, organisation: "Acme" }), { organisation: "Acme" }, "a new value for an unset field");
  assert.deepEqual(profileChanges(saved, { ...drafts, organisation: "   " }), {}, "a blank box for a field that was never set is nothing");
  assert.deepEqual(profileChanges(saved, { ...drafts, address_as: " Sam " }), {}, "surrounding blanks are not a change");
  assert.deepEqual(profileChanges(saved, { address_as: "Sam" }), { role: null, language: null }, "a box that was emptied is a clear");
  assert.deepEqual(profileChanges([], { address_as: "Sam", role: "" }), { address_as: "Sam" });
});

test("a draft is checked before it is sent: its length, and a time zone given as an offset", () => {
  assert.deepEqual(profileProblems({ address_as: "x".repeat(40), timezone: "Asia/Dubai", language: "Arabic" }, LIMITS), {});
  assert.deepEqual(profileProblems({ address_as: "x".repeat(41) }, LIMITS), { address_as: "At most 40 characters." });
  assert.deepEqual(profileProblems({ address_as: "😀".repeat(40) }, LIMITS), {}, "characters, not code units");
  for (const bad of ["GMT+4", "UTC+4", "+04:00", "Dubai", "Gulf Standard Time", "4"]) {
    assert.match(profileProblems({ timezone: bad }, LIMITS).timezone ?? "", /not an offset like GMT\+4/, bad);
  }
  // Etc/GMT+N and Etc/GMT-N are offsets with their sign reversed: refused, with a message that points at a city.
  for (const bad of ["Etc/GMT-4", "Etc/GMT+5", "etc/gmt-12"]) assert.match(profileProblems({ timezone: bad }, LIMITS).timezone ?? "", /Etc\/GMT zones are not accepted.*reverse of what you would expect.*city you are in, such as Asia\/Dubai/, bad);
  for (const good of ["Asia/Dubai", "europe/london", "America/Argentina/Buenos_Aires", "Etc/UTC", "UTC", "GMT"]) assert.deepEqual(profileProblems({ timezone: good }, LIMITS), {}, good);
  assert.deepEqual(profileProblems({ timezone: "   " }, LIMITS), {}, "a blank box is a clear, not a problem");
});

test("times of day are minutes since midnight in the form and on the wire", () => {
  assert.equal(minutesToTime(1260), "21:00");
  assert.equal(minutesToTime(0), "00:00");
  assert.equal(minutesToTime(1439), "23:59");
  assert.equal(minutesToTime(-5), "00:00");
  assert.equal(minutesToTime(5000), "23:59");
  assert.equal(timeToMinutes("21:00"), 1260);
  assert.equal(timeToMinutes("00:05"), 5);
  for (const bad of ["", "9:00", "24:00", "12:60", "12:5", "noon", "12:00:00", " 12:00"]) assert.equal(timeToMinutes(bad), null, bad);
  assert.equal(quietHoursText(1260, 540), "21:00 to 09:00");
  assert.equal(quietHoursText(540, 540), "No quiet hours");
});

test("the settings form sends only what changed, and the weekend in the order of the week", () => {
  const draft = settingsDraftOf(SETTINGS);
  assert.deepEqual(draft, { notifyChannel: "whatsapp", quietStart: "21:00", quietEnd: "09:00", weekend: ["sat", "sun"], dailyCap: "6" });
  assert.deepEqual(settingsChanges(SETTINGS, draft), {});
  assert.deepEqual(settingsChanges(SETTINGS, { ...draft, notifyChannel: "none", dailyCap: "0" }), { notifyChannel: "none", dailyCap: 0 });
  assert.deepEqual(settingsChanges(SETTINGS, { ...draft, quietStart: "22:30", quietEnd: "07:00" }), { quietStart: 1350, quietEnd: 420 });
  assert.deepEqual(settingsChanges(SETTINGS, { ...draft, weekend: ["sun", "sat"] }), {}, "the same days in another order are the same weekend");
  assert.deepEqual(settingsChanges(SETTINGS, { ...draft, weekend: ["sun", "fri", "sat"] }), { weekend: ["fri", "sat", "sun"] });
  assert.deepEqual(settingsChanges(SETTINGS, { ...draft, weekend: [] }), { weekend: [] });
  assert.deepEqual(settingsChanges(SETTINGS, { ...draft, quietStart: "not a time" }), {}, "a time that is not one is not sent");
  assert.deepEqual(settingsChanges(SETTINGS, { ...draft, dailyCap: "many" }), {}, "nor a cap that is not a number");
});

test("the settings are checked before they are sent: times, the cap, and email only with a verified address", () => {
  const draft = settingsDraftOf(SETTINGS);
  assert.equal(settingsProblem(draft, SETTINGS), null);
  assert.match(settingsProblem({ ...draft, quietStart: "" }, SETTINGS) ?? "", /times of day/);
  assert.match(settingsProblem({ ...draft, quietEnd: "25:00" }, SETTINGS) ?? "", /times of day/);
  for (const cap of ["", "x", "-1", "21", "1.5", "100"]) assert.match(settingsProblem({ ...draft, dailyCap: cap }, SETTINGS) ?? "", /from 0 to 20/, cap);
  for (const cap of ["0", "20", " 7 "]) assert.equal(settingsProblem({ ...draft, dailyCap: cap }, SETTINGS), null, cap);
  assert.match(settingsProblem({ ...draft, notifyChannel: "email" }, SETTINGS) ?? "", /verified/);
  assert.equal(settingsProblem({ ...draft, notifyChannel: "email" }, { ...SETTINGS, notifyEmailVerified: true }), null);
  assert.equal(settingsProblem({ ...draft, notifyChannel: "none" }, SETTINGS), null);
});

test("the words about quiet hours say what they hold and what they do not: a reminder asked for at an exact time, the digest asked for now and the code still arrive", () => {
  // The promise that nothing goes out in quiet hours is false: an exact reminder, "send today's digest now" and the email code are not held.
  assert.ok(!/nothing|no message/i.test(QUIET_HOURS_NOTE), QUIET_HOURS_NOTE);
  assert.match(QUIET_HOURS_NOTE, /own updates .* wait until they end/);
  for (const arrives of ["reminder you asked for at an exact time", "digest you ask to see now", "email verification code"]) assert.ok(QUIET_HOURS_NOTE.includes(arrives), arrives);
  const note = schedulesNote("Asia/Dubai");
  assert.match(note, /^Times are in Asia\/Dubai\./);
  assert.ok(!/respect your quiet hours/.test(note), "the schedules do not all respect quiet hours");
  assert.match(note, /not a reminder you asked for at an exact time/);
  assert.match(note, /daily limit applies/);
});

test("the history query leaves out what is empty, trims the search, and passes the cursor and the limit", () => {
  assert.equal(turnsQuery(""), "limit=30");
  assert.equal(turnsQuery("  invoices  "), "q=invoices&limit=30");
  assert.equal(turnsQuery("a b&c", "2026-11-10T10:00:00.123456Z|11111111-1111-1111-1111-111111111111", 10), "q=a+b%26c&before=2026-11-10T10%3A00%3A00.123456Z%7C11111111-1111-1111-1111-111111111111&limit=10");
  assert.equal(turnsQuery("", null), "limit=30");
});
