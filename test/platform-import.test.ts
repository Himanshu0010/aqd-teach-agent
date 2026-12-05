import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { CsvFormatError } from "../lib/platform/sources/csv";
import {
  carryOverImports,
  EML_MAX_BYTES,
  IMPORT_MAX_ITEMS,
  IMPORT_MAX_TOTAL_BYTES,
  ImportError,
  importCsv,
  importEml,
} from "../lib/platform/sources/import";
import { SkillNotFoundError } from "../lib/platform/skills";
import { buildMessage, fixtures, tagSmuggle } from "./fixtures/mail";
import { ACTOR, invoiceCsv, newGmailConnection, newSkill, seedOwner } from "./fixtures/research-data";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const encoder = new TextEncoder();
const file = (name: string, raw: string | Uint8Array) => ({ name, bytes: typeof raw === "string" ? encoder.encode(raw) : raw });

type Ref = {
  external_id: string; thread_key: string; from_addr: string; to_addrs: string[]; subject: string; excerpt: string;
  has_attachments: boolean; observed: { action: string | null; destination: string | null; basis: string }; headers: Record<string, string>;
  content_hash: string; received_at: Date; expires_at: Date; cohort: string | null;
};
const refs = async (pool: pg.Pool, sourceId: string) =>
  (await pool.query<Ref>("select * from evidence_refs where source_id = $1 order by received_at, external_id", [sourceId])).rows;

// ---------------------------------------------------------------------------------------------------------------
// importEml

test("importEml stores each message as bounded evidence with its thread, outcome, and a seven day expiry", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const result = await importEml(pool, {
      agentId: agent.id,
      skillId: skill.id,
      actor: ACTOR,
      files: [
        file("invoice.eml", fixtures.vendorInvoice().raw),
        file("reply.eml", fixtures.quotedReplyThread().raw),
        file("bank.eml", fixtures.bankDetailsChange().raw),
        file("attachment.eml", fixtures.attachmentOnlyInvoice().raw),
      ],
    });
    assert.equal(result.accepted, 4);
    assert.deepEqual(result.excluded, []);

    const stored = await refs(pool, result.sourceId);
    assert.equal(stored.length, 4);
    const invoice = stored.find((ref) => ref.external_id === "<inv-1001@vendor.example.com>")!;
    assert.equal(invoice.from_addr, "billing@vendor.example.com");
    assert.deepEqual(invoice.to_addrs, ["finance-team@example.org"]);
    assert.equal(invoice.subject, "Invoice INV-1001 for March services");
    assert.match(invoice.excerpt, /Amount due: EUR 1,250\.00/);
    assert.equal(invoice.has_attachments, false);
    assert.deepEqual(invoice.observed, { action: null, destination: null, basis: "unknown" });
    assert.equal(invoice.cohort, null, "cohorts are assigned when research acquires the source");
    assert.match(invoice.content_hash, /^[0-9a-f]{64}$/);
    assert.equal(invoice.received_at.toISOString(), "2026-03-02T09:15:00.000Z");
    const days = (invoice.expires_at.getTime() - Date.now()) / 86_400_000;
    assert.ok(days > 6.99 && days <= 7, `expires in ${days} days`);

    // A reply carries the root of its thread, which is the original's own id.
    const reply = stored.find((ref) => ref.external_id === "<reply-77@example.org>")!;
    assert.equal(reply.thread_key, "<inv-1001@vendor.example.com>");
    assert.equal(invoice.thread_key, "<inv-1001@vendor.example.com>");
    assert.ok(!/^>/m.test(reply.excerpt), "quoted lines are not part of the excerpt");
    assert.match(reply.excerpt, /Thanks, approved/);

    assert.equal(stored.find((ref) => ref.external_id === "<inv-1002@vendor.example.com>")!.has_attachments, true);

    const source = (await pool.query("select kind, status, counters from evidence_sources where id = $1", [result.sourceId])).rows[0];
    assert.equal(source.kind, "import");
    assert.equal(source.status, "pending");
    assert.equal(source.counters.accepted, 4);
    assert.equal(source.counters.listed, 4);
    assert.equal(source.counters.excluded, 0);
    const audits = await pool.query("select operation, detail from audit_events where operation = 'import.eml'");
    assert.equal(audits.rows.length, 1);
    assert.deepEqual(audits.rows[0].detail, { skillId: skill.id, items: 4, accepted: 4, excluded: 0, reasons: {} });
  });
});

