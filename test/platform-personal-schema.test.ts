// Migration 004 (docs/platform/PERSONAL_LAYER.md, "Data model"): it applies on top of 001 to 003 without touching what was
// there, its constraints hold, and a row can never point at another agent's turn, skill, version or schedule.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { JobKind, NotifyChannel, OwnerChannel, OwnerTurnKind, ProfileKey, ProfileSource, StageName, SubagentStageName, Weekday } from "../lib/platform/contracts";
import { migrate } from "../lib/platform/db";
import { sha256Hex } from "../lib/platform/digest";
import { migrations } from "../lib/platform/migrations";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();

type Id = { id: string };
const insertId = async (pool: pg.Pool, sql: string, values: unknown[]): Promise<string> => (await pool.query<Id>(sql, values)).rows[0]!.id;

const seedAgent = (pool: pg.Pool) => insertId(pool, "insert into personal_agents (owner_id, display_name) values ($1, 'Agent') returning id", [`owner-${randomUUID()}`]);
const seedSkill = (pool: pg.Pool, agentId: string) =>
  insertId(pool, "insert into skills (agent_id, kind, title, goal) values ($1, 'email_triage', 'Triage', 'Route mail') returning id", [agentId]);
const seedTurn = (pool: pg.Pool, agentId: string, options: { skillId?: string; text?: string } = {}) =>
  insertId(pool, "insert into owner_turns (agent_id, channel, kind, skill_id, owner_text) values ($1, 'dashboard', 'message', $2, $3) returning id", [agentId, options.skillId ?? null, options.text ?? "hello"]);

/** An agent with a skill, one run and one approved version, as the schema test builds them. */
async function seedApproved(pool: pg.Pool, agentId: string) {
  const skillId = await seedSkill(pool, agentId);
  const runId = await insertId(pool, "insert into research_runs (agent_id, skill_id) values ($1, $2) returning id", [agentId, skillId]);
  const versionId = await insertId(
    pool,
    `insert into skill_versions (skill_id, agent_id, version, manual, recipients, skill_md, evaluator_version, research_run_id, capability_revision, digest, approved_by)
     values ($1, $2, 1, '{}'::jsonb, '[]'::jsonb, '# Manual', 'policy-1', $3, 0, $4, 'owner') returning id`,
    [skillId, agentId, runId, sha256Hex(randomUUID())],
  );
  return { skillId, versionId };
}

async function rejectsWith(promise: Promise<unknown>, expected: { code: string; constraint?: string }) {
  await assert.rejects(promise, (error: unknown) => {
    const failure = error as pg.DatabaseError;
    assert.equal(failure.code, expected.code, `expected SQLSTATE ${expected.code}, got ${failure.code}: ${failure.message}`);
    if (expected.constraint) assert.equal(failure.constraint, expected.constraint);
    return true;
  });
}

/** A pool on a fresh schema that has not been migrated. */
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

const PERSONAL_TABLES = [
  "agent_memories", "agent_schedules", "email_challenges", "owner_notices", "owner_profile_fields", "owner_settings",
  "owner_summaries", "owner_turns", "skill_recalls",
];

// ---------------------------------------------------------------------------------------------------------------
// Applying it

