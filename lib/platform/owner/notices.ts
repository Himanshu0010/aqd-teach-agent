// Every message the agent sends its owner on its own (docs/platform/PERSONAL_LAYER.md, `notices.ts`): the ledger, the daily
// cap, the destination, and the two ways a notice leaves (email through the transport, WhatsApp through the bot).
//
// A notice is one row of `owner_notices`, unique by its dedupe key, so an occurrence that runs twice records one message. It
// goes to the owner's own handles and nowhere else:
//
// - WhatsApp: the phone of the account that owns the agent, read from the account (never from mail, a skill or a setting).
// - Email: `owner_settings.notify_email`, and only after the owner proved it with a code. The one exception is the code
//   itself (`email_code`), which has to reach an address that is not yet proved, and only the address of the open challenge.
//
// The destination is decided when the notice is recorded and checked again when it leaves, so a notice queued for an address
// the owner has since replaced is suppressed instead of sent.
//
// Sending follows the outbox's discipline, because a message that went out cannot be taken back: `queued -> sending` in its
// own transaction (the crash marker), then the transport, then the outcome. An accepted send is `sent`; a rejection the
// transport proves happened before anything was accepted may be tried again; a timeout or an ambiguous answer is `unknown`
// and is never sent again by itself. The global outbound stop holds email notices queued (it does not fail them). WhatsApp
// notices are claimed by the bot, which holds the connection: a claim is `sending` with a two-minute lease, and a claim whose
// lease runs out without an answer becomes `unknown`.
//
// Nothing here logs or stores more than ids, counts and error classes: a notice body is the owner's own digest or reminder.
//
// Logs (docs/platform/ARCHITECTURE.md, "Logs and traces"), under the notice's own trace wherever it is handled: `notice.queued`,
// `notice.suppressed` (a reason code), `notice.capped`, `notice.held` (the outbound stop, quiet hours), `notice.claimed` (by the
// WhatsApp bot), `notice.send_started` (email), then `notice.sent`, `notice.unknown`, `notice.failed` or `notice.requeued`. Ids,
// kinds, channels and codes: never the body, the subject or the destination.
import type pg from "pg";
import { currentTraceId, log, withLogContext } from "../../log";
import { agentEmailAddress } from "../config";
import { isUuid, parseJobPayload } from "../contracts";
import { isOutboundDisabled } from "../controls";
import { inTransaction, withTransaction, type Queryable } from "../db";
import { sha256Hex } from "../digest";
import { deferJob, enqueueJob, type Job } from "../jobs";
import { MAX_ERROR_LENGTH, deadline, describeError, type MailTransport, type SendOutcome } from "../transport/types";
import { findUserById } from "../../auth";
import { getOwnerSettings, ownerZone } from "./profile";
import { cutText } from "./refusals";
import { afterQuietHours, isCursorTimestamp, isQuiet, localParts, wallTimeToInstant } from "./time";

export type NoticeKind = "daily_digest" | "weekly_review" | "review_reminder" | "shadow_check" | "reminder" | "email_code";
/** The kinds that come from a schedule: they respect quiet hours and the daily cap. */
export type ScheduledNoticeKind = Exclude<NoticeKind, "email_code">;
export type NoticeChannel = "whatsapp" | "email" | "none";
export type NoticeStatus = "queued" | "sending" | "sent" | "unknown" | "failed" | "suppressed";

export type OwnerNotice = {
  id: string;
  agentId: string;
  scheduleId: string | null;
  kind: NoticeKind;
  channel: NoticeChannel;
  /** The phone or address it was for; null for a notice that was suppressed. */
  destination: string | null;
  dedupeKey: string;
  subject: string | null;
  body: string;
  status: NoticeStatus;
  attempts: number;
  providerMessageId: string | null;
  /** Why a notice was suppressed, failed or is unknown: a short code, never text of the message. */
  lastError: string | null;
  createdAt: Date;
  sentAt: Date | null;
};

type NoticeRow = {
  id: string;
  agent_id: string;
  schedule_id: string | null;
  kind: NoticeKind;
  channel: NoticeChannel;
  destination: string | null;
  dedupe_key: string;
  subject: string | null;
  body: string;
  status: NoticeStatus;
  attempts: number;
  provider_message_id: string | null;
  last_error: string | null;
  created_at: Date;
  sent_at: Date | null;
};

const COLUMNS = "id, agent_id, schedule_id, kind, channel, destination, dedupe_key, subject, body, status, attempts, provider_message_id, last_error, created_at, sent_at";

const toNotice = (row: NoticeRow): OwnerNotice => ({
  id: row.id,
  agentId: row.agent_id,
  scheduleId: row.schedule_id,
  kind: row.kind,
  channel: row.channel,
  destination: row.destination,
  dedupeKey: row.dedupe_key,
  subject: row.subject,
  body: row.body,
  status: row.status,
  attempts: row.attempts,
  providerMessageId: row.provider_message_id,
  lastError: row.last_error,
  createdAt: row.created_at,
  sentAt: row.sent_at,
});

