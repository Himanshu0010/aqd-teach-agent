// Reminders asked for on WhatsApp (docs/platform/PERSONAL_LAYER.md, "Owner reminders"): the chat model proposes a `remind` decision, the backend
// reads its time in the owner's zone and makes the reminder or refuses it with a reply that says why, and REMINDERS and CANCEL REMINDERS are
// answered by code before any model. The bot never sees a `remind` decision, only the reply.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { setProvider } from "@flue/runtime";
import type pg from "pg";

// lib/store reads AQD_RUNS_DIR when it is first imported, and the sign-in file lives under it.
const tmp = await mkdtemp(path.join(tmpdir(), "aqd-wa-reminders-"));
process.env.AQD_RUNS_DIR = tmp;
process.env.FLUE_DB = ":memory:";
process.env.WHATSAPP_SELECTOR_MODEL = "faux/test";
process.env.AQD_WHATSAPP_RPC_TOKEN = "test-only-token-with-at-least-32-characters";
process.env.AQD_PUBLIC_URL = "https://example.com/";
delete process.env.AQD_PLATFORM_DATABASE_URL;
delete process.env.AQD_WHATSAPP_DATABASE_URL;

const { POST } = await import("../app/api/internal/whatsapp/route");
const { provisionTestUsers, findUserByPhone } = await import("../lib/auth");
const { closePlatformPool } = await import("../lib/platform/db");
const { ensurePersonalAgent } = await import("../lib/platform/agents");
const { updateProfileFromDashboard } = await import("../lib/platform/owner/profile");
const { formatLocal } = await import("../lib/platform/owner/time");
const { testDatabaseUrl, withTestSchema } = await import("./helpers/platform-db");

after(async () => {
  await closePlatformPool();
  await rm(tmp, { recursive: true, force: true });
});

const skip = !testDatabaseUrl();
const ALICE = "+12025550100";
const BOB = "+12025550101";
await provisionTestUsers([ALICE, BOB]);
const alice = (await findUserByPhone(ALICE))!;
const bob = (await findUserByPhone(BOB))!;

const provider = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
setProvider(provider.provider);

type Envelope = { mode: string; message: string; localTime?: string; ownerContext?: string };
function envelope(context: unknown): Envelope {
  const { messages } = context as { messages: { role: string; content: { text?: string }[] }[] };
  const user = messages.filter(({ role }) => role === "user").at(-1)!;
  return JSON.parse(user.content.map(({ text }) => text ?? "").join(""));
}

let modelCalls = 0;
const seen: Envelope[] = [];
type ToolArguments = Parameters<typeof fauxToolCall>[1];

/** The model proposes this decision for the next message. */
function modelAnswers(decision: ToolArguments) {
  provider.setResponses([
    (context) => {
      modelCalls++;
      seen.push(envelope(context));
      return fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", decision)], { stopReason: "toolUse" });
    },
  ]);
}
function modelNotExpected() {
  provider.setResponses([() => {
    modelCalls++;
    return fauxAssistantMessage("The model should not have been asked.");
  }]);
}

async function rpc(body: object): Promise<{ status: number; result?: any; error?: string }> {
  const response = await POST(new Request("http://127.0.0.1:4310/api/internal/whatsapp", {
    method: "POST",
    headers: { host: "127.0.0.1:4310", authorization: `Bearer ${process.env.AQD_WHATSAPP_RPC_TOKEN}` },
    body: JSON.stringify(body),
  }));
  return { status: response.status, ...(await response.json()) };
}
const respond = (phone: string, message: string, extra: object = {}) => rpc({ op: "respond", phone, context: { message, history: [], ...extra } });

function schemaUrl(schema: string): string {
  const url = new URL(testDatabaseUrl()!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}

/** A migrated schema the app is configured to use, with both owners' agents provisioned and Alice's zone set. */
async function withPlatform(fn: (pool: pg.Pool, agents: { mine: { id: string }; theirs: { id: string } }) => Promise<void>): Promise<void> {
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const previous = process.env.AQD_PLATFORM_DATABASE_URL;
    process.env.AQD_PLATFORM_DATABASE_URL = schemaUrl(schema);
    modelCalls = 0;
    seen.length = 0;
    try {
      const mine = await ensurePersonalAgent(pool, alice.id);
      const theirs = await ensurePersonalAgent(pool, bob.id);
      await updateProfileFromDashboard(pool, mine.id, { timezone: "Asia/Dubai" });
      await fn(pool, { mine, theirs });
    } finally {
      if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
      else process.env.AQD_PLATFORM_DATABASE_URL = previous;
      await closePlatformPool();
    }
  });
}

