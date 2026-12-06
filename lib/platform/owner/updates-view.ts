// What the Updates tab reads (docs/platform/PERSONAL_LAYER.md, PR D): the schedules and reminders, the notices the agent has sent, and
// how it reaches the owner. Plain JSON types (times are ISO strings), imported by the dashboard with `import type`, and builders that
// read through agent-scoped queries: another agent's schedules and notices are never in them.
//
// Response shapes by route:
//   GET    /api/agent/schedules               SchedulesResponse
//   PATCH  /api/agent/schedules               SchedulesResponse
//   POST   /api/agent/schedules/new           ScheduleView (201), a reminder
//   DELETE /api/agent/schedules/[id]          ScheduleView (the cancelled reminder)
//   GET    /api/agent/notices                 NoticesResponse
//   POST   /api/agent/digest/send             DigestSendResponse
//   POST   /api/agent/profile/email           EmailChallengeView
//   POST   /api/agent/profile/email/verify    ProfileView
//
// What the owner never receives: a verification code (the notice that carries one reads "Verification code" here), or anyone else's phone.
import type { NotifyChannel } from "../contracts";
import type { Queryable } from "../db";
import { MAX_ACTIVE_REMINDERS } from "./reminders";
import { CODE_REMOVED, listOwnerNotices, noticesToday, type NoticeChannel, type NoticeKind, type NoticeStatus, type OwnerNotice } from "./notices";
import { getOwnerSettings, ownerZone } from "./profile";
import { listSchedules, type Schedule, type ScheduleKind, type ScheduleRepeat, type ScheduleStatus } from "./schedules";
import { formatLocal, formatMinutes } from "./time";

const iso = (date: Date): string => date.toISOString();

export type ScheduleView = {
  id: string;
  kind: ScheduleKind;
  /** The agent's own (a digest, a review) or one the owner asked for. */
  system: boolean;
  status: ScheduleStatus;
  repeat: ScheduleRepeat | null;
  /** The wall time of day ("09:00") in the owner's zone, or null for a one-off. */
  time: string | null;
  /** Minutes since local midnight, for a time input. */
  localTime: number | null;
  exact: boolean;
  /** What a reminder says, as the owner wrote it. Null for the agent's own schedules. */
  note: string | null;
  nextRunAt: string | null;
  /** When it next fires, as the owner reads it ("Tue 10 Nov 2026, 09:00 (Asia/Dubai)"). */
  nextRunLocal: string | null;
  lastRunAt: string | null;
  runs: number;
};

export type SchedulesResponse = {
  /** The zone the times are in: the owner's time zone, or the deployment's default. */
  zone: string;
  schedules: ScheduleView[];
  /** How many reminders may wait at once. */
  maxReminders: number;
};

export function scheduleView(schedule: Schedule, zone: string): ScheduleView {
  return {
    id: schedule.id,
    kind: schedule.kind,
    system: schedule.createdBy === "system",
    status: schedule.status,
    repeat: schedule.repeat,
    time: schedule.localTime === null ? null : formatMinutes(schedule.localTime),
    localTime: schedule.localTime,
    exact: schedule.exact,
    note: schedule.note,
    nextRunAt: schedule.nextRunAt === null ? null : iso(schedule.nextRunAt),
    nextRunLocal: schedule.nextRunAt === null || schedule.status !== "active" ? null : formatLocal(schedule.nextRunAt, zone),
    lastRunAt: schedule.lastRunAt === null ? null : iso(schedule.lastRunAt),
    runs: schedule.runs,
  };
}

/** The agent's system schedules and its waiting reminders, with the times read in the owner's zone. */
export async function schedulesView(db: Queryable, agentId: string): Promise<SchedulesResponse> {
  const [schedules, zone] = await Promise.all([listSchedules(db, agentId), ownerZone(db, agentId)]);
  return { zone, schedules: schedules.map((schedule) => scheduleView(schedule, zone)), maxReminders: MAX_ACTIVE_REMINDERS };
}

export type NoticeView = {
  id: string;
  kind: NoticeKind;
  channel: NoticeChannel;
  /** Where it went: the owner's phone with all but the last four digits hidden, or their verified address. Null when it went nowhere. */
  to: string | null;
  subject: string | null;
  /** What it said. A verification code is never shown. */
  body: string;
  status: NoticeStatus;
  /** Why a notice was not sent or is not known to have been: a short code (`daily_cap`, `lease_expired`, `channel_off`, ...). */
  reason: string | null;
  createdAt: string;
  sentAt: string | null;
};