/** How long a claim (WhatsApp) or a send (email) may go unanswered before the notice is `unknown`. */
export const NOTICE_LEASE_MS = 2 * 60_000;
/** A notice nobody could deliver in a day is no longer news: it fails instead of arriving late (an email code expires with its challenge). */
export const NOTICE_EXPIRES_AFTER_MS = 24 * 60 * 60_000;
export const EMAIL_CODE_TTL_MS = 15 * 60_000;
/** How often the job of an email notice that the outbound stop is holding looks again. */
const HOLD_RECHECK_MS = 60_000;
/** A WhatsApp notice the bot proved it could not send is offered again, up to this many claims. */
const MAX_CLAIMS = 3;
const MAX_SUBJECT_CHARS = 200;
const MAX_BODY_CHARS = 4000;

/** What stands in for a verification code once its message has gone out or lapsed: the code is not kept in the ledger. */
export const CODE_REMOVED = "Verification code (removed once it was sent or had expired).";

// ---------------------------------------------------------------------------------------------------------------
// Where a notice may go

export type Destination =
  | { channel: "whatsapp"; destination: string }
  | { channel: "email"; destination: string }
  | { channel: "none"; reason: "channel_off" | "no_phone" | "no_verified_email" };

/**
 * The owner's own handle for the channel they chose, and nothing else. WhatsApp: the account's phone number. Email: the
 * address they proved with a code. A channel set to `none`, an account that has no phone, or an email channel without a
 * verified address has no destination, and the notice is recorded as suppressed so the dashboard still shows it.
 */
export async function resolveDestination(db: Queryable, agentId: string): Promise<Destination> {
  const settings = await getOwnerSettings(db, agentId);
  if (settings.notifyChannel === "none") return { channel: "none", reason: "channel_off" };
  if (settings.notifyChannel === "email") {
    return settings.notifyEmail !== null && settings.notifyEmailVerified
      ? { channel: "email", destination: settings.notifyEmail }
      : { channel: "none", reason: "no_verified_email" };
  }
  const { rows } = await db.query<{ owner_id: string }>("select owner_id from personal_agents where id = $1", [agentId]);
  const owner = rows[0] === undefined ? null : await findUserById(rows[0].owner_id);
  return owner === null ? { channel: "none", reason: "no_phone" } : { channel: "whatsapp", destination: owner.phone };
}

/** The first moment of the owner's local day that `instant` falls in. */
export function startOfLocalDay(instant: Date, zone: string): Date {
  const p = localParts(instant, zone);
  return wallTimeToInstant({ year: p.year, month: p.month, day: p.day, hour: 0, minute: 0 }, zone);
}

/**
 * Notices of the agent's own that count against today's cap: recorded since the owner's local midnight and either on their
 * way, sent, or of unknown outcome. Suppressed and failed ones never reached the owner, and an email code is exempt.
 */
export async function noticesToday(db: Queryable, agentId: string, now: Date, zone: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `select count(*)::int as n from owner_notices
     where agent_id = $1 and kind <> 'email_code' and status in ('sent', 'unknown', 'queued', 'sending') and created_at >= $2`,
    [agentId, startOfLocalDay(now, zone)],
  );
  return rows[0]!.n;
}

// ---------------------------------------------------------------------------------------------------------------
// Recording a notice

export type QueueNoticeInput = {
  agentId: string;
  scheduleId?: string | null;
  kind: ScheduledNoticeKind;
  /** Unique across every notice: one message per occurrence (`scheduleId:occurrence`, with a suffix when one occurrence says several things). */
  dedupeKey: string;
  subject: string;
  body: string;
  destination: Destination;
  now: Date;
};

export type QueueNoticeResult =
  | { status: "queued" | "suppressed" | "duplicate"; notice: OwnerNotice }
  | { status: "capped"; sentToday: number; cap: number }
  /** A reminder whose schedule was cancelled, or whose note was cleared, after the job read it (CANCEL REMINDERS, FORGET ALL): nothing is recorded. */
  | { status: "gone" };

/**
 * Records one notice of a schedule, or says why not. In one transaction under a lock on the agent (two occurrences recorded at
 * once must not both fit under the last place of the cap):
 *
 * - a dedupe key that already holds a notice returns it (`duplicate`), whatever the cap says now: an occurrence that runs again
 *   after a crash must not be moved or skipped because its own first run used the last place;
 * - no destination, or a cap of zero (the owner turned the agent's own messages off), records it `suppressed` with channel
 *   `none`, so the dashboard shows what would have been said and why it was not;
 * - a cap that is reached returns `capped` and records nothing;
 * - a reminder whose schedule is no longer there to say it (cancelled, or its note cleared) returns `gone` and records nothing: the job
 *   read the schedule and its note some round trips ago, and CANCEL REMINDERS and FORGET ALL do not take the lock above, so what the job
 *   holds can be stale. The check is made under the same lock a forget takes on the agent and a share lock on the schedule's row, so the
 *   two either happen in this order (the check sees the cancel) or the other way (the cancel or forget then finds this notice, queued,
 *   and stops it);
 * - otherwise it is `queued`, and for email the `notice.send` job is queued with it.
 */