test("004 applies on top of 001 to 003, keeps every row that was there, and is recorded once", { skip }, async () => {
  await withTestSchema(async (parent) => {
    await withBlankSchema(parent, async (pool) => {
      const first = migrations.slice(0, 3).map((migration) => migration.name);
      assert.deepEqual(await migrate(pool, migrations.slice(0, 3)), first);

      // A live database already holds an agent, a skill, a job and a stage attempt when 004 arrives.
      const agentId = await seedAgent(pool);
      const skillId = await seedSkill(pool, agentId);
      const jobId = await insertId(pool, "insert into jobs (kind, agent_id, ref_id) values ('research.interpret', $1, 'r1') returning id", [agentId]);
      const attemptId = randomUUID();
      await pool.query(
        `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest)
         values ($1, $2, $3, 0, 'classify', 'platform-classify-mail', $4, $5, $6)`,
        [attemptId, jobId, agentId, `classify-${attemptId}`, sha256Hex("key"), sha256Hex("input")],
      );
      await rejectsWith(pool.query("insert into jobs (kind, agent_id, ref_id) values ('memory.review', $1, 'early') returning id", [agentId]), { code: "23514", constraint: "jobs_kind_check" });
      await rejectsWith(pool.query("select * from owner_turns"), { code: "42P01" });

      // Everything after 001 to 003 is applied, 004 first. Not a list of names: a later pull request adds 005 and this stays true.
      const applied = await migrate(pool);
      assert.equal(applied[0], "004_personal_layer");
      assert.deepEqual(applied, migrations.slice(3).map((migration) => migration.name));
      assert.deepEqual(await migrate(pool), [], "applied once");
      assert.deepEqual((await pool.query("select name from platform_migrations order by name")).rows.map((row) => row.name), migrations.map((migration) => migration.name));

      assert.equal((await pool.query("select count(*)::int as n from skills where id = $1 and agent_id = $2", [skillId, agentId])).rows[0].n, 1);
      assert.equal((await pool.query("select kind from jobs where id = $1", [jobId])).rows[0].kind, "research.interpret");
      assert.equal((await pool.query("select stage, status from stage_attempts where id = $1", [attemptId])).rows[0].stage, "classify");
      assert.equal((await pool.query("select forgot_at from personal_agents where id = $1", [agentId])).rows[0].forgot_at, null, "the new column starts empty for an existing agent");
      for (const table of PERSONAL_TABLES) assert.equal((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n, 0, table);
    });
  });
});

test("the personal layer's tables exist beside the earlier ones", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const tables = (await pool.query<{ table_name: string }>("select table_name from information_schema.tables where table_schema = current_schema()")).rows.map((row) => row.table_name);
    for (const table of [...PERSONAL_TABLES, "personal_agents", "skills", "jobs", "stage_attempts"]) assert.ok(tables.includes(table), `missing table ${table}`);
  });
});

test("the personal layer's indexes exist", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const definitions = (await pool.query<{ indexdef: string }>("select indexdef from pg_indexes where schemaname = current_schema()")).rows.map((row) => row.indexdef);
    const has = (pattern: RegExp) => assert.ok(definitions.some((definition) => pattern.test(definition)), `missing index: ${pattern}`);
    has(/ON \S*\.?owner_turns USING btree \(agent_id, created_at DESC\)/);
    has(/ON \S*\.?owner_turns USING gin \(search\)/);
    has(/ON \S*\.?agent_memories USING btree \(agent_id, target, created_at\)/);
    has(/ON \S*\.?skill_recalls USING btree \(agent_id\)/);
    has(/ON \S*\.?owner_summaries USING btree \(agent_id, created_at DESC\)/);
    has(/UNIQUE INDEX agent_schedules_system_kind_key .*\(agent_id, kind\) WHERE \(created_by = 'system'::text\)/);
    has(/ON \S*\.?agent_schedules USING btree \(next_run_at\) WHERE \(status = 'active'::text\)/);
    has(/ON \S*\.?owner_notices USING btree \(channel, status, created_at\)/);
    has(/ON \S*\.?owner_notices USING btree \(agent_id, created_at DESC\)/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Closed vocabularies

test("the personal layer's check constraints mirror the contract enums, and job kinds and stages grew by exactly the new ones", { skip }, async () => {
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
      ["owner_turns", column("channel"), OwnerChannel.options],
      ["owner_turns", column("kind"), OwnerTurnKind.options],
      ["owner_profile_fields", column("key"), ProfileKey.options],
      ["owner_profile_fields", column("source"), ProfileSource.options],
      ["owner_settings", column("notify_channel"), NotifyChannel.options],
      ["owner_settings", /weekend <@ ARRAY\[(.*?)\]/, Weekday.options],
      ["owner_notices", column("channel"), NotifyChannel.options],
      ["jobs", column("kind"), JobKind.options],
      ["stage_attempts", column("stage"), StageName.options],
      ["subagent_attachments", /allowed_stages <@ ARRAY\[(.*?)\]/, SubagentStageName.options],
    ];
    for (const [table, pattern, options] of cases) {
      const match = pattern.exec(await checks(table));
      assert.ok(match, `no check constraint matching ${pattern} on ${table}`);
      assert.deepEqual(literals(match[1]!), [...options].sort(), `${table}: ${pattern}`);
    }
  });
});

