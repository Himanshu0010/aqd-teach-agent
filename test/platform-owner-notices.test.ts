// Notices (lib/platform/owner/notices.ts) and email verification (owner/email-verification.ts) over PostgreSQL: who a notice may go to, the
// outbox's discipline for the email (started, accepted, unknown; never sent again by itself; held by the outbound stop), what the bot may
// claim and answer for WhatsApp, and the verification code (its limits, and that it is never kept).
import "./helpers/runs-dir";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { provisionTestUsers, findUserByPhone } from "../lib/auth";
import { ensurePersonalAgent } from "../lib/platform/agents";
import { setOutboundDisabled } from "../lib/platform/controls";
import { sha256Hex } from "../lib/platform/digest";
import { enqueueJob } from "../lib/platform/jobs";
import { startEmailVerification, verifyEmailCode, EmailVerificationError, MAX_CODE_ATTEMPTS, MAX_CODE_SENDS_PER_HOUR, codeHash } from "../lib/platform/owner/email-verification";
import {
  ackWhatsAppNotice,
  claimWhatsAppNotices,
  CODE_REMOVED,
  enqueueNoticeSend,
  getOwnerNotice,
  handleNoticeSend,
  insertNotice,
  listOwnerNotices,
  NOTICE_LEASE_MS,
  queueOwnerNotice,
  REMINDER_HISTORY_MARKER,
  resolveDestination,
  sweepNotices,
  type NoticeKind,
  type ServedPhones,
} from "../lib/platform/owner/notices";
import { updateOwnerSettings, updateProfileFromDashboard, ProfileError } from "../lib/platform/owner/profile";
import { noticeReasonCode, noticeView } from "../lib/platform/owner/updates-view";
import { insertSchedule, leaseNext, noticesOf, otherPool, runOccurrence } from "./helpers/platform-updates";
import { FakeTransport } from "../lib/platform/transport/fake";
import type { MailMessage, MailTransport, SendOutcome } from "../lib/platform/transport/types";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { seedEmailSkill } from "./helpers/whatsapp-platform";

const skip = !testDatabaseUrl();
const SHARED = "agent@agents.example.com";
process.env.AQD_AGENT_EMAIL_ADDRESS = SHARED;
delete process.env.AQD_OUTBOUND_DISABLED;
const ALICE = "+12025550100";
const BOB = "+12025550101";
await provisionTestUsers([ALICE, BOB]);
const alice = (await findUserByPhone(ALICE))!;
const bob = (await findUserByPhone(BOB))!;
const MINUTE = 60_000;

async function ownerOf(pool: pg.Pool, user: { id: string }) {
  const agent = await ensurePersonalAgent(pool, user.id);
  await updateProfileFromDashboard(pool, agent.id, { timezone: "Asia/Dubai" });
  await updateOwnerSettings(pool, agent.id, { quietStart: 0, quietEnd: 0 });
  return agent;
}

/** The owner's address, as if they had proved it (the settings check is what updateOwnerSettings enforces; this is the state it checks for). */
async function verifiedEmail(pool: pg.Pool, agentId: string, address = "owner@acme.test", channel: "email" | "whatsapp" = "email") {
  await pool.query(
    `insert into owner_settings (agent_id, notify_channel, notify_email, notify_email_verified_at) values ($1, $3, $2, now())
     on conflict (agent_id) do update set notify_channel = $3, notify_email = $2, notify_email_verified_at = now()`,
    [agentId, address, channel],
  );
}

type EmailNoticeOptions = { destination?: string; kind?: NoticeKind; body?: string; now?: Date; subject?: string };
/** A queued email notice with its `notice.send` job, as a schedule or the verification would leave it. */
async function emailNotice(pool: pg.Pool, agentId: string, options: EmailNoticeOptions = {}) {
  const notice = await insertNotice(pool, {
    agentId,
    kind: options.kind ?? "reminder",
    dedupeKey: `test:${randomUUID()}`,
    subject: options.subject ?? "A reminder from your agent",
    body: options.body ?? "Reminder: Call Sam",
    channel: "email",
    destination: options.destination ?? "owner@acme.test",
    status: "queued",
    lastError: null,
    now: options.now ?? new Date(),
  });
  await enqueueNoticeSend(pool, notice!);
  return notice!;
}

const statusOf = async (pool: pg.Pool, id: string) => (await pool.query("select status, attempts, last_error, provider_message_id, sent_at, body from owner_notices where id = $1", [id])).rows[0];

/** Leases the notice's job and runs the handler once. */
async function sendOnce(pool: pg.Pool, transport: MailTransport, options: { sendDeadlineMs?: number; now?: Date } = {}) {
  const job = await leaseNext(pool, "notice.send");
  const result = await handleNoticeSend(pool, job, { transport, from: SHARED, ...(options.sendDeadlineMs === undefined ? {} : { sendDeadlineMs: options.sendDeadlineMs }), ...(options.now === undefined ? {} : { now: () => options.now! }) });
  return { job, result, after: (await pool.query("select status, run_after, attempts from jobs where id = $1", [job.id])).rows[0] };
}

// ---------------------------------------------------------------------------------------------------------------
// Where a notice may go

test("a notice goes only to the account phone or the verified notify address, never to a sender, a recipient or an unverified address", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const seed = await seedEmailSkill(pool, agent, { mode: "live", decisions: [{ action: "forward", mode: "live", ago: "3 hours" }, { action: "review", mode: "live", ago: "1 hour" }] });
    // Mail from a sender, forwarded to a recipient of the skill, and an address that was typed but never proved.
    const sender = "vendor@vendor.example.com";
    await pool.query(`update inbound_events set mail = mail || jsonb_build_object('from', jsonb_build_object('address', $1::text, 'name', 'Vendor'), 'to', jsonb_build_array($2::text), 'replyTo', $3::text)`, [sender, "agent@agents.example.com", "replies@vendor.example.com"]);
    const recipients = seed.run.recipients.map((recipient) => recipient.address);
    await pool.query("insert into owner_settings (agent_id, notify_channel, notify_email) values ($1, 'email', 'attacker@evil.example.com') on conflict (agent_id) do update set notify_channel = 'email', notify_email = 'attacker@evil.example.com', notify_email_verified_at = null", [agent.id]);

    const now = new Date();
    const kinds = ["daily_digest", "review_reminder", "weekly_review", "shadow_check"] as const;
    const runAll = async () => {
      for (const kind of kinds) {
        const schedule = await insertSchedule(pool, agent.id, { kind, next: now, repeat: "daily", localTime: (new Date().getUTCHours() * 60 + 700) % 1440, createdBy: "owner" });
        await runOccurrence(pool, schedule, new Date(now.getTime() + kinds.indexOf(kind)), new Date());
      }
      const reminder = await insertSchedule(pool, agent.id, { next: now, note: "Call Sam" });
      await runOccurrence(pool, reminder, new Date(now.getTime() + 10), new Date());
    };
    await runAll();
    // The channel says email and the address is not proved: everything is suppressed, and goes nowhere.
    let notices = await noticesOf(pool, agent.id);
    assert.ok(notices.length > 0);
    assert.ok(notices.every((notice) => notice.channel === "none" && notice.destination === null && notice.status === "suppressed"), JSON.stringify(notices.map((notice) => [notice.kind, notice.channel, notice.destination])));

    // Proved, then WhatsApp: the destinations are the account's phone and the proved address, and nothing else, whatever the mail said.
    await verifiedEmail(pool, agent.id, "owner@acme.test", "whatsapp");
    await pool.query("delete from jobs where kind = 'schedule.run'");
    await runAll();
    await updateOwnerSettings(pool, agent.id, { notifyChannel: "email" });
    await pool.query("delete from jobs where kind = 'schedule.run'");
    await runAll();
    notices = await noticesOf(pool, agent.id);
    const allowed = new Set<string | null>([null, ALICE, "owner@acme.test"]);
    for (const notice of notices) {
      assert.ok(allowed.has(notice.destination), `${notice.kind} went to ${notice.destination}`);
      for (const forbidden of [sender, "replies@vendor.example.com", "attacker@evil.example.com", SHARED, ...recipients]) assert.notEqual(notice.destination, forbidden);
      assert.doesNotMatch(notice.body, /vendor@vendor|replies@vendor|attacker@evil/, "and none of their addresses is in what it says");
    }
    assert.ok(notices.some((notice) => notice.destination === ALICE));
    assert.ok(notices.some((notice) => notice.destination === "owner@acme.test"));
  });
});