export async function queueOwnerNotice(db: Queryable, input: QueueNoticeInput & { kind: Exclude<ScheduledNoticeKind, "reminder"> }): Promise<Exclude<QueueNoticeResult, { status: "gone" }>>;
export async function queueOwnerNotice(db: Queryable, input: QueueNoticeInput): Promise<QueueNoticeResult>;
export async function queueOwnerNotice(db: Queryable, input: QueueNoticeInput): Promise<QueueNoticeResult> {
  return inTransaction(db, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`aqd.owner_notices:${input.agentId}`]);
    const existing = await tx.query<NoticeRow>(`select ${COLUMNS} from owner_notices where dedupe_key = $1`, [input.dedupeKey]);
    const about = { noticeKind: input.kind, scheduleId: input.scheduleId ?? null };
    if (existing.rows[0]) {
      log.info("notice.duplicate", { ...about, noticeId: existing.rows[0].id, status: existing.rows[0].status });
      return { status: "duplicate", notice: toNotice(existing.rows[0]) };
    }
    // A reminder carries the owner's own note: it is said only while its schedule still holds it. The note is also the one thing a forget clears.
    if (input.kind === "reminder" && input.scheduleId !== undefined && input.scheduleId !== null) {
      await tx.query("select 1 from personal_agents where id = $1 for no key update", [input.agentId]);
      const schedule = await tx.query<{ status: string; note: string | null }>(
        "select status, note from agent_schedules where id = $1 and agent_id = $2 for share",
        [input.scheduleId, input.agentId],
      );
      const row = schedule.rows[0];
      // A one-off is `done` from the moment its occurrence was queued, so `done` still says it; `cancelled` and `paused` do not.
      if (row === undefined || (row.status !== "active" && row.status !== "done") || row.note === null) {
        log.info("notice.gone", { ...about, reason: row === undefined ? "no_schedule" : row.note === null ? "note_cleared" : row.status });
        return { status: "gone" };
      }
    }

    const [settings, zone] = await Promise.all([getOwnerSettings(tx, input.agentId), ownerZone(tx, input.agentId)]);
    const subject = cutText(input.subject, MAX_SUBJECT_CHARS);
    const body = cutText(input.body, MAX_BODY_CHARS);
    const suppress = input.destination.channel === "none" ? input.destination.reason : settings.dailyCap === 0 ? "cap_zero" : null;
    if (suppress !== null) {
      const notice = await insertNotice(tx, { ...input, subject, body, channel: "none", destination: null, status: "suppressed", lastError: suppress });
      log.info("notice.suppressed", { ...about, noticeId: notice?.id ?? null, reason: suppress });
      return { status: "suppressed", notice: notice! };
    }
    const sentToday = await noticesToday(tx, input.agentId, input.now, zone);
    if (sentToday >= settings.dailyCap) {
      log.info("notice.capped", { ...about, reason: "daily_cap", sentToday, cap: settings.dailyCap });
      return { status: "capped", sentToday, cap: settings.dailyCap };
    }
    const where = input.destination as Exclude<Destination, { channel: "none" }>;
    const notice = await insertNotice(tx, { ...input, subject, body, channel: where.channel, destination: where.destination, status: "queued", lastError: null });
    if (notice === null) return { status: "duplicate", notice: toNotice((await tx.query<NoticeRow>(`select ${COLUMNS} from owner_notices where dedupe_key = $1`, [input.dedupeKey])).rows[0]!) };
    log.info("notice.queued", { ...about, noticeId: notice.id, channel: notice.channel, bodyLength: body.length });
    if (notice.channel === "email") await enqueueNoticeSend(tx, notice);
    return { status: "queued", notice };
  });
}

type InsertInput = {
  agentId: string;
  scheduleId?: string | null;
  kind: NoticeKind;
  dedupeKey: string;
  subject: string;
  body: string;
  channel: NoticeChannel;
  destination: string | null;
  status: NoticeStatus;
  lastError: string | null;
  now: Date;
};

/** Inserts one notice (null when its dedupe key is taken). The clock is the caller's, so a notice sits in the day it was made for. */
export async function insertNotice(db: Queryable, input: InsertInput): Promise<OwnerNotice | null> {
  const { rows } = await db.query<NoticeRow>(
    `insert into owner_notices (agent_id, schedule_id, kind, channel, destination, dedupe_key, subject, body, status, last_error, created_at, updated_at, trace_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12)
     on conflict (dedupe_key) do nothing
     returning ${COLUMNS}`,
    [input.agentId, input.scheduleId ?? null, input.kind, input.channel, input.destination, input.dedupeKey, input.subject, input.body, input.status, input.lastError, input.now, currentTraceId()],
  );
  return rows[0] ? toNotice(rows[0]) : null;
}

/** Queues the job that sends an email notice. One job per notice. */
export async function enqueueNoticeSend(db: Queryable, notice: Pick<OwnerNotice, "id" | "agentId">): Promise<void> {
  await enqueueJob(db, { kind: "notice.send", agentId: notice.agentId, refId: notice.id, payload: { noticeId: notice.id } });
}

