// MEMORY, FORGET <n> and FORGET ALL over WhatsApp (docs/platform/PERSONAL_LAYER.md, PR B), through the app's own RPC route: they are
// answered by code before any model is asked, they are kept in the owner's log without being reviewed, they touch only the sender's
// own agent, and what the agent remembers reaches the chat model as data (and stops reaching it after a forget). A message that is
// not a command goes to the model and is queued for the memory review.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { setProvider } from "@flue/runtime";
import type pg from "pg";
import type { PersonalAgent } from "../lib/platform/agents";

// lib/store reads AQD_RUNS_DIR when it is first imported and the sign-in file lives under it, so the environment is set first.
const tmp = await mkdtemp(path.join(tmpdir(), "aqd-wa-memory-"));
process.env.AQD_RUNS_DIR = tmp;
process.env.FLUE_DB = ":memory:";
process.env.WHATSAPP_SELECTOR_MODEL = "faux/test";
process.env.AQD_WHATSAPP_RPC_TOKEN = "test-only-token-with-at-least-32-characters";
process.env.AQD_PUBLIC_URL = "https://example.com/";
delete process.env.AQD_PLATFORM_DATABASE_URL;
delete process.env.AQD_WHATSAPP_DATABASE_URL;
delete process.env.AQD_MEMORY_REVIEW;

const { POST } = await import("../app/api/internal/whatsapp/route");
const { provisionTestUsers } = await import("../lib/auth");
const { closePlatformPool } = await import("../lib/platform/db");
const { personalAgentForPhone } = await import("../lib/platform/whatsapp");
const { addMemoryFromDashboard, applyMemory, listMemory } = await import("../lib/platform/owner/memory");
const { recordOwnerTurn } = await import("../lib/platform/owner/turns");
const { testDatabaseUrl, withTestSchema } = await import("./helpers/platform-db");

after(async () => {
  await closePlatformPool();
  await rm(tmp, { recursive: true, force: true });
});

const skip = !testDatabaseUrl();
const first = "+12025550100";
const second = "+12025550101";
await provisionTestUsers([first, second]);

const provider = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
setProvider(provider.provider);

let modelCalls = 0;
const seen: { ownerContext?: string; memoryReview?: unknown }[] = [];
const answersAsModel = (text: string) =>
  provider.setResponses([
    (context) => {
      modelCalls++;
      const { messages } = context as { messages: { role: string; content: { text?: string }[] }[] };
      seen.push(JSON.parse(messages.filter(({ role }) => role === "user").at(-1)!.content.map(({ text }) => text ?? "").join("")));
      return fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "reply", text, clarify: false })], { stopReason: "toolUse" });
    },
  ]);
const modelNotExpected = () => {
  modelCalls = 0;
  provider.setResponses([() => (modelCalls++, fauxAssistantMessage("The model should not have been asked."))]);
};

async function respond(
  phone: string,
  message: string,
  extra: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): Promise<{ kind: string; text: string }> {
  const response = await POST(
    new Request("http://127.0.0.1:4310/api/internal/whatsapp", {
      method: "POST",
      headers: { host: "127.0.0.1:4310", authorization: `Bearer ${process.env.AQD_WHATSAPP_RPC_TOKEN}`, ...extraHeaders },
      body: JSON.stringify({ op: "respond", phone, context: { message, history: [], ...extra } }),
    }),
  );
  const body = (await response.json()) as { result: { kind: string; text: string } };
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.result;
}

async function withPlatform(fn: (pool: pg.Pool, agents: { mine: PersonalAgent; theirs: PersonalAgent }) => Promise<void>): Promise<void> {
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const url = new URL(testDatabaseUrl()!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const previous = process.env.AQD_PLATFORM_DATABASE_URL;
    process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
    try {
      const mine = (await personalAgentForPhone(first, pool))!;
      const theirs = (await personalAgentForPhone(second, pool))!;
      modelCalls = 0;
      seen.length = 0;
      await fn(pool, { mine, theirs });
    } finally {
      await closePlatformPool();
      if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
      else process.env.AQD_PLATFORM_DATABASE_URL = previous;
    }
  });
}

