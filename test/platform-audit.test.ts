import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ensurePersonalAgent } from "../lib/platform/agents";
import { audit, redact } from "../lib/platform/audit";
import { withTransaction } from "../lib/platform/db";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();

test("redact drops mail content keys at any depth and in any letter case", () => {
  const detail = {
    keep: 1,
    text: "message body",
    Body: "x",
    nested: { excerpt: "quoted", RAW: "mime", ok: ["fine", { body: "deep", id: 7 }] },
    list: [{ text: "a", label: "b" }, "plain", 3, null],
    when: new Date(0),
    subject: "kept: a subject is not a body",
  };
  assert.deepEqual(redact(detail), {
    keep: 1,
    nested: { ok: ["fine", { id: 7 }] },
    list: [{ label: "b" }, "plain", 3, null],
    when: new Date(0),
    subject: "kept: a subject is not a body",
  });
  assert.equal(detail.text, "message body", "the input is not modified");
  assert.deepEqual(redact({}), {});
});

test("audit stores a redacted detail with the agent, actor, operation, and target", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, `owner-${randomUUID()}`);
    const target = randomUUID();
    await audit(pool, {
      agentId: agent.id,
      actor: "owner:abc",
      operation: "thing.change",
      target,
      detail: { count: 2, list: ["a", "b"], text: "must not be stored", inner: { body: "nor this", keep: true } },
    });
    const { rows } = await pool.query("select agent_id, actor, operation, target, detail, created_at from audit_events");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agent_id, agent.id);
    assert.equal(rows[0].actor, "owner:abc");
    assert.equal(rows[0].operation, "thing.change");
    assert.equal(rows[0].target, target);
    assert.deepEqual(rows[0].detail, { count: 2, list: ["a", "b"], inner: { keep: true } });
    assert.ok(rows[0].created_at instanceof Date);
  });
});

test("audit allows a platform-wide event with no agent, target, or detail", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await audit(pool, { agentId: null, actor: "operator", operation: "platform.note" });
    const { rows } = await pool.query("select agent_id, target, detail from audit_events");
    assert.deepEqual(rows, [{ agent_id: null, target: null, detail: {} }]);
  });
});

test("audit rejects a blank actor or operation and a deleted agent id", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(audit(pool, { agentId: null, actor: " ", operation: "x" }), /needs an actor/);
    await assert.rejects(audit(pool, { agentId: null, actor: "a", operation: "" }), /needs an operation/);
    await assert.rejects(audit(pool, { agentId: randomUUID(), actor: "a", operation: "x" }), /audit_events_agent_id_fkey/);
    assert.equal((await pool.query("select count(*)::int as n from audit_events")).rows[0].n, 0);
  });
});

test("audit in a caller's transaction is atomic with it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(
      withTransaction(pool, async (tx) => {
        await audit(tx, { agentId: null, actor: "a", operation: "rolled.back" });
        throw new Error("abort");
      }),
      /abort/,
    );
    assert.equal((await pool.query("select count(*)::int as n from audit_events")).rows[0].n, 0);
  });
});