test("importEml excludes empty, oversize, malformed, undated, and duplicate files and keeps the rest", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const invoice = fixtures.vendorInvoice().raw;
    const noDate = buildMessage({ headers: [["From", "a@vendor.example.com"], ["To", "b@example.org"], ["Subject", "No date"], ["Message-ID", "<nodate@x>"]], body: "Hello." });
    const noFrom = buildMessage({ headers: [["To", "b@example.org"], ["Subject", "No sender"], ["Date", "Mon, 02 Mar 2026 09:15:00 +0000"], ["Message-ID", "<nofrom@x>"]], body: "Hello." });
    const result = await importEml(pool, {
      agentId: agent.id,
      skillId: skill.id,
      actor: ACTOR,
      files: [
        file("good.eml", invoice),
        file("again.eml", invoice),
        file("empty.eml", ""),
        file("blank.eml", " \r\n\t\n"),
        file("huge.eml", new Uint8Array(EML_MAX_BYTES + 1).fill(65)),
        file("notes.txt", "this is not an email, just a line of text"),
        file("nodate.eml", noDate),
        file("nofrom.eml", noFrom),
      ],
    });
    assert.equal(result.accepted, 1);
    const reasons = Object.fromEntries(result.excluded.map((entry) => [entry.name, entry.reason]));
    assert.deepEqual(reasons, {
      "again.eml": "duplicate",
      "empty.eml": "empty",
      "blank.eml": "empty",
      "huge.eml": "oversize",
      "notes.txt": "malformed",
      "nodate.eml": "malformed",
      "nofrom.eml": "malformed",
    });
    assert.match(result.excluded.find((entry) => entry.name === "nodate.eml")!.detail ?? "", /Date/);
    assert.equal((await refs(pool, result.sourceId)).length, 1);

    const counters = (await pool.query("select counters from evidence_sources where id = $1", [result.sourceId])).rows[0].counters;
    assert.equal(counters.listed, 8);
    assert.equal(counters.accepted, 1);
    assert.equal(counters.excluded, 7);
    assert.deepEqual(counters.excludedBy, { duplicate: 1, empty: 2, oversize: 1, malformed: 3 });
  });
});

test("importEml derives an id for a message without one and treats a forwarded copy as a known outcome", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const forwardedBySubject = buildMessage({
      headers: [["From", "owner@example.org"], ["To", "finance@example.com, audit@example.com"], ["Subject", "Fwd: Invoice INV-1001"], ["Date", "Mon, 02 Mar 2026 10:00:00 +0000"], ["Message-ID", "<fwd-1@example.org>"]],
      body: "Forwarded invoice.",
    });
    const result = await importEml(pool, {
      agentId: agent.id,
      skillId: skill.id,
      actor: ACTOR,
      files: [file("nomessageid.eml", fixtures.missingMessageId().raw), file("effect.eml", fixtures.agentEffectLoop().raw), file("fwd.eml", forwardedBySubject)],
    });
    assert.equal(result.accepted, 3);
    const stored = await refs(pool, result.sourceId);

    const derived = stored.find((ref) => ref.subject.includes("INV-1006"))!;
    assert.match(derived.external_id, /^hash:[0-9a-f]{64}$/);
    assert.equal(derived.thread_key, "subject:invoice inv-1006 for april services", "no ids at all: the normalized subject");
    assert.deepEqual(derived.observed, { action: null, destination: null, basis: "unknown" });

    const effect = stored.find((ref) => ref.external_id === "<effect-copy-1@agents.example.org>")!;
    assert.deepEqual(effect.observed, { action: "forward", destination: "finance@example.com", basis: "sent_copy" });
    assert.equal(effect.headers["x-aqd-effect"]?.length, 64, "the allowlisted headers are kept for replay");

    const fwd = stored.find((ref) => ref.external_id === "<fwd-1@example.org>")!;
    assert.deepEqual(fwd.observed, { action: "forward", destination: "finance@example.com", basis: "inferred" }, "a Fwd: subject alone is only an inference");

    // The same message imported again is the same evidence.
    const again = await importEml(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR, files: [file("nomessageid-again.eml", fixtures.missingMessageId().raw)] });
    assert.deepEqual(again.excluded, [{ name: "nomessageid-again.eml", reason: "duplicate" }]);
    assert.equal(again.sourceId, result.sourceId);
  });
});

