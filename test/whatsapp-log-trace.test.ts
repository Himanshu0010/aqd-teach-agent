// One trace id per WhatsApp message (docs/platform/ARCHITECTURE.md, "Logs and traces"): the bot handles each message under its own
// trace, lib/whatsapp/backend.ts sends it as `x-aqd-trace-id` on every call for that message, and the app's RPC route adopts it, so
// the bot's lines and the app's (the request, the owner's turn, the memory review it queues, the reply) share it. A notice is delivered
// under the notice's own trace, on both sides. The bot here is the real one, over the real backend, whose fetch is pointed at the route.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { setProvider } from "@flue/runtime";
import type pg from "pg";

// lib/store reads AQD_RUNS_DIR when it is first imported and the sign-in file lives under it, so the environment is set first.
const tmp = await mkdtemp(path.join(tmpdir(), "aqd-wa-trace-"));
process.env.AQD_RUNS_DIR = tmp;
process.env.FLUE_DB = ":memory:";
process.env.WHATSAPP_SELECTOR_MODEL = "faux/test";
process.env.AQD_WHATSAPP_RPC_TOKEN = "test-only-token-with-at-least-32-characters";
delete process.env.AQD_PLATFORM_DATABASE_URL;
delete process.env.AQD_WHATSAPP_DATABASE_URL;
delete process.env.AQD_MEMORY_REVIEW;

const { POST } = await import("../app/api/internal/whatsapp/route");
const { provisionTestUsers } = await import("../lib/auth");
const { captureLogs, newTraceId, withLogContext } = await import("../lib/log");
const { closePlatformPool } = await import("../lib/platform/db");
const { insertNotice } = await import("../lib/platform/owner/notices");
const { personalAgentForPhone } = await import("../lib/platform/whatsapp");
const { createWhatsAppBackend } = await import("../lib/whatsapp/backend");
const { createWhatsAppBot } = await import("../lib/whatsapp/bot");
const { testDatabaseUrl, withTestSchema } = await import("./helpers/platform-db");
type LogRecord = import("../lib/log").LogRecord;
type MessageTarget = import("../lib/whatsapp/contracts").MessageTarget;

const skip = !testDatabaseUrl();
const PHONE = "+12025550100";
await provisionTestUsers([PHONE]);

const provider = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
setProvider(provider.provider);

// The backend's fetch goes to the route in this process, as the bot's calls go to the app on the VM's loopback.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("host", "127.0.0.1:4310");
  return POST(new Request(String(input), { ...init, headers }));
}) as typeof fetch;

after(async () => {
  globalThis.fetch = realFetch;
  await closePlatformPool();
  await rm(tmp, { recursive: true, force: true });
});

async function withPlatform(fn: (pool: pg.Pool) => Promise<void>): Promise<void> {
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const url = new URL(testDatabaseUrl()!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const previous = process.env.AQD_PLATFORM_DATABASE_URL;
    process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
    try {
      await fn(pool);
    } finally {
      await closePlatformPool();
      if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
      else process.env.AQD_PLATFORM_DATABASE_URL = previous;
    }
  });
}

/** A messenger that records what the bot sent. */
function recordingMessenger() {
  const sent: { target: MessageTarget; text: string }[] = [];
  return {
    sent,
    messenger: {
      ready: () => true,
      react: async () => undefined,
      markRead: async () => undefined,
      reply: async (target: MessageTarget, text: string) => {
        sent.push({ target, text });
        return `WA-SENT-${sent.length}`;
      },
    },
  };
}

function one(records: readonly LogRecord[], event: string, where: (record: LogRecord) => boolean = () => true): LogRecord {
  const found = records.find((record) => record.event === event && where(record));
  assert.ok(found, `${event} was logged; saw ${records.map((record) => record.event).join(", ")}`);
  return found;
}

