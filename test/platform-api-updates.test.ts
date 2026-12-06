// The owner APIs of schedules and notices (docs/platform/PERSONAL_LAYER.md, PR D), through the real routes and real sessions:
// GET and PATCH /api/agent/schedules, POST (new) and DELETE /api/agent/schedules/[id], GET /api/agent/notices, POST /api/agent/digest/send,
// and the two email verification routes. Only the caller's own agent is read or changed, and another owner's id is as missing as one that
// never existed.
import { send, testDatabaseUrl, withApi, withoutPlatform, type Api } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as digestRoute from "../app/api/agent/digest/send/route";
import * as noticesRoute from "../app/api/agent/notices/route";
import * as emailRoute from "../app/api/agent/profile/email/route";
import * as verifyRoute from "../app/api/agent/profile/email/verify/route";
import * as profileRoute from "../app/api/agent/profile/route";
import * as schedulesRoute from "../app/api/agent/schedules/route";
import * as scheduleRoute from "../app/api/agent/schedules/[id]/route";
import { CODE_REMOVED, insertNotice } from "../lib/platform/owner/notices";
import { updateOwnerSettings, updateProfileFromDashboard } from "../lib/platform/owner/profile";
import { localMinutes } from "../lib/platform/owner/time";
import type { DigestSendResponse, EmailChallengeView, NoticesResponse, ScheduleView, SchedulesResponse } from "../lib/platform/owner/updates-view";
import type { ProfileView } from "../lib/platform/views";
import { activate, approvedSkill } from "./helpers/platform-api-skills";
import { seedDecision } from "./helpers/platform-api";
import { insertSchedule } from "./helpers/platform-updates";

const skip = !testDatabaseUrl();
const ALICE_PHONE = "+12025550100";

const getSchedules = (api: Api, who: "alice" | "bob" | null = "alice") => send(schedulesRoute.GET, who === null ? null : api[who], "GET", "/api/agent/schedules");
const patchSchedule = (api: Api, body: unknown, who: "alice" | "bob" = "alice") => send(schedulesRoute.PATCH, api[who], "PATCH", "/api/agent/schedules", { body });
const addReminder = (api: Api, body: unknown, who: "alice" | "bob" = "alice") => send(scheduleRoute.POST, api[who], "POST", "/api/agent/schedules/new", { id: "new", body });
const cancelReminder = (api: Api, id: string, who: "alice" | "bob" = "alice") => send(scheduleRoute.DELETE, api[who], "DELETE", `/api/agent/schedules/${id}`, { id });
const getNotices = (api: Api, query = "", who: "alice" | "bob" | null = "alice") => send(noticesRoute.GET, who === null ? null : api[who], "GET", `/api/agent/notices${query === "" ? "" : `?${query}`}`);

/** Alice with a skill running in shadow mode, which gives her agent its default schedules the way the dashboard does. */
async function runningAlice(api: Api) {
  const skill = await approvedSkill(api, api.alice);
  await activate(api.alice, skill, { mode: "shadow" });
  const agent = await api.agentOf(api.alice);
  await updateProfileFromDashboard(api.pool, agent.id, { timezone: "Asia/Dubai" });
  return { skill, agent };
}

// ---------------------------------------------------------------------------------------------------------------
// Who may call them, and when the platform is off

test("every route needs a signed-in owner, and a change needs the app's own origin", { skip }, async () => {
  await withApi(async (api) => {
    const id = randomUUID();
    for (const [handler, method, path, options] of [
      [schedulesRoute.GET, "GET", "/api/agent/schedules", {}],
      [noticesRoute.GET, "GET", "/api/agent/notices", {}],
      [schedulesRoute.PATCH, "PATCH", "/api/agent/schedules", { body: { id, enabled: false } }],
      [scheduleRoute.POST, "POST", "/api/agent/schedules/new", { id: "new", body: { at: "in 2h", note: "x" } }],
      [scheduleRoute.DELETE, "DELETE", `/api/agent/schedules/${id}`, { id }],
      [digestRoute.POST, "POST", "/api/agent/digest/send", { body: {} }],
      [emailRoute.POST, "POST", "/api/agent/profile/email", { body: { address: "a@acme.test" } }],
      [verifyRoute.POST, "POST", "/api/agent/profile/email/verify", { body: { code: "123456" } }],
    ] as const) {
      assert.equal((await send(handler as never, null, method, path, options)).status, 401, `${method} ${path}`);
      if (method !== "GET") assert.equal((await send(handler as never, api.alice, method, path, { ...options, origin: null })).status, 403, `${method} ${path} from elsewhere`);
    }
  });
});

