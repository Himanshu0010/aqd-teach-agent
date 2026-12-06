import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import * as v from "valibot";
import { NormalizedMail } from "../lib/platform/contracts";
import {
  assignCohorts,
  CohortsNotAssignedError,
  clipText,
  EXCERPT_MAX_CHARS,
  EvidenceSourceNotFoundError,
  evidenceCounts,
  evidenceIndex,
  evidenceRefs,
  excerptOf,
  holdoutItems,
  holdoutThreadCount,
  insertEvidence,
  normalizeSubject,
  parseAddresses,
  resolveSourceId,
  retainEvidence,
  sanitizeLine,
  sanitizeText,
  toNormalizedMail,
  toPacketItem,
  trainBatches,
  trainItemsById,
  type NewEvidence,
} from "../lib/platform/evidence";
import { EvidencePacketItem } from "../lib/platform/stage-io";
import { evaluate } from "../lib/platform/policy";
import { seedOwner } from "./fixtures/research-data";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();

/** A pending import source for the skill. */
async function newSource(pool: pg.Pool, agentId: string, skillId: string, status = "pending"): Promise<string> {
  const { rows } = await pool.query<{ id: string }>("insert into evidence_sources (agent_id, skill_id, kind, status) values ($1, $2, 'import', $3) returning id", [agentId, skillId, status]);
  return rows[0]!.id;
}

/** Stores `threads` threads, thread `t` holding `sizes[t] ?? 1` messages, one a day from 2026-02-01, oldest thread first. */
async function seedThreads(pool: pg.Pool, agentId: string, sourceId: string, threads: number, sizes: Record<number, number> = {}): Promise<void> {
  let day = 0;
  for (let thread = 0; thread < threads; thread++) {
    for (let message = 0; message < (sizes[thread] ?? 1); message++) {
      await insertEvidence(pool, item(agentId, sourceId, `t${thread}-m${message}`, `thread-${thread}`, day++, { subject: `Subject ${thread}.${message}` }));
    }
  }
}

function item(agentId: string, sourceId: string, externalId: string, threadKey: string, day: number, overrides: Partial<NewEvidence> = {}): NewEvidence {
  return {
    agentId, sourceId, externalId, threadKey,
    receivedAt: new Date(Date.UTC(2026, 1, 1 + day, 9)),
    from: "billing@vendor.example.com",
    to: ["finance-team@example.org"],
    subject: "Invoice",
    text: "Please find the invoice attached.",
    hasAttachments: false,
    contentHash: "a".repeat(64),
    ...overrides,
  };
}

const cohorts = async (pool: pg.Pool, sourceId: string) =>
  (await pool.query<{ external_id: string; thread_key: string; cohort: string | null }>("select external_id, thread_key, cohort from evidence_refs where source_id = $1 order by received_at", [sourceId])).rows;

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers

test("holdoutThreadCount holds out about a fifth of the threads, one at least from five threads, none below", () => {
  assert.deepEqual([0, 1, 4, 5, 7, 8, 10, 12, 13, 20, 100].map(holdoutThreadCount), [0, 0, 0, 1, 1, 2, 2, 2, 3, 4, 20]);
});

test("sanitizeText and sanitizeLine remove control and invisible characters and tidy whitespace", () => {
  assert.equal(sanitizeText("a\u0000b​c\r\nd  \n\n\n\ne f\t"), "abc\nd\n\ne f");
  assert.equal(sanitizeLine("  Hello\n\tworld ‮  "), "Hello world");
  assert.equal(sanitizeText(`x${String.fromCodePoint(0xe0041)}y`), "xy");
  assert.equal(sanitizeText("chan\u2062ged n\u2061ew \u206Aok"), "changed new ok", "invisible operators and deprecated format characters");
  assert.equal(sanitizeText("\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"), "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645", "the joiner Persian needs is kept");
});

test("clipText cuts without splitting a surrogate pair", () => {
  assert.equal(clipText("abcdef", 3), "abc");
  assert.equal(clipText("ab\u{1F600}cd", 3), "ab", "the cut would land inside the emoji");
  assert.equal(clipText("abc", 3), "abc");
});

test("excerptOf converts HTML, drops quoted lines, and bounds the result", () => {
  assert.equal(excerptOf("<p>Hello&nbsp;<b>team</b></p><script>x()</script>"), "Hello team");
  assert.equal(excerptOf("New text\n> old text\n> more old\n\nTail"), "New text\n\nTail");
  assert.equal(excerptOf("word ".repeat(2000)).length, EXCERPT_MAX_CHARS);
  assert.equal(excerptOf("1 < 2 and 3 > 2"), "1 < 2 and 3 > 2", "plain text with angle brackets is not HTML");
  assert.equal(excerptOf(""), "");
});

