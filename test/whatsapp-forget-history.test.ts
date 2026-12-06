// What the WhatsApp bot keeps of a conversation (its short history of each chat, and the turns it stores) is in another process and
// another database than the app's, so the owner's forget has to be told to it (docs/platform/PERSONAL_LAYER.md, "The bot's own copy").
// The first group wires the real bot to the app's own `respond` and checks what the chat model is shown after MEMORY, FORGET ALL and
// the dashboard's forget. The second group holds the bot's side against a fake backend: it erases what the app says is forgotten, keeps
// a marker where a reply or a reminder would otherwise be copied, and drops a history that has gone quiet.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { setProvider } from "@flue/runtime";
import type pg from "pg";
import type { PersonalAgent } from "../lib/platform/agents";
import type { ChatContext, ChatDecision, MessageTarget, WhatsAppBackend, WhatsAppMessenger, WhatsAppNotice } from "../lib/whatsapp/contracts";

// lib/store reads AQD_RUNS_DIR when it is first imported and the sign-in file lives under it, so the environment is set first.
const tmp = await mkdtemp(path.join(tmpdir(), "aqd-wa-forget-history-"));
process.env.AQD_RUNS_DIR = tmp;
process.env.FLUE_DB = ":memory:";
process.env.WHATSAPP_SELECTOR_MODEL = "faux/test";
process.env.AQD_WHATSAPP_RPC_TOKEN = "test-only-token-with-at-least-32-characters";
process.env.AQD_PUBLIC_URL = "https://example.com/";
delete process.env.AQD_PLATFORM_DATABASE_URL;
delete process.env.AQD_WHATSAPP_DATABASE_URL;
delete process.env.AQD_MEMORY_REVIEW;

const { provisionTestUsers } = await import("../lib/auth");
const { closePlatformPool } = await import("../lib/platform/db");
const { personalAgentForPhone } = await import("../lib/platform/whatsapp");
const { addMemoryFromDashboard } = await import("../lib/platform/owner/memory");
const { forgetEverything } = await import("../lib/platform/owner/forget");
const { createWhatsAppBot } = await import("../lib/whatsapp/bot");
const { whatsappServer } = await import("../lib/whatsapp/server");
const { testDatabaseUrl, withTestSchema } = await import("./helpers/platform-db");

after(async () => {
  await closePlatformPool();
  await rm(tmp, { recursive: true, force: true });
});

const skip = !testDatabaseUrl();
const ALICE = "+12025550100";
await provisionTestUsers([ALICE]);

const CANARY = "Zed Canary";
const ENTRY = "Finance is finance@acme.test.";

type Sent = { target: MessageTarget; text: string };

function messengerFor(sent: Sent[]): WhatsAppMessenger {
  return { react: async () => {}, reply: async (target, text) => (sent.push({ target, text }), `wa-${sent.length}`) };
}

let counter = 0;
const incoming = (text: string, phone = ALICE) => ({ text, phone, target: { id: `m${++counter}`, jid: `${phone.slice(1)}@s.whatsapp.net` } });

async function stateText(directory: string): Promise<string> {
  const files = (await readdir(directory)).filter((name) => name.endsWith(".json"));
  return (await Promise.all(files.map((name) => readFile(path.join(directory, name), "utf8")))).join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// The real bot against the app's own respond

const provider = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
setProvider(provider.provider);

const seen: { history: { role: string; text: string }[]; message: string }[] = [];
function modelReplies(count: number) {
  provider.setResponses(Array.from({ length: count }, () => (context: unknown) => {
    const { messages } = context as { messages: { role: string; content: { text?: string }[] }[] };
    seen.push(JSON.parse(messages.filter(({ role }) => role === "user").at(-1)!.content.map(({ text }) => text ?? "").join("")));
    return fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "reply", text: "Noted.", clarify: false })], { stopReason: "toolUse" });
  }));
}