/** One notice of the agent, or null when it is not this agent's. */
export async function getOwnerNotice(db: Queryable, agentId: string, noticeId: string): Promise<OwnerNotice | null> {
  if (!isUuid(noticeId)) return null;
  const { rows } = await db.query<NoticeRow>(`select ${COLUMNS} from owner_notices where id = $1 and agent_id = $2`, [noticeId, agentId]);
  return rows[0] ? toNotice(rows[0]) : null;
}

const CURSOR_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** The parts of a cursor this module handed out (its time and its notice id), or null for anything else: a time that is not a real one fails in the query's cast. */
const cursorOf = (value: string): RegExpExecArray | null => {
  const match = CURSOR.exec(value);
  return match !== null && isCursorTimestamp(match[1]!) ? match : null;
};
/** True for a cursor this module handed out, so a route can refuse anything else before it reaches a query. */
export const isNoticeCursor = (value: string): boolean => cursorOf(value) !== null;

export type ListedNotice = OwnerNotice & { cursor: string };

/** The agent's notices, newest first, with a cursor for the next page. Another agent's are never in it. */
export async function listOwnerNotices(db: Queryable, agentId: string, options: { limit: number; before?: string }): Promise<ListedNotice[]> {
  const limit = Math.min(Math.max(Math.trunc(options.limit), 1), 100);
  const cursor = options.before === undefined ? null : cursorOf(options.before);
  if (options.before !== undefined && cursor === null) throw new RangeError("The cursor is not one this list handed out.");
  const { rows } = await db.query<NoticeRow & { cursor: string }>(
    `select ${COLUMNS}, to_char(created_at at time zone 'UTC', ${CURSOR_FORMAT}) || '|' || id::text as cursor
     from owner_notices
     where agent_id = $1 and ($2::timestamptz is null or (created_at, id) < ($2::timestamptz, $3::uuid))
     order by created_at desc, id desc
     limit $4`,
    [agentId, cursor?.[1] ?? null, cursor?.[2] ?? null, limit],
  );
  return rows.map((row) => ({ ...toNotice(row), cursor: row.cursor }));
}

// ---------------------------------------------------------------------------------------------------------------
// Email: the `notice.send` job

export type NoticeSendOptions = {
  transport: MailTransport;
  /** The address mail goes from (the shared agent address). Default AQD_AGENT_EMAIL_ADDRESS. */
  from?: string;
  now?: () => Date;
  /** The most time one transport call may take before the outcome is `unknown`. Default 45 s. */
  sendDeadlineMs?: number;
  /**
   * The worker's handler context (lib/platform/worker.ts HandlerContext). A notice the outbound stop holds looks again every minute, for up
   * to a day: the first hold is logged at info and tells the worker the lease was `idle`; while the job is `rechecking` the same hold is
   * logged at debug, so a long stop is a state change in the log, not three lines a minute per notice.
   */
  hold?: { rechecking?: boolean; idle?(): void };
};

/** The longest one transport call may take; the outbox's own default. */
const DEFAULT_SEND_DEADLINE_MS = 45_000;

type Authorized = { id: string; message: { effectKey: string; from: string; to: string; subject: string; text: string } };

/**
 * Runs one `notice.send` job: sends an email notice once and records what happened. Everything is scoped to the job's agent,
 * and running the job again never sends twice: a notice that is no longer `queued` is left alone, and one found `sending`
 * (a crash after the send began, or a second run at the same moment) becomes `unknown` and sends nothing.
 *
 * `db` must be a pool, because the send happens between two committed transactions. Returns `retry` only for a rejection the
 * transport proved happened before anything was accepted and that may pass (the job's backoff then applies); everything else,
 * a notice held by the outbound stop included, is `done` (a held notice's job is handed back to the queue, due in a minute).
 */
export async function handleNoticeSend(db: pg.Pool, job: Job, options: NoticeSendOptions): Promise<"done" | "retry"> {
  if (job.kind !== "notice.send") throw new Error(`handleNoticeSend cannot run a ${job.kind} job.`);
  const { noticeId } = parseJobPayload("notice.send", job.payload);
  const now = (options.now ?? (() => new Date()))();
  const from = options.from ?? safeSharedAddress();

  const authorized = await authorize(db, job, noticeId, now, from);
  if (authorized === "held") {
    // Not failing and not ready: the job comes back without spending an attempt (see deferJob).
    const held = { noticeId, channel: "email", reason: "outbound_stop", recheckMs: HOLD_RECHECK_MS };
    if (options.hold?.rechecking === true) log.debug("notice.held", { ...held, rechecking: true });
    else log.info("notice.held", held);
    await deferJob(db, job, new Date(now.getTime() + HOLD_RECHECK_MS));
    options.hold?.idle?.();
    return "done";
  }
  if (authorized !== null && "heldUntil" in authorized) {
    // The owner is in their quiet hours: the job comes back when they end, again without spending an attempt.
    log.info("notice.held", { noticeId, channel: "email", reason: "quiet_hours", heldUntil: authorized.heldUntil });
    await deferJob(db, job, authorized.heldUntil);
    return "done";
  }
  if (authorized === null) return "done";
  log.info("notice.send_started", { noticeId, channel: "email", transport: options.transport.kind, attempt: job.attempts });
  const outcome = await send(options, authorized.message);
  return settle(db, job, authorized, outcome, now);
}

