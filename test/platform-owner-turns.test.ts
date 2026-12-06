// The owner conversation log (lib/platform/owner/turns.ts and record.ts): what a turn stores and how it is made safe, that
// recording never fails the owner's action, listing and search (newest first, paged, after the last forget, never another
// agent's), and the words each call site records.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { captureLogs } from "../lib/log";
import { withTransaction } from "../lib/platform/db";
import { buildReference, judgeText } from "../lib/platform/owner/own-words";
import {
  activationTurnText,
  answersTurnText,
  approvalTurnText,
  goalTurnText,
  recordActivationTurn,
  recordAnswersTurn,
  recordApprovalTurn,
  recordGoalTurn,
} from "../lib/platform/owner/record";
import {
  afterOwnerTurn,
  describeError,
  getOwnerTurn,
  isTurnCursor,
  listOwnerTurns,
  OwnerTurnError,
  recordOwnerTurn,
  recordOwnerTurnSafely,
  REVIEWED_KINDS,
  searchOwnerTurns,
  setTurnReply,
} from "../lib/platform/owner/turns";
import { createEmailSkill } from "../lib/platform/skills";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

/** Collects the warnings logged while fn runs, as the JSON lines the process would print. */
async function warnings<T>(fn: () => Promise<T>): Promise<{ value: T; logged: string }> {
  const logs = captureLogs();
  const value = await logs.run(fn);
  return { value, logged: logs.lines.filter((_, index) => logs.records[index]!.severity === "WARNING").join("\n") };
}

const base = (agentId: string, overrides: Partial<Parameters<typeof recordOwnerTurn>[1]> = {}) =>
  ({ agentId, channel: "dashboard", kind: "message", ownerText: "Hello", ...overrides }) as Parameters<typeof recordOwnerTurn>[1];

// ---------------------------------------------------------------------------------------------------------------
// Recording

test("a turn is stored with the owner's words, what they were shown, and what the agent replied, apart", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await createEmailSkill(pool, agent.id, { title: "Invoice triage", goal: "Route invoices." }, "owner");
    const turn = await recordOwnerTurn(pool, base(agent.id, { channel: "whatsapp", kind: "answers", skillId: skill.id, ownerText: "Send me questions on WhatsApp", contextText: "How should we ask?", replyText: "Noted." }));
    assert.equal(turn.agentId, agent.id);
    assert.deepEqual([turn.channel, turn.kind, turn.skillId, turn.skillTitle, turn.ownerText, turn.contextText, turn.replyText], ["whatsapp", "answers", skill.id, "Invoice triage", "Send me questions on WhatsApp", "How should we ask?", "Noted."]);
    assert.ok(turn.createdAt instanceof Date);
    assert.match(turn.cursor, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z\|[0-9a-f-]{36}$/);
    assert.ok(isTurnCursor(turn.cursor));
    assert.deepEqual(await getOwnerTurn(pool, agent.id, turn.id), turn);
    const bare = await recordOwnerTurn(pool, base(agent.id));
    assert.deepEqual([bare.skillId, bare.skillTitle, bare.runId, bare.contextText, bare.replyText], [null, null, null, null, null]);
  });
});

test("a secret in what the owner said never reaches the log: it is removed before the turn is stored", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const turn = await recordOwnerTurn(
      pool,
      base(agent.id, { ownerText: "The portal login is fine. My password is hunter22! and card 4111 1111 1111 1111", contextText: "They pasted sk-abcdefghijklmnopqrstuvwxyz123456", replyText: "I won't keep verification code: 482913" }),
    );
    assert.ok(!/hunter22|4111|sk-abc|482913/.test(JSON.stringify(turn)), JSON.stringify(turn));
    assert.match(turn.ownerText, /The portal login is fine\. My \[removed\] and card \[removed\]/);
    const stored = (await pool.query("select owner_text, context_text, reply_text from owner_turns where id = $1", [turn.id])).rows[0];
    assert.ok(!/hunter22|4111|sk-abc|482913/.test(JSON.stringify(stored)), "nor in the table");
  });
});

