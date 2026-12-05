import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import type { PersonalAgent } from "../lib/platform/agents";
import {
  activateConnection,
  ConnectionNotFoundError,
  ConnectionStateError,
  createConnection,
  getConnection,
  listConnections,
  revokeConnection,
} from "../lib/platform/connections";
import { withTransaction } from "../lib/platform/db";
import { completeJob, enqueueJob, leaseJobs } from "../lib/platform/jobs";
import { createEmailSkill } from "../lib/platform/skills";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const ACTOR = "owner:test";

const connect = (pool: pg.Pool, agent: PersonalAgent, overrides: Record<string, unknown> = {}) =>
  createConnection(pool, agent.id, { vendor: "composio_connect", accountLabel: "Work Gmail", ...overrides } as never, ACTOR);

/** An email skill with a research run that reads Gmail through `connectionId`, and a queued acquire job for the run. */
async function seedAcquire(pool: pg.Pool, agent: PersonalAgent, connectionId: string, skillId?: string) {
  const skill = skillId ? { id: skillId } : await createEmailSkill(pool, agent.id, { title: "Invoices", goal: "Route invoices." }, ACTOR);
  await pool.query("insert into evidence_sources (agent_id, skill_id, kind, connection_id, query) values ($1, $2, 'gmail', $3, '{}'::jsonb)", [agent.id, skill.id, connectionId]);
  const { rows } = await pool.query<{ id: string }>("insert into research_runs (agent_id, skill_id, status) values ($1, $2, 'acquiring') returning id", [agent.id, skill.id]);
  const runId = rows[0]!.id;
  const job = await enqueueJob(pool, { kind: "research.acquire", agentId: agent.id, refId: runId, payload: { runId } });
  return { skillId: skill.id, runId, jobId: job.id };
}

const statusOf = async (pool: pg.Pool, jobId: string) => (await pool.query("select status from jobs where id = $1", [jobId])).rows[0].status as string;

// ---------------------------------------------------------------------------------------------------------------
// createConnection, getConnection, listConnections

test("createConnection starts a pending connection and audits it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const connection = await connect(pool, agent, {
      accountLabel: "  Work Gmail ", mailbox: "  Asha@Example.COM ", scope: { toolkit: "gmail" }, secretRef: "COMPOSIO_CONSUMER_KEY",
    });
    assert.equal(connection.agentId, agent.id);
    assert.equal(connection.vendor, "composio_connect");
    assert.equal(connection.accountLabel, "Work Gmail");
    assert.equal(connection.mailbox, "asha@example.com");
    assert.equal(connection.status, "pending");
    assert.deepEqual(connection.scope, { toolkit: "gmail" });
    assert.equal(connection.secretRef, "COMPOSIO_CONSUMER_KEY");
    assert.equal(connection.revokedAt, null);

    const bare = await connect(pool, agent);
    assert.deepEqual([bare.mailbox, bare.scope, bare.secretRef], [null, {}, null]);

    const events = await pool.query("select operation, target, detail from audit_events where operation = 'connection.create' order by created_at");
    assert.equal(events.rows.length, 2);
    assert.deepEqual(events.rows[0].detail, { vendor: "composio_connect" });
    assert.equal(events.rows[0].target, connection.id);
  });
});

test("createConnection rejects bad input and anything that looks like a pasted credential", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await assert.rejects(connect(pool, agent, { vendor: "imap" }), /Invalid type/);
    await assert.rejects(connect(pool, agent, { accountLabel: " " }), /Invalid length/);
    await assert.rejects(connect(pool, agent, { mailbox: "not an address" }), /Invalid email/);
    await assert.rejects(connect(pool, agent, { secretRef: "ck_live key with spaces" }), /secret reference must be a name/);
    await assert.rejects(connect(pool, agent, { secretRef: '"quoted"' }), /secret reference must be a name/);
    await assert.rejects(connect(pool, agent, { secretRef: "x".repeat(201) }), /secret reference must be a name/);
    await assert.rejects(connect(pool, agent, { token: "abc" }), /token/);
    assert.equal((await pool.query("select count(*)::int as n from connections")).rows[0].n, 0);
  });
});