test("jobs and stage attempts take the new kinds and stages, and a subagent attachment still cannot name them", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    for (const kind of ["memory.review", "summary.roll", "schedule.run", "notice.send", "mail.decide"]) {
      await pool.query("insert into jobs (kind, agent_id, ref_id) values ($1, $2, $3)", [kind, agentId, `ref-${kind}`]);
    }
    await rejectsWith(pool.query("insert into jobs (kind, agent_id, ref_id) values ('memory.forget', $1, 'x')", [agentId]), { code: "23514", constraint: "jobs_kind_check" });

    const jobId = await insertId(pool, "select id from jobs where kind = 'memory.review'", []);
    for (const stage of ["memory_review", "owner_summary"]) {
      const attemptId = randomUUID();
      await pool.query(
        `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest)
         values ($1, $2, $3, 0, $4, 'platform-x', $5, $6, $7)`,
        [attemptId, jobId, agentId, stage, `${stage}-${attemptId}`, sha256Hex(attemptId), sha256Hex("d")],
      );
    }
    const unknownId = randomUUID();
    await rejectsWith(
      pool.query(
        `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest)
         values ($1, $2, $3, 0, 'forget', 'platform-x', $4, $5, $6)`,
        [unknownId, jobId, agentId, `forget-${unknownId}`, sha256Hex(unknownId), sha256Hex("d")],
      ),
      { code: "23514", constraint: "stage_attempts_stage_check" },
    );

    // The two new stages mount no subagent: an attachment may only name the four mail stages.
    for (const stages of ["{memory_review}", "{owner_summary}", "{research,memory_review}"]) {
      await rejectsWith(
        pool.query("insert into subagent_attachments (agent_id, template_id, template_version, display_name, allowed_stages) values ($1, $2, 1, 'R', $3)", [agentId, `t-${stages}`, stages]),
        { code: "23514", constraint: "subagent_attachments_allowed_stages_check" },
      );
    }
    await pool.query("insert into subagent_attachments (agent_id, template_id, template_version, display_name, allowed_stages) values ($1, 'ok', 1, 'R', '{classify}')", [agentId]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Ownership: the composite foreign keys

test("a row of one agent cannot reference another agent's turn, skill, version or schedule", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await seedAgent(pool);
    const theirs = await seedAgent(pool);
    const myApproved = await seedApproved(pool, mine);
    const theirSkill = await seedSkill(pool, theirs);
    const theirApproved = await seedApproved(pool, theirs);
    const theirTurn = await seedTurn(pool, theirs);
    const myTurn = await seedTurn(pool, mine);
    const theirSchedule = await insertId(
      pool,
      "insert into agent_schedules (agent_id, kind, created_by, next_run_at) values ($1, 'daily_digest', 'system', now()) returning id",
      [theirs],
    );

    // Their ids with my agent id: the composite key does not exist.
    await rejectsWith(pool.query("insert into owner_turns (agent_id, channel, kind, skill_id, owner_text) values ($1, 'whatsapp', 'goal', $2, 'x')", [mine, theirSkill]), { code: "23503", constraint: "owner_turns_skill_fk" });
    await rejectsWith(pool.query("insert into owner_profile_fields (agent_id, key, value, source, source_turn_id) values ($1, 'role', 'CFO', 'review', $2)", [mine, theirTurn]), { code: "23503", constraint: "owner_profile_fields_turn_fk" });
    await rejectsWith(pool.query("insert into agent_memories (agent_id, target, text, source, source_turn_id) values ($1, 'notes', 'x', 'review', $2)", [mine, theirTurn]), { code: "23503", constraint: "agent_memories_turn_fk" });
    await rejectsWith(pool.query("insert into agent_memories (agent_id, target, text, source, skill_id) values ($1, 'notes', 'x', 'review', $2)", [mine, theirSkill]), { code: "23503", constraint: "agent_memories_skill_fk" });
    await rejectsWith(pool.query("insert into agent_schedules (agent_id, kind, created_by, next_run_at, source_turn_id) values ($1, 'reminder', 'owner', now(), $2)", [mine, theirTurn]), { code: "23503", constraint: "agent_schedules_turn_fk" });
    await rejectsWith(
      pool.query("insert into owner_notices (agent_id, schedule_id, kind, channel, dedupe_key, body) values ($1, $2, 'daily_digest', 'none', $3, 'x')", [mine, theirSchedule, `k-${randomUUID()}`]),
      { code: "23503", constraint: "owner_notices_schedule_fk" },
    );
    await rejectsWith(pool.query("insert into skill_recalls (skill_id, agent_id, version_id, recall) values ($1, $2, $3, '{}'::jsonb)", [theirApproved.skillId, mine, theirApproved.versionId]), { code: "23503", constraint: "skill_recalls_skill_fk" });
    // My skill with their version: the skill exists for me, but the (version, skill, agent) triple does not.
    await rejectsWith(pool.query("insert into skill_recalls (skill_id, agent_id, version_id, recall) values ($1, $2, $3, '{}'::jsonb)", [myApproved.skillId, mine, theirApproved.versionId]), { code: "23503", constraint: "skill_recalls_version_fk" });

    // Their own rows are fine, and so are mine.
    await pool.query("insert into owner_profile_fields (agent_id, key, value, source, source_turn_id) values ($1, 'role', 'CFO', 'review', $2)", [theirs, theirTurn]);
    await pool.query("insert into agent_memories (agent_id, target, text, source, source_turn_id, skill_id) values ($1, 'notes', 'x', 'review', $2, $3)", [mine, myTurn, myApproved.skillId]);
    await pool.query("insert into skill_recalls (skill_id, agent_id, version_id, recall) values ($1, $2, $3, '{}'::jsonb)", [myApproved.skillId, mine, myApproved.versionId]);
  });
});