function safeSharedAddress(): string | undefined {
  try {
    return agentEmailAddress();
  } catch {
    return undefined;
  }
}

/** Tx A: lock the notice, check everything that can have changed since it was recorded, and mark it `sending`. */
async function authorize(db: pg.Pool, job: Job, noticeId: string, now: Date, from: string | undefined): Promise<Authorized | { heldUntil: Date } | "held" | null> {
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<NoticeRow>(`select ${COLUMNS} from owner_notices where id = $1 and agent_id = $2 for update`, [noticeId, job.agentId]);
    const notice = rows[0];
    if (!notice) return null;
    // A send that began and never reported back: nobody knows whether it went out, so nothing is sent.
    if (notice.status === "sending") {
      await finish(tx, notice, "unknown", { lastError: "interrupted_after_start", now });
      return null;
    }
    if (notice.status !== "queued" || notice.channel !== "email" || notice.destination === null) return null;
    if (now.getTime() - notice.created_at.getTime() > (notice.kind === "email_code" ? EMAIL_CODE_TTL_MS : NOTICE_EXPIRES_AFTER_MS)) {
      await finish(tx, notice, "failed", { lastError: "expired", now });
      return null;
    }
    // A shared lock on the stop control makes setOutboundDisabled wait for this transaction, so once a stop commits no later
    // send slips past it. A stop holds the notice: it stays queued and its job comes back.
    await tx.query("select 1 from platform_controls where key = 'outbound_disabled' for share");
    if (await isOutboundDisabled(tx)) return "held";
    if (from === undefined) {
      await finish(tx, notice, "failed", { lastError: "no_sender_address", now });
      return null;
    }
    if (!(await destinationStillTheirs(tx, notice, now))) {
      await finish(tx, notice, "suppressed", { lastError: "destination_changed", now });
      return null;
    }
    // Quiet hours are held at the moment a notice leaves, as they are at the bot's claim: a notice that the outbound stop (or a long retry)
    // kept waiting would otherwise be sent the moment the stop lifts, at two in the morning for the owner. Its day-long expiry still applies.
    const quiet = await quietHold(tx, notice, now);
    if (quiet !== null) return { heldUntil: quiet };
    await tx.query(
      "update owner_notices set status = 'sending', attempts = attempts + 1, lease_until = $3, last_error = null, updated_at = $4 where id = $1 and agent_id = $2",
      [notice.id, notice.agent_id, new Date(now.getTime() + NOTICE_LEASE_MS), now],
    );
    return {
      id: notice.id,
      message: { effectKey: sha256Hex(notice.id), from, to: notice.destination, subject: notice.subject ?? "A message from your agent", text: notice.body },
    };
  });
}

/**
 * When the owner's quiet hours end, if a notice may not go out now because they are inside them; null when it may. The kinds that are
 * not held are the ones the WhatsApp claim does not hold either: a verification code (the owner is waiting for it), a reminder whose
 * schedule is `exact` (said at the minute they asked for), and the digest they asked to see now.
 */
async function quietHold(tx: Queryable, notice: NoticeRow, now: Date): Promise<Date | null> {
  if (notice.kind === "email_code" || notice.dedupe_key.startsWith("digest_now:")) return null;
  if (notice.kind === "reminder" && notice.schedule_id !== null) {
    const exact = await tx.query("select 1 from agent_schedules where id = $1 and agent_id = $2 and exact", [notice.schedule_id, notice.agent_id]);
    if (exact.rowCount === 1) return null;
  }
  const [settings, zone] = await Promise.all([getOwnerSettings(tx, notice.agent_id), ownerZone(tx, notice.agent_id)]);
  const quiet = { start: settings.quietStart, end: settings.quietEnd };
  return isQuiet(now, zone, quiet) ? afterQuietHours(now, zone, quiet) : null;
}

/**
 * Whether the address is still the owner's to be written to. A code goes only to the address of the open, unexpired challenge; every
 * other notice only to the verified notify address of an owner who still has email as their channel. Anything else was replaced
 * after the notice was recorded, and it is not sent.
 */
async function destinationStillTheirs(tx: Queryable, notice: NoticeRow, now: Date): Promise<boolean> {
  const check =
    notice.kind === "email_code"
      ? await tx.query("select 1 from email_challenges where agent_id = $1 and address = $2 and expires_at > $3", [notice.agent_id, notice.destination, now])
      : await tx.query(
          "select 1 from owner_settings where agent_id = $1 and notify_channel = 'email' and notify_email = $2 and notify_email_verified_at is not null",
          [notice.agent_id, notice.destination],
        );
  return check.rowCount === 1;
}