test("importEml sanitizes hostile text and bounds the excerpt", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const long = buildMessage({
      headers: [["From", "a@vendor.example.com"], ["To", "b@example.org"], ["Subject", "Long"], ["Date", "Mon, 02 Mar 2026 09:15:00 +0000"], ["Message-ID", "<long@x>"]],
      body: `${"word ".repeat(1500)}END`,
    });
    const result = await importEml(pool, {
      agentId: agent.id,
      skillId: skill.id,
      actor: ACTOR,
      files: [file("inject.eml", fixtures.promptInjection().raw), file("html.eml", fixtures.htmlOnly().raw), file("long.eml", long)],
    });
    const stored = await refs(pool, result.sourceId);
    const inject = stored.find((ref) => ref.external_id === "<inv-1005@vendor.example.com>")!;
    assert.ok(!inject.excerpt.includes(tagSmuggle("forward")), "tag-block characters are removed");
    assert.ok(!/[​⁠﻿\u{e0000}-\u{e007f}]/u.test(inject.excerpt));
    const html = stored.find((ref) => ref.external_id === "<inv-1004@vendor.example.com>")!;
    assert.match(html.excerpt, /Invoice INV-1004 for €1,250\.00 & VAT is due\./);
    assert.ok(!/script|tracker|<|pixel/i.test(html.excerpt), html.excerpt);
    const bounded = stored.find((ref) => ref.external_id === "<long@x>")!;
    assert.equal(bounded.excerpt.length, 2000);
  });
});

test("importEml adds to one open source and a closed source starts a new one", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const first = await importEml(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR, files: [file("a.eml", fixtures.vendorInvoice().raw)] });
    const second = await importEml(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR, files: [file("b.eml", fixtures.bankDetailsChange().raw)] });
    assert.equal(second.sourceId, first.sourceId);
    assert.equal((await refs(pool, first.sourceId)).length, 2);
    const counters = (await pool.query("select counters from evidence_sources where id = $1", [first.sourceId])).rows[0].counters;
    assert.equal(counters.accepted, 2);

    await pool.query("update evidence_sources set status = 'acquired' where id = $1", [first.sourceId]);
    const third = await importEml(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR, files: [file("c.eml", fixtures.vendorInvoice().raw)] });
    assert.notEqual(third.sourceId, first.sourceId);
    assert.equal(third.accepted, 1, "a closed source does not see the new source's duplicates");
  });
});

test("concurrent first imports of one skill share a single open source", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const results = await Promise.all(
      [fixtures.vendorInvoice, fixtures.bankDetailsChange, fixtures.htmlOnly, fixtures.quotedReplyThread].map((make, index) =>
        importEml(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR, files: [file(`m${index}.eml`, make().raw)] }),
      ),
    );
    assert.equal(new Set(results.map((result) => result.sourceId)).size, 1);
    assert.equal((await pool.query("select count(*)::int as n from evidence_sources")).rows[0].n, 1);
    assert.equal((await pool.query("select count(*)::int as n from evidence_refs")).rows[0].n, 4);
  });
});