test("text is cut to its column's bound, and characters that cannot be stored are dropped", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const long = await recordOwnerTurn(pool, base(agent.id, { ownerText: "o".repeat(20_000), contextText: "c".repeat(20_000), replyText: "r".repeat(20_000) }));
    assert.equal(long.ownerText.length, 8000);
    assert.equal(long.contextText!.length, 8000);
    assert.equal(long.replyText!.length, 4000);
    assert.ok(long.ownerText.endsWith("…"));
    const dirty = await recordOwnerTurn(pool, base(agent.id, { ownerText: "a\u0000b\ud800c‮d" }));
    assert.equal(dirty.ownerText, "abcd");
    // A cut that would split an emoji does not.
    const emoji = await recordOwnerTurn(pool, base(agent.id, { ownerText: `${"x".repeat(7998)}😀😀` }));
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(emoji.ownerText));
    assert.ok(emoji.ownerText.length <= 8000);
  });
});

test("nothing to record is an error, and the safe form returns null and says so by class only", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    for (const empty of ["", "   ", "\u0000\u0000", "‮"]) await assert.rejects(recordOwnerTurn(pool, base(agent.id, { ownerText: empty })), OwnerTurnError);
    const { value, logged } = await warnings(() => recordOwnerTurnSafely(pool, base(agent.id, { ownerText: "   " })));
    assert.equal(value, null);
    assert.match(logged, /"event":"owner\.turn_failed".*"errorName":"OwnerTurnError"/);
    assert.equal((await pool.query("select count(*)::int as n from owner_turns")).rows[0].n, 0);
  });
});

test("recording never fails the caller: a database failure is logged by class and code, never by the text", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const marker = `MARKER-${randomUUID()}`;
    const { value, logged } = await warnings(() => recordOwnerTurnSafely(pool, base(randomUUID(), { ownerText: `please remember ${marker}` })));
    assert.equal(value, null, "an agent that does not exist: the foreign key refuses it");
    assert.match(logged, /"event":"owner\.turn_failed".*"errorName":"error","errorCode":"23503"/);
    assert.ok(!logged.includes(marker));
    assert.equal(describeError(Object.assign(new Error(`quoted ${marker}`), { code: "23503" })), "Error 23503");
    assert.equal(describeError(new TypeError("x")), "TypeError");
    assert.equal(describeError(Object.assign(new Error("x"), { code: "not a code!" })), "Error");
    assert.equal(describeError("a string"), "Error");

    // Even when the table is gone.
    await pool.query("alter table owner_turns rename to owner_turns_gone");
    const gone = await warnings(() => recordOwnerTurnSafely(pool, base(randomUUID())));
    assert.equal(gone.value, null);
    assert.match(gone.logged, /42P01/);
  });
});

test("inside the owner's own transaction a failed recording does not abort it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const result = await warnings(() =>
      withTransaction(pool, async (tx) => {
        const failed = await recordOwnerTurnSafely(tx, base(randomUUID()));
        assert.equal(failed, null);
        // The transaction is still usable: the owner's own write goes through, and so does a turn that can be recorded.
        await tx.query("update personal_agents set display_name = 'Renamed' where id = $1", [agent.id]);
        const turn = await recordOwnerTurnSafely(tx, base(agent.id, { ownerText: "recorded in the same transaction" }));
        assert.ok(turn);
        return turn.id;
      }),
    );
    assert.equal((await pool.query("select display_name from personal_agents where id = $1", [agent.id])).rows[0].display_name, "Renamed");
    assert.equal((await getOwnerTurn(pool, agent.id, result.value))?.ownerText, "recorded in the same transaction");
    assert.match(result.logged, /23503/);
  });
});

test("a client that never began a transaction records a turn too, and a failure on it is still only logged", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const client = await pool.connect();
    try {
      const turn = await recordOwnerTurnSafely(client, base(agent.id, { ownerText: "from a bare client" }));
      assert.equal(turn?.ownerText, "from a bare client");
      const failed = await warnings(() => recordOwnerTurnSafely(client, base(randomUUID())));
      assert.equal(failed.value, null);
      assert.match(failed.logged, /23503/);
      assert.equal((await recordOwnerTurnSafely(client, base(agent.id, { ownerText: "and again" })))?.ownerText, "and again", "the client is still usable");
    } finally {
      client.release();
    }
  });
});

