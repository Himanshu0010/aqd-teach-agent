// The pure helpers behind the Updates tab (app/components/agent/updates-format.ts): what each schedule and notice is called, how a status and a
// reason read, and the checks the forms make before they ask the server. No React, no DOM, no fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  channelStatusText,
  codeProblem,
  dailyUseText,
  emailProblem,
  NOTICE_KIND_TEXT,
  noticeChip,
  noticeReason,
  noticeWhere,
  refreshNotices,
  reminderProblem,
  SCHEDULE_TEXT,
  scheduleChip,
  scheduleWhen,
  splitSchedules,
  timeInputValue,
} from "../app/components/agent/updates-format";
import type { ChannelStatusView, NoticeListItem, NoticesResponse, NoticeView, ScheduleView } from "../lib/platform/owner/updates-view";

const schedule = (patch: Partial<ScheduleView> = {}): ScheduleView => ({
  id: "11111111-1111-4111-8111-111111111111",
  kind: "daily_digest",
  system: true,
  status: "active",
  repeat: "weekdays",
  time: "09:00",
  localTime: 540,
  exact: false,
  note: null,
  nextRunAt: "2026-11-10T05:00:00.000Z",
  nextRunLocal: "Tue 10 Nov 2026, 09:00 (Asia/Dubai)",
  lastRunAt: null,
  runs: 0,
  ...patch,
});
const notice = (patch: Partial<NoticeView> = {}): NoticeView => ({
  id: "22222222-2222-4222-8222-222222222222",
  kind: "reminder",
  channel: "whatsapp",
  to: "•••• 0100",
  subject: "A reminder from your agent",
  body: "Reminder: Call Sam",
  status: "sent",
  reason: null,
  createdAt: "2026-11-10T05:00:00.000Z",
  sentAt: "2026-11-10T05:00:05.000Z",
  ...patch,
});
const status = (patch: Partial<ChannelStatusView> = {}): ChannelStatusView => ({ channel: "whatsapp", phone: "•••• 0100", verifiedEmail: null, pendingEmail: null, dailyCap: 6, sentToday: 2, ...patch });

test("every kind of schedule and notice has a name, and the agent's own schedules say what they do", () => {
  for (const kind of ["daily_digest", "weekly_review", "review_reminder", "shadow_check", "reminder"] as const) {
    assert.ok(SCHEDULE_TEXT[kind].label && SCHEDULE_TEXT[kind].what, kind);
  }
  for (const kind of ["daily_digest", "weekly_review", "review_reminder", "shadow_check", "reminder", "email_code"] as const) assert.ok(NOTICE_KIND_TEXT[kind], kind);
  assert.match(SCHEDULE_TEXT.shadow_check.what, /You still decide whether to go live/, "a nudge never goes live for the owner");
});

test("a schedule says when it comes, and a one-off says once", () => {
  assert.equal(scheduleWhen(schedule()), "on your working days at 09:00");
  assert.equal(scheduleWhen(schedule({ repeat: "daily", time: "10:00" })), "every day at 10:00");
  assert.equal(scheduleWhen(schedule({ repeat: "weekly", time: "09:30" })), "every week at 09:30");
  assert.equal(scheduleWhen(schedule({ repeat: null, time: null })), "once");
  assert.deepEqual(["active", "paused", "done", "cancelled"].map((value) => scheduleChip({ status: value as ScheduleView["status"] }).label), ["On", "Paused", "Said", "Cancelled"]);
  assert.equal(timeInputValue(540), "09:00");
  assert.equal(timeInputValue(null), "");
});

test("the schedules are split into the agent's own and the owner's reminders, in the server's order", () => {
  const a = schedule({ kind: "daily_digest" });
  const r = schedule({ kind: "reminder", system: false, repeat: null, time: null, note: "Call Sam" });
  const b = schedule({ kind: "weekly_review" });
  const { system, reminders } = splitSchedules([a, r, b]);
  assert.deepEqual(system, [a, b]);
  assert.deepEqual(reminders, [r]);
});

