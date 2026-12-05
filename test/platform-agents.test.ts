import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { AgentNotFoundError, bumpAgentRevision, ensurePersonalAgent, getAgent, getAgentByOwner, syncLegacySkills } from "../lib/platform/agents";
import { isUuid } from "../lib/platform/contracts";
import { inTransaction, withTransaction } from "../lib/platform/db";
import { createEmailSkill, getSkill } from "../lib/platform/skills";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();
const owner = () => `owner-${randomUUID()}`;

test("isUuid accepts uuids and rejects everything else", () => {
  assert.equal(isUuid(randomUUID()), true);
  assert.equal(isUuid(randomUUID().toUpperCase()), true);
  for (const value of ["", "not-a-uuid", "123", randomUUID() + "x", null, undefined, 7, {}]) assert.equal(isUuid(value), false, String(value));
});

// ---------------------------------------------------------------------------------------------------------------
// ensurePersonalAgent, getAgentByOwner, getAgent

test("ensurePersonalAgent provisions an agent once and keeps its name", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const ownerId = owner();
    const first = await ensurePersonalAgent(pool, ownerId, "  Asha's agent ");
    assert.equal(first.ownerId, ownerId);
    assert.equal(first.displayName, "Asha's agent");
    assert.equal(first.revision, 0);
    assert.ok(first.createdAt instanceof Date);

    const again = await ensurePersonalAgent(pool, ownerId, "A different name");
    assert.deepEqual(again, first);

    const defaulted = await ensurePersonalAgent(pool, owner());
    assert.equal(defaulted.displayName, "Personal agent");
    assert.notEqual(defaulted.id, first.id);
  });
});

test("ensurePersonalAgent rejects a blank owner and a bad display name", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(ensurePersonalAgent(pool, "  "), /owner id is required/);
    await assert.rejects(ensurePersonalAgent(pool, owner(), " "), /display name must be 1 to 80/);
    await assert.rejects(ensurePersonalAgent(pool, owner(), "x".repeat(81)), /display name must be 1 to 80/);
    assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 0);
  });
});

test("twenty concurrent first uses of one owner produce one agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const ownerId = owner();
    const agents = await Promise.all(Array.from({ length: 20 }, () => ensurePersonalAgent(pool, ownerId)));
    assert.equal(new Set(agents.map((agent) => agent.id)).size, 1);
    assert.equal((await pool.query("select count(*)::int as n from personal_agents where owner_id = $1", [ownerId])).rows[0].n, 1);
  });
});

test("agents resolve by owner and by id, and an unknown or malformed id is null", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, owner());
    assert.deepEqual(await getAgentByOwner(pool, agent.ownerId), agent);
    assert.deepEqual(await getAgent(pool, agent.id), agent);
    assert.equal(await getAgentByOwner(pool, owner()), null);
    assert.equal(await getAgent(pool, randomUUID()), null);
    assert.equal(await getAgent(pool, "not-a-uuid"), null);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// bumpAgentRevision

test("bumpAgentRevision advances the revision and records who changed what", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, owner());
    assert.equal(await bumpAgentRevision(pool, agent.id, { kind: "test.one", detail: 1 }, "owner:a"), 1);
    assert.equal(await bumpAgentRevision(pool, agent.id, { kind: "test.two" }, "owner:b"), 2);
    assert.equal((await getAgent(pool, agent.id))!.revision, 2);
    const { rows } = await pool.query("select revision, change, actor from agent_revisions where agent_id = $1 order by revision", [agent.id]);
    assert.deepEqual(rows, [
      { revision: 1, change: { kind: "test.one", detail: 1 }, actor: "owner:a" },
      { revision: 2, change: { kind: "test.two" }, actor: "owner:b" },
    ]);
  });
});

test("concurrent bumps produce gapless revisions", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, owner());
    const revisions = await Promise.all(Array.from({ length: 12 }, (_, index) => bumpAgentRevision(pool, agent.id, { kind: "test", index }, "owner")));
    assert.deepEqual([...revisions].sort((a, b) => a - b), Array.from({ length: 12 }, (_, index) => index + 1));
    assert.equal((await pool.query("select count(*)::int as n from agent_revisions")).rows[0].n, 12);
  });
});

test("bumpAgentRevision for an unknown agent throws and writes nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(bumpAgentRevision(pool, randomUUID(), { kind: "test" }, "owner"), AgentNotFoundError);
    assert.equal((await pool.query("select count(*)::int as n from agent_revisions")).rows[0].n, 0);
  });
});