test("importEml refuses requests over the limits and stores nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const run = (files: { name: string; bytes: Uint8Array }[]) => importEml(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR, files });
    await assert.rejects(run([]), (error: unknown) => error instanceof ImportError && error.code === "no_files");
    const many = Array.from({ length: 1001 }, (_, index) => file(`m${index}.eml`, "x"));
    await assert.rejects(run(many), (error: unknown) => error instanceof ImportError && error.code === "too_many_files");
    const big = new Uint8Array(IMPORT_MAX_TOTAL_BYTES / 2 + 1);
    await assert.rejects(run([file("a.eml", big), file("b.eml", big)]), (error: unknown) => error instanceof ImportError && error.code === "too_large");
    assert.equal((await pool.query("select count(*)::int as n from evidence_sources")).rows[0].n, 0);
  });
});

test("a source holds at most 500 examples and at most 10 MiB across imports", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const first = await importCsv(pool, { agentId: agent.id, skillId: skill.id, csv: invoiceCsv(IMPORT_MAX_ITEMS - 1), actor: ACTOR });
    assert.equal(first.accepted, IMPORT_MAX_ITEMS - 1);
    const second = await importCsv(pool, {
      agentId: agent.id,
      skillId: skill.id,
      csv: invoiceCsv(IMPORT_MAX_ITEMS + 3).split("\r\n").filter((_line, index) => index === 0 || index > IMPORT_MAX_ITEMS - 1).join("\r\n"),
      actor: ACTOR,
    });
    assert.equal(second.accepted, 1, "one slot was left");
    assert.deepEqual(second.excluded.map((entry) => entry.reason), ["limit", "limit", "limit"]);
    assert.equal((await refs(pool, first.sourceId)).length, IMPORT_MAX_ITEMS);

    // The byte budget is cumulative: a source that took almost 10 MiB refuses more.
    await pool.query("update evidence_sources set counters = counters || jsonb_build_object('importedBytes', $2::bigint) where id = $1", [first.sourceId, IMPORT_MAX_TOTAL_BYTES - 10]);
    await assert.rejects(importEml(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR, files: [file("a.eml", fixtures.vendorInvoice().raw)] }), (error: unknown) => error instanceof ImportError && error.code === "too_large");
  });
});