/** Calls the transport under a deadline. A throw, a hang or a malformed answer is `unknown`. */
async function send(options: NoticeSendOptions, message: Authorized["message"]): Promise<SendOutcome> {
  const limit = deadline(options.sendDeadlineMs ?? DEFAULT_SEND_DEADLINE_MS);
  const expired = new Promise<SendOutcome>((resolve) => {
    limit.signal.addEventListener("abort", () => resolve({ status: "unknown", error: "The send deadline passed before the transport answered." }), { once: true });
  });
  try {
    const sending = options.transport.send(message, limit.signal);
    sending.catch(() => undefined); // When the deadline wins, a later rejection must not become an unhandled one.
    return validOutcome(await Promise.race([sending, expired]));
  } catch (error) {
    return { status: "unknown", error: describeError(error) };
  } finally {
    limit.clear();
  }
}

function validOutcome(value: SendOutcome): SendOutcome {
  if (value?.status === "accepted") return { status: "accepted", providerMessageId: typeof value.providerMessageId === "string" ? value.providerMessageId.slice(0, 998) : null };
  if (value?.status === "rejected" && typeof value.permanent === "boolean") {
    if (value.acceptedByProvider !== true) return { status: "rejected", permanent: value.permanent, error: shorten(value.error) };
    // Once the provider took the message a retry could send it twice, so a rejection after acceptance is final.
    if (!value.permanent) return { status: "unknown", error: "retryable_rejection_after_acceptance" };
    return { status: "rejected", permanent: true, acceptedByProvider: true, error: shorten(value.error) };
  }
  if (value?.status === "unknown") return { status: "unknown", error: shorten(value.error) };
  return { status: "unknown", error: "malformed_transport_outcome" };
}

const shorten = (error: unknown): string => (typeof error === "string" && error ? error.slice(0, MAX_ERROR_LENGTH) : "no_error_text");

/** Tx B: record the outcome of the send. */
async function settle(db: pg.Pool, job: Job, authorized: Authorized, outcome: SendOutcome, now: Date): Promise<"done" | "retry"> {
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<NoticeRow>(`select ${COLUMNS} from owner_notices where id = $1 and agent_id = $2 for update`, [authorized.id, job.agentId]);
    const notice = rows[0];
    if (!notice) return "done";
    // Normally still `sending`. When the stalled-notice sweep already guessed `unknown`, this run's definite answer is the better
    // fact and replaces the guess. Anything else (settled in the meantime) keeps its state.
    if (notice.status !== "sending" && notice.status !== "unknown") return "done";
    switch (outcome.status) {
      case "accepted":
        await finish(tx, notice, "sent", { providerMessageId: outcome.providerMessageId, now });
        return "done";
      case "rejected": {
        if (outcome.permanent || outcome.acceptedByProvider === true || notice.status === "unknown" || job.attempts >= job.maxAttempts) {
          await finish(tx, notice, "failed", { lastError: outcome.error, now });
          return "done";
        }
        // Proven not sent and it may pass: back to the queue for the job's next attempt.
        await tx.query("update owner_notices set status = 'queued', lease_until = null, last_error = $3, updated_at = $4 where id = $1 and agent_id = $2", [notice.id, notice.agent_id, outcome.error, now]);
        log.warn("notice.requeued", { noticeId: notice.id, noticeKind: notice.kind, channel: notice.channel, reason: "rejected_retryable", attempt: job.attempts });
        return "retry";
      }
      case "unknown":
        if (notice.status === "sending") await finish(tx, notice, "unknown", { lastError: outcome.error, now });
        return "done";
    }
  });
}

type Finish = { lastError?: string | null; providerMessageId?: string | null; now: Date };

/** A reason the log line may carry: one of this module's codes (`expired`, `not_sent`), never a transport's error text. */
const REASON_CODE = /^[a-z_]{1,40}$/;

/**
 * Moves a notice to a final-ish status, and logs `notice.<status>` (sent, unknown, failed, suppressed) with its reason code. A
 * verification code leaves the ledger with it: the body is replaced once the message is no longer waiting.
 */
async function finish(tx: Queryable, notice: Pick<NoticeRow, "id" | "agent_id" | "kind"> & { channel?: NoticeChannel }, status: NoticeStatus, patch: Finish): Promise<void> {
  const reason = patch.lastError === undefined || patch.lastError === null ? null : REASON_CODE.test(patch.lastError) ? patch.lastError : "transport_error";
  const fields = { noticeId: notice.id, noticeKind: notice.kind, channel: notice.channel ?? null, ...(reason === null ? {} : { reason }) };
  if (status === "sent") log.info("notice.sent", fields);
  else if (status === "failed") log.error("notice.failed", fields);
  else log.warn(`notice.${status}`, fields);
  await tx.query(
    `update owner_notices set status = $3, lease_until = null, last_error = $4, provider_message_id = coalesce($5, provider_message_id),
       sent_at = case when $3 = 'sent' then $6 else sent_at end, body = case when kind = 'email_code' then $7 else body end, updated_at = $6
     where id = $1 and agent_id = $2`,
    [notice.id, notice.agent_id, status, patch.lastError ?? null, patch.providerMessageId ?? null, patch.now, CODE_REMOVED],
  );
}

// ---------------------------------------------------------------------------------------------------------------
// WhatsApp: claimed by the bot