test("the destination is read from the account and the settings: the phone of the owner's own account, and no phone for an account that is gone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    assert.deepEqual(await resolveDestination(pool, agent.id), { channel: "whatsapp", destination: ALICE });
    await verifiedEmail(pool, agent.id, "owner@acme.test", "whatsapp");
    assert.deepEqual(await resolveDestination(pool, agent.id), { channel: "whatsapp", destination: ALICE }, "a verified address does not change the channel");
    await updateOwnerSettings(pool, agent.id, { notifyChannel: "email" });
    assert.deepEqual(await resolveDestination(pool, agent.id), { channel: "email", destination: "owner@acme.test" });
    await updateOwnerSettings(pool, agent.id, { notifyChannel: "none" });
    assert.deepEqual(await resolveDestination(pool, agent.id), { channel: "none", reason: "channel_off" });
    await pool.query("update owner_settings set notify_channel = 'email', notify_email_verified_at = null where agent_id = $1", [agent.id]);
    assert.deepEqual(await resolveDestination(pool, agent.id), { channel: "none", reason: "no_verified_email" });
    const lost = await ensurePersonalAgent(pool, `gone-${randomUUID()}`);
    assert.deepEqual(await resolveDestination(pool, lost.id), { channel: "none", reason: "no_phone" });
  });
});

test("an email notice is checked again when it leaves: a replaced address, a channel that changed, or an address never proved is not written to", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id, "owner@acme.test");
    const transport = new FakeTransport();

    // The address was replaced after the notice was recorded.
    const stale = await emailNotice(pool, agent.id, { destination: "owner@acme.test" });
    await verifiedEmail(pool, agent.id, "new@acme.test");
    await sendOnce(pool, transport);
    assert.deepEqual(await statusOf(pool, stale.id).then((row) => [row.status, row.last_error]), ["suppressed", "destination_changed"]);

    // The owner went back to WhatsApp.
    const channel = await emailNotice(pool, agent.id, { destination: "new@acme.test" });
    await updateOwnerSettings(pool, agent.id, { notifyChannel: "whatsapp" });
    await sendOnce(pool, transport);
    assert.deepEqual(await statusOf(pool, channel.id).then((row) => [row.status, row.last_error]), ["suppressed", "destination_changed"]);

    // An address that was typed and never proved: no kind but the code may go to it.
    await pool.query("update owner_settings set notify_channel = 'email', notify_email = 'typed@acme.test', notify_email_verified_at = null where agent_id = $1", [agent.id]);
    for (const kind of ["reminder", "daily_digest", "weekly_review", "review_reminder", "shadow_check"] as const) {
      const notice = await emailNotice(pool, agent.id, { destination: "typed@acme.test", kind });
      await sendOnce(pool, transport);
      assert.equal((await statusOf(pool, notice.id)).status, "suppressed", kind);
    }
    assert.equal(transport.calls.length, 0, "the transport was never called");
  });
});

test("a verification code goes only to the address of the open challenge", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const transport = new FakeTransport();
    // No challenge at all: a code to anywhere is not sent.
    const orphan = await emailNotice(pool, agent.id, { destination: "anyone@acme.test", kind: "email_code", body: "Your code is 111111." });
    await sendOnce(pool, transport);
    assert.deepEqual(await statusOf(pool, orphan.id).then((row) => [row.status, row.last_error, row.body]), ["suppressed", "destination_changed", CODE_REMOVED]);

    await startEmailVerification(pool, agent.id, "typed@acme.test");
    // A code for another address than the challenge's is not sent, a code for the challenge's address is.
    const wrong = await emailNotice(pool, agent.id, { destination: "someone-else@acme.test", kind: "email_code", body: "Your code is 222222." });
    const right = (await noticesOf(pool, agent.id)).find((notice) => notice.destination === "typed@acme.test")!;
    await pool.query("update jobs set run_after = now() - interval '1 hour' where kind = 'notice.send'");
    for (let index = 0; index < 2; index++) await sendOnce(pool, transport);
    assert.equal((await statusOf(pool, wrong.id)).status, "suppressed");
    assert.equal((await statusOf(pool, right.id)).status, "sent");
    assert.deepEqual(transport.accepted.map((message) => message.to), ["typed@acme.test"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The ledger

test("one occurrence is one notice, and the cap is counted under a lock so two at once cannot both take the last place", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const second = await otherPool(pool);
    try {
      const agent = await ownerOf(pool, alice);
      await updateOwnerSettings(pool, agent.id, { dailyCap: 1 });
      const now = new Date();
      const input = (key: string) => ({ agentId: agent.id, kind: "reminder" as const, dedupeKey: key, subject: "s", body: "b", destination: { channel: "whatsapp" as const, destination: ALICE }, now });
      const results = await Promise.all([queueOwnerNotice(pool, input("a")), queueOwnerNotice(second, input("b")), queueOwnerNotice(pool, input("c")), queueOwnerNotice(second, input("d"))]);
      assert.equal(results.filter((result) => result.status === "queued").length, 1);
      assert.equal(results.filter((result) => result.status === "capped").length, 3);
      assert.equal((await noticesOf(pool, agent.id)).length, 1);
      // The same occurrence again is the notice that is there, even though the cap is used up.
      const queued = results.find((result) => result.status === "queued")!;
      const again = await queueOwnerNotice(pool, input(queued.status === "queued" ? queued.notice.dedupeKey : ""));
      assert.equal(again.status, "duplicate");
    } finally {
      await second.end();
    }
  });
});