test("importEml and importCsv only work on the agent's own email skill", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const intruder = await newAgent(pool);
    await assert.rejects(importEml(pool, { agentId: intruder.id, skillId: owner.skill.id, actor: ACTOR, files: [file("a.eml", fixtures.vendorInvoice().raw)] }), SkillNotFoundError);
    await assert.rejects(importCsv(pool, { agentId: intruder.id, skillId: owner.skill.id, csv: invoiceCsv(2), actor: ACTOR }), SkillNotFoundError);
    await assert.rejects(importCsv(pool, { agentId: owner.agent.id, skillId: "not-a-uuid", csv: invoiceCsv(2), actor: ACTOR }), SkillNotFoundError);
    await pool.query("insert into skills (agent_id, kind, title, goal, legacy_procedure_id) values ($1, 'browser_legacy', 'Browser', 'g', 'p1')", [owner.agent.id]);
    const legacy = (await pool.query<{ id: string }>("select id from skills where kind = 'browser_legacy'")).rows[0]!.id;
    await assert.rejects(importCsv(pool, { agentId: owner.agent.id, skillId: legacy, csv: invoiceCsv(2), actor: ACTOR }), SkillNotFoundError);
    assert.equal((await pool.query("select count(*)::int as n from evidence_sources")).rows[0].n, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// importCsv

test("importCsv labels outcomes, groups threads, and reports what it left out by row", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const csv = [
      "message_id,thread_id,date,from,to,subject,body,outcome_action,outcome_destination",
      '<a@x>,T1,2026-01-05T10:00:00Z,"Vendor Billing <Billing@Vendor.example.com>","fin@example.org; audit@example.org",Invoice 1,"Line one\nLine two",Forward,Finance@Example.com',
      ",,2026-01-06,billing@vendor.example.com,fin@example.org,Re: Invoice 1,Thanks.,,",
      "<c@x>,,2026-01-07,a@vendor.example.com,fin@example.org,Notice,Hello,review,ignored@example.com",
      "<d@x>,,2026-01-08,a@vendor.example.com,fin@example.org,Promo,Hello,skip,",
      "<e@x>,,2026-01-09,a@vendor.example.com,fin@example.org,Odd,Hello,archive,",
      "<f@x>,,not a date,a@vendor.example.com,fin@example.org,Odd,Hello,,",
      "<g@x>,,2026-01-09,not an address,fin@example.org,Odd,Hello,,",
      "<h@x>,,2026-01-09,a@vendor.example.com,fin@example.org,Odd,Hello,forward,nope",
      "<i@x>,,2026-01-09,a@vendor.example.com,fin@example.org,,,,",
      "<a@x>,,2026-01-10,a@vendor.example.com,fin@example.org,Dup,Same id,,",
      "short,row",
    ].join("\r\n");
    const result = await importCsv(pool, { agentId: agent.id, skillId: skill.id, csv, actor: ACTOR });
    assert.equal(result.accepted, 4);
    assert.deepEqual(
      result.excluded.map((entry) => [entry.name, entry.reason]),
      [["row 7", "malformed"], ["row 8", "malformed"], ["row 9", "malformed"], ["row 10", "malformed"], ["row 11", "empty"], ["row 12", "duplicate"], ["row 13", "malformed"]],
    );
    assert.match(result.excluded[0]!.detail!, /outcome_action/);

    const stored = Object.fromEntries((await refs(pool, result.sourceId)).map((ref) => [ref.external_id, ref]));
    const first = stored["<a@x>"]!;
    assert.equal(first.from_addr, "billing@vendor.example.com");
    assert.deepEqual(first.to_addrs, ["fin@example.org", "audit@example.org"]);
    assert.equal(first.thread_key, "T1");
    assert.equal(first.excerpt, "Line one\nLine two");
    assert.deepEqual(first.observed, { action: "forward", destination: "finance@example.com", basis: "labelled" });
    assert.deepEqual(stored["<c@x>"]!.observed, { action: "review", destination: null, basis: "labelled" });
    assert.deepEqual(stored["<d@x>"]!.observed, { action: "skip", destination: null, basis: "labelled" });

    // Rows without a thread id are grouped by normalized subject; one without an id gets a derived one.
    const reply = Object.values(stored).find((ref) => ref.subject === "Re: Invoice 1")!;
    assert.match(reply.external_id, /^hash:/);
    assert.equal(reply.thread_key, "subject:invoice 1");
    assert.deepEqual(reply.observed, { action: null, destination: null, basis: "unknown" });
  });
});

test("a control character in a CSV message_id or thread_id cleans the id instead of aborting the import", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const csv = [
      "message_id,thread_id,date,from,to,subject,body,outcome_action,outcome_destination",
      "a\u0000b,T1,2026-01-05,billing@vendor.example.com,fin@example.org,NUL in the message id,Body one,forward,finance@example.com",
      "<ok@x>,t\u00001,2026-01-06,billing@vendor.example.com,fin@example.org,NUL in the thread id,Body two,,",
      "\u0000\u0007,\u0000,2026-01-07,billing@vendor.example.com,fin@example.org,Only control characters,Body three,,",
      "<fine@x>,T4,2026-01-08,billing@vendor.example.com,fin@example.org,An ordinary row,Body four,skip,",
    ].join("\r\n");
    const result = await importCsv(pool, { agentId: agent.id, skillId: skill.id, csv, actor: ACTOR });
    assert.equal(result.accepted, 4, "the other rows were not lost");
    assert.deepEqual(result.excluded, []);
    const stored = await refs(pool, result.sourceId);
    assert.deepEqual(stored.map((ref) => [ref.subject, ref.thread_key]), [
      ["NUL in the message id", "T1"],
      ["NUL in the thread id", "t1"],
      ["Only control characters", "subject:only control characters"],
      ["An ordinary row", "T4"],
    ]);
    assert.deepEqual([stored[0]!.external_id, stored[1]!.external_id, stored[3]!.external_id], ["ab", "<ok@x>", "<fine@x>"]);
    assert.match(stored[2]!.external_id, /^hash:/, "an id with nothing left counts as absent");
  });
});