async function withPlatform(fn: (pool: pg.Pool, agent: PersonalAgent) => Promise<void>): Promise<void> {
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const url = new URL(testDatabaseUrl()!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const previous = process.env.AQD_PLATFORM_DATABASE_URL;
    process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
    try {
      seen.length = 0;
      await fn(pool, (await personalAgentForPhone(ALICE, pool))!);
    } finally {
      await closePlatformPool();
      if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
      else process.env.AQD_PLATFORM_DATABASE_URL = previous;
    }
  });
}

async function realBot() {
  const directory = await mkdtemp(path.join(tmp, "chat-"));
  const sent: Sent[] = [];
  const bot = createWhatsAppBot(whatsappServer, { messenger: messengerFor(sent), stateDirectory: directory, pollIntervalMs: 60_000, workingDelayMs: 60_000 });
  return { bot, sent, directory, close: async () => { await bot.close(); await rm(directory, { recursive: true, force: true }); } };
}

const mentions = (history: { text: string }[], ...needles: string[]) => history.some(({ text }) => needles.some((needle) => text.includes(needle)));

test("MEMORY then FORGET ALL: nothing of the listing or of what the owner said before reaches the chat model, and nothing stays in the bot's saved state", { skip }, async () => {
  await withPlatform(async (pool, agent) => {
    await addMemoryFromDashboard(pool, agent.id, "notes", ENTRY);
    const { bot, sent, directory, close } = await realBot();
    try {
      modelReplies(3);
      await bot.handle(incoming(`My accountant is ${CANARY}`));
      await bot.handle(incoming("MEMORY"));
      assert.ok(sent.at(-1)!.text.includes("finance@acme.test"), "the owner reads the whole list");

      // The reply to MEMORY is a view of what the agent stored: the bot keeps the same marker the owner's log does, so a copy of the entry
      // is nowhere in its history to outlive the entry.
      await bot.handle(incoming("hello"));
      assert.ok(mentions(seen.at(-1)!.history, CANARY), "the owner's own earlier words are still context before a forget");
      assert.ok(mentions(seen.at(-1)!.history, "[memory list shown]"));
      assert.ok(!mentions(seen.at(-1)!.history, "finance@acme.test"), "the listing is not in the history");
      assert.ok(!(await stateText(directory)).includes("finance@acme.test"), "nor in the saved state");

      await bot.handle(incoming("FORGET ALL"));
      await bot.handle(incoming("forget all"));
      assert.match(sent.at(-1)!.text, /^Done\. I cleared/);

      await bot.handle(incoming("what do you know about me?"));
      const after = seen.at(-1)!;
      assert.equal(after.message, "what do you know about me?");
      assert.ok(!mentions(after.history, CANARY, "finance@acme.test", "memory list shown", "FORGET ALL"), "the model is shown nothing from before the forget");
      assert.ok(!(await stateText(directory)).includes(CANARY), "and the bot's saved state no longer holds the owner's words");
    } finally {
      await close();
    }
  });
});

test("the dashboard's forget reaches the bot's history the next time the owner writes", { skip }, async () => {
  await withPlatform(async (pool, agent) => {
    const { bot, directory, close } = await realBot();
    try {
      modelReplies(2);
      await bot.handle(incoming(`My accountant is ${CANARY}`));
      assert.ok((await stateText(directory)).includes(CANARY));
      // The bot is not told: it learns of the forget with the next decision.
      await forgetEverything(pool, agent.id, `owner:${agent.ownerId}`);
      await bot.handle(incoming("hello again"));
      assert.deepEqual(seen.at(-1)!.history, [], "the history the bot held is not shown to the model");
      assert.ok(!(await stateText(directory)).includes(CANARY), "and is erased from its saved state");
      // What the owner says after the forget is context again.
      modelReplies(1);
      await bot.handle(incoming("one more thing"));
      assert.ok(mentions(seen.at(-1)!.history, "hello again"));
    } finally {
      await close();
    }
  });
});