test("another agent's notices are never listed or read", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await ownerOf(pool, alice);
    const theirs = await ownerOf(pool, bob);
    const notice = await insertNotice(pool, { agentId: theirs.id, kind: "reminder", dedupeKey: "theirs", subject: "s", body: "Theirs", channel: "whatsapp", destination: BOB, status: "queued", lastError: null, now: new Date() });
    assert.equal(await getOwnerNotice(pool, mine.id, notice!.id), null);
    assert.deepEqual(await listOwnerNotices(pool, mine.id, { limit: 10 }), []);
    assert.equal((await listOwnerNotices(pool, theirs.id, { limit: 10 })).length, 1);
    await assert.rejects(listOwnerNotices(pool, mine.id, { limit: 10, before: "not a cursor" }), RangeError);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Email: sent once, held by the stop, unknown never sent again

test("an accepted send is recorded as sent with its provider id, under the effect key that is the notice id's hash", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id);
    const notice = await emailNotice(pool, agent.id, { subject: "A reminder from your agent", body: "Reminder: Call Sam" });
    const transport = new FakeTransport().script({ kind: "accept", providerMessageId: "provider-1" });
    const { result } = await sendOnce(pool, transport);
    assert.equal(result, "done");
    const row = await statusOf(pool, notice.id);
    assert.deepEqual([row.status, row.attempts, row.provider_message_id, row.sent_at !== null, row.last_error], ["sent", 1, "provider-1", true, null]);
    assert.deepEqual(transport.calls.map((call) => call.message), [{ effectKey: sha256Hex(notice.id), from: SHARED, to: "owner@acme.test", subject: "A reminder from your agent", text: "Reminder: Call Sam" } satisfies MailMessage]);
    // The job running again sends nothing more.
    await pool.query("update jobs set status = 'queued', run_after = now() where kind = 'notice.send'");
    await sendOnce(pool, transport);
    assert.equal(transport.calls.length, 1);
  });
});

test("the outbound stop holds an email notice queued and does not fail it, and it goes once the stop is lifted", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id);
    const notice = await emailNotice(pool, agent.id);
    const transport = new FakeTransport();
    const now = new Date();

    await setOutboundDisabled(pool, true, "operator");
    const held = await sendOnce(pool, transport, { now });
    assert.equal(held.result, "done");
    assert.deepEqual([held.after.status, held.after.attempts], ["queued", 0], "the job comes back without spending an attempt");
    assert.equal(held.after.run_after.getTime(), now.getTime() + MINUTE, "in a minute");
    assert.deepEqual(await statusOf(pool, notice.id).then((row) => [row.status, row.attempts]), ["queued", 0]);
    assert.equal(transport.calls.length, 0);

    // The environment stop holds it the same way.
    await setOutboundDisabled(pool, false, "operator");
    process.env.AQD_OUTBOUND_DISABLED = "1";
    try {
      await pool.query("update jobs set run_after = now() where kind = 'notice.send'");
      assert.equal((await sendOnce(pool, transport)).after.status, "queued");
    } finally {
      delete process.env.AQD_OUTBOUND_DISABLED;
    }
    assert.equal(transport.calls.length, 0);

    await pool.query("update jobs set run_after = now() where kind = 'notice.send'");
    await sendOnce(pool, transport);
    assert.equal((await statusOf(pool, notice.id)).status, "sent");
    assert.equal(transport.calls.length, 1);
  });
});

test("an email notice is held while the owner is inside their quiet hours when it leaves, as a WhatsApp one is at the claim, except what they asked for", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id);
    await updateOwnerSettings(pool, agent.id, { quietStart: 21 * 60, quietEnd: 9 * 60 });
    const recorded = new Date("2026-11-10T06:00:00Z"); // 10:00 in Dubai
    const night = new Date("2026-11-10T22:00:00Z"); // 02:00 in Dubai, 16 hours later: a stop that was lifted in the night
    const morning = new Date("2026-11-11T05:01:00Z"); // 09:01, 23 hours after it was recorded
    const transport = new FakeTransport();

    // A digest that the outbound stop kept waiting is not sent the moment the stop lifts, at 02:00: it waits for the end of quiet hours.
    const digest = await emailNotice(pool, agent.id, { kind: "daily_digest", now: recorded });
    const held = await sendOnce(pool, transport, { now: night });
    assert.equal(held.result, "done");
    assert.deepEqual([held.after.status, held.after.attempts], ["queued", 0], "back in the queue without spending an attempt");
    assert.equal(held.after.run_after.toISOString(), "2026-11-11T05:00:00.000Z", "due when quiet hours end, 09:00 for the owner");
    assert.deepEqual(await statusOf(pool, digest.id).then((row) => [row.status, row.attempts]), ["queued", 0]);
    assert.equal(transport.calls.length, 0);
    await pool.query("update jobs set run_after = $1 where kind = 'notice.send'", [morning]);
    await sendOnce(pool, transport, { now: morning });
    assert.equal((await statusOf(pool, digest.id)).status, "sent");
    assert.equal(transport.calls.length, 1);

    // A reminder that is not exact, a weekly review and a nudge are held the same way.
    for (const kind of ["reminder", "weekly_review", "shadow_check"] as const) {
      const other = await emailNotice(pool, agent.id, { kind, now: recorded });
      const again = await sendOnce(pool, transport, { now: night });
      assert.equal(again.after.status, "queued", kind);
      assert.equal(again.after.run_after.toISOString(), "2026-11-11T05:00:00.000Z", kind);
      assert.equal((await statusOf(pool, other.id)).status, "queued", kind);
      await pool.query("update jobs set status = 'cancelled' where id = $1", [again.job.id]);
    }
    assert.equal(transport.calls.length, 1, "none of them was sent in the night");

    // What the owner asked for goes out: a reminder for an exact minute, and the digest they asked to see now.
    const exactSchedule = await insertSchedule(pool, agent.id, { kind: "reminder", exact: true, next: night, note: "Leave for the airport" });
    const exact = await insertNotice(pool, { agentId: agent.id, scheduleId: exactSchedule.id, kind: "reminder", dedupeKey: `${exactSchedule.id}:x`, subject: "s", body: "Reminder: Leave for the airport", channel: "email", destination: "owner@acme.test", status: "queued", lastError: null, now: recorded });
    await enqueueNoticeSend(pool, exact!);
    const asked = await insertNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: `digest_now:${agent.id}:${randomUUID()}`, subject: "s", body: "Your update", channel: "email", destination: "owner@acme.test", status: "queued", lastError: null, now: recorded });
    await enqueueNoticeSend(pool, asked!);
    await sendOnce(pool, transport, { now: night });
    await sendOnce(pool, transport, { now: night });
    assert.deepEqual(await Promise.all([exact!.id, asked!.id].map((id) => statusOf(pool, id).then((row) => row.status))), ["sent", "sent"]);
    assert.equal(transport.calls.length, 3);

    // A notice that waited past its day is dropped, whatever the owner's clock says.
    const stale = await emailNotice(pool, agent.id, { kind: "daily_digest", now: new Date("2026-11-09T20:00:00Z") });
    await sendOnce(pool, transport, { now: night });
    assert.deepEqual(await statusOf(pool, stale.id).then((row) => [row.status, row.last_error]), ["failed", "expired"]);
  });
});