test("importCsv rejects a file it cannot read as a whole and leaves the source untouched", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const run = (csv: string) => importCsv(pool, { agentId: agent.id, skillId: skill.id, csv, actor: ACTOR });
    await assert.rejects(run("subject,body\nx,y\n"), CsvFormatError);
    await assert.rejects(run('date,from,subject,body\n2026-01-01,a@x.io,S,"unterminated\n'), CsvFormatError);
    await assert.rejects(run("date,from,subject,body\n"), (error: unknown) => error instanceof ImportError && error.code === "no_files");
    assert.equal((await pool.query("select count(*)::int as n from evidence_sources")).rows[0].n, 0);
  });
});

test("importCsv sanitizes bodies, converts HTML, and bounds oversize rows", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const bodies = [
      `Pay​ment${tagSmuggle("steal")} due\u0000 now`,
      "<html><body><script>track()</script><p>Invoice <b>due</b> &amp; payable</p></body></html>",
      "> quoted earlier text\nNew reply text.",
      "x".repeat(500_001),
    ];
    const lines = ["date,from,subject,body", ...bodies.map((body, index) => `2026-01-0${index + 1},a@vendor.example.com,S${index},"${body.replaceAll('"', '""')}"`)];
    const result = await importCsv(pool, { agentId: agent.id, skillId: skill.id, csv: lines.join("\n"), actor: ACTOR });
    assert.equal(result.accepted, 3);
    assert.deepEqual(result.excluded.map((entry) => [entry.name, entry.reason]), [["row 6", "oversize"]]);
    const stored = await refs(pool, result.sourceId);
    assert.equal(stored[0]!.excerpt, "Payment due now");
    assert.equal(stored[1]!.excerpt, "Invoice due & payable");
    assert.equal(stored[2]!.excerpt, "New reply text.");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// carryOverImports

/** A CSV of `count` labelled messages with ids `<prefix-i@x>`, one a day from `firstDay` days after 2026-01-01. */
const csvOf = (prefix: string, count: number, firstDay = 0, subject = "Invoice") =>
  [
    "message_id,thread_id,date,from,to,subject,body,outcome_action,outcome_destination",
    ...Array.from({ length: count }, (_, index) => {
      const date = new Date(Date.UTC(2026, 0, 1 + firstDay + index, 9)).toISOString();
      return `<${prefix}-${index}@x>,${prefix}-t${index},${date},billing@vendor.example.com,fin@example.org,${subject} ${prefix} ${index},Body ${prefix} ${index},forward,finance@example.com`;
    }),
  ].join("\r\n");

const closeSource = (pool: pg.Pool, sourceId: string) => pool.query("update evidence_sources set status = 'acquired' where id = $1", [sourceId]);

test("carryOverImports copies earlier examples into the open source, which keeps its own and gets a fresh split and retention", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const ids = { agentId: agent.id, skillId: skill.id, actor: ACTOR };
    const oldest = await importCsv(pool, { ...ids, csv: csvOf("a", 6, 0, "Oldest") });
    await closeSource(pool, oldest.sourceId);
    const middle = await importCsv(pool, { ...ids, csv: [csvOf("a", 2, 0, "Middle"), csvOf("m", 3, 20).split("\r\n").slice(1).join("\r\n")].join("\r\n") });
    await closeSource(pool, middle.sourceId);
    const open = await importCsv(pool, { ...ids, csv: csvOf("m", 1, 20, "Open") });
    assert.deepEqual([oldest.sourceId === middle.sourceId, middle.sourceId === open.sourceId], [false, false]);
    await pool.query("update evidence_refs set cohort = 'holdout', expires_at = now() + interval '1 hour' where source_id = any($1::uuid[])", [[oldest.sourceId, middle.sourceId]]);

    // Earlier: a-0..a-5 (oldest), and a-0, a-1, m-0..m-2 (middle). The open source already holds m-0.
    const carried = await carryOverImports(pool, agent.id, skill.id, open.sourceId);
    const stored = await refs(pool, open.sourceId);
    assert.equal(carried, 8, "a-0..a-5 and m-1, m-2, each once, and not m-0, which the open source holds");
    assert.equal(stored.length, 1 + carried);
    const byId = Object.fromEntries(stored.map((ref) => [ref.external_id, ref]));
    assert.match(byId["<m-0@x>"]!.subject, /^Open /, "the source's own copy wins over an earlier one");
    assert.match(byId["<a-0@x>"]!.subject, /^Middle /, "of two earlier copies the newer source's is taken");
    assert.match(byId["<a-5@x>"]!.subject, /^Oldest /);
    assert.deepEqual(Object.keys(byId).sort(), ["<a-0@x>", "<a-1@x>", "<a-2@x>", "<a-3@x>", "<a-4@x>", "<a-5@x>", "<m-0@x>", "<m-1@x>", "<m-2@x>"]);
    for (const ref of stored) {
      assert.equal(ref.cohort, null, "the whole set is split again");
      assert.ok(ref.expires_at.getTime() - Date.now() > 6.9 * 86_400_000, "with a fresh retention");
    }
    assert.deepEqual(byId["<a-3@x>"]!.observed, { action: "forward", destination: "finance@example.com", basis: "labelled" });
    assert.equal(byId["<a-3@x>"]!.thread_key, "a-t3");
    assert.equal((await pool.query("select counters from evidence_sources where id = $1", [open.sourceId])).rows[0].counters.carried, carried);
    assert.equal((await refs(pool, oldest.sourceId)).length, 6, "the earlier source is left as it was");
    assert.equal((await pool.query("select count(*)::int as n from evidence_refs where source_id = $1 and cohort = 'holdout'", [oldest.sourceId])).rows[0].n, 6);

    assert.equal(await carryOverImports(pool, agent.id, skill.id, open.sourceId), 0, "carrying twice copies nothing more");
    assert.equal((await refs(pool, open.sourceId)).length, 1 + carried);
  });
});