test("a notice's status reads in plain words, and only a notice that did not go gives a reason", () => {
  assert.deepEqual(["queued", "sending", "sent", "unknown", "failed", "suppressed"].map((value) => noticeChip(value as NoticeView["status"]).label), ["Waiting to go", "Sending", "Sent", "Not confirmed", "Not sent", "Not sent"]);
  assert.equal(noticeChip("unknown").tone, "warn");
  assert.equal(noticeChip("failed").tone, "bad");
  assert.equal(noticeReason(notice({ status: "sent" })), null);
  assert.equal(noticeReason(notice({ status: "queued", reason: "not_sent" })), null, "a notice that will be tried again has nothing to explain");
  assert.match(noticeReason(notice({ status: "suppressed", reason: "channel_off" }))!, /told your agent not to message you/);
  assert.match(noticeReason(notice({ status: "suppressed", reason: "daily_cap" }))!, /daily limit/);
  assert.match(noticeReason(notice({ status: "unknown", reason: "lease_expired" }))!, /not sent again/);
  assert.match(noticeReason(notice({ status: "failed", reason: "expired" }))!, /more than a day/);
  assert.match(noticeReason(notice({ status: "failed", reason: "no such mailbox" }))!, /provider did not accept/, "a provider's own words are never shown");
  assert.equal(noticeReason(notice({ status: "suppressed", reason: "something new" })), null);
  assert.equal(noticeReason(notice({ status: "suppressed", reason: null })), null);
});

test("where a notice went, and how the agent reaches the owner now", () => {
  assert.equal(noticeWhere(notice()), "WhatsApp •••• 0100");
  assert.equal(noticeWhere(notice({ channel: "email", to: "owner@acme.test" })), "email to owner@acme.test");
  assert.equal(noticeWhere(notice({ channel: "none", to: null })), "nowhere");
  assert.match(channelStatusText(status()), /on WhatsApp, on the number you signed in with \(•••• 0100\)/);
  assert.equal(channelStatusText(status({ channel: "email", verifiedEmail: "owner@acme.test" })), "Your agent writes to owner@acme.test.");
  assert.match(channelStatusText(status({ channel: "email", verifiedEmail: null })), /no verified email address/);
  assert.match(channelStatusText(status({ channel: "none" })), /does not message you on its own/);
  assert.equal(dailyUseText(status()), "2 of 6 messages used today.");
  assert.equal(dailyUseText(status({ dailyCap: 1, sentToday: 1 })), "1 of 1 message used today.");
  assert.match(dailyUseText(status({ dailyCap: 0 })), /sends nothing on its own/);
});

test("a reminder, an address and a code are checked before they are sent, and the server has the last word", () => {
  assert.equal(reminderProblem({ at: "tomorrow 9am", note: "Call Sam" }), null);
  assert.match(reminderProblem({ at: "  ", note: "Call Sam" })!, /Say when/);
  assert.match(reminderProblem({ at: "in 2h", note: "  " })!, /Say what to remind you about/);
  assert.match(reminderProblem({ at: "in 2h", note: "x".repeat(501) })!, /at most 500 characters/);
  assert.equal(reminderProblem({ at: "in 2h", note: "🔔".repeat(500) }), null, "an emoji counts once");
  assert.equal(emailProblem("owner@acme.test"), null);
  assert.equal(emailProblem("  owner@acme.test "), null);
  for (const bad of ["", "owner", "owner@", "a@b", "two@acme.test, three@acme.test", "a b@acme.test", "x".repeat(250) + "@acme.test"]) assert.ok(emailProblem(bad) !== null, bad);
  assert.equal(codeProblem("123456"), null);
  assert.equal(codeProblem(" 123456 "), null);
  for (const bad of ["", "12345", "1234567", "abcdef", "12 3456"]) assert.match(codeProblem(bad)!, /six digits/, bad);
});