test("a notice held for a day expires instead of arriving late, and an expired verification code is never sent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id);
    const old = await emailNotice(pool, agent.id, { now: new Date(Date.now() - 25 * 3_600_000) });
    const transport = new FakeTransport();
    await sendOnce(pool, transport);
    assert.deepEqual(await statusOf(pool, old.id).then((row) => [row.status, row.last_error]), ["failed", "expired"]);
    await startEmailVerification(pool, agent.id, "typed@acme.test", { now: new Date(Date.now() - 20 * MINUTE) });
    await sendOnce(pool, transport);
    assert.equal(transport.calls.length, 0);
    const [code] = (await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "email_code");
    assert.deepEqual([code!.status, code!.last_error, code!.body], ["failed", "expired", CODE_REMOVED]);
  });
});

test("a timeout, a malformed answer or a throw is unknown, and it is never sent again by the job", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id);
    for (const behavior of [
      { kind: "unknown" as const, error: "timeout" },
      { kind: "throw" as const, error: new Error("socket hang up") },
      { kind: "delay" as const, ms: 10_000 },
    ]) {
      const notice = await emailNotice(pool, agent.id);
      const transport = new FakeTransport().script(behavior);
      await sendOnce(pool, transport, { sendDeadlineMs: 40 });
      const row = await statusOf(pool, notice.id);
      assert.deepEqual([row.status, row.attempts], ["unknown", 1], behavior.kind);
      assert.equal(transport.calls.length, 1);
      // The job is run again (a re-lease, a retry): nothing is sent, and it stays unknown.
      await pool.query("update jobs set status = 'queued', run_after = now() where kind = 'notice.send' and ref_id = $1", [notice.id]);
      await sendOnce(pool, transport, { sendDeadlineMs: 40 });
      assert.equal(transport.calls.length, 1, `${behavior.kind}: never re-sent`);
      assert.equal((await statusOf(pool, notice.id)).status, "unknown");
    }
    // A transport that answers with something that is not an outcome is unknown too.
    const odd = await emailNotice(pool, agent.id);
    const malformed: MailTransport = { kind: "fake", send: async () => ({ status: "maybe" }) as unknown as SendOutcome };
    await sendOnce(pool, malformed);
    assert.equal((await statusOf(pool, odd.id)).status, "unknown");
    // A "retryable" rejection that says the provider already accepted it cannot be retried: it is unknown.
    const accepted = await emailNotice(pool, agent.id);
    await sendOnce(pool, new FakeTransport().script({ kind: "reject", permanent: false, acceptedByProvider: true }));
    assert.equal((await statusOf(pool, accepted.id)).status, "unknown");
  });
});

test("a send that began and never reported back (a crash, or a second run at the same moment) becomes unknown and sends nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id);
    const notice = await emailNotice(pool, agent.id);
    await pool.query("update owner_notices set status = 'sending', attempts = 1, lease_until = now() + interval '1 minute' where id = $1", [notice.id]);
    const transport = new FakeTransport();
    await sendOnce(pool, transport);
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await statusOf(pool, notice.id).then((row) => [row.status, row.last_error]), ["unknown", "interrupted_after_start"]);
  });
});

test("the stalled-notice sweep makes an unanswered send unknown, and a late definite answer replaces the guess", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id);
    const notice = await emailNotice(pool, agent.id);
    // A transport that answers when the test says so, after the sweep has already made its guess.
    let answer!: (outcome: SendOutcome) => void;
    const slow: MailTransport = { kind: "fake", send: () => new Promise<SendOutcome>((resolve) => { answer = resolve; }) };
    const job = await leaseNext(pool, "notice.send");
    const running = handleNoticeSend(pool, job, { transport: slow, from: SHARED, sendDeadlineMs: 60_000 });
    for (let tries = 0; tries < 200 && (await statusOf(pool, notice.id)).status !== "sending"; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await statusOf(pool, notice.id)).status, "sending");
    const swept = await sweepNotices(pool, new Date(Date.now() + NOTICE_LEASE_MS + 1000));
    assert.equal(swept.unknown, 1);
    assert.equal((await statusOf(pool, notice.id)).status, "unknown");
    answer({ status: "accepted", providerMessageId: "late-1" });
    await running;
    assert.deepEqual(await statusOf(pool, notice.id).then((row) => [row.status, row.provider_message_id]), ["sent", "late-1"], "the fact replaces the guess");
  });
});

test("a rejection the transport proves happened before anything was accepted is tried again; a permanent one, or the last attempt, fails", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id);
    const notice = await emailNotice(pool, agent.id);
    const transport = new FakeTransport().script({ kind: "reject", permanent: false, error: "rate limited" }, { kind: "accept", providerMessageId: "second" });
    const first = await sendOnce(pool, transport);
    assert.equal(first.result, "retry", "the job's backoff applies");
    assert.deepEqual(await statusOf(pool, notice.id).then((row) => [row.status, row.last_error]), ["queued", "rate limited"]);
    await pool.query("update jobs set status = 'queued', run_after = now() where kind = 'notice.send'");
    assert.equal((await sendOnce(pool, transport)).result, "done");
    assert.deepEqual(await statusOf(pool, notice.id).then((row) => [row.status, row.attempts, row.provider_message_id]), ["sent", 2, "second"]);

    const permanent = await emailNotice(pool, agent.id);
    const refusing = new FakeTransport().script({ kind: "reject", permanent: true, error: "no such mailbox" });
    assert.equal((await sendOnce(pool, refusing)).result, "done");
    assert.deepEqual(await statusOf(pool, permanent.id).then((row) => [row.status, row.last_error]), ["failed", "no such mailbox"]);

    // On the job's last attempt a passing rejection fails the notice: no job is left to try again.
    const last = await emailNotice(pool, agent.id);
    await pool.query("update jobs set max_attempts = 1 where kind = 'notice.send' and ref_id = $1", [last.id]);
    assert.equal((await sendOnce(pool, new FakeTransport().script({ kind: "reject", permanent: false, error: "busy" }))).result, "done");
    assert.deepEqual(await statusOf(pool, last.id).then((row) => [row.status, row.last_error]), ["failed", "busy"]);
  });
});