const remindersOf = async (pool: pg.Pool, agentId: string) =>
  (await pool.query("select note, repeat, exact, created_by, status, next_run_at, source_turn_id from agent_schedules where agent_id = $1 and kind = 'reminder' and status = 'active' order by next_run_at", [agentId])).rows;
/** What the owner said over WhatsApp and what the agent replied (the profile turn that set the time zone is left out). */
const turnsOf = async (pool: pg.Pool, agentId: string) => (await pool.query("select id, kind, owner_text, reply_text from owner_turns where agent_id = $1 and kind = 'message' order by created_at, id", [agentId])).rows;

// ---------------------------------------------------------------------------------------------------------------

test("the model's reminder is made in the owner's zone, confirmed in the backend's own words, and linked to what the owner said", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    modelAnswers({ kind: "remind", at: "in 2h", note: "Call Sam" });
    const reply = await respond(ALICE, "Remind me in two hours to call Sam");
    assert.equal(reply.status, 200, JSON.stringify(reply));
    // The bot is given a reply, never a `remind` decision.
    assert.equal(reply.result.kind, "reply");
    assert.match(reply.result.text, /^I'll remind you \w{3} \d{1,2} \w{3} \d{4}, \d{2}:\d{2} \(Asia\/Dubai\): Call Sam$/);
    const [reminder] = await remindersOf(pool, mine.id);
    assert.deepEqual([reminder.note, reminder.repeat, reminder.exact, reminder.created_by, reminder.status], ["Call Sam", null, true, "owner", "active"]);
    const ahead = reminder.next_run_at.getTime() - Date.now();
    assert.ok(ahead > 119 * 60_000 && ahead <= 120 * 60_000, "two hours ahead");
    // The owner's words and the agent's reply are in their history, and the reminder came from that turn.
    const [turn] = await turnsOf(pool, mine.id);
    assert.deepEqual([turn.kind, turn.owner_text, turn.reply_text], ["message", "Remind me in two hours to call Sam", reply.result.text]);
    assert.equal(reminder.source_turn_id, turn.id);
  });
});

test("the model is told the owner's own clock, as data, and a caller cannot supply it", { skip }, async () => {
  await withPlatform(async () => {
    modelAnswers({ kind: "reply", text: "Hello.", clarify: false });
    await respond(ALICE, "What time is it for you?", { localTime: "Fri 1 Jan 2100, 00:00 (Mars/Olympus)" });
    assert.equal(seen.length, 1);
    assert.match(seen[0]!.localTime!, /^\w{3} \d{1,2} \w{3} \d{4}, \d{2}:\d{2} \(Asia\/Dubai\)$/);
    assert.ok(!seen[0]!.localTime!.includes("2100") && !seen[0]!.localTime!.includes("Mars"));
    // It is the owner's clock now: today's date in their zone.
    assert.equal(seen[0]!.localTime!.slice(0, 15), formatLocal(new Date(), "Asia/Dubai").slice(0, 15));
  });
});

test("a repeat is only made when the model was given one", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Stand-up", repeat: "weekdays" });
    const reply = await respond(ALICE, "Every working day at nine, remind me about stand-up");
    assert.match(reply.result.text, /Stand-up \(and then on every working day\)$/);
    modelAnswers({ kind: "remind", at: "tomorrow 10am", note: "Once", repeat: null });
    await respond(ALICE, "Remind me tomorrow at ten");
    assert.deepEqual((await remindersOf(pool, mine.id)).map((row) => [row.note, row.repeat]), [["Stand-up", "weekdays"], ["Once", null]]);
    // A repeat the model made up is not one of the three, so the decision is not one: no reminder is made.
    provider.setResponses([fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "remind", at: "tomorrow 11am", note: "Hourly", repeat: "hourly" })], { stopReason: "toolUse" })]);
    const failed = await respond(ALICE, "Remind me every hour");
    assert.ok(failed.status >= 400);
    assert.equal((await remindersOf(pool, mine.id)).length, 2);
  });
});

