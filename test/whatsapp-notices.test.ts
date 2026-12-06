// The agent's own messages to its owner over WhatsApp (docs/platform/PERSONAL_LAYER.md, PR D): the bot's 30-second poll that claims notices,
// sends each to the phone's chat, answers the app and remembers it in that chat's history; and the app's side of it, the claim and the
// answer over the internal loopback RPC, which serve only the phones of real accounts and only the notice of the agent that owns the phone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";
import type pg from "pg";
import type { ChatContext, MessageTarget, NoticeAck, WhatsAppBackend, WhatsAppMessenger, WhatsAppNotice } from "../lib/whatsapp/contracts";

// lib/store reads AQD_RUNS_DIR when it is first imported, and the sign-in file lives under it.
const tmp = await mkdtemp(path.join(tmpdir(), "aqd-wa-notices-"));
process.env.AQD_RUNS_DIR = tmp;
process.env.AQD_WHATSAPP_RPC_TOKEN = "test-only-token-with-at-least-32-characters";
process.env.AQD_PUBLIC_URL = "https://example.com/";
delete process.env.AQD_PLATFORM_DATABASE_URL;
delete process.env.AQD_WHATSAPP_DATABASE_URL;

const { POST } = await import("../app/api/internal/whatsapp/route");
const { provisionTestUsers, findUserByPhone } = await import("../lib/auth");
const { closePlatformPool } = await import("../lib/platform/db");
const { ensurePersonalAgent } = await import("../lib/platform/agents");
const { insertNotice } = await import("../lib/platform/owner/notices");
const { createWhatsAppBot } = await import("../lib/whatsapp/bot");
const { whatsappServer } = await import("../lib/whatsapp/server");
const { testDatabaseUrl, withTestSchema } = await import("./helpers/platform-db");

after(async () => {
  await closePlatformPool();
  await rm(tmp, { recursive: true, force: true });
});

const skip = !testDatabaseUrl();
const ALICE = "+12025550100";
const BOB = "+12025550101";
const STRANGER = "+12025550199";
await provisionTestUsers([ALICE, BOB]);
const alice = (await findUserByPhone(ALICE))!;
const bob = (await findUserByPhone(BOB))!;

// ---------------------------------------------------------------------------------------------------------------
// The bot

type Sent = { target: MessageTarget; text: string; deliveryId?: string };

async function fixture(options: { notices?: WhatsAppNotice[][]; ready?: () => boolean; replyFails?: () => boolean; ackFails?: boolean; onClaim?: () => Promise<void> } = {}) {
  const directory = await mkdtemp(path.join(tmp, "chat-"));
  const sent: Sent[] = [];
  const acks: { id: string; ack: NoticeAck }[] = [];
  const contexts: ChatContext[] = [];
  const batches = [...(options.notices ?? [])];
  let claims = 0;
  const state = { up: true };
  const backend: WhatsAppBackend = {
    authorize: async () => true,
    listSkills: async () => [],
    getSkill: async () => undefined,
    selectSkill: async () => ({ inputs: {} }),
    respond: async (_phone, context) => {
      contexts.push(context);
      return { kind: "reply", text: "Noted." };
    },
    startRun: async () => assert.fail("no run"),
    getRun: async () => undefined,
    controlRun: async () => false,
    claimNotices: async () => {
      claims++;
      await options.onClaim?.();
      return batches.shift() ?? [];
    },
    ackNotice: async (id, ack) => {
      if (options.ackFails) throw new Error("the app is down");
      acks.push({ id, ack });
      return true;
    },
  };
  const messenger: WhatsAppMessenger = {
    ready: options.ready ?? (() => state.up),
    react: async () => {},
    reply: async (target, text, deliveryId) => {
      if (options.replyFails?.()) {
        state.up = false;
        throw new Error("WhatsApp connection is unavailable");
      }
      sent.push({ target, text, deliveryId });
      return `wa-${sent.length}`;
    },
  };
  const bots: ReturnType<typeof createWhatsAppBot>[] = [];
  /** `null` leaves the poll at the bot's own default (30 seconds); the tests otherwise poll every 10 ms. */
  const makeBot = (noticePollMs: number | null = 10) => {
    const bot = createWhatsAppBot(backend, { messenger, stateDirectory: directory, pollIntervalMs: 10, workingDelayMs: 20, ...(noticePollMs === null ? {} : { noticePollMs }) });
    bots.push(bot);
    return bot;
  };
  const close = async () => {
    await Promise.all(bots.map((bot) => bot.close()));
    await delay(25);
    await rm(directory, { recursive: true, force: true });
  };
  return { makeBot, close, sent, acks, contexts, state, claims: () => claims };
}