test("normalizeSubject strips reply, forward, and list prefixes and folds case and spacing", () => {
  assert.equal(normalizeSubject("Re: RE: Fwd: Invoice  INV-1"), "invoice inv-1");
  assert.equal(normalizeSubject("[Finance Team] FW: Invoice INV-1"), "invoice inv-1");
  assert.equal(normalizeSubject("AW: Rechnung"), "rechnung");
  assert.equal(normalizeSubject("Re:"), "(no subject)");
  assert.equal(normalizeSubject("Invoice [draft]"), "invoice [draft]", "only a leading tag is a list tag");
});

test("parseAddresses finds distinct valid addresses in a From or To value", () => {
  assert.deepEqual(parseAddresses('"Vendor, Billing" <Billing@Vendor.example.com>, a@x.io; B@X.io, a@x.io'), ["billing@vendor.example.com", "a@x.io", "b@x.io"]);
  assert.deepEqual(parseAddresses("undisclosed-recipients:;"), []);
  assert.deepEqual(parseAddresses("not an address"), []);
  assert.deepEqual(parseAddresses(""), []);
});

// ---------------------------------------------------------------------------------------------------------------
// Cohorts

test("assignCohorts holds out the newest threads and never splits a thread", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const sourceId = await newSource(pool, agent.id, skill.id);
    // Ten threads; some have several messages, including a long one whose replies arrive after newer threads started.
    await seedThreads(pool, agent.id, sourceId, 10, { 2: 3, 5: 4, 8: 2, 9: 2 });
    const result = await assignCohorts(pool, agent.id, sourceId);
    assert.deepEqual(result, { threads: 10, holdoutThreads: 2, train: 13, holdout: 4 }, "threads 8 and 9 (two messages each) are the newest two");

    const rows = await cohorts(pool, sourceId);
    const byThread = new Map<string, Set<string | null>>();
    for (const row of rows) byThread.set(row.thread_key, (byThread.get(row.thread_key) ?? new Set()).add(row.cohort));
    for (const [thread, set] of byThread) assert.equal(set.size, 1, `${thread} is on one side`);
    assert.deepEqual(rows.filter((row) => row.cohort === "holdout").map((row) => row.thread_key), ["thread-8", "thread-8", "thread-9", "thread-9"]);
  });
});

test("assignCohorts orders threads by their first message, so a late reply to an old thread stays in training", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const sourceId = await newSource(pool, agent.id, skill.id);
    for (let thread = 0; thread < 5; thread++) await insertEvidence(pool, item(agent.id, sourceId, `first-${thread}`, `thread-${thread}`, thread));
    await insertEvidence(pool, item(agent.id, sourceId, "late-reply", "thread-0", 30));
    const result = await assignCohorts(pool, agent.id, sourceId);
    assert.deepEqual([result.threads, result.holdoutThreads], [5, 1]);
    const rows = await cohorts(pool, sourceId);
    assert.equal(rows.find((row) => row.external_id === "late-reply")!.cohort, "train", "thread-0 began first");
    assert.equal(rows.find((row) => row.external_id === "first-4")!.cohort, "holdout");
  });
});

test("assignCohorts uses no holdout below five threads and is repeatable", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const sourceId = await newSource(pool, agent.id, skill.id);
    await seedThreads(pool, agent.id, sourceId, 4, { 1: 2 });
    assert.deepEqual(await assignCohorts(pool, agent.id, sourceId), { threads: 4, holdoutThreads: 0, train: 5, holdout: 0 });
    await insertEvidence(pool, item(agent.id, sourceId, "fifth", "thread-4", 40));
    const again = await assignCohorts(pool, agent.id, sourceId);
    assert.deepEqual(again, { threads: 5, holdoutThreads: 1, train: 5, holdout: 1 });
    assert.deepEqual(await assignCohorts(pool, agent.id, sourceId), again, "the same evidence gives the same split");
    assert.deepEqual(await assignCohorts(pool, agent.id, (await newSource(pool, agent.id, skill.id, "acquired"))), { threads: 0, holdoutThreads: 0, train: 0, holdout: 0 });
  });
});