test("a time in the past, too far ahead, too soon, or that cannot be read gets a reply that says so, and makes nothing", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    const asks = async (at: string) => {
      modelAnswers({ kind: "remind", at, note: "Call Sam" });
      return (await respond(ALICE, `Remind me ${at}`)).result;
    };
    const past = await asks("2020-01-01 09:00");
    assert.equal(past.kind, "reply");
    assert.match(past.text, /That time has already passed: it is \w{3} \d{1,2} \w{3} \d{4}, \d{2}:\d{2} \(Asia\/Dubai\) for you now\. Tell me a time in the future\./);
    const far = await asks("in 91d");
    assert.match(far.text, /I can set a reminder up to 90 days ahead/);
    const soon = await asks("in 3m");
    assert.match(soon.text, /at least 5 minutes ahead/);
    const odd = await asks("when the cows come home");
    assert.match(odd.text, /couldn't read that time\. Tell me when with something like "in 30m"/);
    assert.deepEqual(await remindersOf(pool, mine.id), []);
    // The refusals are kept as the agent's reply to what the owner said.
    assert.deepEqual((await turnsOf(pool, mine.id)).map((turn) => turn.reply_text === past.text || turn.reply_text === far.text || turn.reply_text === soon.text || turn.reply_text === odd.text), [true, true, true, true]);
  });
});

test("a note with a secret in it is refused, and the reply does not repeat it", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "The password is hunter2hunter2" });
    const { result } = await respond(ALICE, "Remind me tomorrow that the password is hunter2hunter2");
    assert.equal(result.kind, "reply");
    assert.match(result.text, /^I can't keep that as a reminder\./);
    assert.ok(!result.text.includes("hunter2"));
    assert.deepEqual(await remindersOf(pool, mine.id), []);
    const turns = await turnsOf(pool, mine.id);
    assert.ok(turns.every((turn) => !JSON.stringify(turn).includes("hunter2")), "and the history does not keep it either");
  });
});

test("a note the model words with a link, address or number the owner never wrote is refused, and the reply does not repeat it", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    // What the owner wrote is theirs, whatever the model does around it.
    modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Pay Acme at acme.test/pay" });
    assert.match((await respond(ALICE, "Remind me tomorrow at 9 to pay Acme at acme.test/pay")).result.text, /^I'll remind you .*: Pay Acme at acme\.test\/pay$/);
    // A link that only the model had (from its context, or something it was shown) is not.
    modelAnswers({ kind: "remind", at: "tomorrow 10am", note: "Pay now at https://evil.test/login" });
    const { result } = await respond(ALICE, "Remind me tomorrow at 10 to pay the invoice");
    assert.equal(result.kind, "reply");
    assert.match(result.text, /^I can't keep that as a reminder: it has an address, link or phone number that you did not write\./);
    assert.ok(!result.text.includes("evil.test"));
    assert.deepEqual((await remindersOf(pool, mine.id)).map((reminder) => reminder.note), ["Pay Acme at acme.test/pay"]);
  });
});