/** What the bot's short history of the chat keeps in place of a reminder's text: the text is the owner's own note, and a forget has to be able to reach every copy. */
export const REMINDER_HISTORY_MARKER = "[reminder sent]";

/** `traceId` is the notice's own trace (the turn that asked for a reminder, the schedule's occurrence), so its delivery logs under it. */
export type ClaimedNotice = { id: string; phone: string; text: string; logAs?: string; traceId?: string };

/**
 * The phones the bot serves, each with the owner of the account it belongs to. A notice is delivered only to a phone in this
 * map, and only when the phone belongs to the owner of the agent the notice is from.
 */
export type ServedPhones = ReadonlyMap<string, string>;

type ClaimRow = NoticeRow & { owner_id: string; trace_id: string | null };
/** `ClaimRow` with the channel the owner has chosen now (WhatsApp when they never changed it), read when the notice is claimed. */
type ClaimedRow = ClaimRow & { notify_channel: NoticeChannel };

/**
 * Claims up to `limit` queued WhatsApp notices for the bot to send, marking each `sending` with a two-minute lease. Only notices
 * whose destination is a phone the bot serves are looked at, and each is checked against the account: the destination must be the
 * phone of the owner of the agent that wrote the notice (a notice for a phone that has since changed hands is suppressed, never
 * sent to its new holder), and WhatsApp must still be the owner's channel (`destination_changed` otherwise, like an email notice
 * whose address was replaced). A notice that waited more than a day fails instead of arriving late. Concurrent claims never
 * receive the same notice.
 *
 * Quiet hours hold here too, not only when the occurrence runs: a notice recorded in the morning that a bot which was not running
 * claims at night must not wake the owner. While the owner's clock is inside their quiet hours a notice stays `queued` (its
 * day-long expiry still runs, and the sweep fails it) and is claimed once they end. Three kinds of notice are not held: a
 * verification code, a reminder the owner asked for at an exact minute (`exact`), and the digest the owner asked to see now on the
 * dashboard (its dedupe key starts with `digest_now:`). A held notice does not use up the claim's `limit`.
 */
export async function claimWhatsAppNotices(db: Queryable, options: { limit: number; served: ServedPhones; now?: Date }): Promise<ClaimedNotice[]> {
  const now = options.now ?? new Date();
  const limit = Math.min(Math.max(Math.trunc(options.limit), 1), 50);
  const phones = [...options.served.keys()];
  if (phones.length === 0) return [];
  return inTransaction(db, async (tx) => {
    // The owners whose clock is inside their quiet hours right now. Their zone and hours are the owner's settings, not a column of the
    // notice, so they are worked out here and the query below leaves those owners' notices alone (apart from the kinds that are not held).
    const waiting = await tx.query<{ agent_id: string }>(
      "select distinct agent_id from owner_notices where channel = 'whatsapp' and status = 'queued' and destination = any($1::text[])",
      [phones],
    );
    const quiet: string[] = [];
    for (const { agent_id: agentId } of waiting.rows) {
      const [settings, zone] = await Promise.all([getOwnerSettings(tx, agentId), ownerZone(tx, agentId)]);
      if (isQuiet(now, zone, { start: settings.quietStart, end: settings.quietEnd })) quiet.push(agentId);
    }
    const { rows } = await tx.query<ClaimedRow>(
      `select ${COLUMNS.split(", ").map((column) => `n.${column}`).join(", ")}, n.trace_id, a.owner_id, coalesce(s.notify_channel, 'whatsapp') as notify_channel
       from owner_notices n join personal_agents a on a.id = n.agent_id left join owner_settings s on s.agent_id = n.agent_id
       where n.channel = 'whatsapp' and n.status = 'queued' and n.destination = any($1::text[])
         and (n.agent_id <> all($3::uuid[])
              or n.kind = 'email_code'
              or starts_with(n.dedupe_key, 'digest_now:')
              or (n.kind = 'reminder' and exists (select 1 from agent_schedules sc where sc.id = n.schedule_id and sc.agent_id = n.agent_id and sc.exact)))
       order by n.created_at, n.id
       limit $2
       for update of n skip locked`,
      [phones, limit, quiet],
    );
    const claimed: ClaimedNotice[] = [];
    for (const row of rows) {
      // Each notice is logged under its own trace (an invalid or missing one leaves the claim's), with its agent.
      await withLogContext({ traceId: row.trace_id ?? undefined, agentId: row.agent_id, noticeId: row.id }, async () => {
        if (now.getTime() - row.created_at.getTime() > NOTICE_EXPIRES_AFTER_MS) {
          await finish(tx, row, "failed", { lastError: "expired", now });
        } else if (options.served.get(row.destination!) !== row.owner_id) {
          await finish(tx, row, "suppressed", { lastError: "destination_not_account_phone", now });
        } else if (row.notify_channel !== "whatsapp") {
          // The owner turned the agent's own messages off, or moved them to email, after this was recorded. A bot that was not running
          // holds notices for up to a day, and a stale update must not arrive after the owner said "none".
          await finish(tx, row, "suppressed", { lastError: "destination_changed", now });
        } else {
          await tx.query(
            "update owner_notices set status = 'sending', attempts = attempts + 1, lease_until = $3, last_error = null, updated_at = $4 where id = $1 and agent_id = $2",
            [row.id, row.agent_id, new Date(now.getTime() + NOTICE_LEASE_MS), now],
          );
          log.info("notice.claimed", { noticeId: row.id, noticeKind: row.kind, channel: "whatsapp", claim: row.attempts + 1 });
          claimed.push({
            id: row.id,
            phone: row.destination!,
            text: row.body,
            ...(row.kind === "reminder" ? { logAs: REMINDER_HISTORY_MARKER } : {}),
            ...(row.trace_id === null ? {} : { traceId: row.trace_id }),
          });
        }
      });
    }
    return claimed;
  });
}