async function waitFor<T>(check: () => Promise<T | false | null | undefined>, what: string): Promise<T> {
  const limit = Date.now() + 10_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > limit) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a WhatsApp message's trace id is carried to the app on every call, so the bot's and the app's lines and rows share it, and the phone and the words are never logged", { skip }, async () => {
  await withPlatform(async (pool) => {
    const { sent, messenger } = recordingMessenger();
    const bot = createWhatsAppBot(createWhatsAppBackend(), { messenger, stateDirectory: path.join(tmp, "chats-1"), pollIntervalMs: 60_000, noticePollMs: 60_000, workingDelayMs: 60_000 });
    await bot.ready();
    provider.setResponses([() => fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "reply", text: "REPLY-CANARY-5521 Noted.", clarify: false })], { stopReason: "toolUse" })]);

    const traceId = newTraceId();
    const logs = captureLogs({ level: "debug" });
    const words = "WA-CANARY-5521 please keep my manuals short";
    await logs.run(() => withLogContext({ traceId }, () => bot.handle({ target: { jid: "12025550100@s.whatsapp.net", id: "3EB0MSG5521" }, phone: PHONE, text: words })));
    await bot.close();
    assert.deepEqual(sent.map((message) => message.text), ["REPLY-CANARY-5521 Noted."]);

    const records = logs.records;
    // The bot.
    const received = one(records, "whatsapp.message_received");
    assert.deepEqual([received.phone, received.messageId, received.length, received.service], ["+12…0100", "3EB0MSG5521", "21-100", "aqd"]);
    // The app, under the same trace: each call the bot made, the owner's turn, its memory review, the reply decision.
    const calls = records.filter((record) => record.event === "http.request");
    assert.deepEqual(calls.map((call) => call.op), ["authorize", "respond"]);
    assert.equal(calls[0]!.severity, "DEBUG", "the bot's authorization check is not worth a line at info");
    for (const call of calls) assert.deepEqual([call.route, call.status, call.phone], ["/api/internal/whatsapp", 200, "+12…0100"]);
    const turn = one(records, "owner.turn_recorded");
    assert.deepEqual([turn.kind, turn.channel], ["message", "whatsapp"]);
    one(records, "job.enqueued", (record) => record.queuedKind === "memory.review");
    const responded = one(records, "whatsapp.responded");
    assert.deepEqual([responded.answeredBy, responded.decision, responded.turnId], ["model", "reply", turn.turnId]);
    // The bot again: the reply and the turn's outcome.
    assert.equal(one(records, "whatsapp.reply_sent").purpose, "reply");
    const done = one(records, "whatsapp.turn");
    assert.deepEqual([done.outcome, typeof done.durationMs], ["reply", "number"]);
    for (const record of records) assert.equal(record.traceId, traceId, `${record.event} carries the message's trace`);

    // The rows the app wrote for the message carry it too.
    assert.deepEqual((await pool.query("select trace_id from owner_turns")).rows, [{ trace_id: traceId }]);
    assert.deepEqual((await pool.query("select trace_id from jobs where kind = 'memory.review'")).rows, [{ trace_id: traceId }]);

    const everything = logs.lines.join("\n");
    for (const secret of ["WA-CANARY", "manuals short", "REPLY-CANARY", PHONE, "2025550100"]) assert.ok(!everything.includes(secret), `${secret} is not logged`);
  });
});

test("a notice is claimed, sent and acknowledged under its own trace, on the bot's side and the app's", { skip }, async () => {
  await withPlatform(async (pool) => {
    const agent = (await personalAgentForPhone(PHONE, pool))!;
    const noticeTrace = newTraceId();
    // Queued under the trace of what made it (the digest the owner asked for now: never held by quiet hours).
    const notice = (await withLogContext({ traceId: noticeTrace }, () =>
      insertNotice(pool, {
        agentId: agent.id,
        kind: "daily_digest",
        dedupeKey: `digest_now:${agent.id}:trace`,
        subject: "Your update",
        body: "NOTICE-CANARY-8812 Two invoices were forwarded.",
        channel: "whatsapp",
        destination: PHONE,
        status: "queued",
        lastError: null,
        now: new Date(),
      }),
    ))!;

    const { sent, messenger } = recordingMessenger();
    const bot = createWhatsAppBot(createWhatsAppBackend(), { messenger, stateDirectory: path.join(tmp, "chats-2"), pollIntervalMs: 60_000, noticePollMs: 60_000 });
    await bot.ready();
    const logs = captureLogs({ level: "debug" });
    try {
      // The bot's poll runs on a timer, outside any message: the claim call has a trace of its own, the notice's delivery the notice's.
      logs.run(() => bot.resume());
      await waitFor(async () => (await pool.query<{ status: string }>("select status from owner_notices where id = $1", [notice.id])).rows[0]!.status === "sent", "the notice to be sent and acknowledged");
    } finally {
      await bot.close();
    }
    assert.deepEqual(sent.map((message) => [message.target.jid, message.text]), [["12025550100@s.whatsapp.net", "NOTICE-CANARY-8812 Two invoices were forwarded."]]);

    const records = logs.records;
    const inNotice = (record: LogRecord) => record.traceId === noticeTrace;
    assert.equal(one(records, "whatsapp.notices_claimed").notices, 1);
    const claim = one(records, "http.request", (record) => record.op === "claimNotices");
    assert.equal(claim.notices, 1);
    assert.ok(!inNotice(claim), "the poll is not the notice's");
    for (const event of ["notice.claimed", "whatsapp.notice_sent", "notice.acked", "notice.sent", "whatsapp.notice_acked"]) {
      const record = one(records, event);
      assert.ok(inNotice(record), `${event} carries the notice's trace`);
      assert.equal(record.noticeId, notice.id, event);
    }
    assert.ok(inNotice(one(records, "http.request", (record) => record.op === "ackNotice")), "the acknowledgement is made under the notice's trace");
    assert.equal(one(records, "whatsapp.notice_sent").phone, "+12…0100");

    const everything = logs.lines.join("\n");
    for (const secret of ["NOTICE-CANARY", "invoices were forwarded", PHONE, "2025550100"]) assert.ok(!everything.includes(secret), `${secret} is not logged`);
  });
});

