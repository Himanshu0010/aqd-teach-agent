import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import * as v from "valibot";
import { NormalizedMail } from "../lib/platform/contracts";
import { importCsv } from "../lib/platform/sources/import";
import { MAIL_RETENTION_DAYS, purgeExpiredEvidence, UNROUTED_RETENTION_DAYS } from "../lib/platform/retention";
import { fixtures, normalizedMail } from "./fixtures/mail";
import { ACTOR, invoiceCsv, seedOwner } from "./fixtures/research-data";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { randomUUID } from "node:crypto";
import { enqueueJob } from "../lib/platform/jobs";
import { CLEARED_REASON } from "../lib/platform/retention";
import { captureTestMessage, countRows, deliver, seedFeed, withIngressEnv } from "./helpers/platform-fixtures";
import { BODY, seedEffect, seedLiveSkill } from "./platform-outbox-fixtures";

const skip = !testDatabaseUrl();
const DAY = 24 * 60 * 60 * 1000;
/** The counts of what the purge did not remove, so a test names only what it expects to be removed. */
const NOTHING_ELSE = { payloadsCleared: 0, classificationsCleared: 0, unroutedDeleted: 0 };
const NOW = new Date("2026-06-15T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

/** An owner with imported examples, a research run reading them, and two replay items on the first two examples. */
async function seedEvidence(pool: pg.Pool, count = 6) {
  const owner = await seedOwner(pool);
  const imported = await importCsv(pool, { agentId: owner.agent.id, skillId: owner.skill.id, csv: invoiceCsv(count), actor: ACTOR });
  const run = await pool.query<{ id: string }>(
    "insert into research_runs (agent_id, skill_id, status, source_id) values ($1, $2, 'failed', $3) returning id",
    [owner.agent.id, owner.skill.id, imported.sourceId],
  );
  const runId = run.rows[0]!.id;
  const ids = (await pool.query<{ id: string }>("select id from evidence_refs where source_id = $1 order by received_at", [imported.sourceId])).rows.map((row) => row.id);
  for (const id of ids.slice(0, 2)) {
    await pool.query(
      `insert into replay_items (agent_id, skill_id, research_run_id, evidence_id, kind, predicted, expected, agrees)
       values ($1, $2, $3, $4, 'policy', '{}'::jsonb, '{}'::jsonb, true)`,
      [owner.agent.id, owner.skill.id, runId, id],
    );
  }
  return { ...owner, runId, sourceId: imported.sourceId, ids };
}

const expire = (pool: pg.Pool, ids: readonly string[], at: Date) => pool.query("update evidence_refs set expires_at = $2 where id = any($1::uuid[])", [ids, at]);
const remaining = async (pool: pg.Pool) => (await pool.query<{ id: string }>("select id from evidence_refs order by id")).rows.map((row) => row.id);

// ---------------------------------------------------------------------------------------------------------------
// Evidence

test("expired evidence is deleted together with the replay items that point at it, and nothing else", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const a = await seedEvidence(pool);
    const b = await seedEvidence(pool);
    // A's first two items (both with replay items) and its fifth (none) expire; its other items and all of B's stay.
    await expire(pool, [a.ids[0]!, a.ids[1]!, a.ids[4]!], daysAgo(1));
    await expire(pool, [a.ids[2]!, a.ids[3]!, a.ids[5]!, ...b.ids], new Date(NOW.getTime() + DAY));

    const counts = await purgeExpiredEvidence(pool, NOW);
    assert.deepEqual(counts, { ...NOTHING_ELSE, evidenceRefs: 3, replayItems: 2, mailsCleared: 0 });
    assert.deepEqual(await remaining(pool), [...a.ids.filter((_id, index) => ![0, 1, 4].includes(index)), ...b.ids].sort());
    assert.equal(await countRows(pool, "select 1 from replay_items where agent_id = $1", [a.agent.id]), 0);
    assert.equal(await countRows(pool, "select 1 from replay_items where agent_id = $1", [b.agent.id]), 2, "the other agent's replay items are untouched");
  });
});