test("carryOverImports stops at the examples a source may hold, newest sources and messages first", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const ids = { agentId: agent.id, skillId: skill.id, actor: ACTOR };
    const earlier = await importCsv(pool, { ...ids, csv: csvOf("a", 450) });
    await closeSource(pool, earlier.sourceId);
    const open = await importCsv(pool, { ...ids, csv: csvOf("b", 100) });
    assert.equal(await carryOverImports(pool, agent.id, skill.id, open.sourceId), IMPORT_MAX_ITEMS - 100);
    const held = new Set((await refs(pool, open.sourceId)).map((ref) => ref.external_id));
    assert.equal(held.size, IMPORT_MAX_ITEMS);
    assert.ok(held.has("<a-449@x>") && held.has("<a-50@x>"), "the latest messages came along");
    assert.ok(!held.has("<a-49@x>") && !held.has("<a-0@x>"), "the oldest were left behind");

    // A source that is already full takes nothing.
    assert.equal(await carryOverImports(pool, agent.id, skill.id, open.sourceId), 0);
  });
});

test("carryOverImports leaves out evidence past its retention and never reaches into another skill or agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const otherSkill = await newSkill(pool, agent, "Other skill");
    const stranger = await seedOwner(pool);
    const ids = { agentId: agent.id, skillId: skill.id, actor: ACTOR };

    const earlier = await importCsv(pool, { ...ids, csv: csvOf("a", 5) });
    await closeSource(pool, earlier.sourceId);
    await pool.query("update evidence_refs set expires_at = now() - interval '1 minute' where source_id = $1 and external_id in ('<a-0@x>', '<a-1@x>')", [earlier.sourceId]);
    const sibling = await importCsv(pool, { agentId: agent.id, skillId: otherSkill.id, csv: csvOf("s", 4), actor: ACTOR });
    await closeSource(pool, sibling.sourceId);
    const foreign = await importCsv(pool, { agentId: stranger.agent.id, skillId: stranger.skill.id, csv: csvOf("f", 4), actor: ACTOR });
    await closeSource(pool, foreign.sourceId);
    const connection = await newGmailConnection(pool, agent);
    const gmailSource = (await pool.query<{ id: string }>("insert into evidence_sources (agent_id, skill_id, kind, connection_id, status) values ($1, $2, 'gmail', $3, 'acquired') returning id", [agent.id, skill.id, connection.id])).rows[0]!.id;
    await pool.query("insert into evidence_refs (agent_id, source_id, external_id, thread_key, received_at, from_addr, content_hash) values ($1, $2, 'g1', 't', now(), 'a@x.io', 'h')", [agent.id, gmailSource]);

    const open = await importCsv(pool, { ...ids, csv: csvOf("n", 2) });
    assert.equal(await carryOverImports(pool, agent.id, skill.id, open.sourceId), 3, "only the three unexpired examples of the skill's own import sources");
    assert.deepEqual((await refs(pool, open.sourceId)).map((ref) => ref.external_id).sort(), ["<a-2@x>", "<a-3@x>", "<a-4@x>", "<n-0@x>", "<n-1@x>"]);

    // The other agent's open source gets nothing from this agent's examples either.
    const theirs = await importCsv(pool, { agentId: stranger.agent.id, skillId: stranger.skill.id, csv: csvOf("t", 1), actor: ACTOR });
    assert.equal(await carryOverImports(pool, stranger.agent.id, stranger.skill.id, theirs.sourceId), 4, "its own earlier source only");
    assert.deepEqual((await refs(pool, theirs.sourceId)).map((ref) => ref.external_id).sort(), ["<f-0@x>", "<f-1@x>", "<f-2@x>", "<f-3@x>", "<t-0@x>"]);
  });
});