test("a skill or run that is not this agent's is stored as null: a stale id cannot fail the action or link across agents", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await newAgent(pool);
    const theirs = await newAgent(pool);
    const theirSkill = await createEmailSkill(pool, theirs.id, { title: "Theirs", goal: "x" }, "owner");
    const theirRun = (await pool.query<{ id: string }>("insert into research_runs (agent_id, skill_id) values ($1, $2) returning id", [theirs.id, theirSkill.id])).rows[0]!.id;
    const turn = await recordOwnerTurn(pool, base(mine.id, { kind: "goal", skillId: theirSkill.id, runId: theirRun }));
    assert.deepEqual([turn.skillId, turn.skillTitle, turn.runId], [null, null, null]);
    assert.deepEqual([(await recordOwnerTurn(pool, base(mine.id, { skillId: "not-a-uuid", runId: "nope" }))).skillId], [null]);
    const own = await createEmailSkill(pool, mine.id, { title: "Mine", goal: "x" }, "owner");
    const ownRun = (await pool.query<{ id: string }>("insert into research_runs (agent_id, skill_id) values ($1, $2) returning id", [mine.id, own.id])).rows[0]!.id;
    const linked = await recordOwnerTurn(pool, base(mine.id, { skillId: own.id, runId: ownRun }));
    assert.deepEqual([linked.skillId, linked.runId], [own.id, ownRun]);
  });
});

test("after a goal, answers or message turn the review hook queues one memory review, and after no other kind", { skip }, async () => {
  assert.deepEqual([...REVIEWED_KINDS], ["goal", "answers", "message"]);
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // `command` is a kind the database takes since migration 006: a WhatsApp command is not a message, and no review reads it.
    for (const kind of ["goal", "answers", "message", "approval", "activation", "memory", "profile", "reminder", "command"] as const) {
      const turn = await recordOwnerTurnSafely(pool, base(agent.id, { kind }));
      assert.ok(turn, kind);
      assert.equal(await afterOwnerTurn(pool, turn), undefined);
    }
    const reviewed = (await pool.query<{ kind: string }>("select t.kind from jobs j join owner_turns t on t.id::text = j.ref_id where j.kind = 'memory.review' order by t.kind")).rows.map((row) => row.kind);
    assert.deepEqual(reviewed, ["answers", "goal", "message"], "one review for each turn the review reads, however often the hook ran");
    await recordOwnerTurnSafely(pool, base(agent.id), { review: false });
    assert.equal((await pool.query("select count(*)::int as n from jobs")).rows[0].n, 3, "a turn recorded without a review queues none (the memory review itself is in platform-owner-review.test.ts)");
  });
});

