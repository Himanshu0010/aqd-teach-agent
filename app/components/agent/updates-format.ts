// Plain-words formatting and small decisions for the Updates tab (docs/platform/PERSONAL_LAYER.md, PR D): what each schedule is called and
// does, how a notice and its status read, why a notice was not sent, and the checks a form makes before it asks the server. Pure: no React, no
// DOM, no fetch (test/agent-ui-updates.test.ts). Types come from lib/platform with `import type` only.
import type { ChannelStatusView, NoticeListItem, NoticesResponse, NoticeView, ScheduleView } from "@/lib/platform/owner/updates-view";
import type { Chip } from "./format";
import { minutesToTime, plural } from "./format";

type ScheduleKind = ScheduleView["kind"];

/** What each schedule is called, and what it does in a sentence the owner can act on. */
export const SCHEDULE_TEXT: Record<ScheduleKind, { label: string; what: string }> = {
  daily_digest: { label: "Daily update", what: "What each skill did, and what is waiting for you. Sent on your working days, and only when there is something to say." },
  weekly_review: { label: "Weekly review", what: "The week in one message, on the first working day of the week, when there was any activity." },
  review_reminder: { label: "Held-mail reminder", what: "A nudge in the afternoon when mail was held for your review and the morning update did not already list it." },
  shadow_check: { label: "Ready for live?", what: "A nudge when a skill has been in shadow mode for three days and decided ten messages. You still decide whether to go live." },
  reminder: { label: "Reminder", what: "A reminder you asked for." },
};

const REPEAT_TEXT = { daily: "every day", weekdays: "on your working days", weekly: "every week" } as const;

/** "every day at 09:00", "on your working days at 09:00", or, for a one-off, "once". */
export function scheduleWhen(schedule: Pick<ScheduleView, "repeat" | "time">): string {
  if (schedule.repeat === null) return "once";
  return `${REPEAT_TEXT[schedule.repeat]}${schedule.time === null ? "" : ` at ${schedule.time}`}`;
}

/** The chip of a schedule: running, or paused. A reminder that was said or cancelled is not listed. */
export function scheduleChip(schedule: Pick<ScheduleView, "status">): Chip {
  switch (schedule.status) {
    case "active":
      return { label: "On", tone: "ok" };
    case "paused":
      return { label: "Paused", tone: "muted" };
    case "done":
      return { label: "Said", tone: "muted" };
    case "cancelled":
      return { label: "Cancelled", tone: "muted" };
  }
}

/** Split the list into the agent's own schedules and the owner's reminders, in the order the server sent them. */
export function splitSchedules(schedules: readonly ScheduleView[]): { system: ScheduleView[]; reminders: ScheduleView[] } {
  return { system: schedules.filter((schedule) => schedule.system), reminders: schedules.filter((schedule) => !schedule.system) };
}

// ---------------------------------------------------------------------------------------------------------------
// Notices

export const NOTICE_KIND_TEXT: Record<NoticeView["kind"], string> = {
  daily_digest: "Daily update",
  weekly_review: "Weekly review",
  review_reminder: "Held-mail reminder",
  shadow_check: "Ready for live?",
  reminder: "Reminder",
  email_code: "Verification code",
};

const STATUS_CHIP: Record<NoticeView["status"], Chip> = {
  queued: { label: "Waiting to go", tone: "info" },
  sending: { label: "Sending", tone: "info" },
  sent: { label: "Sent", tone: "ok" },
  unknown: { label: "Not confirmed", tone: "warn" },
  failed: { label: "Not sent", tone: "bad" },
  suppressed: { label: "Not sent", tone: "muted" },
};

export const noticeChip = (status: NoticeView["status"]): Chip => STATUS_CHIP[status];