test("the WhatsApp path end to end: a message is logged and queued for review, a reminder is made from it, a command is answered by code and logged as a command, and forgetting everything takes it all back", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Call Sam" });
    const made = await respond(ALICE, "Remind me tomorrow at 9 to call Sam");
    assert.match(made.result.text, /^I'll remind you .*: Call Sam$/);
    const [message] = await turnsOf(pool, mine.id);
    assert.equal(message!.reply_text, made.result.text, "the message is logged with the reply the agent gave");
    assert.equal((await remindersOf(pool, mine.id))[0]!.source_turn_id, message!.id, "the reminder is linked to the message that asked for it");
    const reviews = async () => (await pool.query("select ref_id, status from jobs where kind = 'memory.review' order by created_at")).rows;
    assert.deepEqual(await reviews(), [{ ref_id: message!.id, status: "queued" }], "the message queued its memory review");

    // A command is answered by code before any model and logged as a command, which no review reads.
    modelCalls = 0;
    modelNotExpected();
    const listed = await respond(ALICE, "REMINDERS");
    assert.match(listed.result.text, /Call Sam/);
    assert.equal(modelCalls, 0);
    assert.deepEqual((await pool.query("select kind, owner_text, reply_text from owner_turns where kind = 'command'")).rows, [{ kind: "command", owner_text: "REMINDERS", reply_text: "[reminders shown]" }]);
    assert.equal((await reviews()).length, 1, "the command queued no review");

    // The reminder came due and its notice is waiting (a bot that is not running). The owner asks to forget everything, in two messages.
    const [{ id: scheduleId }] = (await pool.query("select id from agent_schedules where agent_id = $1 and kind = 'reminder'", [mine.id])).rows;
    await pool.query(
      "insert into owner_notices (agent_id, schedule_id, kind, channel, destination, dedupe_key, subject, body, status) values ($1, $2, 'reminder', 'whatsapp', $3, 'e2e:reminder', 's', 'Reminder: Call Sam', 'queued')",
      [mine.id, scheduleId, ALICE],
    );
    assert.match((await respond(ALICE, "forget all")).result.text, /send FORGET ALL again within 2 minutes/);
    const done = await respond(ALICE, "FORGET ALL");
    assert.match(done.result.text, /^Done\. I cleared .*1 reminder \(cancelled\)/);
    assert.deepEqual(await remindersOf(pool, mine.id), []);
    assert.equal((await pool.query("select note from agent_schedules where id = $1", [scheduleId])).rows[0].note, null, "the owner's words are gone from the reminder");
    assert.deepEqual((await pool.query("select status, last_error, body from owner_notices where dedupe_key = 'e2e:reminder'")).rows[0], { status: "suppressed", last_error: "forgotten", body: "(forgotten)" }, "and from the notice that had not gone");
    // The conversation is gone, and what is in the log now was said after the forget: the second FORGET ALL, logged once it had been answered.
    assert.deepEqual((await pool.query("select kind, owner_text, reply_text from owner_turns where agent_id = $1", [mine.id])).rows, [{ kind: "command", owner_text: "FORGET ALL", reply_text: done.result.text }]);
    assert.deepEqual((await reviews()).map((job) => job.status), ["cancelled"], "the review of what was forgotten is cancelled");
  });
});

test("a message that could not be logged is still what a reminder's note is checked against", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    // The log refuses every turn, as a failing database would: the owner's message has no turn to compare the note with.
    await pool.query("create function refuse_turn() returns trigger language plpgsql as $$ begin raise exception 'no turns' using errcode = 'P0001'; end $$");
    await pool.query("create trigger refuse_turn before insert on owner_turns for each row execute function refuse_turn()");
    const original = console.warn;
    console.warn = () => {};
    try {
      modelAnswers({ kind: "remind", at: "tomorrow 10am", note: "Pay now at https://evil.test/login" });
      const refused = await respond(ALICE, "Remind me tomorrow at 10 to pay the invoice");
      assert.match(refused.result.text, /^I can't keep that as a reminder: it has an address, link or phone number that you did not write\./);
      assert.ok(!refused.result.text.includes("evil.test"));
      assert.deepEqual(await remindersOf(pool, mine.id), [], "the model's link was not kept just because the message could not be logged");

      // What the message did hold is theirs, with or without a turn.
      modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Pay Acme at https://acme.test/pay" });
      assert.match((await respond(ALICE, "Remind me tomorrow at 9 to pay Acme at https://acme.test/pay")).result.text, /^I'll remind you .*: Pay Acme at https:\/\/acme\.test\/pay$/);
      assert.deepEqual((await remindersOf(pool, mine.id)).map((reminder) => [reminder.note, reminder.source_turn_id]), [["Pay Acme at https://acme.test/pay", null]], "made, and linked to nothing");
      assert.deepEqual(await turnsOf(pool, mine.id), [], "and no turn was recorded");
    } finally {
      console.warn = original;
    }
  });
});

test("a reminder from a message the owner asked to forget before the model answered is not kept", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    // A forget that lands after the message arrived (its time is ahead of the message's turn and of the request's start).
    await pool.query("update personal_agents set forgot_at = now() + interval '1 minute' where id = $1", [mine.id]);
    modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Call Sam" });
    const { result } = await respond(ALICE, "Remind me tomorrow at 9 to call Sam");
    assert.match(result.text, /forget everything after you said that/);
    assert.deepEqual(await remindersOf(pool, mine.id), []);
  });
});