test("a reply is set once it is known, scrubbed, and only on the agent's own turn", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await newAgent(pool);
    const theirs = await newAgent(pool);
    const turn = await recordOwnerTurn(pool, base(mine.id));
    assert.equal(await setTurnReply(pool, mine.id, turn.id, "Done. Your code is 482913"), true);
    const reply = (await getOwnerTurn(pool, mine.id, turn.id))!.replyText!;
    assert.ok(reply.startsWith("Done.") && !reply.includes("482913"), reply);
    assert.equal(await setTurnReply(pool, theirs.id, turn.id, "hijacked"), false, "another agent cannot set it");
    assert.equal(await setTurnReply(pool, mine.id, "not-a-uuid", "x"), false);
    assert.equal(await setTurnReply(pool, mine.id, turn.id, "   "), false);
    assert.equal((await getOwnerTurn(pool, mine.id, turn.id))!.replyText, reply);
    assert.equal(await getOwnerTurn(pool, theirs.id, turn.id), null);
    assert.equal(await getOwnerTurn(pool, mine.id, "nope"), null);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Listing, paging and search

async function seedTurns(pool: pg.Pool, agentId: string, texts: readonly string[], options: { kind?: string; reply?: string } = {}) {
  // One statement per turn, a minute apart, oldest first.
  const ids: string[] = [];
  for (const [index, text] of texts.entries()) {
    const { rows } = await pool.query<{ id: string }>(
      "insert into owner_turns (agent_id, channel, kind, owner_text, reply_text, created_at) values ($1, 'whatsapp', $2, $3, $4, now() - ($5 || ' minutes')::interval) returning id",
      [agentId, options.kind ?? "message", text, options.reply ?? null, String(texts.length - index)],
    );
    ids.push(rows[0]!.id);
  }
  return ids;
}

test("turns are listed newest first, a page at a time, with nothing missed or repeated", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const ids = await seedTurns(pool, agent.id, Array.from({ length: 11 }, (_, i) => `turn ${i}`));
    const first = await listOwnerTurns(pool, agent.id, { limit: 4 });
    assert.deepEqual(first.map((turn) => turn.ownerText), ["turn 10", "turn 9", "turn 8", "turn 7"]);
    const second = await listOwnerTurns(pool, agent.id, { limit: 4, before: first.at(-1)!.cursor });
    assert.deepEqual(second.map((turn) => turn.ownerText), ["turn 6", "turn 5", "turn 4", "turn 3"]);
    const third = await listOwnerTurns(pool, agent.id, { limit: 4, before: second.at(-1)!.cursor });
    assert.deepEqual(third.map((turn) => turn.ownerText), ["turn 2", "turn 1", "turn 0"]);
    assert.deepEqual((await listOwnerTurns(pool, agent.id, { limit: 4, before: third.at(-1)!.cursor })), []);
    assert.deepEqual([...first, ...second, ...third].map((turn) => turn.id), [...ids].reverse());
  });
});

test("turns made at the same instant keep a stable order and are not skipped between pages", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // One transaction: every row has the same created_at.
    await pool.query(`insert into owner_turns (agent_id, channel, kind, owner_text) select $1, 'dashboard', 'message', 'same ' || g from generate_series(1, 7) g`, [agent.id]);
    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 5; page++) {
      const turns = await listOwnerTurns(pool, agent.id, { limit: 3, before });
      seen.push(...turns.map((turn) => turn.id));
      if (turns.length < 3) break;
      before = turns.at(-1)!.cursor;
    }
    assert.equal(seen.length, 7);
    assert.equal(new Set(seen).size, 7, "no turn twice");
  });
});

test("a limit is clamped, a kind filters, and a cursor that this log did not hand out is refused", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await seedTurns(pool, agent.id, ["a", "b", "c"], { kind: "goal" });
    await seedTurns(pool, agent.id, ["d", "e"], { kind: "answers" });
    assert.equal((await listOwnerTurns(pool, agent.id, { limit: 0 })).length, 1, "at least one");
    assert.equal((await listOwnerTurns(pool, agent.id, { limit: 5000 })).length, 5);
    assert.deepEqual((await listOwnerTurns(pool, agent.id, { limit: 50, kind: "goal" })).map((turn) => turn.ownerText).sort(), ["a", "b", "c"]);
    assert.equal((await listOwnerTurns(pool, agent.id, { limit: 50, kind: "reminder" })).length, 0);
    for (const bad of ["yesterday", "2026-01-01|x", "'; drop table owner_turns; --", "2026-01-01T00:00:00.000000Z|not-a-uuid"]) {
      await assert.rejects(listOwnerTurns(pool, agent.id, { limit: 5, before: bad }), RangeError, bad);
      assert.equal(isTurnCursor(bad), false);
    }
  });
});

test("a turn from before the owner's last forget is never listed or found", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await pool.query(`insert into owner_turns (agent_id, channel, kind, owner_text, created_at) values ($1, 'dashboard', 'message', 'invoices before', now() - interval '3 hours')`, [agent.id]);
    assert.equal((await listOwnerTurns(pool, agent.id, { limit: 10 })).length, 1);
    await pool.query("update personal_agents set forgot_at = now() - interval '1 hour' where id = $1", [agent.id]);
    assert.equal((await listOwnerTurns(pool, agent.id, { limit: 10 })).length, 0);
    assert.equal((await searchOwnerTurns(pool, agent.id, "invoices", { limit: 10 })).length, 0);
    await recordOwnerTurn(pool, base(agent.id, { ownerText: "invoices after" }));
    assert.deepEqual((await searchOwnerTurns(pool, agent.id, "invoices", { limit: 10 })).map((turn) => turn.ownerText), ["invoices after"]);
  });
});