/** A notice in the list, with the cursor to pass as `before` to read the notices older than it. */
export type NoticeListItem = NoticeView & { cursor: string };

/** The owner's phone with all but the last four digits hidden: enough to recognise it, not to read it from a screenshot. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length <= 4 ? "••••" : `•••• ${digits.slice(-4)}`;
}

/**
 * The reasons this code gives for a notice that did not go (or may not have): the only `last_error` values the API passes on. A transport
 * reports its own text there (a provider's wording, which can quote the address or the message), and what the owner is sent is a short code.
 */
export const NOTICE_REASONS: ReadonlySet<string> = new Set([
  "channel_off",
  "no_verified_email",
  "no_phone",
  "cap_zero",
  "daily_cap",
  "cancelled",
  "forgotten",
  "lease_expired",
  "interrupted_after_start",
  "expired",
  "destination_changed",
  "destination_not_account_phone",
  "no_sender_address",
  "not_sent",
  "retryable_rejection_after_acceptance",
  "malformed_transport_outcome",
]);

/** What the owner is told when the transport gave a reason of its own: that the send failed, and no more. */
export const SEND_FAILED = "send_failed";

export const noticeReasonCode = (lastError: string | null): string | null => (lastError === null ? null : NOTICE_REASONS.has(lastError) ? lastError : SEND_FAILED);

export function noticeView(notice: OwnerNotice): NoticeView {
  const to = notice.destination === null ? null : notice.channel === "whatsapp" ? maskPhone(notice.destination) : notice.destination;
  return {
    id: notice.id,
    kind: notice.kind,
    channel: notice.channel,
    to,
    subject: notice.subject,
    body: notice.kind === "email_code" ? CODE_REMOVED : notice.body,
    status: notice.status,
    reason: noticeReasonCode(notice.lastError),
    createdAt: iso(notice.createdAt),
    sentAt: notice.sentAt === null ? null : iso(notice.sentAt),
  };
}

/** What `POST /api/agent/digest/send` answers: the notice it made, and whether it is on its way or was suppressed (no channel to send it by). */
export type DigestSendResponse = { notice: NoticeView; outcome: "queued" | "suppressed" };

/** What `POST /api/agent/profile/email` answers: where the code went, until when it works, and how many more codes may be asked for this hour. */
export type EmailChallengeView = { address: string; expiresAt: string; sendsLeft: number };

/** How the agent reaches the owner and what it has used today. */
export type ChannelStatusView = {
  channel: NotifyChannel;
  /** The owner's phone, masked: where WhatsApp messages go. */
  phone: string;
  /** The address they proved with a code, or null. */
  verifiedEmail: string | null;
  /** An address a code was sent to that is not proved yet, and until when the code works. */
  pendingEmail: { address: string; expiresAt: string } | null;
  dailyCap: number;
  /** Messages of the agent's own that count against today's limit, so far. */
  sentToday: number;
};

export type NoticesResponse = { items: NoticeListItem[]; next: string | null; status: ChannelStatusView };

const DEFAULT_NOTICE_LIMIT = 20;

/** The newest notices and the state of the channel. `phone` is the signed-in owner's own number, from their session. */
export async function noticesView(db: Queryable, agentId: string, phone: string, options: { limit?: number; before?: string; now?: Date } = {}): Promise<NoticesResponse> {
  const limit = options.limit ?? DEFAULT_NOTICE_LIMIT;
  const now = options.now ?? new Date();
  const [notices, settings, zone, pending] = await Promise.all([
    listOwnerNotices(db, agentId, { limit, ...(options.before === undefined ? {} : { before: options.before }) }),
    getOwnerSettings(db, agentId),
    ownerZone(db, agentId),
    db.query<{ address: string; expires_at: Date }>("select address, expires_at from email_challenges where agent_id = $1 and expires_at > $2", [agentId, now]),
  ]);
  const items = notices.map((notice) => ({ ...noticeView(notice), cursor: notice.cursor }));
  return {
    items,
    next: items.length === limit ? (items[items.length - 1]?.cursor ?? null) : null,
    status: {
      channel: settings.notifyChannel,
      phone: maskPhone(phone),
      verifiedEmail: settings.notifyEmailVerified ? settings.notifyEmail : null,
      pendingEmail: pending.rows[0] ? { address: pending.rows[0].address, expiresAt: iso(pending.rows[0].expires_at) } : null,
      dailyCap: settings.dailyCap,
      sentToday: await noticesToday(db, agentId, now, zone),
    },
  };
}