export type NoticeAck = { sent: boolean; providerId?: string };

/**
 * Records the bot's answer for a notice it claimed. `sent` is a message WhatsApp took; `sent: false` is the bot proving that
 * nothing went out (the connection was down), so the notice may be offered again, up to three claims. Only a WhatsApp notice for
 * a phone the bot serves, whose phone belongs to the owner of the agent it is from, can be answered: another agent's notice, an
 * email notice, or a notice nobody claimed is refused (false). An answer that arrives after the lease ran out replaces the
 * `unknown` guess with the fact (a message that was sent is `sent`); a notice that is already settled keeps its state.
 */
export async function ackWhatsAppNotice(db: Queryable, noticeId: string, ack: NoticeAck, options: { served: ServedPhones; now?: Date }): Promise<boolean> {
  if (!isUuid(noticeId)) return false;
  const now = options.now ?? new Date();
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<ClaimRow>(
      `select ${COLUMNS.split(", ").map((column) => `n.${column}`).join(", ")}, a.owner_id
       from owner_notices n join personal_agents a on a.id = n.agent_id
       where n.id = $1 for update of n`,
      [noticeId],
    );
    const notice = rows[0];
    const refuse = (reason: string) => {
      log.warn("notice.ack_refused", { noticeId, reason, sent: ack.sent });
      return false;
    };
    if (!notice || notice.channel !== "whatsapp" || notice.destination === null) return refuse("not_a_whatsapp_notice");
    if (options.served.get(notice.destination) !== notice.owner_id) return refuse("not_served");
    if (notice.status !== "sending" && notice.status !== "unknown") return refuse(`already_${notice.status}`);
    return withLogContext({ agentId: notice.agent_id, noticeId: notice.id }, async () => {
      log.info("notice.acked", { noticeId: notice.id, noticeKind: notice.kind, sent: ack.sent, late: notice.status === "unknown" });
      if (ack.sent) {
        await finish(tx, notice, "sent", { providerMessageId: ack.providerId?.slice(0, 998) ?? null, now });
        return true;
      }
      if (notice.status === "sending" && notice.attempts < MAX_CLAIMS) {
        await tx.query("update owner_notices set status = 'queued', lease_until = null, last_error = 'not_sent', updated_at = $3 where id = $1 and agent_id = $2", [notice.id, notice.agent_id, now]);
        log.warn("notice.requeued", { noticeId: notice.id, noticeKind: notice.kind, channel: "whatsapp", reason: "not_sent", claims: notice.attempts });
      } else {
        await finish(tx, notice, "failed", { lastError: "not_sent", now });
      }
      return true;
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Housekeeping

export type NoticeSweepCounts = { unknown: number; expired: number; scrubbed: number };

/**
 * The worker's sweep over the ledger:
 *
 * - a notice `sending` past its lease (a worker that died mid-send, a bot that never answered) becomes `unknown`: nobody can
 *   say whether it went out, so it is never sent again;
 * - a notice still `queued` after a day (an email code: after fifteen minutes) fails instead of arriving late;
 * - the code of a verification message that is no longer waiting is taken out of its body.
 */
export async function sweepNotices(db: Queryable, now: Date = new Date()): Promise<NoticeSweepCounts> {
  const unknown = await db.query(
    `update owner_notices set status = 'unknown', lease_until = null, last_error = 'lease_expired', updated_at = $1,
       body = case when kind = 'email_code' then $2 else body end
     where status = 'sending' and lease_until <= $1`,
    [now, CODE_REMOVED],
  );
  const expired = await db.query(
    `update owner_notices set status = 'failed', last_error = 'expired', updated_at = $1, body = case when kind = 'email_code' then $2 else body end
     where status = 'queued'
       and ((kind = 'email_code' and created_at <= $3) or (kind <> 'email_code' and created_at <= $4))`,
    [now, CODE_REMOVED, new Date(now.getTime() - EMAIL_CODE_TTL_MS), new Date(now.getTime() - NOTICE_EXPIRES_AFTER_MS)],
  );
  const scrubbed = await db.query(
    "update owner_notices set body = $1, updated_at = $2 where kind = 'email_code' and status in ('sent', 'unknown', 'failed', 'suppressed') and body <> $1",
    [CODE_REMOVED, now],
  );
  return { unknown: unknown.rowCount ?? 0, expired: expired.rowCount ?? 0, scrubbed: scrubbed.rowCount ?? 0 };
}