test("another agent's notice is never sent by a job for this agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await ownerOf(pool, alice);
    const theirs = await ownerOf(pool, bob);
    await verifiedEmail(pool, theirs.id, "bob@acme.test");
    const notice = await emailNotice(pool, theirs.id, { destination: "bob@acme.test" });
    await pool.query("delete from jobs where kind = 'notice.send'");
    await enqueueJob(pool, { kind: "notice.send", agentId: mine.id, refId: `cross:${notice.id}`, payload: { noticeId: notice.id } });
    const transport = new FakeTransport();
    await sendOnce(pool, transport);
    assert.equal(transport.calls.length, 0);
    assert.equal((await statusOf(pool, notice.id)).status, "queued");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// WhatsApp: what the bot may claim and answer

async function whatsappNotice(pool: pg.Pool, agentId: string, phone: string, options: { now?: Date; body?: string; key?: string } = {}) {
  return (await insertNotice(pool, { agentId, kind: "reminder", dedupeKey: options.key ?? `wa:${randomUUID()}`, subject: "s", body: options.body ?? "Reminder: Call Sam", channel: "whatsapp", destination: phone, status: "queued", lastError: null, now: options.now ?? new Date() }))!;
}
const SERVED_BOTH: ServedPhones = new Map([[ALICE, alice.id], [BOB, bob.id]]);
const SERVED_ALICE: ServedPhones = new Map([[ALICE, alice.id]]);

test("the bot claims the notices of the phones it serves, each held with a lease, and another agent's notices are neither claimed nor answered", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await ownerOf(pool, alice);
    const theirs = await ownerOf(pool, bob);
    const ours = await whatsappNotice(pool, mine.id, ALICE, { body: "Mine" });
    const others = await whatsappNotice(pool, theirs.id, BOB, { body: "Theirs" });
    const now = new Date();

    // A bot that serves only Alice's phone is given only hers.
    const claimed = await claimWhatsAppNotices(pool, { limit: 10, served: SERVED_ALICE, now });
    // A reminder is the owner's own note, so the bot is told to keep a marker of it in its history, not its text.
    assert.deepEqual(claimed, [{ id: ours.id, phone: ALICE, text: "Mine", logAs: REMINDER_HISTORY_MARKER }]);
    assert.deepEqual(await statusOf(pool, others.id).then((row) => [row.status, row.attempts]), ["queued", 0], "Bob's notice is untouched");
    const mineRow = (await pool.query("select status, attempts, lease_until from owner_notices where id = $1", [ours.id])).rows[0];
    assert.deepEqual([mineRow.status, mineRow.attempts, mineRow.lease_until.getTime()], ["sending", 1, now.getTime() + NOTICE_LEASE_MS]);
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 10, served: SERVED_ALICE, now }), [], "a claimed notice is not offered again");

    // It cannot be answered for a phone the bot does not serve, nor an answer given for a notice it never claimed.
    assert.equal(await ackWhatsAppNotice(pool, others.id, { sent: true }, { served: SERVED_ALICE }), false, "Bob's notice, not claimed and not served");
    await pool.query("update owner_notices set status = 'sending' where id = $1", [others.id]);
    assert.equal(await ackWhatsAppNotice(pool, others.id, { sent: true }, { served: SERVED_ALICE }), false, "Bob's phone is not one this bot serves");
    assert.equal((await statusOf(pool, others.id)).status, "sending", "unchanged");
    assert.equal(await ackWhatsAppNotice(pool, others.id, { sent: true, providerId: "x" }, { served: SERVED_BOTH }), true, "served, it can be");
    assert.equal(await ackWhatsAppNotice(pool, randomUUID(), { sent: true }, { served: SERVED_BOTH }), false);
    assert.equal(await ackWhatsAppNotice(pool, "not-a-uuid", { sent: true }, { served: SERVED_BOTH }), false);
  });
});

test("only a reminder is claimed with a marker for the bot's history: a digest holds counts and subjects, not the owner's words", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await ownerOf(pool, alice);
    const noon = new Date("2026-11-10T08:00:00Z"); // midday in the default zone, outside the default quiet hours
    const digest = (await insertNotice(pool, { agentId: mine.id, kind: "daily_digest", dedupeKey: `wa:${randomUUID()}`, subject: "s", body: "Your agent's update", channel: "whatsapp", destination: ALICE, status: "queued", lastError: null, now: noon }))!;
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 10, served: SERVED_ALICE, now: noon }), [{ id: digest.id, phone: ALICE, text: "Your agent's update" }]);
  });
});

test("the bot is not handed a notice while its owner is inside quiet hours, except a code, an exact reminder and the digest they asked for, and it is claimed once quiet hours end", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await ownerOf(pool, alice);
    const theirs = await ownerOf(pool, bob);
    await updateOwnerSettings(pool, mine.id, { quietStart: 21 * 60, quietEnd: 9 * 60 });
    // 23:00 in Dubai (UTC+4), and 09:30 the next morning: inside quiet hours, and after them.
    const night = new Date("2026-11-10T19:00:00.000Z");
    const morning = new Date("2026-11-11T05:30:00.000Z");
    const record = async (agentId: string, phone: string, kind: NoticeKind, body: string, options: { key?: string; scheduleId?: string; now?: Date } = {}) =>
      (await insertNotice(pool, { agentId, kind, scheduleId: options.scheduleId ?? null, dedupeKey: options.key ?? `wa:${randomUUID()}`, subject: "s", body, channel: "whatsapp", destination: phone, status: "queued", lastError: null, now: options.now ?? new Date(night.getTime() - 3_600_000) }))!;
    const exactSchedule = await insertSchedule(pool, mine.id, { kind: "reminder", next: null, status: "done", exact: true });
    const looseSchedule = await insertSchedule(pool, mine.id, { kind: "reminder", next: null, status: "done", exact: false });

    // The first (and oldest) is held, so it must not use up a claim of one.
    const hoursBefore = (hours: number) => new Date(night.getTime() - hours * 3_600_000);
    const digest = await record(mine.id, ALICE, "daily_digest", "Held digest", { now: hoursBefore(5) });
    const exact = await record(mine.id, ALICE, "reminder", "Exact reminder", { scheduleId: exactSchedule.id, now: hoursBefore(4) });
    const loose = await record(mine.id, ALICE, "reminder", "Reminder that is not exact", { scheduleId: looseSchedule.id, now: hoursBefore(3) });
    const orphan = await record(mine.id, ALICE, "reminder", "Reminder with no schedule", { now: hoursBefore(2.5) });
    const code = await record(mine.id, ALICE, "email_code", "Code", { now: hoursBefore(2) });
    const asked = await record(mine.id, ALICE, "daily_digest", "Digest asked for now", { key: `digest_now:${mine.id}:${randomUUID()}`, now: hoursBefore(1.5) });
    const theirOwn = await record(theirs.id, BOB, "daily_digest", "Bob is outside quiet hours", { now: hoursBefore(1) });

    const claimedAtNight = await claimWhatsAppNotices(pool, { limit: 1, served: SERVED_BOTH, now: night });
    assert.deepEqual(claimedAtNight.map((notice) => notice.text), ["Exact reminder"], "a held notice does not use up the limit: the oldest eligible one is claimed");
    const rest = await claimWhatsAppNotices(pool, { limit: 10, served: SERVED_BOTH, now: night });
    assert.deepEqual(rest.map((notice) => notice.text).sort(), ["Bob is outside quiet hours", "Code", "Digest asked for now"].sort(), "an owner outside their quiet hours is not held up by another's");
    for (const held of [digest, loose, orphan]) assert.deepEqual(await statusOf(pool, held.id).then((row) => [row.status, row.attempts, row.last_error]), ["queued", 0, null], "held, and not failed or suppressed");
    assert.deepEqual([theirOwn.id, code.id, asked.id, exact.id].length, 4);

    // Quiet hours end: what was held is delivered, oldest first.
    const after = await claimWhatsAppNotices(pool, { limit: 10, served: SERVED_BOTH, now: morning });
    assert.deepEqual(after.map((notice) => notice.text), ["Held digest", "Reminder that is not exact", "Reminder with no schedule"]);
  });
});