test("assignCohorts only touches the agent's own source", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const other = await seedOwner(pool);
    const sourceId = await newSource(pool, owner.agent.id, owner.skill.id);
    await seedThreads(pool, owner.agent.id, sourceId, 6);
    await assert.rejects(assignCohorts(pool, other.agent.id, sourceId), EvidenceSourceNotFoundError);
    await assert.rejects(assignCohorts(pool, owner.agent.id, "not-a-uuid"), EvidenceSourceNotFoundError);
    assert.deepEqual(await evidenceCounts(pool, owner.agent.id, sourceId), { total: 6, train: 0, holdout: 0, unassigned: 6 });
    assert.deepEqual(await evidenceCounts(pool, other.agent.id, sourceId), { total: 0, train: 0, holdout: 0, unassigned: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Reading evidence

test("trainBatches returns training items only, in thread order, in batches that keep threads together", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const sourceId = await newSource(pool, agent.id, skill.id);
    // 20 threads: eight of three messages, twelve of one. The newest four threads are held out.
    const sizes = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [index, 3]));
    await seedThreads(pool, agent.id, sourceId, 20, sizes);
    await assignCohorts(pool, agent.id, sourceId);

    const rows = await cohorts(pool, sourceId);
    const holdoutIds = new Set((await holdoutItems(pool, agent.id, { sourceId })).map((ref) => ref.id));
    assert.equal(holdoutIds.size, 4);

    const batches = await trainBatches(pool, agent.id, { sourceId }, 5);
    const flat = batches.flat();
    assert.equal(flat.length, rows.filter((row) => row.cohort === "train").length);
    for (const entry of flat) assert.ok(!holdoutIds.has(entry.id), "no held-out item is in a training batch");
    for (const batch of batches) assert.ok(batch.length >= 1 && batch.length <= 5);
    for (const entry of flat) assert.doesNotThrow(() => v.parse(EvidencePacketItem, entry));

    // A thread of three that fits in a batch is never split across two.
    const batchOf = new Map<string, Set<number>>();
    batches.forEach((batch, index) => batch.forEach((entry) => batchOf.set(entry.threadKey, (batchOf.get(entry.threadKey) ?? new Set()).add(index))));
    for (const [thread, set] of batchOf) assert.equal(set.size, 1, `${thread} sits in one batch`);

    // Oldest first, and within a thread in time order.
    const times = flat.map((entry) => entry.receivedAt!);
    assert.deepEqual([...times].sort(), times);
    // The default batch size is 25, the most a stage accepts: 32 training items make two batches.
    assert.deepEqual((await trainBatches(pool, agent.id, { sourceId })).map((batch) => batch.length), [25, 7]);
  });
});

test("trainBatches splits a thread that is longer than a batch and rejects bad sizes", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const sourceId = await newSource(pool, agent.id, skill.id);
    await seedThreads(pool, agent.id, sourceId, 2, { 0: 7, 1: 1 });
    await assignCohorts(pool, agent.id, sourceId);
    const batches = await trainBatches(pool, agent.id, { sourceId }, 3);
    assert.deepEqual(batches.map((batch) => batch.length), [3, 3, 2]);
    for (const size of [0, 26, 1.5, -1]) await assert.rejects(trainBatches(pool, agent.id, { sourceId }, size), RangeError);
  });
});

test("reading evidence before cohorts are assigned fails instead of exposing everything", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const sourceId = await newSource(pool, agent.id, skill.id);
    await seedThreads(pool, agent.id, sourceId, 6);
    await assert.rejects(trainBatches(pool, agent.id, { sourceId }), CohortsNotAssignedError);
    await assert.rejects(evidenceIndex(pool, agent.id, { sourceId }), CohortsNotAssignedError);
    await assert.rejects(holdoutItems(pool, agent.id, { sourceId }), CohortsNotAssignedError);
    await assignCohorts(pool, agent.id, sourceId);
    await assert.doesNotReject(trainBatches(pool, agent.id, { sourceId }));
    // A message added afterwards has no cohort and blocks reads again until the split is redone.
    await insertEvidence(pool, item(agent.id, sourceId, "late", "thread-late", 50));
    await assert.rejects(holdoutItems(pool, agent.id, { sourceId }), CohortsNotAssignedError);
  });
});