/** A call to the RPC route as the bot makes it, with the trace header it sends. */
function rpc(body: unknown, options: { token?: string; traceId?: string } = {}) {
  const headers = new Headers({ host: "127.0.0.1:4310", "content-type": "application/json", authorization: `Bearer ${options.token ?? process.env.AQD_WHATSAPP_RPC_TOKEN}` });
  if (options.traceId !== undefined) headers.set("x-aqd-trace-id", options.traceId);
  return POST(new Request("http://127.0.0.1:4310/api/internal/whatsapp", { method: "POST", headers, body: JSON.stringify(body) }));
}

test("a call with a wrong token cannot choose its trace: it is refused under a new one, and only the bot's token adopts the header", async () => {
  const victim = newTraceId();
  const logs = captureLogs({ level: "debug" });
  const refused = await logs.run(() => rpc({ op: "authorize", phone: PHONE }, { token: "x".repeat(44), traceId: victim }));
  assert.equal(refused.status, 404);
  assert.notEqual(refused.headers.get("x-aqd-trace-id"), victim, "the answer does not echo it");
  assert.ok(logs.records.length > 0 && logs.records.every((record) => record.traceId !== victim), "no line carries the trace a refused caller named");

  const botTrace = newTraceId();
  const accepted = await logs.run(() => rpc({ op: "authorize", phone: PHONE }, { traceId: botTrace }));
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get("x-aqd-trace-id"), botTrace);
  assert.equal(logs.named("http.request").at(-1)!.traceId, botTrace);
});

test("while the platform database is down, the bot's notice poll is logged once when it starts failing, then at debug, and once when it recovers", async () => {
  const previous = process.env.AQD_PLATFORM_DATABASE_URL;
  const logs = captureLogs({ level: "debug" });
  try {
    process.env.AQD_PLATFORM_DATABASE_URL = "postgresql://postgres:unused@127.0.0.1:1/none";
    await closePlatformPool();
    for (let poll = 0; poll < 3; poll++) assert.equal((await logs.run(() => rpc({ op: "claimNotices", limit: 10 }))).status, 503);
  } finally {
    await closePlatformPool();
    if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
    else process.env.AQD_PLATFORM_DATABASE_URL = previous;
  }
  assert.deepEqual(logs.named("whatsapp.notice_claim_failed").map((line) => [line.severity, line.errorCode]), [["WARNING", "ECONNREFUSED"]], "the failure is logged when it begins");
  assert.deepEqual(logs.named("whatsapp.rpc_failed"), [], "and not again by the route");
  assert.deepEqual(logs.named("http.request").map((line) => [line.severity, line.status, line.reason]), [["ERROR", 503, "notice_claim_failed"], ["DEBUG", 503, "notice_claim_failed"], ["DEBUG", 503, "notice_claim_failed"]]);
  const loud = logs.records.filter((record) => record.severity === "WARNING" || record.severity === "ERROR");
  assert.equal(loud.length, 2, "one warning and one error for the whole outage so far, not three lines a poll");

  if (skip) return;
  await withPlatform(async () => {
    const recovered = captureLogs({ level: "debug" });
    assert.equal((await recovered.run(() => rpc({ op: "claimNotices", limit: 10 }))).status, 200);
    assert.equal((await recovered.run(() => rpc({ op: "claimNotices", limit: 10 }))).status, 200);
    assert.equal(recovered.named("whatsapp.notice_claim_recovered").length, 1, "the recovery is logged once");
  });
});