test("evidence expires at its time exactly, and a replay item whose evidence is kept is kept", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedEvidence(pool, 4);
    await expire(pool, [owner.ids[0]!], NOW);
    await expire(pool, [owner.ids[1]!], new Date(NOW.getTime() + 1));
    await expire(pool, [owner.ids[2]!, owner.ids[3]!], new Date(NOW.getTime() + DAY));

    const counts = await purgeExpiredEvidence(pool, NOW);
    assert.equal(counts.evidenceRefs, 1, "an item whose expires_at equals now is expired");
    assert.equal(counts.replayItems, 1);
    assert.equal(await countRows(pool, "select 1 from replay_items"), 1, "the replay item of the kept item stays");
    assert.equal((await remaining(pool)).length, 3);
  });
});

test("purging twice in a row changes nothing the second time", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedEvidence(pool);
    await expire(pool, owner.ids, daysAgo(2));
    assert.equal((await purgeExpiredEvidence(pool, NOW)).evidenceRefs, 6);
    assert.deepEqual(await purgeExpiredEvidence(pool, NOW), { ...NOTHING_ELSE, evidenceRefs: 0, replayItems: 0, mailsCleared: 0 });
  });
});

test("freshly stored evidence is not due, and is once its retention window has passed", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedEvidence(pool, 4);
    const stored = (await pool.query<{ expires_at: Date }>("select expires_at from evidence_refs where source_id = $1", [owner.sourceId])).rows;
    assert.ok(stored.every((row) => row.expires_at.getTime() > Date.now()), "new evidence has not expired");
    // Nothing is due yet, whatever the retention window is.
    assert.equal((await purgeExpiredEvidence(pool, new Date())).evidenceRefs, 0);
    // Far in the future, all of it is.
    assert.equal((await purgeExpiredEvidence(pool, new Date(Date.now() + 400 * DAY))).evidenceRefs, 4);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Mail text

async function storedMail(pool: pg.Pool, eventId: string) {
  const row = (await pool.query<{ mail: unknown; status: string; received_at: Date }>("select mail, status, received_at from inbound_events where id = $1", [eventId])).rows[0]!;
  return row;
}

const age = (pool: pg.Pool, eventId: string, days: number) => pool.query("update inbound_events set received_at = $2 where id = $1", [eventId, daysAgo(days)]);

test("the text of mail older than seven days is cleared and its metadata kept, and newer mail is untouched", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { sender: "billing@vendor.example.com", mode: "shadow" });
      const old = await deliver(pool, { raw: fixtures.attachmentOnlyInvoice().raw, envelope: fixtures.attachmentOnlyInvoice().envelope, authResults: fixtures.attachmentOnlyInvoice().authResults });
      const recent = await deliver(pool, feed.mail({ subject: "Invoice INV-3001", text: "Recent invoice text that stays for now. Amount due: EUR 10.00." }));
      const boundary = await deliver(pool, feed.mail({ subject: "Invoice INV-3002", text: "Invoice text exactly at the retention boundary, amount EUR 11.00." }));
      await age(pool, old.eventId, MAIL_RETENTION_DAYS + 1);
      await age(pool, recent.eventId, MAIL_RETENTION_DAYS - 1);
      await age(pool, boundary.eventId, MAIL_RETENTION_DAYS);
      const before = v.parse(NormalizedMail, (await storedMail(pool, old.eventId)).mail);
      assert.ok(before.text.length > 0);
      assert.ok(before.attachments.some((attachment) => attachment.filename !== null), "the fixture carries a named attachment");
      // The decision jobs would hold the messages back; they are done.
      await pool.query("update jobs set status = 'done' where kind = 'mail.decide'");

      const counts = await purgeExpiredEvidence(pool, NOW);
      assert.deepEqual(counts, { ...NOTHING_ELSE, evidenceRefs: 0, replayItems: 0, mailsCleared: 2 });

      const after = v.parse(NormalizedMail, (await storedMail(pool, old.eventId)).mail);
      assert.equal(after.text, "");
      assert.deepEqual(after.attachments.map((attachment) => attachment.filename), after.attachments.map(() => null));
      assert.deepEqual(
        after.attachments.map(({ mimeType, size }) => [mimeType, size]),
        before.attachments.map(({ mimeType, size }) => [mimeType, size]),
        "attachment types and sizes are metadata and stay",
      );
      assert.deepEqual({ ...after, text: before.text, attachments: before.attachments }, before, "everything but the text and the file names is kept");
      assert.equal((await storedMail(pool, old.eventId)).status, "admitted");

      const kept = v.parse(NormalizedMail, (await storedMail(pool, recent.eventId)).mail);
      assert.match(kept.text, /Recent invoice text/);
      const edge = v.parse(NormalizedMail, (await storedMail(pool, boundary.eventId)).mail);
      assert.equal(edge.text, "", "a message received exactly seven days ago is cleared");
    }),
  );
});