test("connections are read only by their owner; malformed ids are not found", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const first = await connect(pool, alice, { accountLabel: "First" });
    const second = await connect(pool, alice, { accountLabel: "Second" });
    const bobs = await connect(pool, bob, { accountLabel: "Bob's" });

    assert.deepEqual(await getConnection(pool, alice.id, first.id), first);
    assert.equal(await getConnection(pool, bob.id, first.id), null);
    assert.equal(await getConnection(pool, alice.id, "not-a-uuid"), null);
    assert.equal(await getConnection(pool, alice.id, randomUUID()), null);
    assert.deepEqual((await listConnections(pool, alice.id)).map((connection) => connection.id), [second.id, first.id], "newest first");
    assert.deepEqual((await listConnections(pool, bob.id)).map((connection) => connection.id), [bobs.id]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// activateConnection

test("activateConnection activates a pending connection with its account, and can refresh it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const pending = await connect(pool, agent, { accountLabel: "Connecting…" });
    const active = await activateConnection(pool, agent.id, pending.id, { accountLabel: " Asha (work) ", mailbox: "Asha@Example.com" }, ACTOR);
    assert.equal(active.status, "active");
    assert.equal(active.accountLabel, "Asha (work)");
    assert.equal(active.mailbox, "asha@example.com");
    assert.equal(active.revokedAt, null);
    assert.ok(active.updatedAt >= pending.updatedAt);

    const refreshed = await activateConnection(pool, agent.id, pending.id, { accountLabel: "Asha", mailbox: null }, ACTOR);
    assert.deepEqual([refreshed.status, refreshed.accountLabel, refreshed.mailbox], ["active", "Asha", null]);
    const events = await pool.query("select detail from audit_events where operation = 'connection.activate' order by created_at");
    assert.deepEqual(events.rows.map((row) => row.detail), [{ vendor: "composio_connect", mailbox: "asha@example.com" }, { vendor: "composio_connect", mailbox: null }]);
  });
});

test("activateConnection rejects revoked, unknown, foreign, and malformed connections, and bad accounts", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const connection = await connect(pool, alice);
    const account = { accountLabel: "Work", mailbox: null };
    await assert.rejects(activateConnection(pool, bob.id, connection.id, account, "owner:bob"), ConnectionNotFoundError);
    await assert.rejects(activateConnection(pool, alice.id, randomUUID(), account, ACTOR), ConnectionNotFoundError);
    await assert.rejects(activateConnection(pool, alice.id, "not-a-uuid", account, ACTOR), ConnectionNotFoundError);
    await assert.rejects(activateConnection(pool, alice.id, connection.id, { accountLabel: "", mailbox: null }, ACTOR), /Invalid length/);
    await assert.rejects(activateConnection(pool, alice.id, connection.id, { accountLabel: "Work", mailbox: "nope" }, ACTOR), /Invalid email/);
    assert.equal((await getConnection(pool, alice.id, connection.id))!.status, "pending");

    await revokeConnection(pool, alice.id, connection.id, ACTOR);
    await assert.rejects(activateConnection(pool, alice.id, connection.id, account, ACTOR), (error) => error instanceof ConnectionStateError && /revoked connection cannot be activated again/.test(error.message));
    assert.equal((await getConnection(pool, alice.id, connection.id))!.status, "revoked");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// revokeConnection

test("revokeConnection marks the connection revoked, cancels its acquire jobs, and audits", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const connection = await activateConnection(pool, agent.id, (await connect(pool, agent)).id, { accountLabel: "Work", mailbox: null }, ACTOR);
    const queued = await seedAcquire(pool, agent, connection.id);
    const leased = await seedAcquire(pool, agent, connection.id);
    await pool.query("update jobs set status = 'leased', lease_owner = 'w', lease_until = now() + interval '1 minute' where id = $1", [leased.jobId]);
    const finished = await seedAcquire(pool, agent, connection.id);
    await pool.query("update jobs set status = 'done' where id = $1", [finished.jobId]);

    const result = await revokeConnection(pool, agent.id, connection.id, ACTOR);
    assert.equal(result.connection.status, "revoked");
    assert.ok(result.connection.revokedAt instanceof Date);
    assert.deepEqual([...result.cancelledRunIds].sort(), [queued.runId, leased.runId].sort());
    assert.equal(await statusOf(pool, queued.jobId), "cancelled");
    assert.equal(await statusOf(pool, leased.jobId), "cancelled");
    assert.equal(await statusOf(pool, finished.jobId), "done", "finished work is not rewritten");
    assert.equal(await completeJob(pool, { id: leased.jobId, leaseOwner: "w", attempts: 0 }), false, "the worker holding a cancelled acquire has lost its lease");
    assert.deepEqual(await getConnection(pool, agent.id, connection.id), result.connection);

    const events = await pool.query("select detail from audit_events where operation = 'connection.revoke'");
    assert.deepEqual(events.rows, [{ detail: { vendor: "composio_connect", cancelledJobs: 2 } }]);
  });
});