test("a turn that retention deletes leaves what was learned from it, with the pointer cleared", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const turnId = await seedTurn(pool, agentId);
    const memory = await insertId(pool, "insert into agent_memories (agent_id, target, text, source, source_turn_id) values ($1, 'preferences', 'Keep manuals short', 'review', $2) returning id", [agentId, turnId]);
    await pool.query("insert into owner_profile_fields (agent_id, key, value, source, source_turn_id) values ($1, 'role', 'CFO', 'review', $2)", [agentId, turnId]);
    const schedule = await insertId(pool, "insert into agent_schedules (agent_id, kind, created_by, next_run_at, source_turn_id) values ($1, 'reminder', 'owner', now(), $2) returning id", [agentId, turnId]);
    await pool.query("delete from owner_turns where id = $1", [turnId]);
    assert.deepEqual((await pool.query("select agent_id, source_turn_id from agent_memories where id = $1", [memory])).rows, [{ agent_id: agentId, source_turn_id: null }], "the agent stays: only the turn pointer is cleared");
    assert.equal((await pool.query("select source_turn_id from owner_profile_fields where agent_id = $1", [agentId])).rows[0].source_turn_id, null);
    assert.equal((await pool.query("select source_turn_id from agent_schedules where id = $1", [schedule])).rows[0].source_turn_id, null);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Value constraints

test("owner turns bound each text and carry a search column over the owner's words and the reply", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const insert = (text: string, context: string | null = null, reply: string | null = null, kind = "message", channel = "whatsapp") =>
      pool.query("insert into owner_turns (agent_id, channel, kind, owner_text, context_text, reply_text) values ($1, $2, $3, $4, $5, $6)", [agentId, channel, kind, text, context, reply]);
    await insert("a".repeat(8000), "c".repeat(8000), "r".repeat(4000));
    await rejectsWith(insert(""), { code: "23514" });
    await rejectsWith(insert("a".repeat(8001)), { code: "23514" });
    await rejectsWith(insert("a", "c".repeat(8001)), { code: "23514" });
    await rejectsWith(insert("a", null, "r".repeat(4001)), { code: "23514" });
    await rejectsWith(insert("a", null, null, "secret"), { code: "23514" });
    await rejectsWith(insert("a", null, null, "message", "telegram"), { code: "23514" });
    await assert.rejects(pool.query("insert into owner_turns (agent_id, channel, kind) values ($1, 'whatsapp', 'message')", [agentId]), /null value/);

    await insert("Forward invoices to finance on Tuesday", null, "Noted: invoices go to finance.");
    await insert("أرسل الفواتير إلى المالية", null, null, "message", "dashboard");
    const found = async (query: string) => (await pool.query("select owner_text from owner_turns where search @@ websearch_to_tsquery('simple', $1) order by 1", [query])).rows.map((row) => row.owner_text);
    assert.deepEqual(await found("invoices"), ["Forward invoices to finance on Tuesday"]);
    assert.deepEqual(await found("noted"), ["Forward invoices to finance on Tuesday"], "the agent's reply is searchable too");
    assert.deepEqual(await found("الفواتير"), ["أرسل الفواتير إلى المالية"]);
    await assert.rejects(pool.query("update owner_turns set search = null"), /can only be updated to DEFAULT/);
  });
});