test("clearing mail is idempotent and picks up messages as they age", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { mode: "shadow" });
      const first = await deliver(pool, feed.mail({ text: "First message body that is long enough to count as text." }));
      const second = await deliver(pool, feed.mail({ text: "Second message body that is long enough to count as text." }));
      await pool.query("update jobs set status = 'done' where kind = 'mail.decide'");
      await age(pool, first.eventId, 10);
      await age(pool, second.eventId, 3);

      assert.equal((await purgeExpiredEvidence(pool, NOW)).mailsCleared, 1);
      assert.equal((await purgeExpiredEvidence(pool, NOW)).mailsCleared, 0);
      const later = new Date(NOW.getTime() + 5 * DAY);
      assert.equal((await purgeExpiredEvidence(pool, later)).mailsCleared, 1);
      assert.equal((await purgeExpiredEvidence(pool, later)).mailsCleared, 0);
    }),
  );
});

test("a message that is still waiting for its decision keeps its text", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { mode: "shadow" });
      const waiting = await deliver(pool, feed.mail({ text: "A backlog message the worker has not reached yet, with enough words." }));
      await age(pool, waiting.eventId, 30);

      assert.equal((await purgeExpiredEvidence(pool, NOW)).mailsCleared, 0, "its mail.decide job is queued");
      assert.match(v.parse(NormalizedMail, (await storedMail(pool, waiting.eventId)).mail).text, /backlog message/);

      await pool.query("update jobs set status = 'leased', lease_owner = 'w', lease_until = now() + interval '1 minute' where kind = 'mail.decide'");
      assert.equal((await purgeExpiredEvidence(pool, NOW)).mailsCleared, 0, "nor while it is being decided");

      await pool.query("update jobs set status = 'done', lease_owner = null, lease_until = null where kind = 'mail.decide'");
      assert.equal((await purgeExpiredEvidence(pool, NOW)).mailsCleared, 1);
    }),
  );
});

test("captured enrollment test messages and unassigned mail with no text are handled too", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const captured = await captureTestMessage(pool, owner, { message: { ...normalizedMail(), text: "A test message the owner sent through the feed." } });
    const metadataOnly = await captureTestMessage(pool, owner, { mail: null, code: null });
    await age(pool, captured, 9);
    await age(pool, metadataOnly, 9);

    assert.equal((await purgeExpiredEvidence(pool, NOW)).mailsCleared, 1, "only the event that has mail is touched");
    assert.equal(v.parse(NormalizedMail, (await storedMail(pool, captured)).mail).text, "");
    assert.equal((await storedMail(pool, metadataOnly)).mail, null);
  });
});

test("a purge writes no audit event, whatever it removes", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const owner = await seedEvidence(pool);
      const feed = await seedFeed(pool, { mode: "shadow" });
      const delivery = await deliver(pool, feed.mail({ text: "A message that will be cleared along with the evidence below." }));
      await pool.query("update jobs set status = 'done' where kind = 'mail.decide'");
      await age(pool, delivery.eventId, 20);
      await expire(pool, owner.ids, daysAgo(1));

      const auditBefore = await countRows(pool, "select 1 from audit_events");
      const counts = await purgeExpiredEvidence(pool, NOW);
      assert.deepEqual(counts, { ...NOTHING_ELSE, evidenceRefs: 6, replayItems: 2, mailsCleared: 1 });
      assert.equal(await countRows(pool, "select 1 from audit_events"), auditBefore);
    }),
  );
});