test("a notice held by quiet hours still expires after a day", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await updateOwnerSettings(pool, agent.id, { quietStart: 21 * 60, quietEnd: 9 * 60 });
    const created = new Date("2026-11-09T18:00:00.000Z"); // 22:00 in Dubai
    const stale = await insertNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: `wa:${randomUUID()}`, subject: "s", body: "Yesterday's digest", channel: "whatsapp", destination: ALICE, status: "queued", lastError: null, now: created });
    // 23:00 the next day, inside quiet hours again: nothing is handed out, and the sweep fails what is a day old.
    const night = new Date("2026-11-10T19:00:00.000Z");
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 5, served: SERVED_ALICE, now: night }), []);
    assert.equal((await statusOf(pool, stale!.id)).status, "queued");
    await sweepNotices(pool, night);
    assert.deepEqual(await statusOf(pool, stale!.id).then((row) => [row.status, row.last_error]), ["failed", "expired"]);
  });
});

test("a notice is delivered only to the phone of the owner of the agent that wrote it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await ownerOf(pool, alice);
    const theirs = await ownerOf(pool, bob);
    // A notice of Bob's agent that names Alice's phone: Alice is served, but the phone is not Bob's. It is never sent to her.
    const misdirected = await whatsappNotice(pool, theirs.id, ALICE, { body: "For the wrong person" });
    const right = await whatsappNotice(pool, mine.id, ALICE, { body: "For Alice" });
    const claimed = await claimWhatsAppNotices(pool, { limit: 10, served: SERVED_BOTH });
    assert.deepEqual(claimed.map((notice) => notice.text), ["For Alice"]);
    assert.deepEqual(await statusOf(pool, misdirected.id).then((row) => [row.status, row.last_error]), ["suppressed", "destination_not_account_phone"]);
    assert.equal((await statusOf(pool, right.id)).status, "sending");
    assert.equal(await ackWhatsAppNotice(pool, misdirected.id, { sent: true }, { served: SERVED_BOTH }), false);
    // An email notice and a notice for no one are not the bot's.
    const email = await emailNotice(pool, mine.id);
    await pool.query("update owner_notices set status = 'sending' where id = $1", [email.id]);
    assert.equal(await ackWhatsAppNotice(pool, email.id, { sent: true }, { served: SERVED_BOTH }), false);
  });
});

test("a WhatsApp notice that was waiting when the owner turned the channel off, or moved it to email, is not delivered", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    // Recorded while WhatsApp was the channel; the bot was not running, so nothing claimed it. Then the owner chose "none".
    const first = await whatsappNotice(pool, agent.id, ALICE, { body: "Written while WhatsApp was the channel" });
    await updateOwnerSettings(pool, agent.id, { notifyChannel: "none" });
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 5, served: SERVED_ALICE }), []);
    assert.deepEqual(await statusOf(pool, first.id).then((row) => [row.status, row.last_error]), ["suppressed", "destination_changed"]);

    // Moved to email instead: the same.
    await verifiedEmail(pool, agent.id, "owner@acme.test", "email");
    const second = await whatsappNotice(pool, agent.id, ALICE);
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 5, served: SERVED_ALICE }), []);
    assert.deepEqual(await statusOf(pool, second.id).then((row) => [row.status, row.last_error]), ["suppressed", "destination_changed"]);

    // Back on WhatsApp, a notice is claimed as usual.
    await updateOwnerSettings(pool, agent.id, { notifyChannel: "whatsapp" });
    const third = await whatsappNotice(pool, agent.id, ALICE, { body: "Back on WhatsApp" });
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 5, served: SERVED_ALICE }), [{ id: third.id, phone: ALICE, text: "Back on WhatsApp", logAs: REMINDER_HISTORY_MARKER }]);
  });
});

test("what the owner is told about a notice that did not go is a short code of ours, never a provider's own words", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await verifiedEmail(pool, agent.id);
    const notice = await emailNotice(pool, agent.id);
    const providerText = "Recipient owner@acme.test is not a verified destination for subject 'Mail is waiting for your review'";
    await sendOnce(pool, new FakeTransport().script({ kind: "reject", permanent: true, error: providerText }));
    // The ledger keeps what the provider said (for the operator); the owner's view of it is a code.
    assert.deepEqual(await statusOf(pool, notice.id).then((row) => [row.status, row.last_error]), ["failed", providerText]);
    const view = noticeView((await getOwnerNotice(pool, agent.id, notice.id))!);
    assert.deepEqual([view.status, view.reason], ["failed", "send_failed"]);
    assert.ok(!JSON.stringify(view).includes("verified destination"));
    // Our own codes pass through, and a notice with none has none.
    for (const code of ["channel_off", "daily_cap", "lease_expired", "cancelled", "forgotten", "destination_changed", "not_sent"]) {
      assert.equal(noticeReasonCode(code), code);
    }
    assert.equal(noticeReasonCode(null), null);
    assert.equal(noticeReasonCode("TypeError: fetch failed for https://api.example.test/send?to=owner@acme.test"), "send_failed");
  });
});

test("two bots claiming at once never receive the same notice, and a limit is a limit", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const second = await otherPool(pool);
    try {
      const agent = await ownerOf(pool, alice);
      for (let index = 0; index < 12; index++) await whatsappNotice(pool, agent.id, ALICE, { body: `Notice ${index}` });
      const [one, two] = await Promise.all([claimWhatsAppNotices(pool, { limit: 5, served: SERVED_ALICE }), claimWhatsAppNotices(second, { limit: 5, served: SERVED_ALICE })]);
      assert.equal(one.length + two.length, 10);
      assert.equal(new Set([...one, ...two].map((notice) => notice.id)).size, 10);
      assert.equal((await claimWhatsAppNotices(pool, { limit: 5, served: SERVED_ALICE })).length, 2);
    } finally {
      await second.end();
    }
  });
});

test("a claim nobody answers becomes unknown when its lease runs out and is never offered again; a late answer replaces the guess", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const notice = await whatsappNotice(pool, agent.id, ALICE);
    const now = new Date();
    await claimWhatsAppNotices(pool, { limit: 5, served: SERVED_ALICE, now });
    assert.equal((await sweepNotices(pool, new Date(now.getTime() + NOTICE_LEASE_MS - 1000))).unknown, 0, "still held");
    const swept = await sweepNotices(pool, new Date(now.getTime() + NOTICE_LEASE_MS + 1000));
    assert.equal(swept.unknown, 1);
    assert.deepEqual(await statusOf(pool, notice.id).then((row) => [row.status, row.last_error]), ["unknown", "lease_expired"]);
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 5, served: SERVED_ALICE, now: new Date(now.getTime() + 10 * MINUTE) }), [], "never re-sent");
    assert.equal(await ackWhatsAppNotice(pool, notice.id, { sent: true, providerId: "late" }, { served: SERVED_ALICE }), true);
    assert.deepEqual(await statusOf(pool, notice.id).then((row) => [row.status, row.provider_message_id]), ["sent", "late"]);
    assert.equal(await ackWhatsAppNotice(pool, notice.id, { sent: false }, { served: SERVED_ALICE }), false, "a settled notice keeps its state");
  });
});