test("the app leaves the history out of the model's input once it holds a turn from before the forget", { skip }, async () => {
  await withPlatform(async (pool, agent) => {
    modelReplies(3);
    const history = [{ role: "user" as const, text: `Earlier: ${CANARY}` }];
    const beforeForget = Date.now() - 60_000;
    // Never forgotten: the history is context.
    await whatsappServer.respond(ALICE, { message: "hello", history, historySince: beforeForget });
    assert.deepEqual(seen.at(-1)!.history, history);
    assert.ok(!("historySince" in seen.at(-1)!), "what the model reads does not carry the bookkeeping field");

    const counts = await forgetEverything(pool, agent.id, `owner:${agent.ownerId}`);
    assert.ok(counts.turns >= 1);
    const forgotAt = (await pool.query<{ forgot_at: Date }>("select forgot_at from personal_agents where id = $1", [agent.id])).rows[0]!.forgot_at.getTime();

    const forgotten = await whatsappServer.respond(ALICE, { message: "hello", history, historySince: beforeForget });
    assert.deepEqual(seen.at(-1)!.history, [], "a turn written before the forget is not shown");
    assert.equal(forgotten.forgotAt, forgotAt, "and the bot is told when the owner forgot");

    // A history that began after the forget is still context, and an old bot that does not say when its history began is not trusted.
    await whatsappServer.respond(ALICE, { message: "hello", history, historySince: forgotAt + 1 });
    assert.deepEqual(seen.at(-1)!.history, history);
    modelReplies(1);
    await whatsappServer.respond(ALICE, { message: "hello", history });
    assert.deepEqual(seen.at(-1)!.history, []);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The bot's side, against a fake backend

async function fixture(decide: (context: ChatContext) => ChatDecision, notices: WhatsAppNotice[][] = []) {
  const directory = await mkdtemp(path.join(tmp, "fake-"));
  const sent: Sent[] = [];
  const contexts: ChatContext[] = [];
  const batches = [...notices];
  const backend: WhatsAppBackend = {
    authorize: async () => true,
    listSkills: async () => [],
    getSkill: async () => undefined,
    selectSkill: async () => ({ inputs: {} }),
    respond: async (_phone, context) => (contexts.push(context), decide(context)),
    startRun: async () => assert.fail("no run"),
    getRun: async () => undefined,
    controlRun: async () => false,
    claimNotices: async () => batches.shift() ?? [],
    ackNotice: async () => true,
  };
  const bot = createWhatsAppBot(backend, { messenger: messengerFor(sent), stateDirectory: directory, pollIntervalMs: 60_000, workingDelayMs: 60_000, noticePollMs: 60_000 });
  return { bot, sent, contexts, directory, close: async () => { await bot.close(); await rm(directory, { recursive: true, force: true }); } };
}

test("the bot erases what it wrote at or before the time the app says the owner forgot, and keeps what came after", async () => {
  let forgotAt: number | undefined;
  const f = await fixture(() => ({ kind: "reply", text: "Noted.", ...(forgotAt === undefined ? {} : { forgotAt }) }));
  try {
    await f.bot.handle(incoming(`I said ${CANARY}`));
    await new Promise((resolve) => setTimeout(resolve, 5));
    forgotAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.bot.handle(incoming("after the forget"));
    // The words are gone from the saved state at once, and what the owner says next carries nothing of them.
    assert.ok(!(await stateText(f.directory)).includes(CANARY));
    await f.bot.handle(incoming("and again"));
    const history = f.contexts.at(-1)!.history;
    assert.ok(!mentions(history, CANARY), "nothing from before the forget");
    assert.ok(mentions(history, "after the forget"), "what was said after it is context again");
    assert.ok(f.contexts.at(-1)!.historySince! > forgotAt, "and the bot says that its history began after the forget");
  } finally {
    await f.close();
  }
});

test("a notice delivered after the forget does not hide the turns from before it: the bot tells the app when its oldest turn was written", async () => {
  let forgotAt: number | undefined;
  const digest: WhatsAppNotice = { id: randomUUID(), phone: ALICE, text: "Your agent's update: nothing is waiting for you." };
  const f = await fixture(() => ({ kind: "reply", text: "Noted.", ...(forgotAt === undefined ? {} : { forgotAt }) }), [[digest]]);
  try {
    await f.bot.handle(incoming(`I said ${CANARY}`));
    const wroteAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    forgotAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The agent's own message is appended to the history after the forget, so the history was last written after it.
    f.bot.resume();
    for (let tries = 0; tries < 300 && f.sent.length < 1; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(f.sent.length, 1);
    await f.bot.handle(incoming("hello"));
    assert.ok(f.contexts.at(-1)!.historySince! <= wroteAt, "the oldest turn is the one from before the forget, whatever was appended after it");
    assert.ok(!(await stateText(f.directory)).includes(CANARY), "and the bot erased it when the app said the owner forgot");
    await f.bot.handle(incoming("again"));
    assert.ok(!mentions(f.contexts.at(-1)!.history, CANARY));
    assert.ok(mentions(f.contexts.at(-1)!.history, "nothing is waiting"), "the notice, which came after the forget, is context");
  } finally {
    await f.close();
  }
});

test("a command reply is kept in the bot's history as the marker the app gives, and the owner still reads the whole reply", async () => {
  const listing = `This is what I remember about you:\n\nNotes:\n1. ${ENTRY}`;
  const f = await fixture((context) => context.message === "MEMORY" ? { kind: "reply", text: listing, logAs: "[memory list shown]" } : { kind: "reply", text: "Noted." });
  try {
    await f.bot.handle(incoming("MEMORY"));
    assert.equal(f.sent.at(-1)!.text, listing);
    await f.bot.handle(incoming("hello"));
    assert.deepEqual(f.contexts.at(-1)!.history, [{ role: "user", text: "MEMORY" }, { role: "assistant", text: "[memory list shown]" }]);
    assert.ok(!(await stateText(f.directory)).includes("finance@acme.test"));
  } finally {
    await f.close();
  }
});

test("a reminder notice is kept in the bot's history as a marker, a digest as it was said", async () => {
  const reminder: WhatsAppNotice = { id: randomUUID(), phone: ALICE, text: `Reminder: call ${CANARY} about the loan`, logAs: "[reminder sent]" };
  const digest: WhatsAppNotice = { id: randomUUID(), phone: ALICE, text: "Your agent's update: nothing is waiting for you." };
  const f = await fixture(() => ({ kind: "reply", text: "Noted." }), [[reminder, digest]]);
  try {
    f.bot.resume();
    for (let tries = 0; tries < 300 && f.sent.length < 2; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(f.sent.map(({ text }) => text), [reminder.text, digest.text], "the owner is sent the reminder in full");
    await f.bot.handle(incoming("thanks"));
    assert.deepEqual(f.contexts.at(-1)!.history, [{ role: "assistant", text: "[reminder sent]" }, { role: "assistant", text: digest.text }]);
    assert.ok(!(await stateText(f.directory)).includes(CANARY));
  } finally {
    await f.close();
  }
});

test("the bot's sweep drops a short history that has gone quiet for a day and leaves the rest of the chat's state alone", async () => {
  const f = await fixture(() => ({ kind: "reply", text: "Noted." }));
  try {
    await f.bot.handle(incoming(`I said ${CANARY}`));
    assert.ok((await stateText(f.directory)).includes(CANARY));
    await f.bot.sweep(Date.now() + 60 * 60_000);
    assert.ok((await stateText(f.directory)).includes(CANARY), "within the day it is context");
    await f.bot.sweep(Date.now() + 25 * 60 * 60_000);
    const saved = await stateText(f.directory);
    assert.ok(!saved.includes(CANARY), "past it, nothing of what the owner said is kept");
    assert.ok(saved.includes('"seen"') && saved.includes("m"), "the message ids it has handled are kept");
  } finally {
    await f.close();
  }
});