// A notice as the list sends it: newest first, each with the cursor to read what is older than it (a fixed-width time, then the id).
const listed = (second: number): NoticeListItem => {
  const id = `00000000-0000-4000-8000-${String(second).padStart(12, "0")}`;
  return { ...notice({ id, createdAt: `2026-11-10T05:00:${String(second).padStart(2, "0")}.000Z` }), cursor: `2026-11-10T05:00:${String(second).padStart(2, "0")}.000000Z|${id}` };
};
const page = (seconds: number[], next: string | null): NoticesResponse => ({ items: seconds.map(listed), next, status: status() });

test("reading the newest page again keeps the older pages the owner already loaded, and picks up what is new", () => {
  // Loaded: the first page (59 down to 50) and one more (49 down to 40). The tab reads the first page again every 20 seconds.
  const first = [59, 58, 57, 56, 55, 54, 53, 52, 51, 50];
  const loaded: NoticesResponse = { ...page([...first, 49, 48, 47, 46, 45, 44, 43, 42, 41, 40], listed(40).cursor), status: status({ sentToday: 1 }) };
  const same = refreshNotices(loaded, page(first, listed(50).cursor));
  assert.deepEqual(same.items.map((item) => item.id), loaded.items.map((item) => item.id), "nothing new: the list is as it was");
  assert.equal(same.next, listed(40).cursor, "and 'load more' goes on from the last one loaded");
  assert.equal(same.status.sentToday, 2, "the channel's state is the fresh one");

  // Two notices arrived: the newest page now ends two earlier, and what had been its last two are not shown twice.
  const fresh = refreshNotices(loaded, page([61, 60, ...first.slice(0, 8)], listed(52).cursor));
  assert.deepEqual(
    fresh.items.map((item) => item.createdAt.slice(17, 19)),
    ["61", "60", "59", "58", "57", "56", "55", "54", "53", "52", "51", "50", "49", "48", "47", "46", "45", "44", "43", "42", "41", "40"],
  );
  assert.equal(new Set(fresh.items.map((item) => item.id)).size, fresh.items.length, "no notice twice");
  assert.equal(fresh.next, listed(40).cursor);

  // Nothing loaded beyond the first page: its last notice is still older than the fresh page's, so it stays, and the way on is from it.
  const onlyFirst = refreshNotices(page(first, listed(50).cursor), page([60, ...first.slice(0, 9)], listed(51).cursor));
  assert.deepEqual([onlyFirst.items.length, onlyFirst.next], [11, listed(50).cursor]);
  // Nothing loaded yet: the fresh page is the list.
  assert.equal(refreshNotices(undefined, page(first, listed(50).cursor)).items.length, 10);
  // A short fresh page is the whole list: there is nothing older to keep, and no more to load.
  const whole = refreshNotices(loaded, page([59, 58], null));
  assert.deepEqual([whole.items.length, whole.next], [2, null]);
  assert.deepEqual(refreshNotices(loaded, page([], null)).items, [], "no notices at all");
});

test("a notice that was cancelled says so, and one whose channel changed does not talk about an address", () => {
  assert.match(noticeReason(notice({ status: "suppressed", reason: "cancelled" }))!, /cancelled the reminder/);
  assert.match(noticeReason(notice({ status: "suppressed", reason: "forgotten" }))!, /asked me to forget everything, so it was stopped/);
  assert.doesNotMatch(noticeReason(notice({ status: "suppressed", reason: "destination_changed" }))!, /address it was for/);
  assert.match(noticeReason(notice({ status: "failed", reason: "send_failed" }))!, /provider did not accept/, "a failed send says only that");
  assert.equal(noticeReason(notice({ status: "unknown", reason: "send_failed" })), null, "and one that may have gone says nothing it cannot know");
});
