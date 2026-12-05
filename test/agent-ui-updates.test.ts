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
  reminderProblem,
  SCHEDULE_TEXT,
  scheduleChip,
  scheduleWhen,
  splitSchedules,
  timeInputValue,
} from "../app/components/agent/updates-format";
import type { ChannelStatusView, NoticeView, ScheduleView } from "../lib/platform/owner/updates-view";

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