test("a purge rolls back as a whole when one statement fails", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedEvidence(pool);
    await expire(pool, owner.ids, daysAgo(1));
    // A trigger that refuses the delete of evidence makes the second statement fail after the replay items were deleted.
    await pool.query("create function refuse_evidence_delete() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$");
    await pool.query("create trigger refuse_evidence_delete before delete on evidence_refs for each row execute function refuse_evidence_delete()");
    await assert.rejects(() => purgeExpiredEvidence(pool, NOW), /refused/);
    assert.equal(await countRows(pool, "select 1 from replay_items"), 2, "the replay items were not deleted without their evidence");
    assert.equal((await remaining(pool)).length, 6);
  });
});

test("the copy of the original text in a finished forward is cleared after seven days, and the audit proof of what was sent stays", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const effects: Record<string, string> = {};
    for (const status of ["sent", "failed", "suppressed", "cancelled", "pending", "authorized", "unknown"]) {
      effects[status] = (await seedEffect(pool, seed, { status })).effectId;
    }
    const recentlySent = (await seedEffect(pool, seed, { status: "sent" })).effectId;
    const before = (await pool.query("select id, payload, payload_hash from outbox_effects")).rows;
    await pool.query("update outbox_effects set updated_at = $1 where id <> $2", [daysAgo(MAIL_RETENTION_DAYS + 1), recentlySent]);
    await pool.query("update outbox_effects set updated_at = $1 where id = $2", [daysAgo(MAIL_RETENTION_DAYS - 1), recentlySent]);

    const counts = await purgeExpiredEvidence(pool, NOW);
    assert.equal(counts.payloadsCleared, 4, "sent, failed, suppressed and cancelled");

    const text = async (id: string) => (await pool.query<{ text: string }>("select payload ->> 'text' as text from outbox_effects where id = $1", [id])).rows[0]!.text;
    for (const finished of ["sent", "failed", "suppressed", "cancelled"]) assert.equal(await text(effects[finished]!), "", `${finished}: the text is gone`);
    for (const open of ["pending", "authorized", "unknown"]) assert.equal(await text(effects[open]!), BODY, `${open}: the payload is still needed`);
    assert.equal(await text(recentlySent), BODY, "a send inside the window keeps its text");

    // Everything else of the row is untouched: the recipient, the subject, the status and the hash of what was sent.
    const row = (await pool.query("select recipient, status, payload_hash, payload ->> 'subject' as subject from outbox_effects where id = $1", [effects.sent])).rows[0];
    const original = before.find((entry) => entry.id === effects.sent)!;
    assert.deepEqual([row.status, row.payload_hash, row.subject], ["sent", original.payload_hash, original.payload.subject]);

    assert.equal((await purgeExpiredEvidence(pool, NOW)).payloadsCleared, 0, "running again changes nothing");
    assert.equal((await purgeExpiredEvidence(pool, new Date(NOW.getTime() + 2 * DAY))).payloadsCleared, 1, "the recent one ages out in its turn");
  });
});