test("a notice the bot proves it could not send is offered again, up to three claims, and one that waited a day fails", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const notice = await whatsappNotice(pool, agent.id, ALICE);
    for (let claim = 1; claim <= 3; claim++) {
      assert.equal((await claimWhatsAppNotices(pool, { limit: 1, served: SERVED_ALICE })).length, 1, `claim ${claim}`);
      assert.equal(await ackWhatsAppNotice(pool, notice.id, { sent: false }, { served: SERVED_ALICE }), true);
      assert.equal((await statusOf(pool, notice.id)).status, claim < 3 ? "queued" : "failed");
    }
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 1, served: SERVED_ALICE }), []);
    const stale = await whatsappNotice(pool, agent.id, ALICE, { now: new Date(Date.now() - 25 * 3_600_000) });
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 5, served: SERVED_ALICE }), []);
    assert.deepEqual(await statusOf(pool, stale.id).then((row) => [row.status, row.last_error]), ["failed", "expired"]);
  });
});

test("a bot that serves nobody claims nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await whatsappNotice(pool, agent.id, ALICE);
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 5, served: new Map() }), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Email verification

/** The code in the notice that carries it, read before the ledger lets go of it. */
async function codeSentTo(pool: pg.Pool, agentId: string, address: string): Promise<string> {
  const notice = (await noticesOf(pool, agentId)).filter((row) => row.kind === "email_code" && row.destination === address).at(-1)!;
  const match = /Your code is (\d{6})\./.exec(notice.body);
  assert.ok(match, "the code is in the message until it is sent");
  return match[1]!;
}
const failsWith = (code: string) => (error: unknown) => error instanceof EmailVerificationError && error.code === code;

test("verifying an address: a code is sent to it only, stored as a hash, and entering it makes the address the owner's and lets them choose email", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await assert.rejects(updateOwnerSettings(pool, agent.id, { notifyChannel: "email" }), (error: unknown) => error instanceof ProfileError && error.code === "email_unverified");
    const now = new Date();
    const started = await startEmailVerification(pool, agent.id, "  Owner@Acme.TEST ", { now });
    assert.deepEqual([started.address, started.expiresAt.getTime(), started.sendsLeft], ["owner@acme.test", now.getTime() + 15 * MINUTE, 2]);
    const code = await codeSentTo(pool, agent.id, "owner@acme.test");
    const challenge = (await pool.query("select address, code_hash, attempts, sends, expires_at from email_challenges where agent_id = $1", [agent.id])).rows[0];
    assert.equal(challenge.code_hash, codeHash(agent.id, "owner@acme.test", code));
    assert.match(challenge.code_hash, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(challenge).includes(code), "the code itself is not in the challenge");
    assert.deepEqual([challenge.address, challenge.attempts, challenge.sends], ["owner@acme.test", 0, 1]);
    const notice = (await noticesOf(pool, agent.id))[0]!;
    assert.deepEqual([notice.kind, notice.channel, notice.destination, notice.status], ["email_code", "email", "owner@acme.test", "queued"]);
    assert.match(notice.body, /It works for 15 minutes/);
    // Nothing is the owner's yet.
    assert.deepEqual(await pool.query("select notify_email, notify_email_verified_at from owner_settings where agent_id = $1", [agent.id]).then((r) => r.rows[0]), { notify_email: null, notify_email_verified_at: null });

    // The code goes out through the worker's job, to that address, and its text leaves the ledger.
    const transport = new FakeTransport();
    await sendOnce(pool, transport);
    assert.deepEqual(transport.accepted.map((message) => [message.to, message.subject, message.text.includes(code)]), [["owner@acme.test", "Your verification code", true]]);
    assert.deepEqual(await statusOf(pool, notice.id).then((row) => [row.status, row.body]), ["sent", CODE_REMOVED]);

    assert.equal(await verifyEmailCode(pool, agent.id, ` ${code} `, { now: new Date(now.getTime() + MINUTE) }), "owner@acme.test");
    const settings = (await pool.query("select notify_email, notify_email_verified_at from owner_settings where agent_id = $1", [agent.id])).rows[0];
    assert.deepEqual([settings.notify_email, settings.notify_email_verified_at !== null], ["owner@acme.test", true]);
    assert.equal((await pool.query("select count(*)::int as n from email_challenges")).rows[0].n, 0, "the challenge is closed");
    assert.equal((await updateOwnerSettings(pool, agent.id, { notifyChannel: "email" })).notifyChannel, "email");
    assert.deepEqual(await resolveDestination(pool, agent.id), { channel: "email", destination: "owner@acme.test" });
    // The same code cannot be used again.
    await assert.rejects(verifyEmailCode(pool, agent.id, code), failsWith("no_challenge"));
  });
});

test("a code is refused after five wrong tries, which are counted even though each is refused, and after fifteen minutes", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    await startEmailVerification(pool, agent.id, "owner@acme.test", { now });
    const code = await codeSentTo(pool, agent.id, "owner@acme.test");
    const wrong = code === "000000" ? "111111" : "000000";
    for (let attempt = 1; attempt <= MAX_CODE_ATTEMPTS; attempt++) {
      await assert.rejects(verifyEmailCode(pool, agent.id, wrong, { now }), failsWith(attempt < MAX_CODE_ATTEMPTS ? "wrong_code" : "too_many_attempts"), `try ${attempt}`);
      assert.equal((await pool.query("select attempts from email_challenges")).rows[0].attempts, attempt, "the try was kept");
    }
    // Used up: even the right code is refused, and nothing was verified.
    await assert.rejects(verifyEmailCode(pool, agent.id, code, { now }), failsWith("too_many_attempts"));
    assert.deepEqual((await pool.query("select notify_email, notify_email_verified_at from owner_settings where agent_id = $1", [agent.id])).rows[0], { notify_email: null, notify_email_verified_at: null }, "nothing was verified");
    // Asking again starts a new challenge with fresh tries.
    const again = new Date(now.getTime() + MINUTE);
    await startEmailVerification(pool, agent.id, "owner@acme.test", { now: again });
    assert.equal((await pool.query("select attempts from email_challenges")).rows[0].attempts, 0);
    const fresh = await codeSentTo(pool, agent.id, "owner@acme.test");
    await assert.rejects(verifyEmailCode(pool, agent.id, fresh, { now: new Date(again.getTime() + 15 * MINUTE) }), failsWith("expired"));
    assert.equal(await verifyEmailCode(pool, agent.id, fresh, { now: new Date(again.getTime() + 15 * MINUTE - 1000) }), "owner@acme.test", "the last second still works");
    await assert.rejects(verifyEmailCode(pool, agent.id, "12345"), failsWith("invalid_code"));
    await assert.rejects(verifyEmailCode(pool, agent.id, "abcdef"), failsWith("invalid_code"));
  });
});