test("without the platform database every route says so, as every owner route does", async () => {
  // Needs no database lane: the point is that there is none, so it is neither red nor skipped when the lane is off.
  await withoutPlatform(async (api) => {
    assert.equal((await getSchedules(api)).body.code, "platform_not_configured");
    for (const reply of [await getNotices(api), await patchSchedule(api, { id: randomUUID(), enabled: false }), await addReminder(api, { at: "in 2h", note: "x" }), await send(digestRoute.POST, api.alice, "POST", "/api/agent/digest/send")]) {
      assert.equal(reply.status, 503);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Schedules

test("starting a skill gives the agent its default schedules, and nobody else", { skip }, async () => {
  await withApi(async (api) => {
    const empty = await getSchedules(api);
    assert.equal(empty.status, 200, empty.text);
    assert.equal(empty.headers.get("cache-control"), "no-store");
    assert.deepEqual(empty.body, { zone: "Asia/Dubai", schedules: [], maxReminders: 20 } satisfies SchedulesResponse);

    await runningAlice(api);
    const view = (await getSchedules(api)).body as SchedulesResponse;
    assert.deepEqual(view.schedules.map((schedule) => [schedule.kind, schedule.system, schedule.status, schedule.repeat, schedule.time]), [
      ["daily_digest", true, "active", "weekdays", "09:00"],
      ["weekly_review", true, "active", "weekly", "09:30"],
      ["review_reminder", true, "active", "weekdays", "14:00"],
      ["shadow_check", true, "active", "daily", "10:00"],
    ]);
    for (const schedule of view.schedules) {
      assert.ok(schedule.nextRunAt !== null && new Date(schedule.nextRunAt).getTime() > Date.now(), "next time is ahead");
      assert.match(schedule.nextRunLocal!, /^\w{3} \d{1,2} \w{3} \d{4}, \d{2}:\d{2} \(Asia\/Dubai\)$/);
      assert.equal(schedule.note, null);
    }
    assert.deepEqual((await getSchedules(api, "bob")).body.schedules, [], "Bob has none");
    // Pausing a skill does not take them away, and a paused skill alone creates none for an agent that has none.
    const bobsSkill = await approvedSkill(api, api.bob, "Bob's skill");
    await activate(api.bob, bobsSkill, { mode: "paused" });
    assert.deepEqual((await getSchedules(api, "bob")).body.schedules, []);
  });
});

test("a system schedule can be paused, resumed and moved, and a bad change or another owner's id is refused", { skip }, async () => {
  await withApi(async (api) => {
    await runningAlice(api);
    const [digest, , reminder] = ((await getSchedules(api)).body as SchedulesResponse).schedules;

    const paused = await patchSchedule(api, { id: digest!.id, enabled: false, localTime: 8 * 60 });
    assert.equal(paused.status, 200, paused.text);
    const changed = (paused.body as SchedulesResponse).schedules.find((schedule) => schedule.id === digest!.id)!;
    assert.deepEqual([changed.status, changed.time, changed.localTime], ["paused", "08:00", 480]);
    assert.equal(changed.nextRunLocal, null, "a paused schedule has no next time to show");
    const resumed = ((await patchSchedule(api, { id: digest!.id, enabled: true })).body as SchedulesResponse).schedules.find((schedule) => schedule.id === digest!.id)!;
    assert.deepEqual([resumed.status, resumed.time], ["active", "08:00"]);
    assert.match(resumed.nextRunLocal!, /08:00 \(Asia\/Dubai\)$/);

    for (const body of [{}, { id: digest!.id }, { enabled: false }, { id: "not-an-id", enabled: false }, { id: digest!.id, localTime: 1440 }, { id: digest!.id, localTime: -1 }, { id: digest!.id, localTime: 8.5 }, { id: digest!.id, enabled: "yes" }, { id: digest!.id, enabled: false, extra: 1 }]) {
      const reply = await patchSchedule(api, body);
      assert.equal(reply.status, 400, JSON.stringify(body));
      assert.equal(reply.body.code, "invalid_request");
    }
    // Another owner cannot see or change it; for them it does not exist.
    const theirs = await patchSchedule(api, { id: reminder!.id, enabled: false }, "bob");
    assert.deepEqual([theirs.status, theirs.body.code], [404, "not_found"]);
    assert.equal(((await getSchedules(api)).body as SchedulesResponse).schedules.find((schedule) => schedule.id === reminder!.id)!.status, "active");
    assert.equal((await patchSchedule(api, { id: randomUUID(), enabled: false })).status, 404);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Reminders

test("a reminder is added and cancelled on the dashboard by the same rules as on WhatsApp, and is the owner's alone", { skip }, async () => {
  await withApi(async (api) => {
    const agent = await api.agentOf(api.alice);
    await updateProfileFromDashboard(api.pool, agent.id, { timezone: "Asia/Dubai" });
    const created = await addReminder(api, { at: "in 2h", note: "Call Sam" });
    assert.equal(created.status, 201, created.text);
    const reminder = created.body as ScheduleView;
    assert.deepEqual([reminder.kind, reminder.system, reminder.status, reminder.exact, reminder.note, reminder.repeat], ["reminder", false, "active", true, "Call Sam", null]);
    assert.match(reminder.nextRunLocal!, /\(Asia\/Dubai\)$/);

    // The same again is the reminder that is there.
    const again = await addReminder(api, { at: "in 2h", note: "Call Sam" });
    assert.equal(again.status, 200);
    const sameMinute = await addReminder(api, { at: reminder.nextRunAt!, note: "Call Sam" });
    assert.deepEqual([sameMinute.status, (sameMinute.body as ScheduleView).id], [200, reminder.id]);
    assert.equal(((await getSchedules(api)).body as SchedulesResponse).schedules.filter((schedule) => !schedule.system).length, 1);

    // It is in the owner's own history, in their own words.
    const turns = (await api.pool.query("select channel, kind, owner_text from owner_turns where agent_id = $1 and kind = 'reminder'", [agent.id])).rows;
    assert.equal(turns.length, 1);
    assert.deepEqual([turns[0].channel, turns[0].kind], ["dashboard", "reminder"]);
    assert.match(turns[0].owner_text, /^Remind me .*: Call Sam$/);

    // A repeat, and what is refused.
    assert.equal((await addReminder(api, { at: "tomorrow 9am", note: "Stand-up", repeat: "weekdays" })).status, 201);
    for (const [body, pattern] of [
      [{ at: "2020-01-01 09:00", note: "Past" }, /already passed/],
      [{ at: "in 91d", note: "Far" }, /90 days/],
      [{ at: "in 3m", note: "Soon" }, /5 minutes/],
      [{ at: "sometime", note: "Odd" }, /couldn't read that time/],
      [{ at: "in 2h", note: "The password is hunter2hunter2" }, /can't keep that as a reminder/],
    ] as const) {
      const reply = await addReminder(api, body);
      assert.equal(reply.status, 400, JSON.stringify(body));
      assert.equal(reply.body.code, "invalid_request");
      assert.match(reply.body.error, pattern);
      assert.ok(!reply.text.includes("hunter2"));
    }
    for (const body of [{}, { at: "in 2h" }, { note: "x" }, { at: "in 2h", note: "" }, { at: "in 2h", note: "x", repeat: "hourly" }, { at: "in 2h", note: "x", extra: true }]) assert.equal((await addReminder(api, body)).status, 400, JSON.stringify(body));
    assert.equal((await send(scheduleRoute.POST, api.alice, "POST", `/api/agent/schedules/${randomUUID()}`, { id: randomUUID(), body: { at: "in 2h", note: "x" } })).status, 404, "only `new` makes one");

    // Another owner sees none of it, cannot cancel it, and cannot tell it from one that never existed.
    assert.deepEqual((await getSchedules(api, "bob")).body.schedules, []);
    const theirs = await cancelReminder(api, reminder.id, "bob");
    assert.deepEqual([theirs.status, theirs.body.code], [404, "not_found"]);
    const cancelled = await cancelReminder(api, reminder.id);
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal((cancelled.body as ScheduleView).status, "cancelled");
    assert.equal((await cancelReminder(api, reminder.id)).status, 404, "already cancelled");
    assert.equal((await cancelReminder(api, randomUUID())).status, 404);
    assert.equal((await cancelReminder(api, "not-an-id")).status, 404);
    assert.deepEqual(((await getSchedules(api)).body as SchedulesResponse).schedules.map((schedule) => schedule.note), ["Stand-up"]);
  });
});

test("the agent's own schedules are paused, never cancelled, and a reminder cannot be changed", { skip }, async () => {
  await withApi(async (api) => {
    await runningAlice(api);
    const system = ((await getSchedules(api)).body as SchedulesResponse).schedules[0]!;
    assert.equal((await cancelReminder(api, system.id)).status, 404, "not a reminder");
    const reminder = (await addReminder(api, { at: "in 2h", note: "Call Sam" })).body as ScheduleView;
    const refused = await patchSchedule(api, { id: reminder.id, localTime: 600 });
    assert.deepEqual([refused.status, refused.body.code], [400, "invalid_request"]);
    assert.match(refused.body.error, /Cancel it and add another/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Notices

test("the notices are the owner's own, newest first, with where they went hidden down to the last four digits and no code ever shown", { skip }, async () => {
  await withApi(async (api) => {
    const mine = await api.agentOf(api.alice);
    const theirs = await api.agentOf(api.bob);
    const put = (agentId: string, key: string, options: { kind?: "reminder" | "email_code" | "daily_digest"; channel?: "whatsapp" | "email" | "none"; destination?: string | null; status?: "queued" | "sent" | "suppressed"; body?: string; at: string }) =>
      insertNotice(api.pool, { agentId, kind: options.kind ?? "reminder", dedupeKey: key, subject: "Subject", body: options.body ?? "Reminder: Call Sam", channel: options.channel ?? "whatsapp", destination: options.destination === undefined ? ALICE_PHONE : options.destination, status: options.status ?? "sent", lastError: options.status === "suppressed" ? "channel_off" : null, now: new Date(options.at) });
    await put(mine.id, "a", { at: "2026-11-09T05:00:00Z", body: "Oldest" });
    await put(mine.id, "b", { at: "2026-11-09T06:00:00Z", kind: "email_code", channel: "email", destination: "owner@acme.test", status: "queued", body: "Your code is 123456." });
    await put(mine.id, "c", { at: "2026-11-09T07:00:00Z", kind: "daily_digest", channel: "none", destination: null, status: "suppressed", body: "Newest" });
    await put(theirs.id, "d", { at: "2026-11-09T08:00:00Z", body: "Bob's secret digest", destination: "+12025550101" });

    const reply = await getNotices(api);
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    const body = reply.body as NoticesResponse;
    assert.deepEqual(body.items.map((item) => [item.kind, item.channel, item.to, item.status, item.reason]), [
      ["daily_digest", "none", null, "suppressed", "channel_off"],
      ["email_code", "email", "owner@acme.test", "queued", null],
      ["reminder", "whatsapp", "•••• 0100", "sent", null],
    ]);
    assert.equal(body.next, null);
    assert.deepEqual(body.items.map((item) => item.body), ["Newest", CODE_REMOVED, "Oldest"]);
    assert.ok(!reply.text.includes("123456"), "a code is never in the answer");
    assert.ok(!reply.text.includes("Bob's secret"), "nor another owner's notice");
    assert.ok(!reply.text.includes(ALICE_PHONE) && !reply.text.includes("+1202555"), "and a phone number is never shown whole");

    // Pages, with a cursor this list handed out.
    const first = (await getNotices(api, "limit=2")).body as NoticesResponse;
    assert.equal(first.items.length, 2);
    assert.ok(first.next);
    const second = (await getNotices(api, `limit=2&before=${encodeURIComponent(first.next!)}`)).body as NoticesResponse;
    assert.deepEqual(second.items.map((item) => item.body), ["Oldest"]);
    assert.equal(second.next, null);
    for (const query of ["before=nope", "limit=0", "limit=101", "limit=x", "unknown=1"]) assert.equal((await getNotices(api, query)).status, 400, query);
    // The right shape with a date that does not exist is refused here, not by the database's cast (which answered 500).
    const uuid = "11111111-1111-4111-8111-111111111111";
    for (const time of ["9999-99-99T99:99:99.000000Z", "2026-02-30T00:00:00.000000Z", "0000-01-01T00:00:00.000000Z", "2026-13-01T00:00:00.000000Z"]) {
      assert.equal((await getNotices(api, `before=${encodeURIComponent(`${time}|${uuid}`)}`)).status, 400, time);
    }
    assert.deepEqual(((await getNotices(api, "", "bob")).body as NoticesResponse).items.map((item) => item.body), ["Bob's secret digest"]);
  });
});

test("the channel status says how the agent reaches the owner, and what today has used", { skip }, async () => {
  await withApi(async (api) => {
    const agent = await api.agentOf(api.alice);
    await updateProfileFromDashboard(api.pool, agent.id, { timezone: "Asia/Dubai" });
    const initial = ((await getNotices(api)).body as NoticesResponse).status;
    assert.deepEqual(initial, { channel: "whatsapp", phone: "•••• 0100", verifiedEmail: null, pendingEmail: null, dailyCap: 6, sentToday: 0 });
    await insertNotice(api.pool, { agentId: agent.id, kind: "reminder", dedupeKey: "today", subject: "s", body: "b", channel: "whatsapp", destination: ALICE_PHONE, status: "sent", lastError: null, now: new Date() });
    await updateOwnerSettings(api.pool, agent.id, { dailyCap: 3 });
    const used = ((await getNotices(api)).body as NoticesResponse).status;
    assert.deepEqual([used.dailyCap, used.sentToday], [3, 1]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// "Send today's digest now"

test("send today's digest now queues a digest for the owner's chosen channel, ignoring quiet hours but not the daily limit", { skip }, async () => {
  await withApi(async (api) => {
    const { agent } = await runningAlice(api);
    const zone = "Asia/Dubai";
    // Quiet hours that are going on right now: a scheduled digest would wait.
    const nowMinutes = localMinutes(new Date(), zone);
    await updateOwnerSettings(api.pool, agent.id, { quietStart: (nowMinutes + 1440 - 30) % 1440, quietEnd: (nowMinutes + 30) % 1440, dailyCap: 2 });
    const reply = await send(digestRoute.POST, api.alice, "POST", "/api/agent/digest/send");
    assert.equal(reply.status, 200, reply.text);
    const sent = reply.body as DigestSendResponse;
    assert.equal(sent.outcome, "queued");
    assert.deepEqual([sent.notice.kind, sent.notice.channel, sent.notice.to, sent.notice.status], ["daily_digest", "whatsapp", "•••• 0100", "queued"]);
    assert.match(sent.notice.body, /^\w{3} \d{1,2} \w{3} \d{4}\n/, "today's digest, headed by the owner's local date");
    assert.ok(sent.notice.body.length <= 1500);

    // A second, and then the daily limit (2) is reached: nothing more is sent.
    assert.equal((await send(digestRoute.POST, api.alice, "POST", "/api/agent/digest/send")).status, 200);
    const capped = await send(digestRoute.POST, api.alice, "POST", "/api/agent/digest/send");
    assert.deepEqual([capped.status, capped.body.code], [409, "daily_cap"]);
    assert.match(capped.body.error, /limit of 2 messages/);
    assert.equal((await api.pool.query("select count(*)::int as n from owner_notices where agent_id = $1", [agent.id])).rows[0].n, 2);

    // With the agent's own messages off, it is recorded as suppressed and answered as such.
    await updateOwnerSettings(api.pool, agent.id, { notifyChannel: "none" });
    const none = (await send(digestRoute.POST, api.alice, "POST", "/api/agent/digest/send")).body as DigestSendResponse;
    assert.deepEqual([none.outcome, none.notice.status, none.notice.channel, none.notice.to, none.notice.reason], ["suppressed", "suppressed", "none", null, "channel_off"]);
    // Bob's own digest is his, and nothing of Alice's is in it.
    const bobs = await send(digestRoute.POST, api.bob, "POST", "/api/agent/digest/send");
    assert.equal(bobs.status, 200);
    assert.ok(!bobs.text.includes("Invoice triage"));
  });
});

test("the digest sent now says what the skills did today, by subject and sender's domain only", { skip }, async () => {
  await withApi(async (api) => {
    const { skill, agent } = await runningAlice(api);
    await updateOwnerSettings(api.pool, agent.id, { quietStart: 0, quietEnd: 0 });
    const binding = await api.pool.query<{ id: string }>(
      "insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind) values ($1, $2, 'agent@agents.example.com', 'list:x', 'list') returning id",
      [agent.id, skill.skillId],
    );
    const activation = (await api.pool.query<{ version_id: string; generation: number }>("select version_id, generation from activations where skill_id = $1", [skill.skillId])).rows[0]!;
    await seedDecision(api.pool, { agentId: agent.id, skillId: skill.skillId, versionId: activation.version_id, bindingId: binding.rows[0]!.id, generation: activation.generation }, { mode: "shadow", action: "review", subject: "Invoice 99 overdue", from: "vendor@vendor.example.com", text: "Body text that must never be sent." });
    const sent = (await send(digestRoute.POST, api.alice, "POST", "/api/agent/digest/send")).body as DigestSendResponse;
    assert.match(sent.notice.body, /Invoice triage/);
    assert.match(sent.notice.body, /Invoice 99 overdue/);
    assert.match(sent.notice.body, /vendor\.example\.com/);
    assert.doesNotMatch(sent.notice.body, /vendor@vendor|Body text that must never/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Email verification

/** The code in the notice that carries it, read straight from the ledger (the API never shows it). */
async function codeOf(api: Api, agentId: string): Promise<string> {
  const { rows } = await api.pool.query<{ body: string }>("select body from owner_notices where agent_id = $1 and kind = 'email_code' order by created_at desc, id desc limit 1", [agentId]);
  return /Your code is (\d{6})\./.exec(rows[0]!.body)![1]!;
}

test("an address is verified with a code: asked for, typed back, and then email can be chosen", { skip }, async () => {
  await withApi(async (api) => {
    const agent = await api.agentOf(api.alice);
    // Email cannot be chosen yet.
    const early = await send(profileRoute.PATCH, api.alice, "PATCH", "/api/agent/profile", { body: { settings: { notifyChannel: "email" } } });
    assert.deepEqual([early.status, early.body.code], [400, "invalid_request"]);
    assert.match(early.body.error, /Verify one in the Updates tab/);

    const started = await send(emailRoute.POST, api.alice, "POST", "/api/agent/profile/email", { body: { address: " Owner@Acme.test " } });
    assert.equal(started.status, 200, started.text);
    const challenge = started.body as EmailChallengeView;
    assert.deepEqual([challenge.address, challenge.sendsLeft], ["owner@acme.test", 2]);
    assert.ok(new Date(challenge.expiresAt).getTime() > Date.now() + 14 * 60_000 && new Date(challenge.expiresAt).getTime() <= Date.now() + 15 * 60_000);
    const code = await codeOf(api, agent.id);
    assert.ok(!started.text.includes(code), "the answer does not carry the code");

    // The dashboard shows the code waiting, and still never the code.
    const waiting = await getNotices(api);
    assert.equal((waiting.body as NoticesResponse).status.pendingEmail!.address, "owner@acme.test");
    assert.ok(!waiting.text.includes(code));
    assert.equal((waiting.body as NoticesResponse).items[0]!.kind, "email_code");

    // A wrong code, then the right one.
    const wrong = await send(verifyRoute.POST, api.alice, "POST", "/api/agent/profile/email/verify", { body: { code: code === "000000" ? "111111" : "000000" } });
    assert.deepEqual([wrong.status, wrong.body.code], [400, "invalid_request"]);
    assert.match(wrong.body.error, /not the code\. 4 tries left/);
    const verified = await send(verifyRoute.POST, api.alice, "POST", "/api/agent/profile/email/verify", { body: { code } });
    assert.equal(verified.status, 200, verified.text);
    assert.deepEqual([(verified.body as ProfileView).settings.notifyEmail, (verified.body as ProfileView).settings.notifyEmailVerified], ["owner@acme.test", true]);
    const chosen = await send(profileRoute.PATCH, api.alice, "PATCH", "/api/agent/profile", { body: { settings: { notifyChannel: "email" } } });
    assert.equal(chosen.status, 200, chosen.text);
    assert.equal((chosen.body as ProfileView).settings.notifyChannel, "email");
    const status = ((await getNotices(api)).body as NoticesResponse).status;
    assert.deepEqual([status.channel, status.verifiedEmail, status.pendingEmail], ["email", "owner@acme.test", null]);
  });
});

test("the verification routes refuse what they should: a bad address, the shared address, a fourth code in an hour, a malformed or used-up code", { skip }, async () => {
  await withApi(async (api) => {
    const ask = (address: unknown, who: "alice" | "bob" = "alice") => send(emailRoute.POST, api[who], "POST", "/api/agent/profile/email", { body: { address } });
    for (const address of ["", "nobody", "a@b", 5, null]) assert.equal((await ask(address)).status, 400, String(address));
    const shared = await ask("agent@agents.example.com");
    assert.deepEqual([shared.status, shared.body.code], [400, "invalid_request"]);
    assert.equal((await send(emailRoute.POST, api.alice, "POST", "/api/agent/profile/email", { body: { address: "a@acme.test", extra: 1 } })).status, 400);

    for (let sent = 0; sent < 3; sent++) assert.equal((await ask("owner@acme.test")).status, 200);
    const fourth = await ask("owner@acme.test");
    assert.deepEqual([fourth.status, fourth.body.code], [429, "rate_limited"]);
    assert.match(fourth.body.error, /3 codes in the last hour/);
    // Another owner's count is their own, and their code does not verify anyone else's address.
    assert.equal((await ask("bob@acme.test", "bob")).status, 200);
    const agent = await api.agentOf(api.alice);
    const aliceCode = await codeOf(api, agent.id);
    const bobCode = await codeOf(api, (await api.agentOf(api.bob)).id);
    if (aliceCode !== bobCode) {
      const crossed = await send(verifyRoute.POST, api.bob, "POST", "/api/agent/profile/email/verify", { body: { code: aliceCode } });
      assert.equal(crossed.status, 400);
    }
    for (const code of ["", "12345", "abcdef", "1234567", 123456, null]) assert.equal((await send(verifyRoute.POST, api.alice, "POST", "/api/agent/profile/email/verify", { body: { code } })).status, 400, String(code));
    for (let attempt = 0; attempt < 5; attempt++) await send(verifyRoute.POST, api.alice, "POST", "/api/agent/profile/email/verify", { body: { code: aliceCode === "000000" ? "111111" : "000000" } });
    const usedUp = await send(verifyRoute.POST, api.alice, "POST", "/api/agent/profile/email/verify", { body: { code: aliceCode } });
    assert.equal(usedUp.status, 400);
    assert.match(usedUp.body.error, /Too many wrong codes/);
    assert.equal((await send(verifyRoute.POST, api.bob, "POST", "/api/agent/profile/email/verify", { body: { code: "123456" } })).status, 400);
    const noChallenge = await send(verifyRoute.POST, api.alice, "POST", "/api/agent/profile/email/verify", { body: { code: "123456" } });
    assert.equal(noChallenge.status, 400);
  });
});

test("other owners' schedules are unreachable by id through every route", { skip }, async () => {
  await withApi(async (api) => {
    const theirs = await api.agentOf(api.bob);
    const schedule = await insertSchedule(api.pool, theirs.id, { next: new Date(Date.now() + 3_600_000), note: "Bob's reminder" });
    assert.equal((await cancelReminder(api, schedule.id)).status, 404);
    assert.equal((await patchSchedule(api, { id: schedule.id, enabled: false })).status, 404);
    assert.equal((await api.pool.query("select status from agent_schedules where id = $1", [schedule.id])).rows[0].status, "active");
    assert.deepEqual((await getSchedules(api)).body.schedules, []);
  });
});