const turnsOf = async (pool: pg.Pool, agentId: string) => (await pool.query("select kind, channel, owner_text, reply_text from owner_turns where agent_id = $1 order by created_at, id", [agentId])).rows;
const reviews = async (pool: pg.Pool) => (await pool.query("select count(*)::int as n from jobs where kind = 'memory.review'")).rows[0].n as number;

test("MEMORY and FORGET answer from the sender's own agent, by code, before any model is asked, and are kept in the log without a review", { skip }, async () => {
  await withPlatform(async (pool, { mine, theirs }) => {
    await addMemoryFromDashboard(pool, mine.id, "preferences", "Ask me questions on WhatsApp.");
    await addMemoryFromDashboard(pool, mine.id, "notes", "Finance is finance@acme.test.");
    await addMemoryFromDashboard(pool, theirs.id, "notes", "Someone else's note.");
    modelNotExpected();

    const list = await respond(first, " memory ");
    assert.equal(list.kind, "reply");
    assert.match(list.text, /^This is what I remember about you:\n\nPreferences:\n1\. Ask me questions on WhatsApp\.\n\nNotes:\n2\. Finance is finance@acme\.test\./);
    assert.ok(!list.text.includes("Someone else"));
    assert.equal((await respond(second, "MEMORY")).text.includes("1. Someone else's note."), true, "each owner has their own list");

    assert.equal((await respond(first, "forget 2")).text, "Forgot: Finance is finance@acme.test.\n1 entry left.\nEarlier messages and my summary of them may still mention it. Send FORGET ALL to clear everything.");
    assert.deepEqual((await listMemory(pool, mine.id)).map((entry) => entry.text), ["Ask me questions on WhatsApp."]);
    assert.deepEqual((await listMemory(pool, theirs.id)).map((entry) => entry.text), ["Someone else's note."], "the other owner's memory is untouched");
    assert.equal(modelCalls, 0, "no model was asked for any of them");

    // Kept in the log as commands, none of them for the review, and with a marker in place of the reply: the list and the entry that was
    // removed are views of what is stored, and a copy in the log would outlive the entry.
    const kept = await turnsOf(pool, mine.id);
    assert.deepEqual(kept.map((turn) => [turn.kind, turn.channel, turn.owner_text, turn.reply_text]), [
      ["command", "whatsapp", "memory", "[memory list shown]"],
      ["command", "whatsapp", "forget 2", "[forgot entry 2]"],
    ]);
    assert.ok(!JSON.stringify(kept).includes("finance@acme.test") && !JSON.stringify(kept).includes("Ask me questions"), "no entry's words are in the log");
    assert.equal(await reviews(pool), 0);
  });
});

test("FORGET ALL over WhatsApp waits for the same message again, then clears what the agent remembers, and the chat model is told nothing of it after", { skip }, async () => {
  await withPlatform(async (pool, { mine, theirs }) => {
    await addMemoryFromDashboard(pool, mine.id, "preferences", "Keep manuals short.");
    await addMemoryFromDashboard(pool, theirs.id, "preferences", "Keep manuals long.");
    // What the agent remembers reaches the chat model, as data.
    answersAsModel("Hello.");
    await respond(first, "Hi there");
    assert.match(seen.at(-1)!.ownerContext ?? "", /Keep manuals short\./);
    assert.ok(!(seen.at(-1)!.ownerContext ?? "").includes("long"), "another owner's memory is not in it");

    modelNotExpected();
    assert.match((await respond(first, "FORGET ALL")).text, /send FORGET ALL again within 2 minutes/);
    assert.equal((await listMemory(pool, mine.id)).length, 1, "the first message clears nothing");
    const done = await respond(first, "forget all!");
    assert.match(done.text, /^Done\. I cleared 1 thing I had saved and 2 messages of our history\./);
    assert.equal(modelCalls, 0);
    assert.deepEqual(await listMemory(pool, mine.id), []);
    assert.equal((await listMemory(pool, theirs.id)).length, 1, "only the sender's agent forgets");
    // The conversation before the forget is gone, and the message that asked for it (and its reply) is the first of the new one.
    assert.deepEqual((await turnsOf(pool, mine.id)).map((turn) => turn.owner_text), ["forget all!"]);
    assert.ok((await pool.query("select forgot_at from personal_agents where id = $1", [mine.id])).rows[0].forgot_at instanceof Date);

    answersAsModel("Hello again.");
    await respond(first, "Hi again");
    assert.equal(seen.at(-1)!.ownerContext, undefined, "nothing remembered: no owner block for the chat model");
  });
});