test("a malformed code does not use up a try", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await startEmailVerification(pool, agent.id, "owner@acme.test");
    for (const bad of ["", "12", "1234567", "12 3456", "abcdef"]) await assert.rejects(verifyEmailCode(pool, agent.id, bad), failsWith("invalid_code"), bad);
    assert.equal((await pool.query("select attempts from email_challenges")).rows[0].attempts, 0);
  });
});

test("at most three codes an hour, counted from the codes sent, whatever happened to the challenge", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    for (let send = 1; send <= MAX_CODE_SENDS_PER_HOUR; send++) {
      const started = await startEmailVerification(pool, agent.id, "owner@acme.test", { now: new Date(now.getTime() + send * MINUTE) });
      assert.equal(started.sendsLeft, MAX_CODE_SENDS_PER_HOUR - send);
    }
    const refused = await startEmailVerification(pool, agent.id, "owner@acme.test", { now: new Date(now.getTime() + 4 * MINUTE) }).catch((error: unknown) => error);
    assert.ok(refused instanceof EmailVerificationError && refused.code === "rate_limited" && refused.status === 429);
    assert.match((refused as Error).message, /3 codes in the last hour\. Try again in 57 minutes\./);
    // Verifying, then asking again, does not reset the count; a new hour does.
    const code = await codeSentTo(pool, agent.id, "owner@acme.test");
    await verifyEmailCode(pool, agent.id, code, { now: new Date(now.getTime() + 5 * MINUTE) });
    await assert.rejects(startEmailVerification(pool, agent.id, "other@acme.test", { now: new Date(now.getTime() + 6 * MINUTE) }), failsWith("rate_limited"));
    await startEmailVerification(pool, agent.id, "other@acme.test", { now: new Date(now.getTime() + 62 * MINUTE) });
    // Another agent's count is its own.
    const other = await ownerOf(pool, bob);
    await startEmailVerification(pool, other.id, "bob@acme.test", { now: new Date(now.getTime() + 6 * MINUTE) });
  });
});

test("a new code replaces the old one, and a code for one agent never verifies another's address", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await ownerOf(pool, alice);
    const theirs = await ownerOf(pool, bob);
    const now = new Date();
    await startEmailVerification(pool, mine.id, "owner@acme.test", { now });
    const first = await codeSentTo(pool, mine.id, "owner@acme.test");
    await startEmailVerification(pool, mine.id, "owner@acme.test", { now: new Date(now.getTime() + MINUTE) });
    const second = await codeSentTo(pool, mine.id, "owner@acme.test");
    if (first !== second) await assert.rejects(verifyEmailCode(pool, mine.id, first, { now }), failsWith("wrong_code"));
    // Bob has no challenge: Alice's code is nothing to him.
    await assert.rejects(verifyEmailCode(pool, theirs.id, second), failsWith("no_challenge"));
    await startEmailVerification(pool, theirs.id, "bob@acme.test", { now });
    assert.notEqual(codeHash(mine.id, "owner@acme.test", second), codeHash(theirs.id, "owner@acme.test", second), "the hash is bound to the agent");
    assert.notEqual(codeHash(mine.id, "owner@acme.test", second), codeHash(mine.id, "other@acme.test", second), "and to the address");
    if (second !== (await codeSentTo(pool, theirs.id, "bob@acme.test"))) await assert.rejects(verifyEmailCode(pool, theirs.id, second), failsWith("wrong_code"));
    // Alice's own is still hers.
    assert.equal(await verifyEmailCode(pool, mine.id, second, { now: new Date(now.getTime() + 2 * MINUTE) }), "owner@acme.test");
    assert.equal((await pool.query("select notify_email from owner_settings where agent_id = $1", [theirs.id])).rows[0].notify_email, null, "Bob's settings are untouched");
  });
});

test("an address that is not an address, or is the agent's own, gets no code", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    for (const bad of ["", "not an address", "a@b", "two@acme.test, three@acme.test", "x".repeat(300) + "@acme.test"]) await assert.rejects(startEmailVerification(pool, agent.id, bad), failsWith("invalid_address"), bad.slice(0, 20));
    await assert.rejects(startEmailVerification(pool, agent.id, SHARED.toUpperCase()), failsWith("shared_address"));
    assert.equal((await noticesOf(pool, agent.id)).length, 0);
  });
});

test("an email code is exempt from the daily cap and quiet hours, and does not use a place of the cap", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await updateOwnerSettings(pool, agent.id, { dailyCap: 0, quietStart: 0, quietEnd: 1439 });
    await startEmailVerification(pool, agent.id, "owner@acme.test");
    const [code] = await noticesOf(pool, agent.id);
    assert.deepEqual([code!.kind, code!.status], ["email_code", "queued"], "queued although the owner turned the agent's own messages off");
    await updateOwnerSettings(pool, agent.id, { dailyCap: 1, quietStart: 0, quietEnd: 0 });
    const queued = await queueOwnerNotice(pool, { agentId: agent.id, kind: "reminder", dedupeKey: "after-code", subject: "s", body: "b", destination: { channel: "whatsapp", destination: ALICE }, now: new Date() });
    assert.equal(queued.status, "queued", "the code did not use the one place");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Housekeeping

test("the sweep expires notices nobody could send and takes a code out of a message that is no longer waiting", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    const old = await whatsappNotice(pool, agent.id, ALICE, { now: new Date(now.getTime() - 26 * 3_600_000) });
    const fresh = await whatsappNotice(pool, agent.id, ALICE, { now });
    const staleCode = await emailNotice(pool, agent.id, { kind: "email_code", body: "Your code is 123456.", now: new Date(now.getTime() - 20 * MINUTE), destination: "a@acme.test" });
    const sentCode = await emailNotice(pool, agent.id, { kind: "email_code", body: "Your code is 654321.", destination: "a@acme.test" });
    await pool.query("update owner_notices set status = 'sent' where id = $1", [sentCode.id]);
    const counts = await sweepNotices(pool, now);
    assert.deepEqual(counts, { unknown: 0, expired: 2, scrubbed: 1 });
    assert.deepEqual(await statusOf(pool, old.id).then((row) => [row.status, row.last_error]), ["failed", "expired"]);
    assert.equal((await statusOf(pool, fresh.id)).status, "queued");
    assert.deepEqual(await statusOf(pool, staleCode.id).then((row) => [row.status, row.body]), ["failed", CODE_REMOVED]);
    assert.equal((await statusOf(pool, sentCode.id)).body, CODE_REMOVED);
    assert.deepEqual(await sweepNotices(pool, now), { unknown: 0, expired: 0, scrubbed: 0 }, "and again changes nothing");
  });
});