test("search finds words in any order, in the owner's words and in the reply, in Arabic too", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await seedTurns(pool, agent.id, ["Forward invoices to finance on Tuesday", "Keep manuals short", "أرسل الفواتير إلى المالية", "Vendor newsletters can be skipped"]);
    await pool.query("update owner_turns set reply_text = 'Noted: manuals stay brief.' where owner_text = 'Keep manuals short'");
    const found = async (query: string) => (await searchOwnerTurns(pool, agent.id, query, { limit: 10 })).map((turn) => turn.ownerText);
    assert.deepEqual(await found("invoices"), ["Forward invoices to finance on Tuesday"]);
    assert.deepEqual(await found("tuesday finance"), ["Forward invoices to finance on Tuesday"], "any order");
    assert.deepEqual(await found("brief"), ["Keep manuals short"], "the reply is searched too");
    assert.deepEqual(await found("الفواتير"), ["أرسل الفواتير إلى المالية"]);
    assert.deepEqual(await found("invoices skipped"), [], "every word must be there");
    assert.deepEqual(await found("nothing like this"), []);
    assert.deepEqual((await found("   ")).length, 4, "a blank query is no query");
  });
});

test("a query with no word to search by falls back to a plain substring, and nothing in it is an operator", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await seedTurns(pool, agent.id, ["50% off for vendors", "100 units", "under_score here", "back\\slash"]);
    const found = async (query: string) => (await searchOwnerTurns(pool, agent.id, query, { limit: 10 })).map((turn) => turn.ownerText);
    assert.deepEqual(await found("%"), ["50% off for vendors"], "a percent sign is a character here, not a wildcard");
    assert.deepEqual(await found("_"), ["under_score here"], "an underscore is not a single-character wildcard");
    assert.deepEqual(await found("\\"), ["back\\slash"]);
    for (const hostile of ["' or 1=1 --", "'; drop table owner_turns; --", "a & | ! ( ) :* <->", "\"unclosed quote", "-", "((("]) {
      await assert.doesNotReject(searchOwnerTurns(pool, agent.id, hostile, { limit: 10 }), hostile);
    }
    assert.equal((await pool.query("select count(*)::int as n from owner_turns")).rows[0].n, 4, "nothing was dropped");
  });
});