test("evidenceIndex and trainItemsById return training evidence only", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const sourceId = await newSource(pool, agent.id, skill.id);
    await seedThreads(pool, agent.id, sourceId, 10);
    await assignCohorts(pool, agent.id, sourceId);
    const holdout = await holdoutItems(pool, agent.id, { sourceId });
    assert.equal(holdout.length, 2);

    const index = await evidenceIndex(pool, agent.id, { sourceId });
    assert.equal(index.length, 8);
    assert.deepEqual(Object.keys(index[0]!).sort(), ["from", "id", "observed", "subject"]);
    assert.ok(!index.some((entry) => holdout.some((ref) => ref.id === entry.id)));

    const batch = (await trainBatches(pool, agent.id, { sourceId }))[0]!;
    const ids = batch.map((entry) => entry.id);
    assert.deepEqual((await trainItemsById(pool, agent.id, { sourceId }, [...ids].reverse())).map((entry) => entry.id), [...ids].reverse(), "the order asked for is kept");
    assert.deepEqual(await trainItemsById(pool, agent.id, { sourceId }, [holdout[0]!.id, "nope", randomUUID()]), [], "a held-out id, a bad id, and an unknown id give nothing");
  });
});

test("evidence is only readable by its own agent, by source or by run", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const other = await seedOwner(pool);
    const sourceId = await newSource(pool, owner.agent.id, owner.skill.id);
    await seedThreads(pool, owner.agent.id, sourceId, 6);
    await assignCohorts(pool, owner.agent.id, sourceId);
    const run = await pool.query<{ id: string }>("insert into research_runs (agent_id, skill_id, source_id) values ($1, $2, $3) returning id", [owner.agent.id, owner.skill.id, sourceId]);
    const runId = run.rows[0]!.id;

    assert.equal(await resolveSourceId(pool, owner.agent.id, { runId }), sourceId);
    assert.equal(await resolveSourceId(pool, owner.agent.id, { sourceId }), sourceId);
    assert.equal(await resolveSourceId(pool, other.agent.id, { runId }), null);
    assert.equal(await resolveSourceId(pool, other.agent.id, { sourceId }), null);
    assert.equal(await resolveSourceId(pool, owner.agent.id, { runId: "x" }), null);
    assert.equal((await trainBatches(pool, owner.agent.id, { runId })).flat().length, 5);

    for (const read of [
      () => trainBatches(pool, other.agent.id, { sourceId }),
      () => trainBatches(pool, other.agent.id, { runId }),
      () => evidenceIndex(pool, other.agent.id, { sourceId }),
      () => holdoutItems(pool, other.agent.id, { runId }),
    ]) {
      await assert.rejects(read(), EvidenceSourceNotFoundError);
    }
    const [ref] = await holdoutItems(pool, owner.agent.id, { sourceId });
    assert.deepEqual(await trainItemsById(pool, other.agent.id, { sourceId }, [ref!.id]), []);
  });
});

test("insertEvidence is idempotent per external id, bounded, and refuses another agent's source", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const other = await seedOwner(pool);
    const sourceId = await newSource(pool, owner.agent.id, owner.skill.id);
    const first = item(owner.agent.id, sourceId, "m1", "t1", 0, { text: "x".repeat(5000), subject: "s".repeat(900), from: "A@X.io" });
    assert.equal(await insertEvidence(pool, first), true);
    assert.equal(await insertEvidence(pool, { ...first, subject: "changed" }), false, "an existing external id is left alone");
    const stored = (await pool.query("select subject, excerpt, from_addr from evidence_refs where source_id = $1", [sourceId])).rows[0];
    assert.equal(stored.excerpt.length, 2000);
    assert.equal(stored.subject.length, 500);
    assert.equal(stored.from_addr, "A@X.io", "addresses are stored as the caller normalized them");
    await assert.rejects(insertEvidence(pool, { ...first, agentId: other.agent.id, externalId: "m2" }), { code: "23503" });
    await assert.rejects(insertEvidence(pool, { ...first, externalId: "m3", observed: { action: "reply" as never, destination: null, basis: "unknown" } }));
  });
});

test("insertEvidence strips control characters from the ids and never lets one abort the caller", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const sourceId = await newSource(pool, owner.agent.id, owner.skill.id);
    assert.equal(await insertEvidence(pool, item(owner.agent.id, sourceId, "a\u0000b\u200bc", "t\u0000\u0007-1", 0)), true);
    // An id that is nothing but control characters falls back to the content hash, and its thread to the message.
    assert.equal(await insertEvidence(pool, item(owner.agent.id, sourceId, "\u0000\u0000", "\u0000", 1, { contentHash: "b".repeat(64) })), true);
    const stored = (await pool.query<{ external_id: string; thread_key: string }>("select external_id, thread_key from evidence_refs where source_id = $1 order by received_at", [sourceId])).rows;
    assert.deepEqual(stored, [
      { external_id: "abc", thread_key: "t-1" },
      { external_id: `hash:${"b".repeat(64)}`, thread_key: `message:hash:${"b".repeat(64)}` },
    ]);
    assert.equal(await insertEvidence(pool, item(owner.agent.id, sourceId, "ab\u0000c", "t-1", 2)), false, "the cleaned id is the one that must be unique");
  });
});