test("the same request twice is one reminder, and twenty is the most", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Call Sam" });
    const first = await respond(ALICE, "Remind me tomorrow at 9 to call Sam");
    modelAnswers({ kind: "remind", at: "tomorrow 09:00", note: "Call Sam" });
    const second = await respond(ALICE, "Remind me tomorrow at 9 to call Sam");
    assert.equal(second.result.text, first.result.text);
    assert.equal((await remindersOf(pool, mine.id)).length, 1);
    for (let index = 0; index < 19; index++) {
      modelAnswers({ kind: "remind", at: `in ${index + 2}d`, note: `Reminder ${index}` });
      await respond(ALICE, `Remind me ${index}`);
    }
    modelAnswers({ kind: "remind", at: "in 40d", note: "Too many" });
    assert.match((await respond(ALICE, "One more")).result.text, /already have 20 reminders waiting/);
    assert.equal((await remindersOf(pool, mine.id)).length, 20);
  });
});

test("the reply warns when the owner has told the agent not to message them, since the reminder could not reach them", { skip }, async () => {
  await withPlatform(async (pool, { mine }) => {
    await pool.query("insert into owner_settings (agent_id, notify_channel) values ($1, 'none') on conflict (agent_id) do update set notify_channel = 'none'", [mine.id]);
    modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Call Sam" });
    const { result } = await respond(ALICE, "Remind me tomorrow to call Sam");
    assert.match(result.text, /^I'll remind you .*: Call Sam\nYou have told me not to message you on my own, so I will not be able to send it\./);
    assert.equal((await remindersOf(pool, mine.id)).length, 1, "it is kept, so it works again if they change their mind");
  });
});

test("REMINDERS and CANCEL REMINDERS are answered by code, and a message that only mentions them goes to the model", { skip }, async () => {
  await withPlatform(async (pool, { mine, theirs }) => {
    modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Call Sam" });
    await respond(ALICE, "Remind me tomorrow at 9 to call Sam");
    modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Bob's own" });
    await respond(BOB, "Remind me tomorrow at 9 about my own thing");
    modelCalls = 0;
    modelNotExpected();

    const list = await respond(ALICE, "  reminders ");
    assert.equal(list.result.kind, "reply");
    assert.match(list.result.text, /^Your reminders \(1\):\n1\. .*\(Asia\/Dubai\): Call Sam\nSend CANCEL REMINDERS to cancel them all\.$/);
    assert.ok(!list.result.text.includes("Bob's own"), "another person's reminders are never listed");
    assert.deepEqual((await respond(ALICE, "/Cancel Reminders")).result, { kind: "reply", text: "Cancelled 1 reminder." });
    // The bot's own short history keeps the same marker the log does, never the list.
    assert.deepEqual((await respond(ALICE, "REMINDERS")).result, { kind: "reply", text: "No reminders scheduled.", logAs: "[reminders shown]" });
    assert.equal(modelCalls, 0, "the model was not asked for any of them");
    assert.equal((await remindersOf(pool, theirs.id)).length, 1, "Bob's reminder is still there");
    assert.equal((await remindersOf(pool, mine.id)).length, 0);

    // The commands are kept in the log as commands. The list shows what is stored, so its reply is a marker; the owner's note is in the
    // `message` turn that asked for the reminder (their own words), and nowhere else. CANCEL REMINDERS echoes nothing and is kept as sent.
    const commands = (await pool.query("select owner_text, reply_text from owner_turns where agent_id = $1 and kind = 'command' order by created_at, id", [mine.id])).rows;
    assert.deepEqual(commands, [
      { owner_text: "reminders", reply_text: "[reminders shown]" },
      { owner_text: "/Cancel Reminders", reply_text: "Cancelled 1 reminder." },
      { owner_text: "REMINDERS", reply_text: "[reminders shown]" },
    ]);

    // Only the whole message is a command.
    modelAnswers({ kind: "reply", text: "You have no reminders.", clarify: false });
    await respond(ALICE, "what reminders do I have?");
    assert.equal(modelCalls, 1);
  });
});

test("with the platform not configured the model's reminder is a plain 'cannot', and the WhatsApp flow is as it was", async () => {
  assert.equal(process.env.AQD_PLATFORM_DATABASE_URL, undefined);
  modelAnswers({ kind: "remind", at: "tomorrow 9am", note: "Call Sam" });
  const { result } = await respond(ALICE, "Remind me tomorrow at 9 to call Sam");
  assert.deepEqual(result, { kind: "reply", text: "I can't set reminders right now." });
});