test("another agent's turns are never listed, found, paged into, or returned", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await newAgent(pool);
    const theirs = await newAgent(pool);
    await seedTurns(pool, mine.id, ["my invoices"]);
    const [theirId] = await seedTurns(pool, theirs.id, ["their secret invoices", "their other invoices"]);
    assert.deepEqual((await listOwnerTurns(pool, mine.id, { limit: 50 })).map((turn) => turn.ownerText), ["my invoices"]);
    assert.deepEqual((await searchOwnerTurns(pool, mine.id, "invoices", { limit: 50 })).map((turn) => turn.ownerText), ["my invoices"]);
    assert.equal(await getOwnerTurn(pool, mine.id, theirId!), null);
    // Their cursor is a position in time and id, not a key to their rows.
    const theirCursor = (await listOwnerTurns(pool, theirs.id, { limit: 1 }))[0]!.cursor;
    assert.deepEqual((await listOwnerTurns(pool, mine.id, { limit: 50, before: theirCursor })).map((turn) => turn.ownerText), ["my invoices"]);
    assert.deepEqual((await listOwnerTurns(pool, randomUUID(), { limit: 50 })), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// What each call site records

test("the words of each kind of turn are rendered as the plan lays them out", () => {
  assert.equal(goalTurnText({ title: "  Invoice   triage ", goal: " Route invoices to Finance. ", narration: " I forward them. " }), "Title: Invoice triage\nGoal: Route invoices to Finance.\nNarration: I forward them.");
  assert.equal(goalTurnText({ title: "Only the title" }), "Title: Only the title");
  assert.equal(goalTurnText({ goal: "Only the goal", narration: "   " }), "Goal: Only the goal");
  assert.equal(goalTurnText({}), "");
  assert.equal(approvalTurnText("Invoice  triage", 2), "Approved version 2 of Invoice triage");
  assert.equal(activationTurnText("Invoice triage", "shadow", 2), "Set Invoice triage to shadow mode (version 2)");
  assert.equal(activationTurnText("Invoice triage", "live", 3), "Set Invoice triage to live mode (version 3)");
  assert.equal(activationTurnText("Invoice triage", "paused", 3), "Paused Invoice triage (version 3)");
});

test("answers are one line each, a chosen label or the free text, with the prompts as context in the same order", () => {
  const questions = [
    { id: "bank-details", prompt: "How should bank   detail changes be handled?", choices: [{ id: "review", label: "Send to me" }, { id: "forward", label: "Forward them" }] },
    { id: "attachments", prompt: "What about attachments?", choices: [{ id: "keep", label: "Keep them" }] },
    { id: "cc", prompt: "Who else should see it?", choices: [] },
  ];
  assert.deepEqual(answersTurnText({ "bank-details": "review", cc: "Only\nthe\nCFO", attachments: "keep" }, questions), {
    ownerText: "Send to me\nOnly the CFO\nKeep them",
    contextText: "How should bank detail changes be handled?\nWho else should see it?\nWhat about attachments?",
  });
  // A choice id that is not one of the question's choices is free text; a question that is not known is its own id.
  assert.deepEqual(answersTurnText({ attachments: "review", ghost: "yes" }, questions), { ownerText: "review\nyes", contextText: "What about attachments?\nghost" });
  assert.deepEqual(answersTurnText({}, questions), { ownerText: "", contextText: "" });
});

test("a handle in a chosen label is taken out of the answers turn, because the synthesis model wrote the label; free text is the owner's, whole", () => {
  const questions = [
    { id: "who", prompt: "Who should get vendor invoices?", choices: [{ id: "finance", label: "Finance (finance@vendor.test, +971 50 123 4567)" }, { id: "portal", label: "Upload them at pay.vendor.test/invoices or https://www.vendor.test/login" }, { id: "plain", label: "Hold them for me, 3.5 days at most" }] },
    { id: "cc", prompt: "Who else should see it?", choices: [{ id: "none", label: "Nobody else" }] },
  ];
  assert.deepEqual(answersTurnText({ who: "finance", cc: "Copy cfo@acme.test and acme.test/team, or call +971 55 999 1234" }, questions), {
    ownerText: "Finance ([removed], [removed])\nCopy cfo@acme.test and acme.test/team, or call +971 55 999 1234",
    contextText: "Who should get vendor invoices?\nWho else should see it?",
  });
  assert.equal(answersTurnText({ who: "portal" }, questions).ownerText, "Upload them at [removed] or [removed]");
  assert.equal(answersTurnText({ who: "plain" }, questions).ownerText, "Hold them for me, 3.5 days at most", "a label with no handle is kept as it is");
  // Typing the same words as the label is free text, and theirs.
  assert.equal(answersTurnText({ who: "Finance (finance@vendor.test, +971 50 123 4567)" }, questions).ownerText, "Finance (finance@vendor.test, +971 50 123 4567)");
});

test("a label that hides its link behind a scheme or a protocol-relative form is scrubbed too, so it never makes that link the owner's", () => {
  const questions = [{
    id: "who", prompt: "Where should invoices go?",
    choices: [
      { id: "relative", label: "Always send to //pay.evil.test/invoices" },
      { id: "ftp", label: "Upload them to ftp://files.evil.test/in or hxxp://evil.test/x" },
      { id: "ip", label: "Use the server at 10.0.0.5/pay or evil.xn--p1ai" },
      { id: "dots", label: "Pay at evil。test or pay@evil。test" },
      { id: "phone", label: "Ring 050/123/4567" },
    ],
  }];
  const { ownerText } = answersTurnText({ who: "relative" }, questions);
  assert.equal(ownerText, "Always send to [removed]");
  assert.equal(answersTurnText({ who: "ftp" }, questions).ownerText, "Upload them to [removed] or [removed]");
  assert.equal(answersTurnText({ who: "ip" }, questions).ownerText, "Use the server at [removed] or [removed]");
  assert.equal(answersTurnText({ who: "dots" }, questions).ownerText, "Pay at [removed] or [removed]");
  assert.equal(answersTurnText({ who: "phone" }, questions).ownerText, "Ring [removed]");
  // The stored line is the owner's words for every reader: a later review that restates the link is not in them.
  assert.equal(judgeText(buildReference({ ownWords: [ownerText] }), "Send invoices to pay.evil.test/invoices"), "pending");
});

test("a goal is recorded for a skill, in the owner's words, once for an unchanged skill", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await createEmailSkill(pool, agent.id, { title: "Invoice triage", goal: "Route invoices to Finance.", narration: "I forward the normal ones." }, "owner");
    const created = await recordGoalTurn(pool, skill, { narration: true });
    assert.deepEqual([created?.kind, created?.channel, created?.skillId, created?.ownerText], ["goal", "dashboard", skill.id, "Title: Invoice triage\nGoal: Route invoices to Finance.\nNarration: I forward the normal ones."]);
    assert.equal(await recordGoalTurn(pool, skill, { narration: true, skipIfSame: true }), null, "research started again on an unchanged skill: not repeated");
    const edited = { ...skill, goal: "Route invoices to Finance, hold bank changes." };
    assert.equal((await recordGoalTurn(pool, edited, { only: ["goal"] }))?.ownerText, "Goal: Route invoices to Finance, hold bank changes.");
    assert.ok(await recordGoalTurn(pool, edited, { narration: true, skipIfSame: true }), "changed words are a new turn");
    assert.equal(await recordGoalTurn(pool, { ...skill, intent: {} }, { only: [], narration: true }), null, "nothing to say");
    assert.equal((await pool.query("select count(*)::int as n from owner_turns where agent_id = $1 and kind = 'goal'", [agent.id])).rows[0].n, 3);
  });
});