test("retainEvidence extends the retention of a source and never shortens it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const other = await seedOwner(pool);
    const sourceId = await newSource(pool, owner.agent.id, owner.skill.id);
    await seedThreads(pool, owner.agent.id, sourceId, 3);
    await pool.query("update evidence_refs set expires_at = now() + interval '1 day' where source_id = $1 and external_id = 't0-m0'", [sourceId]);
    await pool.query("update evidence_refs set expires_at = now() + interval '30 days' where source_id = $1 and external_id = 't1-m0'", [sourceId]);
    assert.equal(await retainEvidence(pool, other.agent.id, sourceId), 0, "another agent changes nothing");
    assert.equal(await retainEvidence(pool, owner.agent.id, sourceId, 7), 2);
    const days = (await pool.query<{ external_id: string; d: number }>("select external_id, extract(epoch from expires_at - now()) / 86400 as d from evidence_refs where source_id = $1 order by external_id", [sourceId])).rows;
    assert.ok(days[0]!.d > 6.9 && days[0]!.d <= 7);
    assert.ok(days[1]!.d > 29);
    assert.equal(await retainEvidence(pool, owner.agent.id, "nope"), 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Packets and policy input

test("toPacketItem bounds and shapes what a stage sees", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const sourceId = await newSource(pool, agent.id, skill.id);
    await insertEvidence(pool, item(agent.id, sourceId, "m1", "t".repeat(400), 0, { to: Array.from({ length: 30 }, (_, i) => `r${i}@x.io`), observed: { action: "forward", destination: "f@x.io", basis: "labelled" }, hasAttachments: true }));
    await assignCohorts(pool, agent.id, sourceId);
    const [packet] = (await trainBatches(pool, agent.id, { sourceId })).flat();
    assert.equal(packet!.threadKey.length, 200);
    assert.equal(packet!.to.length, 20);
    assert.equal(packet!.receivedAt, "2026-02-01T09:00:00.000Z");
    assert.deepEqual(packet!.observed, { action: "forward", destination: "f@x.io", basis: "labelled" });
    assert.equal(packet!.hasAttachments, true);
    assert.ok(!("headers" in packet!) && !("contentHash" in packet!), "only packet fields are exposed");
    const [ref] = await evidenceRefs(pool, agent.id, { sourceId }, "train");
    assert.equal(toPacketItem({ ...ref!, subject: "S" }).subject, "S");
  });
});

test("toNormalizedMail builds a valid message that policy can evaluate", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const sourceId = await newSource(pool, agent.id, skill.id);
    await insertEvidence(pool, item(agent.id, sourceId, "m1", "t1", 0, { subject: "Invoice INV-9", text: "Please find invoice INV-9 attached, amount due EUR 10 for March services.", hasAttachments: true, headers: { precedence: "bulk" } }));
    await insertEvidence(pool, item(agent.id, sourceId, "m2", "t2", 1, { subject: "See attached", text: "ok", hasAttachments: true }));
    await insertEvidence(pool, item(agent.id, sourceId, "m3", "t3", 2, { contentHash: "not-a-hash" }));
    await assignCohorts(pool, agent.id, sourceId);
    const refs = await evidenceRefs(pool, agent.id, { sourceId }, "train");
    assert.equal(refs.length, 3);

    const [first, second, third] = refs.map(toNormalizedMail);
    for (const mail of [first, second, third]) assert.doesNotThrow(() => v.parse(NormalizedMail, mail));
    assert.deepEqual(first!.from, { address: "billing@vendor.example.com", name: "" });
    assert.equal(first!.date, "2026-02-01T09:00:00.000Z");
    assert.equal(first!.attachments.length, 1, "an attachment placeholder keeps the attachment guard working");
    assert.deepEqual(first!.headers, { precedence: "bulk" });
    assert.equal(first!.truncated || first!.malformed, false);
    assert.match(third!.rawSha256, /^[0-9a-f]{64}$/, "a stored hash that is not hex is re-hashed");

    const version = {
      rules: [{ id: "invoices", priority: 10, all: [{ type: "subject_contains" as const, terms: ["invoice"] }], action: "skip" as const, rationale: "r", evidenceIds: [], counterexampleIds: [], support: 1 }],
      categories: [],
      recipients: [],
    };
    assert.equal(evaluate(version, first!, null, { sharedAddress: "" }).reason, "matched:invoices");
    assert.equal(evaluate(version, second!, null, { sharedAddress: "" }).reason, "attachment_only");
  });
});