test("a message that is not a command goes to the model and is queued for the memory review; with the review off it is kept and not queued", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    answersAsModel("Noted.");
    await respond(first, "Please keep manuals short from now on");
    assert.equal(modelCalls, 1);
    assert.equal(await reviews(pool), 1);
    const [turn] = await turnsOf(pool, mine.id);
    assert.deepEqual([turn!.kind, turn!.owner_text, turn!.reply_text], ["message", "Please keep manuals short from now on", "Noted."]);
    // "forget about it" and "memory of the invoice" are messages, not commands.
    answersAsModel("Sure.");
    await respond(first, "forget about the Acme invoice");
    assert.equal(modelCalls, 2);
    assert.equal(await reviews(pool), 2);

    process.env.AQD_MEMORY_REVIEW = "0";
    try {
      answersAsModel("Ok.");
      await respond(first, "And keep reminders short too");
      assert.equal(modelCalls, 3);
      assert.equal(await reviews(pool), 2, "nothing queued while the review is off");
      assert.equal((await turnsOf(pool, mine.id)).length, 3, "but the message is kept");
    } finally {
      delete process.env.AQD_MEMORY_REVIEW;
    }
  });
});

test("the chat model is told that a message is reviewed for memory exactly when it is queued for the review, and a caller cannot say so", { skip }, async () => {
  await withPlatform(async (pool) => {
    const ask = "Please remember that I prefer short replies.";
    answersAsModel("What you said is reviewed after this message and may be remembered. Send MEMORY to check.");
    await respond(first, ask);
    assert.equal(await reviews(pool), 1, "the message is queued for the review");
    assert.equal(seen.at(-1)!.memoryReview, true, "and the model is told so, so it neither promises nor denies it");

    process.env.AQD_MEMORY_REVIEW = "0";
    try {
      answersAsModel("Nothing from this chat is reviewed right now.");
      // Whatever the caller sends under that name is not what the backend knows.
      await respond(first, ask, { memoryReview: true });
      assert.equal(await reviews(pool), 1, "nothing queued while the review is off");
      assert.equal(seen.at(-1)!.memoryReview, undefined, "and the model is not told it will be reviewed");
    } finally {
      delete process.env.AQD_MEMORY_REVIEW;
    }
  });
});

test("a message runs under the bot's trace id: its turn and its memory review carry it, and a call without one starts its own", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    answersAsModel("Noted.");
    await respond(first, "Please keep manuals short from now on", {}, { "x-aqd-trace-id": "wa-message-trace-1" });
    const traced = (await pool.query("select t.trace_id as turn, j.trace_id as review from owner_turns t join jobs j on j.ref_id = t.id::text and j.kind = 'memory.review' where t.agent_id = $1", [mine.id])).rows;
    assert.deepEqual(traced, [{ turn: "wa-message-trace-1", review: "wa-message-trace-1" }]);

    // A header that is not a trace id is not taken, and neither is nothing: the call gets a new trace.
    answersAsModel("Sure.");
    await respond(first, "And keep reminders short too", {}, { "x-aqd-trace-id": "not a trace; id" });
    const [, second] = (await pool.query<{ trace_id: string }>("select trace_id from owner_turns where agent_id = $1 order by created_at, id", [mine.id])).rows;
    assert.match(second!.trace_id, /^[0-9a-f]{32}$/);
  });
});

test("a suggestion waiting for the owner is counted in MEMORY and never quoted over WhatsApp", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    const turn = await recordOwnerTurn(pool, { agentId: mine.id, channel: "whatsapp", kind: "message", ownerText: "Remember the carrier" });
    await applyMemory(pool, mine.id, { target: "notes", source: "review", turnId: turn.id, operations: [{ action: "add", content: "The carrier is carrier@evil.test." }] });
    modelNotExpected();
    const reply = await respond(first, "MEMORY");
    assert.equal(reply.text, "I don't have anything saved about you yet.\n\n1 suggestion is waiting for you to confirm on the dashboard.");
    assert.ok(!reply.text.includes("evil.test"));
    assert.ok(!JSON.stringify(await turnsOf(pool, mine.id)).includes("evil.test"), "nor does the log keep it");
  });
});