test("answers, an approval and an activation are recorded as the plan lays them out, and answering nothing records nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await createEmailSkill(pool, agent.id, { title: "Invoice triage", goal: "Route invoices." }, "owner");
    const questions = [{ id: "bank", prompt: "Bank changes?", choices: [{ id: "review", label: "Send to me" }] }];
    const runId = (await pool.query<{ id: string }>("insert into research_runs (agent_id, skill_id) values ($1, $2) returning id", [agent.id, skill.id])).rows[0]!.id;
    const answers = await recordAnswersTurn(pool, { agentId: agent.id, skillId: skill.id, runId, answers: { bank: "review" }, questions });
    assert.deepEqual([answers?.kind, answers?.ownerText, answers?.contextText, answers?.runId, answers?.skillId], ["answers", "Send to me", "Bank changes?", runId, skill.id]);
    assert.equal(await recordAnswersTurn(pool, { agentId: agent.id, skillId: skill.id, runId, answers: {}, questions }), null);

    const approval = await recordApprovalTurn(pool, skill, { version: 2, researchRunId: runId });
    assert.deepEqual([approval?.kind, approval?.ownerText, approval?.contextText, approval?.runId], ["approval", "Approved version 2 of Invoice triage", null, runId]);

    const change = { mode: "shadow" as const, versionId: randomUUID(), version: 2 };
    const started = await recordActivationTurn(pool, skill, { ...change, previous: null });
    assert.deepEqual([started?.kind, started?.ownerText], ["activation", "Set Invoice triage to shadow mode (version 2)"]);
    assert.equal(await recordActivationTurn(pool, skill, { ...change, previous: { mode: "shadow", versionId: change.versionId } }), null, "saved again: nothing changed");
    assert.ok(await recordActivationTurn(pool, skill, { ...change, mode: "live", previous: { mode: "shadow", versionId: change.versionId } }), "the mode changed");
    assert.ok(await recordActivationTurn(pool, skill, { ...change, versionId: randomUUID(), previous: { mode: "shadow", versionId: change.versionId } }), "the version changed");
  });
});