test("profile fields, settings and memories enforce their bounds and defaults", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const field = (key: string, value: string, source = "dashboard") => pool.query("insert into owner_profile_fields (agent_id, key, value, source) values ($1, $2, $3, $4)", [agentId, key, value, source]);
    await field("address_as", "x".repeat(120));
    await rejectsWith(field("address_as", "again"), { code: "23505", constraint: "owner_profile_fields_pkey" });
    await rejectsWith(field("role", "x".repeat(121)), { code: "23514" });
    await rejectsWith(field("role", ""), { code: "23514" });
    await rejectsWith(field("shoe_size", "9"), { code: "23514" });
    await rejectsWith(field("role", "CFO", "whatsapp"), { code: "23514" });

    await pool.query("insert into owner_settings (agent_id) values ($1)", [agentId]);
    assert.deepEqual(
      (await pool.query("select notify_channel, notify_email, notify_email_verified_at, quiet_start, quiet_end, weekend, daily_cap, forget_requested_at from owner_settings where agent_id = $1", [agentId])).rows[0],
      { notify_channel: "whatsapp", notify_email: null, notify_email_verified_at: null, quiet_start: 1260, quiet_end: 540, weekend: ["sat", "sun"], daily_cap: 6, forget_requested_at: null },
    );
    const set = (assignment: string) => pool.query(`update owner_settings set ${assignment} where agent_id = $1`, [agentId]);
    await set("quiet_start = 0, quiet_end = 1439, daily_cap = 0, weekend = '{fri,sat}'");
    for (const bad of ["quiet_start = 1440", "quiet_end = -1", "daily_cap = 21", "daily_cap = -1", "weekend = '{sat,funday}'", "notify_channel = 'telegram'", `notify_email = '${"a".repeat(321)}'`]) {
      await rejectsWith(set(bad), { code: "23514" });
    }
    await rejectsWith(pool.query("insert into owner_settings (agent_id) values ($1)", [agentId]), { code: "23505" });

    const memory = (target: string, text: string, extra = "") => pool.query(`insert into agent_memories (agent_id, target, text, source${extra ? ", state" : ""}) values ($1, $2, $3, 'dashboard'${extra ? ", $4" : ""})`, extra ? [agentId, target, text, extra] : [agentId, target, text]);
    await memory("preferences", "x".repeat(400));
    await rejectsWith(memory("preferences", "x".repeat(401)), { code: "23514" });
    await rejectsWith(memory("notes", ""), { code: "23514" });
    await rejectsWith(memory("rules", "x"), { code: "23514" });
    await memory("notes", "Finance is finance@acme.test", "pending");
    await rejectsWith(memory("notes", "x", "deleted"), { code: "23514" });
    assert.equal((await pool.query("select state from agent_memories where text like 'Finance%'")).rows[0].state, "pending");
    await rejectsWith(pool.query("insert into agent_memories (agent_id, target, text, source) values ($1, 'notes', 'x', 'mail')", [agentId]), { code: "23514" });
  });
});