async function until(condition: () => boolean, what = "a condition") {
  for (let tries = 0; tries < 300; tries++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting for ${what}`);
}

const notice = (text: string, phone = ALICE): WhatsAppNotice => ({ id: randomUUID(), phone, text });

test("notices claimed as the bot closes were never tried: they are answered as not sent, so they are offered again and not left unknown", async () => {
  const one = notice("One");
  const two = notice("Two");
  let closing: (() => Promise<void>) | undefined;
  const f = await fixture({ notices: [[one, two]], onClaim: async () => closing?.() });
  try {
    const bot = f.makeBot();
    closing = () => bot.close();
    bot.resume();
    await until(() => f.acks.length === 2, "both answers");
    assert.deepEqual(f.sent, [], "a bot that is closing sends nothing");
    assert.deepEqual(f.acks, [{ id: one.id, ack: { sent: false } }, { id: two.id, ack: { sent: false } }]);
  } finally {
    await f.close();
  }
});

test("the bot sends a claimed notice to the owner's chat, tells the app, and remembers what it said", async () => {
  const one = notice("Your agent's update for Mon 9 Nov 2026\nNothing happened and nothing is waiting for you.");
  const f = await fixture({ notices: [[one]] });
  try {
    const bot = f.makeBot();
    bot.resume();
    await until(() => f.acks.length === 1, "the answer");
    assert.equal(f.sent.length, 1);
    // To the phone's own chat, as the agent's own message: nothing to quote, and named for the notice so a repeat is the same message.
    assert.deepEqual(f.sent[0]!.target, { jid: "12025550100@s.whatsapp.net", id: one.id, unsolicited: true });
    assert.equal(f.sent[0]!.text, one.text);
    assert.match(f.sent[0]!.deliveryId!, /^[0-9A-F]{32}$/);
    assert.deepEqual(f.acks, [{ id: one.id, ack: { sent: true, providerId: "wa-1" } }]);

    // When the owner answers, the model is told that this is what the agent had just said.
    await bot.handle({ text: "Thanks", phone: ALICE, target: { id: "m1", jid: "12025550100@s.whatsapp.net" } });
    const seen = f.contexts.at(-1)!;
    assert.equal(seen.message, "Thanks");
    assert.deepEqual(seen.history, [{ role: "assistant", text: one.text }]);
  } finally {
    await f.close();
  }
});

test("the bot polls every 30 seconds by default, once at once when it connects, and stops when it closes", async (t) => {
  const f = await fixture();
  t.mock.timers.enable({ apis: ["setInterval"] });
  const bot = f.makeBot(null);
  bot.resume();
  await until(() => f.claims() === 1, "the first claim");
  t.mock.timers.tick(29_999);
  await delay(30);
  assert.equal(f.claims(), 1, "not before 30 seconds");
  t.mock.timers.tick(1);
  await until(() => f.claims() === 2, "the claim after 30 seconds");
  // A claim is counted when it starts. The bot does not start another while one is being handled, so let this one finish before the next tick
  // (without it the test passes or fails by how many microtasks the claim happens to take).
  await delay(30);
  t.mock.timers.tick(30_000);
  await until(() => f.claims() === 3, "and the next");
  await bot.close();
  t.mock.timers.tick(90_000);
  await delay(30);
  assert.equal(f.claims(), 3, "a closed bot claims nothing");
  await f.close();
});

test("notices for one phone go in order, and a notice for something that is not a phone is not sent", async () => {
  const first = notice("First");
  const second = notice("Second");
  const odd = notice("For nobody", "12025550100");
  const f = await fixture({ notices: [[first, odd, second]] });
  try {
    f.makeBot().resume();
    await until(() => f.acks.length === 2, "both answers");
    assert.deepEqual(f.sent.map((entry) => entry.text), ["First", "Second"]);
    assert.deepEqual(f.acks.map((entry) => entry.id), [first.id, second.id]);
  } finally {
    await f.close();
  }
});

test("while the connection is down the bot claims nothing, since a claimed notice is only held for two minutes", async () => {
  let up = false;
  const f = await fixture({ notices: [[notice("Held back")]], ready: () => up });
  try {
    f.makeBot().resume();
    await delay(120);
    assert.equal(f.claims(), 0);
    up = true;
    await until(() => f.acks.length === 1, "the notice once the connection is up");
  } finally {
    await f.close();
  }
});

test("a send that fails with the connection up is not answered, so the app's hold runs out and the notice is unknown, never sent again", async () => {
  const lost = notice("Maybe sent");
  const f = await fixture({ notices: [[lost]], ready: () => true, replyFails: () => true });
  try {
    f.makeBot().resume();
    await until(() => f.claims() >= 2, "a second poll");
    assert.deepEqual(f.acks, [], "the bot cannot say that nothing went out");
    assert.equal(f.sent.length, 0);
    // Nothing is remembered of a message that may not have been sent.
    await f.makeBot().handle({ text: "Hello", phone: ALICE, target: { id: "m1", jid: "12025550100@s.whatsapp.net" } });
    assert.ok(f.contexts.at(-1)!.history.every((turn) => turn.role === "user"));
  } finally {
    await f.close();
  }
});

test("a send that provably never left (the connection dropped) is answered as not sent, so it can be offered again", async () => {
  const dropped = notice("Not sent");
  const f = await fixture({ notices: [[dropped]], replyFails: () => true });
  try {
    f.makeBot().resume();
    await until(() => f.acks.length === 1, "the answer");
    assert.deepEqual(f.acks, [{ id: dropped.id, ack: { sent: false } }]);
  } finally {
    await f.close();
  }
});

test("an app that cannot be reached for the answer does not stop the notice being remembered, or the next one being sent", async () => {
  const f = await fixture({ notices: [[notice("One"), notice("Two")]], ackFails: true });
  try {
    f.makeBot().resume();
    await until(() => f.sent.length === 2, "both sent");
    await delay(50);
    await f.makeBot().handle({ text: "Hi", phone: ALICE, target: { id: "m1", jid: "12025550100@s.whatsapp.net" } });
    assert.deepEqual(f.contexts.at(-1)!.history.filter((turn) => turn.role === "assistant").map((turn) => turn.text), ["One", "Two"]);
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The app's side: the claim and the answer over the loopback RPC

function call(body: object, headers: Record<string, string> = {}) {
  return POST(new Request("http://127.0.0.1:4310/api/internal/whatsapp", {
    method: "POST",
    headers: { host: "127.0.0.1:4310", authorization: `Bearer ${process.env.AQD_WHATSAPP_RPC_TOKEN}`, ...headers },
    body: JSON.stringify(body),
  }));
}
async function rpc(body: object): Promise<{ status: number; result?: any; error?: string }> {
  const response = await call(body);
  return { status: response.status, ...(await response.json()) };
}

function schemaUrl(schema: string): string {
  const url = new URL(testDatabaseUrl()!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}

/** A migrated schema the app is configured to use, the way the app would see a configured platform. */
async function withPlatform(fn: (pool: pg.Pool) => Promise<void>): Promise<void> {
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const previous = process.env.AQD_PLATFORM_DATABASE_URL;
    process.env.AQD_PLATFORM_DATABASE_URL = schemaUrl(schema);
    try {
      await fn(pool);
    } finally {
      if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
      else process.env.AQD_PLATFORM_DATABASE_URL = previous;
      await closePlatformPool();
    }
  });
}

const queue = async (pool: pg.Pool, agentId: string, phone: string, body: string) =>
  (await insertNotice(pool, { agentId, kind: "reminder", dedupeKey: `wa:${randomUUID()}`, subject: "s", body, channel: "whatsapp", destination: phone, status: "queued", lastError: null, now: new Date() }))!;

test("the claim and the answer are for the bot only: the token, a bounded limit, and a real id", { skip }, async () => {
  await withPlatform(async () => {
    assert.equal((await call({ op: "claimNotices", limit: 5 }, { authorization: "Bearer wrong-token-wrong-token-wrong-token-1" })).status, 404);
    assert.equal((await call({ op: "claimNotices", limit: 5 }, { host: "evil.example.com" })).status, 404);
    assert.equal((await call({ op: "claimNotices", limit: 5 }, { origin: "https://evil.example.com" })).status, 404);
    for (const limit of [0, 21, 1.5, "5", null]) assert.equal((await rpc({ op: "claimNotices", limit })).status, 400, String(limit));
    assert.equal((await rpc({ op: "claimNotices" })).status, 400);
    for (const id of ["not-a-uuid", 5, undefined]) assert.equal((await rpc({ op: "ackNotice", id, sent: true })).status, 400, String(id));
    assert.equal((await rpc({ op: "ackNotice", id: randomUUID() })).status, 400, "sent is required");
    assert.deepEqual(await rpc({ op: "claimNotices", limit: 5 }).then((reply) => [reply.status, reply.result]), [200, []]);
    assert.deepEqual(await rpc({ op: "ackNotice", id: randomUUID(), sent: true }).then((reply) => [reply.status, reply.result]), [200, false]);
  });
});

test("through the app the bot is given the notices of the accounts it serves and of nobody else, and answers only for those", { skip }, async () => {
  await withPlatform(async (pool) => {
    const { updateOwnerSettings } = await import("../lib/platform/owner/profile");
    const mine = await ensurePersonalAgent(pool, alice.id);
    const theirs = await ensurePersonalAgent(pool, bob.id);
    const gone = await ensurePersonalAgent(pool, `closed-${randomUUID()}`);
    // Quiet hours hold a notice at the claim, and these are claimed at the real time of day: they must not depend on it.
    for (const agent of [mine, theirs, gone]) await updateOwnerSettings(pool, agent.id, { quietStart: 0, quietEnd: 0 });
    const forAlice = await queue(pool, mine.id, ALICE, "Reminder: Call Sam");
    const forBob = await queue(pool, theirs.id, BOB, "Reminder: Pay rent");
    const forStranger = await queue(pool, gone.id, STRANGER, "Reminder: Not for you");
    const crossed = await queue(pool, theirs.id, ALICE, "Reminder: Bob's agent to Alice's phone");

    const claimed = await rpc({ op: "claimNotices", limit: 10 });
    assert.equal(claimed.status, 200);
    assert.deepEqual(new Set(claimed.result.map((entry: WhatsAppNotice) => entry.id)), new Set([forAlice.id, forBob.id]));
    assert.deepEqual(claimed.result.find((entry: WhatsAppNotice) => entry.id === forAlice.id), { id: forAlice.id, phone: ALICE, text: "Reminder: Call Sam", logAs: "[reminder sent]" });
    const status = async (id: string) => (await pool.query("select status, last_error from owner_notices where id = $1", [id])).rows[0];
    assert.equal((await status(forStranger.id)).status, "queued", "a phone that has no account is not served");
    assert.deepEqual(await status(crossed.id), { status: "suppressed", last_error: "destination_not_account_phone" });

    // An answer only for a claimed notice of a served phone.
    assert.equal((await rpc({ op: "ackNotice", id: forStranger.id, sent: true })).result, false);
    assert.equal((await rpc({ op: "ackNotice", id: crossed.id, sent: true })).result, false);
    assert.equal((await status(forStranger.id)).status, "queued");
    assert.equal((await rpc({ op: "ackNotice", id: forAlice.id, sent: true, providerId: "wa-1" })).result, true);
    assert.equal((await rpc({ op: "ackNotice", id: forAlice.id, sent: true })).result, false, "answered once");
    assert.deepEqual(await pool.query("select status, provider_message_id from owner_notices where id = $1", [forAlice.id]).then((r) => r.rows[0]), { status: "sent", provider_message_id: "wa-1" });
    assert.deepEqual(await rpc({ op: "claimNotices", limit: 10 }).then((reply) => reply.result), [], "a claimed notice is not offered again");
  });
});

test("with the platform not configured the bot is given nothing and answers nothing, and the WhatsApp flow is as it was", async () => {
  assert.equal(process.env.AQD_PLATFORM_DATABASE_URL, undefined);
  assert.deepEqual(await rpc({ op: "claimNotices", limit: 5 }).then((reply) => [reply.status, reply.result]), [200, []]);
  assert.deepEqual(await rpc({ op: "ackNotice", id: randomUUID(), sent: true }).then((reply) => [reply.status, reply.result]), [200, false]);
});

test("end to end: a due reminder is queued by the platform, claimed by the bot over the app, sent to the owner's chat and recorded as sent", { skip }, async () => {
  await withPlatform(async (pool) => {
    const { testWorker, settle } = await import("./fixtures/platform-inbox/worker-harness");
    const { insertSchedule } = await import("./helpers/platform-updates");
    const { updateOwnerSettings } = await import("../lib/platform/owner/profile");
    const agent = await ensurePersonalAgent(pool, alice.id);
    await updateOwnerSettings(pool, agent.id, { quietStart: 0, quietEnd: 0 });
    await insertSchedule(pool, agent.id, { next: new Date(Date.now() - 60_000), note: "Water the plants" });
    await settle(testWorker(pool));

    const sent: { target: MessageTarget; text: string }[] = [];
    const messenger: WhatsAppMessenger = { react: async () => {}, reply: async (target, text) => (sent.push({ target, text }), "wa-1") };
    const directory = await mkdtemp(path.join(tmp, "chat-"));
    const bot = createWhatsAppBot(whatsappServer, { messenger, stateDirectory: directory, pollIntervalMs: 10, workingDelayMs: 20, noticePollMs: 10 });
    try {
      bot.resume();
      await until(() => sent.length === 1, "the message");
      assert.deepEqual(sent.map((entry) => [entry.target.jid, entry.text]), [["12025550100@s.whatsapp.net", "Reminder: Water the plants"]]);
      for (let tries = 0; tries < 200; tries++) {
        if ((await pool.query("select status from owner_notices where agent_id = $1", [agent.id])).rows[0].status === "sent") break;
        await delay(10);
      }
      assert.deepEqual((await pool.query("select status, provider_message_id from owner_notices where agent_id = $1", [agent.id])).rows[0], { status: "sent", provider_message_id: "wa-1" });
      await delay(60);
      assert.equal(sent.length, 1, "sent once");
    } finally {
      await bot.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