test("what the classifier wrote about a message is cleared after seven days from the decision and its stage attempt, and the categories stay", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const classification = { categories: ["invoice"], observations: ["Mentions the bank account IBAN DE00 1234"], abstain: false, reason: "The sender asks to pay EUR 640 to a new account." };
    const attempt = async (name: string, ageDays: number) => {
      const decisionId = (await seedEffect(pool, seed)).decisionId;
      const job = await enqueueJob(pool, { kind: "mail.decide", agentId: seed.agent.id, refId: randomUUID(), payload: { eventId: randomUUID() } });
      const id = randomUUID();
      await pool.query(
        `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result, updated_at)
         values ($1, $2, $3, 0, 'classify', 'platform-classify', $8, $4, $5, 'settled', $6::jsonb, $7)`,
        [id, job.id, seed.agent.id, `key-${name}`, "0".repeat(64), JSON.stringify(classification), daysAgo(ageDays), `classify-${id}`],
      );
      await pool.query("update decisions set classification = $2::jsonb, stage_attempt_id = $3, created_at = $4 where id = $1", [decisionId, JSON.stringify(classification), id, daysAgo(ageDays)]);
      return { id, decisionId };
    };
    const old = await attempt("old", MAIL_RETENTION_DAYS + 1);
    const recent = await attempt("recent", MAIL_RETENTION_DAYS - 1);

    const counts = await purgeExpiredEvidence(pool, NOW);
    assert.equal(counts.classificationsCleared, 2, "one decision and one stage attempt");
    const read = async (table: "decisions" | "stage_attempts", id: string) =>
      (await pool.query<{ value: typeof classification }>(`select ${table === "decisions" ? "classification" : "result"} as value from ${table} where id = $1`, [id])).rows[0]!.value;
    for (const cleared of [await read("decisions", old.decisionId), await read("stage_attempts", old.id)]) {
      assert.deepEqual(cleared, { categories: ["invoice"], observations: [], abstain: false, reason: CLEARED_REASON });
      assert.ok(!JSON.stringify(cleared).includes("IBAN") && !JSON.stringify(cleared).includes("640"));
    }
    assert.deepEqual(await read("decisions", recent.decisionId), classification, "inside the window nothing changes");
    assert.deepEqual(await read("stage_attempts", recent.id), classification);
    assert.equal((await purgeExpiredEvidence(pool, NOW)).classificationsCleared, 0, "idempotent");
  });
});

test("an invalid date is refused", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(() => purgeExpiredEvidence(pool, new Date("not a date")), TypeError);
  });
});

test("the retention window for mail is seven days", () => {
  assert.equal(MAIL_RETENTION_DAYS, 7);
});

test("the bare record of mail nobody owned is deleted after thirty days, and an owner's events never are", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { sender: "billing@vendor.example.com", mode: "shadow" });
      const owned = await deliver(pool, feed.mail({ messageId: "<owned-1@vendor.example.com>" }));
      const stranger = (id: string, status: string, ageDays: number) =>
        pool.query("insert into inbound_events (delivery_key, shared_address, status, content_hash, review_reason, received_at) values ($1, 'agent@agents.example.com', $2, $3, 'no_binding', $4)", [id, status, "0".repeat(64), daysAgo(ageDays)]);
      for (const status of ["unassigned", "contested", "rejected"]) await stranger(`old-${status}`, status, UNROUTED_RETENTION_DAYS + 1);
      await stranger("recent", "unassigned", UNROUTED_RETENTION_DAYS - 1);
      await pool.query("update inbound_events set received_at = $2 where id = $1", [owned.eventId, daysAgo(UNROUTED_RETENTION_DAYS + 5)]);
      await pool.query("update jobs set status = 'done' where kind = 'mail.decide'");
      const enrolled = (await pool.query("select count(*)::int as n from inbound_events where agent_id is null")).rows[0].n as number;
      assert.ok(enrolled >= 4);

      const counts = await purgeExpiredEvidence(pool, NOW);
      assert.equal(counts.unroutedDeleted, 3 + (enrolled - 5), "the three old strangers, and any old enrollment test message");
      const left = (await pool.query("select delivery_key from inbound_events where agent_id is null order by delivery_key")).rows.map((row) => row.delivery_key);
      assert.ok(left.includes("recent"), "a recent one stays");
      assert.ok(!left.some((key) => key.startsWith("old-")));
      assert.equal(await countRows(pool, "select 1 from inbound_events where id = $1", [owned.eventId]), 1, "an event that belongs to a skill stays however old");
      assert.equal((await purgeExpiredEvidence(pool, NOW)).unroutedDeleted, 0, "idempotent");
    }),
  );
});