test("summaries are one per resting point, and schedules keep one system row per kind and a next run while active", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const upto = randomUUID();
    const summary = (text: string, turn = upto) => pool.query("insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model) values ($1, $2, now(), $3, 'faux/test')", [agentId, turn, text]);
    await summary("x".repeat(8000));
    await rejectsWith(summary("again"), { code: "23505", constraint: "owner_summaries_agent_id_upto_turn_id_key" });
    await rejectsWith(summary("", randomUUID()), { code: "23514" });
    await rejectsWith(summary("x".repeat(8001), randomUUID()), { code: "23514" });

    const schedule = (kind: string, createdBy: string, extra: { status?: string; next?: string | null; repeat?: string | null; localTime?: number | null; weekday?: number | null; note?: string | null } = {}) =>
      pool.query(
        `insert into agent_schedules (agent_id, kind, created_by, status, next_run_at, repeat, local_time, weekday, note)
         values ($1, $2, $3, $4, ${extra.next === null ? "null" : "now()"}, $5, $6, $7, $8)`,
        [agentId, kind, createdBy, extra.status ?? "active", extra.repeat ?? null, extra.localTime ?? null, extra.weekday ?? null, extra.note ?? null],
      );
    await schedule("daily_digest", "system", { repeat: "weekdays", localTime: 540 });
    await rejectsWith(schedule("daily_digest", "system"), { code: "23505", constraint: "agent_schedules_system_kind_key" });
    await schedule("daily_digest", "owner");
    await schedule("reminder", "owner", { note: "Call Sam" });
    await schedule("reminder", "owner", { note: "Call Sam again" });
    await schedule("weekly_review", "system", { status: "paused", next: null });
    await rejectsWith(schedule("shadow_check", "system", { next: null }), { code: "23514", constraint: "agent_schedules_active_has_next" });
    for (const bad of [{ repeat: "hourly" }, { localTime: 1440 }, { weekday: 7 }, { note: "n".repeat(501) }, { status: "stopped" }]) {
      await rejectsWith(schedule("reminder", "owner", bad), { code: "23514" });
    }
    await rejectsWith(schedule("nag", "owner"), { code: "23514" });
    await rejectsWith(schedule("reminder", "robot"), { code: "23514" });
  });
});

test("notices are exactly-once per dedupe key and need a destination unless they went nowhere; email challenges hold a hash", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = await seedAgent(pool);
    const other = await seedAgent(pool);
    const notice = (key: string, channel: string, destination: string | null, extra: { status?: string; kind?: string; body?: string; subject?: string | null; agent?: string } = {}) =>
      pool.query(
        "insert into owner_notices (agent_id, kind, channel, destination, dedupe_key, subject, body, status) values ($1, $2, $3, $4, $5, $6, $7, $8)",
        [extra.agent ?? agentId, extra.kind ?? "daily_digest", channel, destination, key, extra.subject ?? null, extra.body ?? "Your digest", extra.status ?? "queued"],
      );
    await notice("sched:2026-11-10T05:00:00.000Z", "whatsapp", "+12025550100");
    await rejectsWith(notice("sched:2026-11-10T05:00:00.000Z", "whatsapp", "+12025550100"), { code: "23505", constraint: "owner_notices_dedupe_key_key" });
    // The key is global, so it cannot be replayed under another agent either.
    await rejectsWith(notice("sched:2026-11-10T05:00:00.000Z", "whatsapp", "+12025550100", { agent: other }), { code: "23505" });
    await notice("k2", "none", null, { status: "suppressed" });
    await rejectsWith(notice("k3", "email", null), { code: "23514", constraint: "owner_notices_destination" });
    await rejectsWith(notice("k4", "whatsapp", null), { code: "23514", constraint: "owner_notices_destination" });
    await notice("k5", "email", "owner@acme.test", { kind: "email_code", subject: "x".repeat(200) });
    await rejectsWith(notice("k6", "email", "owner@acme.test", { subject: "x".repeat(201) }), { code: "23514" });
    await rejectsWith(notice("k7", "email", "owner@acme.test", { body: "" }), { code: "23514" });
    await rejectsWith(notice("k8", "email", "owner@acme.test", { body: "b".repeat(4001) }), { code: "23514" });
    await rejectsWith(notice("k9", "email", "owner@acme.test", { kind: "newsletter" }), { code: "23514" });
    await rejectsWith(notice("k10", "email", "owner@acme.test", { status: "delivered" }), { code: "23514" });
    await rejectsWith(notice("k11", "sms", "+12025550100"), { code: "23514" });

    const challenge = (hash: string) => pool.query("insert into email_challenges (agent_id, address, code_hash, expires_at) values ($1, 'owner@acme.test', $2, now() + interval '15 minutes')", [agentId, hash]);
    await rejectsWith(challenge("123456"), { code: "23514" });
    await rejectsWith(challenge(sha256Hex("123456").toUpperCase()), { code: "23514" });
    await challenge(sha256Hex("123456"));
    await rejectsWith(challenge(sha256Hex("654321")), { code: "23505" });
    assert.deepEqual((await pool.query("select attempts, sends from email_challenges where agent_id = $1", [agentId])).rows[0], { attempts: 0, sends: 1 });
  });
});