test("bumpAgentRevision joins the caller's transaction and rolls back with it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, owner());
    await assert.rejects(
      withTransaction(pool, async (tx) => {
        assert.equal(await bumpAgentRevision(tx, agent.id, { kind: "test" }, "owner"), 1);
        throw new Error("abort");
      }),
      /abort/,
    );
    assert.equal((await getAgent(pool, agent.id))!.revision, 0);
    assert.equal((await pool.query("select count(*)::int as n from agent_revisions")).rows[0].n, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// syncLegacySkills

test("syncLegacySkills mirrors procedures as browser_legacy skills and is idempotent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, owner());
    const procedures = [
      { id: "proc-a", title: "Download statement", goal: "Download the monthly statement." },
      { id: "proc-b", title: "File expenses", goal: "File this week's expenses." },
    ];
    const first = await syncLegacySkills(pool, agent.id, procedures);
    assert.deepEqual(first.map((skill) => [skill.legacyProcedureId, skill.title, skill.goal, skill.kind, skill.agentId]), [
      ["proc-a", "Download statement", "Download the monthly statement.", "browser_legacy", agent.id],
      ["proc-b", "File expenses", "File this week's expenses.", "browser_legacy", agent.id],
    ]);

    const second = await syncLegacySkills(pool, agent.id, procedures);
    assert.deepEqual(second, first, "an unchanged sync returns the same rows and does not rewrite them (updated_at is stable)");
    assert.equal((await pool.query("select count(*)::int as n from skills")).rows[0].n, 2);
  });
});

test("syncLegacySkills refreshes a changed title or goal and never deletes", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, owner());
    const [a, b] = await syncLegacySkills(pool, agent.id, [
      { id: "proc-a", title: "Old title", goal: "Old goal" },
      { id: "proc-b", title: "Keep", goal: "Keep goal" },
    ]);
    const [refreshed] = await syncLegacySkills(pool, agent.id, [{ id: "proc-a", title: "New title", goal: "New goal" }]);
    assert.equal(refreshed!.id, a!.id, "the same skill row is updated in place");
    assert.equal(refreshed!.title, "New title");
    assert.equal(refreshed!.goal, "New goal");
    assert.ok(refreshed!.updatedAt > a!.updatedAt);
    assert.equal((await getSkill(pool, agent.id, b!.id))!.title, "Keep", "procedures left out of a sync are untouched");

    assert.deepEqual(await syncLegacySkills(pool, agent.id, []), []);
    assert.equal((await pool.query("select count(*)::int as n from skills")).rows[0].n, 2);
  });
});

test("syncLegacySkills keeps agents apart and leaves email skills alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const one = await ensurePersonalAgent(pool, owner());
    const two = await ensurePersonalAgent(pool, owner());
    const email = await createEmailSkill(pool, one.id, { title: "Invoices", goal: "Route invoices." }, "owner");
    const [forOne] = await syncLegacySkills(pool, one.id, [{ id: "shared-proc", title: "One's", goal: "g" }]);
    const [forTwo] = await syncLegacySkills(pool, two.id, [{ id: "shared-proc", title: "Two's", goal: "g" }]);
    assert.notEqual(forOne!.id, forTwo!.id);
    assert.equal((await getSkill(pool, one.id, forOne!.id))!.title, "One's");
    assert.equal(await getSkill(pool, one.id, forTwo!.id), null);
    assert.equal((await getSkill(pool, one.id, email.id))!.title, "Invoices");
  });
});

test("syncLegacySkills rejects duplicate or blank procedure ids", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, owner());
    await assert.rejects(
      syncLegacySkills(pool, agent.id, [{ id: "p", title: "a", goal: "a" }, { id: "p", title: "b", goal: "b" }]),
      /Procedure id "p" appears more than once/,
    );
    await assert.rejects(syncLegacySkills(pool, agent.id, [{ id: " ", title: "a", goal: "a" }]), /needs an id/);
    assert.equal((await pool.query("select count(*)::int as n from skills")).rows[0].n, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// inTransaction

test("inTransaction opens a transaction for a pool and commits it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await inTransaction(pool, async (tx) => {
      await tx.query("insert into personal_agents (owner_id, display_name) values ('a', 'A')");
      assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 0, "uncommitted work is invisible to other connections");
    });
    assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 1);
  });
});

test("inTransaction rolls a pool transaction back when fn throws", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(
      inTransaction(pool, async (tx) => {
        await tx.query("insert into personal_agents (owner_id, display_name) values ('a', 'A')");
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 0);
  });
});

test("inTransaction joins a client's transaction instead of opening its own", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(
      withTransaction(pool, async (client) => {
        await inTransaction(client, async (tx) => {
          assert.equal(tx, client);
          await tx.query("insert into personal_agents (owner_id, display_name) values ('a', 'A')");
        });
        throw new Error("outer rollback");
      }),
      /outer rollback/,
    );
    assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 0, "the caller's rollback undid the joined work");
  });
});
