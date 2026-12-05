import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import {
  ActivationMode,
  AuthoringState,
  ConnectionStatus,
  ConnectionVendor,
  DecisionAction,
  EffectAttemptStatus,
  EffectStatus,
  EvidenceCohort,
  EvidenceSourceKind,
  InboundStatus,
  JobKind,
  JobStatus,
  ObservedBasis,
  ReplayKind,
  ResearchStatus,
  SkillKind,
  SourceKind,
  StageAttemptStatus,
  StageName,
  SubagentStageName,
} from "../lib/platform/contracts";
import { migrate } from "../lib/platform/db";
import { migrations } from "../lib/platform/migrations";
import { sha256Hex } from "../lib/platform/digest";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();
const migrationNames = migrations.map((migration) => migration.name);

// ---------------------------------------------------------------------------------------------------------------
// Fixtures

type Id = { id: string };

async function insertId(pool: pg.Pool, sql: string, values: unknown[]): Promise<string> {
  return (await pool.query<Id>(sql, values)).rows[0]!.id;
}

const seedAgent = (pool: pg.Pool) =>
  insertId(pool, "insert into personal_agents (owner_id, display_name) values ($1, 'Agent') returning id", [`owner-${randomUUID()}`]);

const seedSkill = (pool: pg.Pool, agentId: string, kind = "email_triage") =>
  insertId(
    pool,
    "insert into skills (agent_id, kind, title, goal, legacy_procedure_id) values ($1, $2, 'Triage', 'Route mail', $3) returning id",
    [agentId, kind, kind === "browser_legacy" ? `proc-${randomUUID()}` : null],
  );

const seedRun = (pool: pg.Pool, agentId: string, skillId: string) =>
  insertId(pool, "insert into research_runs (agent_id, skill_id) values ($1, $2) returning id", [agentId, skillId]);

const FINANCE = [{ id: "finance", address: "finance@example.com", label: "Finance", source: "owner" }];

async function seedVersion(pool: pg.Pool, agentId: string, skillId: string, options: { runId?: string; version?: number; recipients?: unknown } = {}) {
  const runId = options.runId ?? (await seedRun(pool, agentId, skillId));
  return insertId(
    pool,
    `insert into skill_versions (skill_id, agent_id, version, manual, recipients, skill_md, evaluator_version, research_run_id, capability_revision, digest, approved_by)
     values ($1, $2, $3, '{}'::jsonb, $4::jsonb, '# Manual', 'policy-1', $5, 0, $6, 'owner') returning id`,
    [skillId, agentId, options.version ?? 1, JSON.stringify(options.recipients ?? FINANCE), runId, sha256Hex(randomUUID())],
  );
}

/** An agent with one skill, one run, and one approved version. */
async function seedApproved(pool: pg.Pool) {
  const agentId = await seedAgent(pool);
  const skillId = await seedSkill(pool, agentId);
  const runId = await seedRun(pool, agentId, skillId);
  const versionId = await seedVersion(pool, agentId, skillId, { runId });
  return { agentId, skillId, runId, versionId };
}

async function seedBinding(pool: pg.Pool, agentId: string, skillId: string, identity = `list:${randomUUID()}`, enabled = true) {
  return insertId(
    pool,
    `insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind, enabled)
     values ($1, $2, 'agent@agents.example.com', $3, 'list', $4) returning id`,
    [agentId, skillId, identity, enabled],
  );
}

type Approved = Awaited<ReturnType<typeof seedApproved>>;

async function seedAdmittedEvent(pool: pg.Pool, approved: Approved, overrides: { generation?: number; mode?: string } = {}) {
  const bindingId = await seedBinding(pool, approved.agentId, approved.skillId);
  return {
    bindingId,
    eventId: await insertId(
      pool,
      `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
       values ($1, 'agent@agents.example.com', 'list:x', $2, $3, $4, $5, $6, $7, 'admitted', $8, '{}'::jsonb) returning id`,
      [randomUUID(), bindingId, approved.agentId, approved.skillId, approved.versionId, overrides.generation ?? 1, overrides.mode ?? "shadow", sha256Hex("c")],
    ),
  };
}

async function rejectsWith(promise: Promise<unknown>, expected: { code: string; constraint?: string; message?: RegExp }) {
  await assert.rejects(promise, (error: unknown) => {
    const failure = error as pg.DatabaseError;
    assert.equal(failure.code, expected.code, `expected SQLSTATE ${expected.code}, got ${failure.code}: ${failure.message}`);
    if (expected.constraint) assert.equal(failure.constraint, expected.constraint);
    if (expected.message) assert.match(failure.message, expected.message);
    return true;
  });
}