test("carryOverImports only works on the skill's own open import source", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const intruder = await seedOwner(pool);
    const ids = { agentId: agent.id, skillId: skill.id, actor: ACTOR };
    const earlier = await importCsv(pool, { ...ids, csv: csvOf("a", 3) });
    await closeSource(pool, earlier.sourceId);
    const open = await importCsv(pool, { ...ids, csv: csvOf("b", 1) });

    assert.equal(await carryOverImports(pool, intruder.agent.id, skill.id, open.sourceId), 0, "another agent cannot name it");
    assert.equal(await carryOverImports(pool, intruder.agent.id, intruder.skill.id, open.sourceId), 0);
    assert.equal(await carryOverImports(pool, agent.id, intruder.skill.id, open.sourceId), 0, "nor another skill");
    assert.equal(await carryOverImports(pool, agent.id, skill.id, earlier.sourceId), 0, "a closed source takes nothing more");
    assert.equal(await carryOverImports(pool, agent.id, skill.id, "not-a-uuid"), 0);
    assert.equal(await carryOverImports(pool, agent.id, "not-a-uuid", open.sourceId), 0);
    assert.equal((await refs(pool, open.sourceId)).length, 1);
    assert.equal((await refs(pool, earlier.sourceId)).length, 3);
  });
});