test("revokeConnection leaves other connections, other job kinds, and other agents' jobs alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const revoked = await connect(pool, alice);
    const kept = await connect(pool, alice, { accountLabel: "Other mailbox" });
    const bobsConnection = await connect(pool, bob);

    const target = await seedAcquire(pool, alice, revoked.id);
    const otherConnection = await seedAcquire(pool, alice, kept.id);
    const bobs = await seedAcquire(pool, bob, bobsConnection.id);
    const batch = await enqueueJob(pool, { kind: "research.evidence", agentId: alice.id, refId: `${target.runId}:0`, payload: { runId: target.runId, batchIndex: 0, evidenceIds: [randomUUID()] } });

    const result = await revokeConnection(pool, alice.id, revoked.id, ACTOR);
    assert.deepEqual(result.cancelledRunIds, [target.runId]);
    assert.equal(await statusOf(pool, target.jobId), "cancelled");
    assert.equal(await statusOf(pool, otherConnection.jobId), "queued");
    assert.equal(await statusOf(pool, bobs.jobId), "queued");
    assert.equal(await statusOf(pool, batch.id), "queued", "evidence batches read stored excerpts, not the mailbox");
    assert.equal((await getConnection(pool, alice.id, kept.id))!.status, "pending");
    assert.equal((await getConnection(pool, bob.id, bobsConnection.id))!.status, "pending");
  });
});

test("revokeConnection of a connection with no research jobs just revokes it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const connection = await connect(pool, agent);
    const result = await revokeConnection(pool, agent.id, connection.id, ACTOR);
    assert.deepEqual(result.cancelledRunIds, []);
    assert.equal(result.connection.status, "revoked");
  });
});

test("revoking twice changes nothing the second time", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const connection = await connect(pool, agent);
    const first = await revokeConnection(pool, agent.id, connection.id, ACTOR);
    const second = await revokeConnection(pool, agent.id, connection.id, ACTOR);
    assert.deepEqual(second.connection, first.connection, "revoked_at is not moved");
    assert.deepEqual(second.cancelledRunIds, []);
    assert.equal((await pool.query("select count(*)::int as n from audit_events where operation = 'connection.revoke'")).rows[0].n, 1);
  });
});

test("one agent cannot revoke another's connection, and nothing is cancelled", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const connection = await connect(pool, alice);
    const acquire = await seedAcquire(pool, alice, connection.id);
    await assert.rejects(revokeConnection(pool, bob.id, connection.id, "owner:bob"), ConnectionNotFoundError);
    await assert.rejects(revokeConnection(pool, alice.id, "not-a-uuid", ACTOR), ConnectionNotFoundError);
    await assert.rejects(revokeConnection(pool, alice.id, randomUUID(), ACTOR), ConnectionNotFoundError);
    assert.equal((await getConnection(pool, alice.id, connection.id))!.status, "pending");
    assert.equal(await statusOf(pool, acquire.jobId), "queued");
  });
});

test("revokeConnection joins a caller's transaction and rolls back with it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const connection = await connect(pool, agent);
    const acquire = await seedAcquire(pool, agent, connection.id);
    await assert.rejects(
      withTransaction(pool, async (tx) => {
        await revokeConnection(tx, agent.id, connection.id, ACTOR);
        throw new Error("outer rollback");
      }),
      /outer rollback/,
    );
    assert.equal((await getConnection(pool, agent.id, connection.id))!.status, "pending");
    assert.equal(await statusOf(pool, acquire.jobId), "queued");
    assert.equal((await leaseJobs(pool, { owner: "w", kinds: ["research.acquire"], limit: 5, leaseMs: 1000 })).length, 1);
  });
});