/** A pool on a fresh schema that has not been migrated, for testing the runner itself. */
async function withBlankSchema(parent: pg.Pool, fn: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `t_blank_${randomUUID().replaceAll("-", "")}`;
  await parent.query(`create schema ${schema}`);
  const pool = new pg.Pool({ connectionString: testDatabaseUrl(), options: `-c search_path=${schema}` });
  try {
    await fn(pool);
  } finally {
    await pool.end();
    await parent.query(`drop schema ${schema} cascade`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Migration runner

test("migrate is idempotent and records each migration once", { skip }, async () => {
  await withTestSchema(async (parent) => {
    await withBlankSchema(parent, async (pool) => {
      assert.deepEqual(await migrate(pool), migrationNames);
      assert.deepEqual(await migrate(pool), []);
      assert.deepEqual(await migrate(pool), []);
      const rows = await pool.query("select name, applied_at from platform_migrations");
      assert.deepEqual(rows.rows.map((row) => row.name), migrationNames);
      assert.ok(rows.rows[0].applied_at instanceof Date);
    });
  });
});

test("withTestSchema hands out a migrated schema that is isolated from other callers", { skip }, async () => {
  let first: string | undefined;
  await withTestSchema(async (pool) => {
    first = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    assert.match(first, /^t_[0-9a-f]{32}$/);
    assert.equal((await pool.query("select count(*)::int as n from platform_migrations")).rows[0].n, migrationNames.length);
    await pool.query("insert into personal_agents (owner_id, display_name) values ('isolated', 'A')");
  });
  await withTestSchema(async (pool) => {
    assert.notEqual((await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema, first);
    assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 0);
  });
  const admin = new pg.Pool({ connectionString: testDatabaseUrl() });
  try {
    const leftover = await admin.query("select 1 from pg_namespace where nspname = $1", [first]);
    assert.equal(leftover.rowCount, 0, "the schema is dropped after the callback");
  } finally {
    await admin.end();
  }
});

test("withTestSchema drops the schema and rethrows when the callback fails", { skip }, async () => {
  let schema: string | undefined;
  await assert.rejects(
    withTestSchema(async (pool) => {
      schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
      throw new Error("callback failed");
    }),
    /callback failed/,
  );
  const admin = new pg.Pool({ connectionString: testDatabaseUrl() });
  try {
    assert.equal((await admin.query("select 1 from pg_namespace where nspname = $1", [schema])).rowCount, 0);
  } finally {
    await admin.end();
  }
});

test("concurrent migrators apply each migration exactly once", { skip }, async () => {
  await withTestSchema(async (parent) => {
    await withBlankSchema(parent, async (pool) => {
      const results = await Promise.all(Array.from({ length: 8 }, () => migrate(pool)));
      assert.equal(results.filter((applied) => applied.length === migrationNames.length).length, 1, "exactly one migrator applied them");
      assert.equal(results.filter((applied) => applied.length === 0).length, 7);
      assert.equal((await pool.query("select count(*)::int as n from platform_migrations")).rows[0].n, migrationNames.length);
      assert.equal((await pool.query("select count(*)::int as n from platform_controls")).rows[0].n, 1);
    });
  });
});

test("concurrent migrators on separate pools serialize on the advisory lock", { skip }, async () => {
  await withTestSchema(async (parent) => {
    await withBlankSchema(parent, async (first) => {
      const schema = (await first.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
      const second = new pg.Pool({ connectionString: testDatabaseUrl(), options: `-c search_path=${schema}` });
      try {
        const results = await Promise.all([migrate(first), migrate(second), migrate(first), migrate(second)]);
        assert.deepEqual(results.flat(), migrationNames);
      } finally {
        await second.end();
      }
    });
  });
});

test("a failing migration rolls back completely, is not recorded, and names itself", { skip }, async () => {
  await withTestSchema(async (parent) => {
    await withBlankSchema(parent, async (pool) => {
      const list = [
        { name: "001_first", sql: "create table first_table (id int)" },
        { name: "002_broken", sql: "create table second_table (id int); select 1 / 0" },
        { name: "003_never", sql: "create table third_table (id int)" },
      ];
      await assert.rejects(migrate(pool, list), /Platform migration 002_broken failed: division by zero/);
      const tables = await pool.query("select table_name from information_schema.tables where table_schema = current_schema() order by 1");
      assert.deepEqual(tables.rows.map((row) => row.table_name), ["first_table", "platform_migrations"]);
      assert.deepEqual((await pool.query("select name from platform_migrations")).rows.map((row) => row.name), ["001_first"]);
      assert.deepEqual(await migrate(pool, [list[0]!]), []);
    });
  });
});

test("migrate applies migrations in order and rejects misordered or badly named lists before touching the database", { skip }, async () => {
  await withTestSchema(async (parent) => {
    await withBlankSchema(parent, async (pool) => {
      const applied = await migrate(pool, [
        { name: "001_a", sql: "create table a (id int primary key)" },
        { name: "002_b", sql: "create table b (id int references a (id))" },
      ]);
      assert.deepEqual(applied, ["001_a", "002_b"]);
      await assert.rejects(migrate(pool, [{ name: "002_b", sql: "select 1" }, { name: "001_a", sql: "select 1" }]), /strictly ascending order/);
      await assert.rejects(migrate(pool, [{ name: "001_a", sql: "select 1" }, { name: "001_a", sql: "select 1" }]), /strictly ascending order/);
      await assert.rejects(migrate(pool, [{ name: "init", sql: "select 1" }]), /Invalid platform migration name "init"/);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Schema shape

test("every table in the specification exists", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const expected = [
      "activations", "agent_revisions", "audit_events", "connections", "decisions", "effect_attempts", "evidence_refs",
      "evidence_sources", "inbound_events", "jobs", "outbox_effects", "personal_agents", "platform_controls",
      "platform_migrations", "replay_items", "research_runs", "send_counters", "skill_versions", "skills",
      "stage_attempts", "subagent_attachments", "trigger_bindings",
    ];
    // The personal layer's tables (migration 004) are checked in platform-personal-schema.test.ts; this list is the platform's own.
    const personal = new Set([
      "agent_memories", "agent_schedules", "email_challenges", "owner_notices", "owner_profile_fields", "owner_settings",
      "owner_summaries", "owner_turns", "skill_recalls",
    ]);
    const tables = await pool.query("select table_name from information_schema.tables where table_schema = current_schema() order by 1");
    assert.deepEqual(tables.rows.map((row) => row.table_name).filter((name) => !personal.has(name)), expected);
  });
});

test("platform_controls is seeded with the outbound stop off", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const rows = await pool.query("select key, value from platform_controls");
    assert.deepEqual(rows.rows, [{ key: "outbound_disabled", value: false }]);
  });
});

test("the agent-scoped indexes named in the specification exist", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const definitions = (await pool.query<{ indexdef: string }>("select indexdef from pg_indexes where schemaname = current_schema()")).rows.map((row) => row.indexdef);
    const has = (pattern: RegExp) => assert.ok(definitions.some((definition) => pattern.test(definition)), `missing index: ${pattern}`);
    has(/ON \S*\.?jobs USING btree \(status, run_after\)/);
    has(/ON \S*\.?decisions USING btree \(agent_id, created_at DESC\)/);
    has(/ON \S*\.?inbound_events USING btree \(agent_id, received_at DESC\)/);
    has(/UNIQUE INDEX trigger_bindings_enabled_source_key .*\(shared_address, source_identity\) WHERE enabled/);
    has(/UNIQUE INDEX subagent_attachments_active_template_key .*\(agent_id, template_id\) WHERE \(removed_at IS NULL\)/);
  });
});

test("enum check constraints mirror the contract enums exactly", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const checks = async (table: string) =>
      (await pool.query<{ def: string }>(
        `select pg_get_constraintdef(c.oid) as def from pg_constraint c join pg_class t on t.oid = c.conrelid
         where c.contype = 'c' and t.relname = $1 and t.relnamespace = current_schema()::regnamespace`,
        [table],
      )).rows.map((row) => row.def).join("\n");
    const literals = (body: string) => [...body.matchAll(/'([^']+)'::text/g)].map((match) => match[1]!).sort();
    const column = (name: string) => new RegExp(`\\(?${name} = ANY \\(ARRAY\\[(.*?)\\]\\)`);
    const cases: [string, RegExp, readonly string[]][] = [
      ["skills", column("kind"), SkillKind.options],
      ["skills", column("authoring_state"), AuthoringState.options],
      ["activations", column("mode"), ActivationMode.options],
      ["decisions", column("mode"), ActivationMode.options],
      ["inbound_events", column("mode"), ActivationMode.options],
      ["research_runs", column("status"), ResearchStatus.options],
      ["jobs", column("kind"), JobKind.options],
      ["jobs", column("status"), JobStatus.options],
      ["outbox_effects", column("status"), EffectStatus.options],
      ["effect_attempts", column("status"), EffectAttemptStatus.options],
      ["decisions", column("action"), DecisionAction.options],
      ["inbound_events", column("status"), InboundStatus.options],
      ["connections", column("vendor"), ConnectionVendor.options],
      ["connections", column("status"), ConnectionStatus.options],
      ["evidence_sources", column("kind"), EvidenceSourceKind.options],
      ["evidence_refs", column("cohort"), EvidenceCohort.options],
      ["evidence_refs", /basis'::text\) = ANY \(ARRAY\[(.*?)\]\)/, ObservedBasis.options],
      ["replay_items", column("kind"), ReplayKind.options],
      ["trigger_bindings", column("source_kind"), SourceKind.options],
      ["stage_attempts", column("stage"), StageName.options],
      ["stage_attempts", column("status"), StageAttemptStatus.options],
      ["subagent_attachments", /allowed_stages <@ ARRAY\[(.*?)\]/, SubagentStageName.options],
    ];
    for (const [table, pattern, options] of cases) {
      const match = pattern.exec(await checks(table));
      assert.ok(match, `no check constraint matching ${pattern} on ${table}`);
      assert.deepEqual(literals(match[1]!), [...options].sort(), `${table}: ${pattern}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// skill_versions: immutability and ownership

test("skill_versions rows cannot be updated, deleted, or truncated", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { versionId, agentId, skillId } = await seedApproved(pool);
    await rejectsWith(pool.query("update skill_versions set skill_md = 'edited' where id = $1", [versionId]), { code: "23001", message: /skill_versions rows are immutable; UPDATE rejected/ });
    await rejectsWith(pool.query("delete from skill_versions where id = $1", [versionId]), { code: "23001", message: /DELETE rejected/ });
    await rejectsWith(pool.query("truncate skill_versions"), { code: "0A000", message: /referenced in a foreign key constraint/ });
    await rejectsWith(pool.query("truncate skill_versions cascade"), { code: "23001", message: /TRUNCATE rejected/ });
    await rejectsWith(pool.query("truncate skills cascade"), { code: "23001", message: /TRUNCATE rejected/ });
    const row = (await pool.query("select skill_md, version from skill_versions where id = $1", [versionId])).rows[0];
    assert.deepEqual(row, { skill_md: "# Manual", version: 1 });
    await seedVersion(pool, agentId, skillId, { version: 2 });
    assert.equal((await pool.query("select count(*)::int as n from skill_versions")).rows[0].n, 2);
  });
});

test("skill_versions are unique per skill version number and validate digest and shapes", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agentId, skillId } = await seedApproved(pool);
    await rejectsWith(seedVersion(pool, agentId, skillId, { version: 1 }), { code: "23505" });
    const insert = (digest: string, manual = "{}", recipients = "[]") =>
      pool.query(
        `insert into skill_versions (skill_id, agent_id, version, manual, recipients, skill_md, evaluator_version, research_run_id, capability_revision, digest, approved_by)
         select $1, $2, 9, $4::jsonb, $5::jsonb, 'x', 'e', id, 0, $3, 'o' from research_runs limit 1`,
        [skillId, agentId, digest, manual, recipients],
      );
    await rejectsWith(insert("NOT-A-DIGEST"), { code: "23514" });
    await rejectsWith(insert(sha256Hex("d"), "[]"), { code: "23514" });
    await rejectsWith(insert(sha256Hex("d"), "{}", "{}"), { code: "23514" });
    await insert(sha256Hex("d"));
  });
});

test("the composite foreign key rejects a skill_version whose agent differs from the skill's", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedApproved(pool);
    const intruder = await seedAgent(pool);
    await rejectsWith(seedVersion(pool, intruder, owner.skillId, { runId: owner.runId, version: 2 }), { code: "23503", constraint: "skill_versions_skill_fk" });
    const intruderSkill = await seedSkill(pool, intruder);
    const intruderRun = await seedRun(pool, intruder, intruderSkill);
    await rejectsWith(seedVersion(pool, owner.agentId, owner.skillId, { runId: intruderRun, version: 2 }), { code: "23503", constraint: "skill_versions_run_fk" });
    await rejectsWith(seedVersion(pool, intruder, intruderSkill, { runId: owner.runId }), { code: "23503", constraint: "skill_versions_run_fk" });
    await rejectsWith(seedVersion(pool, owner.agentId, await seedSkill(pool, owner.agentId), { runId: owner.runId }), { code: "23503", constraint: "skill_versions_run_fk" });
  });
});

test("agent-linked children cannot reference another agent's parents", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedApproved(pool);
    const other = await seedApproved(pool);

    await rejectsWith(pool.query("insert into research_runs (agent_id, skill_id) values ($1, $2)", [other.agentId, owner.skillId]), { code: "23503", constraint: "research_runs_skill_fk" });
    await rejectsWith(pool.query("insert into evidence_sources (agent_id, skill_id, kind) values ($1, $2, 'import')", [other.agentId, owner.skillId]), { code: "23503", constraint: "evidence_sources_skill_fk" });
    await rejectsWith(pool.query("insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind) values ($1, $2, 'a@x.io', 'list:a', 'list')", [other.agentId, owner.skillId]), { code: "23503", constraint: "trigger_bindings_skill_fk" });
    await rejectsWith(pool.query("insert into activations (skill_id, agent_id, version_id, mode, updated_by) values ($1, $2, $3, 'shadow', 'o')", [owner.skillId, other.agentId, owner.versionId]), { code: "23503", constraint: "activations_skill_fk" });
    await rejectsWith(pool.query("insert into activations (skill_id, agent_id, version_id, mode, updated_by) values ($1, $2, $3, 'shadow', 'o')", [owner.skillId, owner.agentId, other.versionId]), { code: "23503", constraint: "activations_version_fk" });

    const connectionId = await insertId(pool, "insert into connections (agent_id, vendor, account_label) values ($1, 'composio_connect', 'Mailbox') returning id", [other.agentId]);
    await rejectsWith(pool.query("insert into evidence_sources (agent_id, skill_id, kind, connection_id) values ($1, $2, 'gmail', $3)", [owner.agentId, owner.skillId, connectionId]), { code: "23503", constraint: "evidence_sources_connection_fk" });

    const sourceId = await insertId(pool, "insert into evidence_sources (agent_id, skill_id, kind) values ($1, $2, 'import') returning id", [owner.agentId, owner.skillId]);
    const insertEvidence = (agentId: string) =>
      pool.query("insert into evidence_refs (agent_id, source_id, external_id, thread_key, received_at, from_addr, content_hash) values ($1, $2, $3, 't', now(), 'a@x.io', 'h')", [agentId, sourceId, randomUUID()]);
    await rejectsWith(insertEvidence(other.agentId), { code: "23503", constraint: "evidence_refs_source_fk" });
    await insertEvidence(owner.agentId);
  });
});

test("replay_items point at exactly one subject within one agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedApproved(pool);
    const other = await seedApproved(pool);
    const sourceId = await insertId(pool, "insert into evidence_sources (agent_id, skill_id, kind) values ($1, $2, 'import') returning id", [owner.agentId, owner.skillId]);
    const evidenceId = await insertId(
      pool,
      "insert into evidence_refs (agent_id, source_id, external_id, thread_key, received_at, from_addr, content_hash) values ($1, $2, 'x', 't', now(), 'a@x.io', 'h') returning id",
      [owner.agentId, sourceId],
    );
    const insert = (agentId: string, skillId: string, versionId: string | null, runId: string | null) =>
      pool.query(
        "insert into replay_items (agent_id, skill_id, version_id, research_run_id, evidence_id, kind, predicted, expected, agrees) values ($1, $2, $3, $4, $5, 'policy', '{}', '{}', true)",
        [agentId, skillId, versionId, runId, evidenceId],
      );
    await insert(owner.agentId, owner.skillId, owner.versionId, null);
    await insert(owner.agentId, owner.skillId, null, owner.runId);
    await rejectsWith(insert(owner.agentId, owner.skillId, null, null), { code: "23514", constraint: "replay_items_one_subject" });
    await rejectsWith(insert(owner.agentId, owner.skillId, owner.versionId, owner.runId), { code: "23514", constraint: "replay_items_one_subject" });
    await rejectsWith(insert(owner.agentId, owner.skillId, other.versionId, null), { code: "23503", constraint: "replay_items_version_fk" });
    await rejectsWith(insert(other.agentId, other.skillId, other.versionId, null), { code: "23503", constraint: "replay_items_evidence_fk" });
  });
});

test("skills tie legacy_procedure_id to browser_legacy and keep it unique per agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const otherAgent = await seedAgent(pool);
    await rejectsWith(pool.query("insert into skills (agent_id, kind, title, goal) values ($1, 'browser_legacy', 't', 'g')", [agentId]), { code: "23514", constraint: "skills_legacy_procedure_matches_kind" });
    await rejectsWith(pool.query("insert into skills (agent_id, kind, title, goal, legacy_procedure_id) values ($1, 'email_triage', 't', 'g', 'p')", [agentId]), { code: "23514", constraint: "skills_legacy_procedure_matches_kind" });
    await rejectsWith(pool.query("insert into skills (agent_id, kind, title, goal) values ($1, 'other', 't', 'g')", [agentId]), { code: "23514", constraint: "skills_kind_check" });
    await rejectsWith(pool.query("insert into skills (agent_id, kind, title, goal, authoring_state) values ($1, 'email_triage', 't', 'g', 'done')", [agentId]), { code: "23514", constraint: "skills_authoring_state_check" });
    const insertLegacy = (owner: string) => pool.query("insert into skills (agent_id, kind, title, goal, legacy_procedure_id) values ($1, 'browser_legacy', 't', 'g', 'procedure-1')", [owner]);
    await insertLegacy(agentId);
    await rejectsWith(insertLegacy(agentId), { code: "23505" });
    await insertLegacy(otherAgent);
    await seedSkill(pool, agentId);
    await seedSkill(pool, agentId);
  });
});

test("one personal agent exists per owner", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await pool.query("insert into personal_agents (owner_id, display_name) values ('user-1', 'A')");
    await rejectsWith(pool.query("insert into personal_agents (owner_id, display_name) values ('user-1', 'B')"), { code: "23505" });
    const inserted = await pool.query("insert into personal_agents (owner_id, display_name) values ('user-1', 'B') on conflict (owner_id) do nothing returning id");
    assert.equal(inserted.rowCount, 0);
  });
});

test("subagent attachments allow one active template per agent and only known stages", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const insert = (stages = "{research,synthesis}", templateId = "evidence-reviewer") =>
      pool.query("insert into subagent_attachments (agent_id, template_id, template_version, display_name, allowed_stages) values ($1, $2, 1, 'Reviewer', $3) returning id", [agentId, templateId, stages]);
    const first = await insert();
    await rejectsWith(insert(), { code: "23505", constraint: "subagent_attachments_active_template_key" });
    await pool.query("update subagent_attachments set removed_at = now() where id = $1", [first.rows[0].id]);
    await insert();
    await insert("{classify}", "another-template");
    await rejectsWith(insert("{deploy}", "bad-stage"), { code: "23514" });
    await rejectsWith(insert("{}", "no-stage"), { code: "23514" });
    const unrestricted = await pool.query("insert into subagent_attachments (agent_id, template_id, template_version, display_name, allowed_stages, skill_ids) values ($1, 't3', 1, 'R', '{research}', null) returning skill_ids", [agentId]);
    assert.equal(unrestricted.rows[0].skill_ids, null);
  });
});

test("connections tie revoked_at to the revoked status", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const insert = (status: string, revokedAt: string | null) =>
      pool.query("insert into connections (agent_id, vendor, account_label, status, revoked_at) values ($1, 'composio_connect', 'M', $2, $3)", [agentId, status, revokedAt]);
    await insert("active", null);
    await insert("revoked", "2026-01-01T00:00:00Z");
    await rejectsWith(insert("revoked", null), { code: "23514", constraint: "connections_revoked_at_matches_status" });
    await rejectsWith(insert("active", "2026-01-01T00:00:00Z"), { code: "23514", constraint: "connections_revoked_at_matches_status" });
    await rejectsWith(insert("lost", null), { code: "23514", constraint: "connections_status_check" });
  });
});

test("gmail evidence sources require a connection and imports must not have one", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agentId, skillId } = await seedApproved(pool);
    const connectionId = await insertId(pool, "insert into connections (agent_id, vendor, account_label) values ($1, 'composio_connect', 'M') returning id", [agentId]);
    const insert = (kind: string, connection: string | null) =>
      pool.query("insert into evidence_sources (agent_id, skill_id, kind, connection_id) values ($1, $2, $3, $4)", [agentId, skillId, kind, connection]);
    await insert("gmail", connectionId);
    await insert("import", null);
    await rejectsWith(insert("gmail", null), { code: "23514", constraint: "evidence_sources_gmail_has_connection" });
    await rejectsWith(insert("import", connectionId), { code: "23514", constraint: "evidence_sources_gmail_has_connection" });
    const counters = await pool.query("select counters from evidence_sources limit 1");
    assert.deepEqual(counters.rows[0].counters, { listed: 0, fetched: 0, accepted: 0, skipped: 0, errored: 0, excluded: 0 });
  });
});

test("evidence_refs are unique per source and external id and validate the observed basis and cohort", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agentId, skillId } = await seedApproved(pool);
    const sourceId = await insertId(pool, "insert into evidence_sources (agent_id, skill_id, kind) values ($1, $2, 'import') returning id", [agentId, skillId]);
    const insert = (externalId: string, observed: unknown = undefined, cohort: string | null = null) =>
      pool.query(
        `insert into evidence_refs (agent_id, source_id, external_id, thread_key, received_at, from_addr, content_hash, observed, cohort)
         values ($1, $2, $3, 't', now(), 'a@x.io', 'h', coalesce($4::jsonb, '{"action": null, "destination": null, "basis": "unknown"}'::jsonb), $5)`,
        [agentId, sourceId, externalId, observed === undefined ? null : JSON.stringify(observed), cohort],
      );
    await insert("m1");
    await rejectsWith(insert("m1"), { code: "23505" });
    await insert("m2", { action: "forward", destination: "finance@example.com", basis: "sent_copy" }, "holdout");
    await rejectsWith(insert("m3", { action: "forward", destination: null, basis: "guessed" }), { code: "23514" });
    await rejectsWith(insert("m4", { action: "forward", destination: null }), { code: "23514" });
    await rejectsWith(insert("m5", undefined, "validation"), { code: "23514" });
    const defaults = (await pool.query("select cohort, expires_at > now() as future, to_addrs, excerpt from evidence_refs where external_id = 'm1'")).rows[0];
    assert.deepEqual(defaults, { cohort: null, future: true, to_addrs: [], excerpt: "" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Routing: bindings, events, decisions, effects

test("trigger_bindings allow one enabled owner per source across all agents", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const first = await seedApproved(pool);
    const second = await seedApproved(pool);
    const identity = "list:finance.example.com";
    const bindingId = await seedBinding(pool, first.agentId, first.skillId, identity);

    await rejectsWith(seedBinding(pool, second.agentId, second.skillId, identity), { code: "23505", constraint: "trigger_bindings_enabled_source_key" });
    await rejectsWith(seedBinding(pool, first.agentId, first.skillId, identity), { code: "23505", constraint: "trigger_bindings_enabled_source_key" });
    await seedBinding(pool, second.agentId, second.skillId, identity, false);
    await seedBinding(pool, second.agentId, second.skillId, identity, false);
    await pool.query(
      "insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind) values ($1, $2, 'other@agents.example.com', $3, 'list')",
      [second.agentId, second.skillId, identity],
    );

    await pool.query("update trigger_bindings set enabled = false where id = $1", [bindingId]);
    await seedBinding(pool, second.agentId, second.skillId, identity);
    await rejectsWith(pool.query("update trigger_bindings set enabled = true where id = $1", [bindingId]), { code: "23505", constraint: "trigger_bindings_enabled_source_key" });
  });
});

test("trigger_bindings normalize identities to lowercase and match the identity prefix to the kind", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agentId, skillId } = await seedApproved(pool);
    const insert = (shared: string, identity: string, kind: string) =>
      pool.query("insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind) values ($1, $2, $3, $4, $5)", [agentId, skillId, shared, identity, kind]);
    await insert("agent@agents.example.com", "sender:vendor@example.com", "sender");
    await rejectsWith(insert("agent@agents.example.com", "sender:Vendor@Example.com", "sender"), { code: "23514", constraint: "trigger_bindings_lowercase" });
    await rejectsWith(insert("Agent@agents.example.com", "list:a", "list"), { code: "23514", constraint: "trigger_bindings_lowercase" });
    await rejectsWith(insert("agent@agents.example.com", "list:finance", "sender"), { code: "23514", constraint: "trigger_bindings_identity_matches_kind" });
    await rejectsWith(insert("agent@agents.example.com", "group:a@example.com", "group"), { code: "23514", constraint: "trigger_bindings_source_kind_check" });
  });
});

test("live activations may only send to recipients approved with the version", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agentId, skillId, versionId } = await seedApproved(pool);
    const upsert = (mode: string, recipients: string[]) =>
      pool.query(
        `insert into activations (skill_id, agent_id, version_id, mode, allowed_recipients, updated_by) values ($1, $2, $3, $4, $5, 'o')
         on conflict (skill_id) do update set mode = excluded.mode, allowed_recipients = excluded.allowed_recipients`,
        [skillId, agentId, versionId, mode, recipients],
      );
    await upsert("shadow", ["anyone@example.com"]);
    await upsert("live", ["finance@example.com"]);
    await upsert("live", ["Finance@Example.COM"]);
    await rejectsWith(upsert("live", ["finance@example.com", "attacker@example.com"]), { code: "23514", message: /subset of the version's approved recipients/ });
    await rejectsWith(upsert("live", []), { code: "23514", constraint: "activations_live_has_recipients" });
    await rejectsWith(pool.query("update activations set allowed_recipients = '{other@example.com}' where skill_id = $1", [skillId]), { code: "23514", message: /subset/ });
    await upsert("paused", []);
    await rejectsWith(upsert("armed", []), { code: "23514", constraint: "activations_mode_check" });
    const stored = (await pool.query("select mode, generation, daily_cap from activations")).rows[0];
    assert.deepEqual(stored, { mode: "paused", generation: 1, daily_cap: 10 });
    await rejectsWith(pool.query("update activations set daily_cap = 101 where skill_id = $1", [skillId]), { code: "23514" });
  });
});

test("inbound_events are pinned all-or-nothing and deduplicated by delivery key", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const approved = await seedApproved(pool);
    const { eventId, bindingId } = await seedAdmittedEvent(pool, approved);
    assert.ok(eventId);

    const insert = (status: string, pins: Partial<Record<"binding" | "agent" | "skill" | "version" | "generation" | "mode", unknown>>, mail: unknown = {}, key: string = randomUUID()) =>
      pool.query(
        `insert into inbound_events (delivery_key, shared_address, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
         values ($1, 'agent@agents.example.com', $2, $3, $4, $5, $6, $7, $8, 'h', $9::jsonb)`,
        [key, pins.binding ?? null, pins.agent ?? null, pins.skill ?? null, pins.version ?? null, pins.generation ?? null, pins.mode ?? null, status, mail === null ? null : JSON.stringify(mail)],
      );
    const pins = { binding: bindingId, agent: approved.agentId, skill: approved.skillId, version: approved.versionId, generation: 2, mode: "live" };

    await insert("admitted", pins);
    await insert("unassigned", {}, null);
    await insert("rejected", {}, null);
    await insert("contested", {});
    await insert("duplicate_conflict", pins);
    await rejectsWith(insert("admitted", { ...pins, mode: null }), { code: "23514", constraint: "inbound_events_pins_all_or_none" });
    await rejectsWith(insert("admitted", {}), { code: "23514", constraint: "inbound_events_admitted_is_pinned" });
    await rejectsWith(insert("admitted", pins, null), { code: "23514", constraint: "inbound_events_admitted_is_pinned" });
    await rejectsWith(insert("unassigned", pins), { code: "23514", constraint: "inbound_events_unrouted_is_unpinned" });
    await rejectsWith(insert("contested", pins), { code: "23514", constraint: "inbound_events_unrouted_is_unpinned" });
    await rejectsWith(insert("admitted", { ...pins, generation: 0 }), { code: "23514" });
    await rejectsWith(insert("pending", {}), { code: "23514", constraint: "inbound_events_status_check" });
    await rejectsWith(insert("unassigned", {}, null, "same-key").then(() => insert("unassigned", {}, null, "same-key")), { code: "23505" });
  });
});

test("inbound_events pins must come from the binding's skill and that skill's version", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedApproved(pool);
    const other = await seedApproved(pool);
    const otherSkill = await seedSkill(pool, owner.agentId);
    const otherSkillVersion = await seedVersion(pool, owner.agentId, otherSkill);
    const ownerBinding = await seedBinding(pool, owner.agentId, owner.skillId);
    const insert = (binding: string, agentId: string, skillId: string, versionId: string) =>
      pool.query(
        `insert into inbound_events (delivery_key, shared_address, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
         values ($1, 'agent@agents.example.com', $2, $3, $4, $5, 1, 'shadow', 'admitted', 'h', '{}')`,
        [randomUUID(), binding, agentId, skillId, versionId],
      );
    await insert(ownerBinding, owner.agentId, owner.skillId, owner.versionId);
    await rejectsWith(insert(ownerBinding, other.agentId, other.skillId, other.versionId), { code: "23503", constraint: "inbound_events_binding_fk" });
    await rejectsWith(insert(ownerBinding, owner.agentId, owner.skillId, other.versionId), { code: "23503", constraint: "inbound_events_version_fk" });
    await rejectsWith(insert(ownerBinding, owner.agentId, owner.skillId, otherSkillVersion), { code: "23503", constraint: "inbound_events_version_fk" });
  });
});

test("decisions and effects stay pinned to the event and decision they came from", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const approved = await seedApproved(pool);
    const { eventId } = await seedAdmittedEvent(pool, approved, { generation: 3, mode: "live" });
    const insertDecision = (overrides: { generation?: number; mode?: string; action?: string; ruleId?: string | null; recipient?: string | null; versionId?: string; event?: string }) =>
      pool.query<Id>(
        `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'rule') returning id`,
        [overrides.event ?? eventId, approved.agentId, approved.skillId, overrides.versionId ?? approved.versionId, overrides.generation ?? 3, overrides.mode ?? "live", overrides.action ?? "forward", overrides.ruleId === undefined ? "forward-invoices" : overrides.ruleId, overrides.recipient === undefined ? "finance@example.com" : overrides.recipient],
      );

    await rejectsWith(insertDecision({ generation: 4 }), { code: "23503", constraint: "decisions_event_fk" });
    await rejectsWith(insertDecision({ mode: "shadow" }), { code: "23503", constraint: "decisions_event_fk" });
    await rejectsWith(insertDecision({ versionId: await seedVersion(pool, approved.agentId, approved.skillId, { version: 2 }) }), { code: "23503", constraint: "decisions_event_fk" });
    await rejectsWith(insertDecision({ ruleId: null }), { code: "23514", constraint: "decisions_forward_has_rule_and_recipient" });
    await rejectsWith(insertDecision({ recipient: null }), { code: "23514", constraint: "decisions_forward_has_rule_and_recipient" });
    await rejectsWith(insertDecision({ action: "reply" }), { code: "23514", constraint: "decisions_action_check" });

    const decisionId = (await insertDecision({})).rows[0]!.id;
    await rejectsWith(insertDecision({}), { code: "23505" });
    assert.ok(decisionId);

    const insertEffect = (overrides: { generation?: number; key?: string; status?: string; hash?: string } = {}) =>
      pool.query(
        `insert into outbox_effects (effect_key, agent_id, skill_id, decision_id, version_id, generation, recipient, payload, payload_hash, status)
         values ($1, $2, $3, $4, $5, $6, 'finance@example.com', '{}', $7, $8)`,
        [overrides.key ?? sha256Hex(randomUUID()), approved.agentId, approved.skillId, decisionId, approved.versionId, overrides.generation ?? 3, overrides.hash ?? sha256Hex("p"), overrides.status ?? "pending"],
      );
    await rejectsWith(insertEffect({ generation: 9 }), { code: "23503", constraint: "outbox_effects_decision_fk" });
    await rejectsWith(insertEffect({ key: "short" }), { code: "23514" });
    await rejectsWith(insertEffect({ hash: "short" }), { code: "23514" });
    await rejectsWith(insertEffect({ status: "lost" }), { code: "23514", constraint: "outbox_effects_status_check" });
    const key = sha256Hex("once");
    await insertEffect({ key });
    await rejectsWith(insertEffect({ key }), { code: "23505" });

    const effectId = (await pool.query<Id>("select id from outbox_effects")).rows[0]!.id;
    const attempt = (n: number, status = "started") => pool.query("insert into effect_attempts (effect_id, attempt, status) values ($1, $2, $3)", [effectId, n, status]);
    await attempt(1);
    await attempt(2, "unknown");
    await rejectsWith(attempt(1), { code: "23505" });
    await rejectsWith(attempt(0), { code: "23514" });
    await rejectsWith(attempt(3, "maybe"), { code: "23514", constraint: "effect_attempts_status_check" });

    await pool.query("insert into send_counters (skill_id, day, count) values ($1, '2026-03-01', 1)", [approved.skillId]);
    await rejectsWith(pool.query("insert into send_counters (skill_id, day, count) values ($1, '2026-03-01', 2)", [approved.skillId]), { code: "23505" });
    await rejectsWith(pool.query("insert into send_counters (skill_id, day, count) values ($1, '2026-03-02', -1)", [approved.skillId]), { code: "23514" });
  });
});

test("a decision cannot attach to an unassigned event or another agent's stage attempt", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const approved = await seedApproved(pool);
    const other = await seedApproved(pool);
    const { eventId } = await seedAdmittedEvent(pool, approved);
    const unassigned = await insertId(
      pool,
      "insert into inbound_events (delivery_key, shared_address, status, content_hash) values ($1, 'agent@agents.example.com', 'unassigned', 'h') returning id",
      [randomUUID()],
    );
    const insert = (event: string, attemptId: string | null) =>
      pool.query(
        `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, reason, stage_attempt_id)
         values ($1, $2, $3, $4, 1, 'shadow', 'review', 'no_rule', $5)`,
        [event, approved.agentId, approved.skillId, approved.versionId, attemptId],
      );
    await rejectsWith(insert(unassigned, null), { code: "23503", constraint: "decisions_event_fk" });

    const job = await insertId(pool, "insert into jobs (kind, agent_id, ref_id) values ('mail.decide', $1, $2) returning id", [other.agentId, eventId]);
    const attemptId = randomUUID();
    await pool.query(
      `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest)
       values ($1, $2, $3, 0, 'classify', 'platform-classify-mail', $4, $5, 'd')`,
      [attemptId, job, other.agentId, `classify-${attemptId}`, randomUUID()],
    );
    await rejectsWith(insert(eventId, attemptId), { code: "23503", constraint: "decisions_stage_attempt_fk" });
    await insert(eventId, null);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Jobs and stage attempts

test("jobs are unique per kind and ref, allow repeated null refs, and require lease fields while leased", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const insert = (kind: string, ref: string | null, status = "queued", owner: string | null = null, until: string | null = null) =>
      pool.query("insert into jobs (kind, agent_id, ref_id, status, lease_owner, lease_until) values ($1, $2, $3, $4, $5, $6) returning id", [kind, agentId, ref, status, owner, until]);
    await insert("mail.decide", "event-1");
    await rejectsWith(insert("mail.decide", "event-1"), { code: "23505" });
    await insert("outbox.send", "event-1");
    await insert("research.interpret", null);
    await insert("research.interpret", null);
    await rejectsWith(insert("mail.send", "x"), { code: "23514", constraint: "jobs_kind_check" });
    await rejectsWith(insert("mail.decide", "event-2", "running"), { code: "23514", constraint: "jobs_status_check" });
    await rejectsWith(insert("mail.decide", "event-3", "leased"), { code: "23514", constraint: "jobs_leased_has_lease" });
    await rejectsWith(insert("mail.decide", "event-3", "leased", "worker-1"), { code: "23514", constraint: "jobs_leased_has_lease" });
    await insert("mail.decide", "event-3", "leased", "worker-1", "2026-03-01T00:00:00Z");
    await rejectsWith(pool.query("update jobs set attempts = -1"), { code: "23514" });
    await rejectsWith(pool.query("update jobs set max_attempts = 0"), { code: "23514" });
    const defaults = (await pool.query("select status, attempts, max_attempts, payload, run_after <= now() as due from jobs where ref_id = 'event-1' and kind = 'mail.decide'")).rows[0];
    assert.deepEqual(defaults, { status: "queued", attempts: 0, max_attempts: 5, payload: {}, due: true });
  });
});

test("stage_attempts derive their Flue instance id from the stage and attempt id and require a result once settled", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const jobId = await insertId(pool, "insert into jobs (kind, agent_id, ref_id) values ('research.interpret', $1, 'run-1') returning id", [agentId]);
    const insert = (overrides: { id?: string; instance?: string; key?: string; stage?: string; status?: string; result?: string | null } = {}) => {
      const id = overrides.id ?? randomUUID();
      return pool.query(
        `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result)
         values ($1, $2, $3, 0, $4, 'platform-interpret-goal', $5, $6, 'd', $7, $8::jsonb)`,
        [id, jobId, agentId, overrides.stage ?? "interpret", overrides.instance ?? `${overrides.stage ?? "interpret"}-${id}`, overrides.key ?? randomUUID(), overrides.status ?? "frozen", overrides.result ?? null],
      );
    };
    await insert();
    await rejectsWith(insert({ instance: "interpret-wrong" }), { code: "23514", constraint: "stage_attempts_instance_id_format" });
    await rejectsWith(insert({ stage: "deploy" }), { code: "23514", constraint: "stage_attempts_stage_check" });
    await rejectsWith(insert({ status: "running" }), { code: "23514", constraint: "stage_attempts_status_check" });
    await rejectsWith(insert({ status: "settled" }), { code: "23514", constraint: "stage_attempts_settled_has_result" });
    await insert({ status: "settled", result: "{}" });
    await insert({ key: "shared-key" });
    await rejectsWith(insert({ key: "shared-key" }), { code: "23505" });
    const foreign = await seedAgent(pool);
    await rejectsWith(
      pool.query(
        `insert into stage_attempts (job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest)
         select $1, $2, 0, 'interpret', 'a', 'interpret-' || g, 'k-' || g, 'd' from (select gen_random_uuid()::text as g) s`,
        [jobId, foreign],
      ),
      { code: "23514" },
    );
  });
});

test("research_runs default to queued and bound their revision counters", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agentId, skillId } = await seedApproved(pool);
    const run = (await pool.query("select status, revision, answers, recipients, metrics, attachment_revision, brief from research_runs where agent_id = $1", [agentId])).rows[0];
    assert.deepEqual(run, { status: "queued", revision: 1, answers: {}, recipients: [], metrics: {}, attachment_revision: 0, brief: null });
    await rejectsWith(pool.query("insert into research_runs (agent_id, skill_id, status) values ($1, $2, 'done')", [agentId, skillId]), { code: "23514", constraint: "research_runs_status_check" });
    await rejectsWith(pool.query("insert into research_runs (agent_id, skill_id, revision) values ($1, $2, 0)", [agentId, skillId]), { code: "23514" });
  });
});

test("agent_revisions are keyed by agent and revision and audit events accept agent-less rows", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const revision = (n: number) => pool.query("insert into agent_revisions (agent_id, revision, change, actor) values ($1, $2, '{}', 'owner')", [agentId, n]);
    await revision(1);
    await revision(2);
    await rejectsWith(revision(2), { code: "23505" });
    await rejectsWith(revision(0), { code: "23514" });
    await rejectsWith(pool.query("insert into agent_revisions (agent_id, revision, change, actor) values ($1, 1, '{}', 'o')", [randomUUID()]), { code: "23503" });
    await pool.query("insert into audit_events (agent_id, actor, operation, target) values ($1, 'owner', 'skill.create', 'skill-1')", [agentId]);
    await pool.query("insert into audit_events (actor, operation) values ('operator', 'outbound.disable')");
    const audit = (await pool.query("select agent_id, detail from audit_events order by operation")).rows;
    assert.deepEqual(audit.map((row) => row.detail), [{}, {}]);
    await rejectsWith(pool.query("insert into audit_events (agent_id, actor, operation) values ($1, 'o', 'x')", [randomUUID()]), { code: "23503" });
  });
});