/** Why a notice did not go, or may not have: the server's short code in the owner's words. Empty for a code it does not know, and for a notice with no reason. */
const REASON_TEXT: Record<string, string> = {
  channel_off: "You have told your agent not to message you.",
  no_verified_email: "Your email channel has no verified address.",
  no_phone: "Your account has no phone number to message.",
  cap_zero: "Your daily limit of messages is 0.",
  daily_cap: "You had reached your daily limit of messages.",
  lease_expired: "Nobody confirmed that it arrived, so it was not sent again.",
  interrupted_after_start: "The send was interrupted, so it was not sent again in case it had gone out.",
  expired: "It waited more than a day and was dropped rather than arrive late.",
  destination_changed: "How to reach you was changed (the channel or the address) before it went.",
  cancelled: "You cancelled the reminder before it was said.",
  forgotten: "It was waiting when you asked me to forget everything, so it was stopped.",
  destination_not_account_phone: "It was for a phone that is not your account's.",
  no_sender_address: "The agent has no address to send from.",
  not_sent: "WhatsApp was not connected, and it could not be sent.",
};

export function noticeReason(notice: Pick<NoticeView, "status" | "reason">): string | null {
  if (notice.reason === null || notice.status === "sent" || notice.status === "queued" || notice.status === "sending") return null;
  return REASON_TEXT[notice.reason] ?? (notice.status === "failed" ? "The provider did not accept it." : null);
}

/** "On WhatsApp (•••• 0100)", "by email to a@b.test", or "nowhere". */
export function noticeWhere(notice: Pick<NoticeView, "channel" | "to">): string {
  if (notice.channel === "none" || notice.to === null) return "nowhere";
  return notice.channel === "whatsapp" ? `WhatsApp ${notice.to}` : `email to ${notice.to}`;
}

/**
 * The newest page read again (the tab does it every 20 seconds) keeps the older pages the owner already asked for. Replacing the list
 * with the first page would fold "Load more" back up under them. Cursors sort the way the list does (newest first, a fixed-width time
 * then the id), so what is older than the fresh page's last item is exactly what was loaded beyond it.
 */
export function refreshNotices(current: NoticesResponse | undefined, fresh: NoticesResponse): NoticesResponse {
  const oldest = fresh.items[fresh.items.length - 1]?.cursor;
  if (current === undefined || fresh.next === null || oldest === undefined) return fresh;
  const older: NoticeListItem[] = current.items.filter((item) => item.cursor < oldest);
  return older.length === 0 ? fresh : { ...fresh, items: [...fresh.items, ...older], next: current.next };
}

/** One line on how the agent reaches the owner now. */
export function channelStatusText(status: ChannelStatusView): string {
  switch (status.channel) {
    case "whatsapp":
      return `Your agent messages you on WhatsApp, on the number you signed in with (${status.phone}).`;
    case "email":
      return status.verifiedEmail === null ? "Your agent has no verified email address to write to." : `Your agent writes to ${status.verifiedEmail}.`;
    case "none":
      return "Your agent does not message you on its own. You can change that in the You tab.";
  }
}

/** "2 of 6 messages used today", or that the agent's own messages are off. */
export function dailyUseText(status: Pick<ChannelStatusView, "dailyCap" | "sentToday">): string {
  if (status.dailyCap === 0) return "Your daily limit is 0, so your agent sends nothing on its own.";
  return `${status.sentToday} of ${plural(status.dailyCap, "message")} used today.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Forms

/** What is wrong with a new reminder before it is sent, or null. The server decides the rest (the time, the bounds, the note's content). */
export function reminderProblem(draft: { at: string; note: string }): string | null {
  if (draft.at.trim() === "") return "Say when, for example “in 2 hours” or “tomorrow 9am”.";
  if (draft.note.trim() === "") return "Say what to remind you about.";
  if (Array.from(draft.note.trim()).length > 500) return "A reminder can be at most 500 characters.";
  return null;
}

/** What is wrong with an email address before a code is asked for, or null. A light check: the server holds the real one. */
export function emailProblem(address: string): string | null {
  const text = address.trim();
  if (text === "") return "Give the address to send the code to.";
  if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(text) || text.length > 254) return "That does not look like an email address.";
  return null;
}

/** What is wrong with a verification code before it is sent, or null. */
export function codeProblem(code: string): string | null {
  return /^\d{6}$/.test(code.trim()) ? null : "The code is six digits.";
}

/** A time input's value ("09:00") for a schedule's minutes, or the empty string for a one-off. */
export const timeInputValue = (localTime: number | null): string => (localTime === null ? "" : minutesToTime(localTime));
