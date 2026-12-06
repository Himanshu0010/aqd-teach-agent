// Trace ids in the database (docs/platform/ARCHITECTURE.md, "Logs and traces"): migration 007, the trace a job is queued with and
// the one the worker runs it under, the rows each insert helper stamps with the active trace, and one email followed from the signed
// ingress request to the send of its forward by a single id.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { captureLogs, currentLogContext, log, newTraceId, TRACE_HEADER, withLogContext, type LogFields } from "../lib/log";
import { audit } from "../lib/platform/audit";
import { closePlatformPool, getPlatformPool, migrate } from "../lib/platform/db";
import { enqueueJob } from "../lib/platform/jobs";
import { migrations } from "../lib/platform/migrations";
import { opsTrace } from "../lib/platform/ops";
import { reconcileStalledEffects } from "../lib/platform/outbox";
import { insertNotice } from "../lib/platform/owner/notices";
import { createOwnerReminder } from "../lib/platform/owner/reminders";
import { sweepDueSchedules } from "../lib/platform/owner/schedules";
import { recordOwnerTurn } from "../lib/platform/owner/turns";
import { settle, testWorker } from "./fixtures/platform-inbox/worker-harness";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { deterministicManualFixture, ingressBody, ingressRequest, newAgent, seedFeed, withIngressEnv } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

/** Every table migration 007 gives a trace id, in the order work flows through them. */
const TRACED_TABLES = [
  "inbound_events", "jobs", "stage_attempts", "decisions", "outbox_effects", "effect_attempts",
  "owner_turns", "agent_memories", "agent_schedules", "owner_notices", "audit_events",
];

const traceOf = async (pool: pg.Pool, table: string, id: string): Promise<string | null> =>
  (await pool.query<{ trace_id: string | null }>(`select trace_id from ${table} where id = $1`, [id])).rows[0]!.trace_id;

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

// ---------------------------------------------------------------------------------------------------------------
// The migration

test("007 adds a nullable trace_id and a partial index to every table on an inbound event's path, and keeps the rows that were there", { skip }, async () => {
  await withTestSchema(async (parent) => {
    await withBlankSchema(parent, async (pool) => {
      const before = migrations.findIndex((migration) => migration.name === "007_trace_ids");
      assert.ok(before > 0, "007_trace_ids is registered");
      await migrate(pool, migrations.slice(0, before));
      const agent = await newAgent(pool);
      const jobId = (await pool.query<{ id: string }>("insert into jobs (kind, agent_id, ref_id) values ('mail.decide', $1, 'before-007') returning id", [agent.id])).rows[0]!.id;
      const turnId = (await pool.query<{ id: string }>("insert into owner_turns (agent_id, channel, kind, owner_text) values ($1, 'whatsapp', 'message', 'hello') returning id", [agent.id])).rows[0]!.id;

      const applied = await migrate(pool);
      assert.equal(applied[0], "007_trace_ids");
      assert.deepEqual(await migrate(pool), [], "applied once");

      // From pg_catalog, filtered to this schema first: information_schema checks privileges on every relation in the database, and
      // fails when another test drops its schema at that moment.
      const columns = (
        await pool.query<{ table_name: string; data_type: string; nullable: boolean }>(
          `select c.relname as table_name, format_type(a.atttypid, a.atttypmod) as data_type, not a.attnotnull as nullable
           from pg_attribute a join pg_class c on c.oid = a.attrelid
           where c.relnamespace = current_schema()::regnamespace and c.relkind = 'r' and a.attname = 'trace_id' and not a.attisdropped
           order by 1`,
        )
      ).rows;
      assert.deepEqual(columns.map((column) => column.table_name), [...TRACED_TABLES].sort());
      for (const column of columns) assert.deepEqual([column.data_type, column.nullable], ["text", true], column.table_name);

      const indexes = (
        await pool.query<{ indexdef: string }>(
          `select pg_get_indexdef(i.indexrelid) as indexdef from pg_index i join pg_class c on c.oid = i.indexrelid
           where c.relnamespace = current_schema()::regnamespace and c.relname like '%\\_trace\\_idx'`,
        )
      ).rows.map((row) => row.indexdef);
      assert.equal(indexes.length, TRACED_TABLES.length, indexes.join("\n"));
      for (const table of TRACED_TABLES) {
        assert.ok(indexes.some((definition) => new RegExp(`INDEX ${table}_trace_idx ON \\S*\\.?${table} USING btree \\(trace_id\\) WHERE \\(trace_id IS NOT NULL\\)`).test(definition)), `missing index on ${table}`);
      }

      assert.equal(await traceOf(pool, "jobs", jobId), null, "a row from before keeps a null trace id");
      assert.equal(await traceOf(pool, "owner_turns", turnId), null);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Jobs

test("enqueueJob records the trace it is given, else the active context's, else a new one; a duplicate keeps the first job's trace", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const payload = () => ({ eventId: randomUUID() });

    const given = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "given", payload: payload(), traceId: "given-trace" });
    assert.equal(given.traceId, "given-trace");
    assert.equal(await traceOf(pool, "jobs", given.id), "given-trace");

    const inherited = await withLogContext({ traceId: "request-trace" }, () => enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "inherited", payload: payload() }));
    assert.equal(inherited.traceId, "request-trace");

    // An explicit value that is not a trace id is ignored: the context's is used.
    const unsafe = await withLogContext({ traceId: "request-trace" }, () =>
      enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "unsafe", payload: payload(), traceId: "not a trace id; drop table jobs" }),
    );
    assert.equal(unsafe.traceId, "request-trace");

    const fresh = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "fresh", payload: payload() });
    assert.match(fresh.traceId ?? "", /^[0-9a-f]{32}$/, "a job queued outside any trace starts one");

    const again = await withLogContext({ traceId: "second-caller" }, () => enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "given", payload: payload() }));
    assert.equal(again.id, given.id);
    assert.equal(again.traceId, "given-trace", "the job that exists keeps the trace it was queued with");
  });
});

test("a job runs in its log context, and a job its handler queues carries the parent's trace", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const contexts: Record<string, Readonly<LogFields>> = {};
    const worker = testWorker(pool, {
      handlers: {
        "memory.review": async (job) => {
          contexts.parent = currentLogContext();
          await enqueueJob(pool, { kind: "summary.roll", agentId: job.agentId, refId: `child-of-${job.id}`, payload: { uptoTurnId: randomUUID() } });
          return "done";
        },
        "summary.roll": async () => {
          contexts.child = currentLogContext();
          return "done";
        },
      },
    });
    const parent = await withLogContext({ traceId: "whatsapp-turn-trace" }, () =>
      enqueueJob(pool, { kind: "memory.review", agentId: agent.id, refId: "parent", payload: { turnId: randomUUID() } }),
    );
    assert.equal(await settle(worker), 2);

    const child = (await pool.query<{ id: string; trace_id: string }>("select id, trace_id from jobs where kind = 'summary.roll'")).rows[0]!;
    assert.equal(child.trace_id, "whatsapp-turn-trace");
    assert.deepEqual(contexts.parent, { traceId: "whatsapp-turn-trace", jobId: parent.id, kind: "memory.review", agentId: agent.id, attempt: 1 });
    assert.deepEqual(contexts.child, { traceId: "whatsapp-turn-trace", jobId: child.id, kind: "summary.roll", agentId: agent.id, attempt: 1 });
  });
});

test("with the default logger the worker writes job.started, job.settled and job.failed in the job's context; a job from before traces runs under its own id", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    let failures = 0;
    const capture = captureLogs();
    const worker = testWorker(pool, {
      logger: undefined,
      handlers: {
        "memory.review": async () => {
          log.info("review.step", { checked: 2 });
          return "done";
        },
        "summary.roll": async () => {
          failures++;
          throw Object.assign(new Error("model said: Dear Sam, here is the invoice"), { name: "StageTimeoutError", code: "ETIMEDOUT" });
        },
      },
    });
    const ok = await enqueueJob(pool, { kind: "memory.review", agentId: agent.id, refId: "ok", payload: { turnId: randomUUID() }, traceId: "trace-ok" });
    const legacy = await enqueueJob(pool, { kind: "memory.review", agentId: agent.id, refId: "legacy", payload: { turnId: randomUUID() } });
    await pool.query("update jobs set trace_id = null where id = $1", [legacy.id]);
    const failing = await enqueueJob(pool, { kind: "summary.roll", agentId: agent.id, refId: "failing", payload: { uptoTurnId: randomUUID() }, maxAttempts: 2, traceId: "trace-fail" });
    await capture.run(() => settle(worker));
    assert.equal(failures, 2);

    const started = capture.named("job.started").find((record) => record.jobId === ok.id)!;
    assert.equal(started.severity, "INFO");
    assert.deepEqual([started.traceId, started.kind, started.agentId, started.attempt, started.maxAttempts], ["trace-ok", "memory.review", agent.id, 1, 5]);
    assert.equal(typeof started.waitMs, "number");
    const settled = capture.named("job.settled").find((record) => record.jobId === ok.id)!;
    assert.deepEqual([settled.traceId, settled.outcome], ["trace-ok", "done"]);
    assert.equal(typeof settled.durationMs, "number");
    // A line the handler writes carries the job's context without being told.
    const step = capture.named("review.step").find((record) => record.jobId === ok.id)!;
    assert.deepEqual([step.traceId, step.kind, step.attempt, step.checked], ["trace-ok", "memory.review", 1, 2]);
    assert.ok(capture.named("review.step").some((record) => record.jobId === legacy.id && record.traceId === legacy.id), "a job with no trace id runs under its own id");

    const failed = capture.named("job.failed").filter((record) => record.jobId === failing.id);
    assert.deepEqual(
      failed.map((record) => [record.severity, record.attempt, record.maxAttempts, record.willRetry, record.errorName, record.errorCode, record.traceId]),
      [
        ["WARNING", 1, 2, true, "StageTimeoutError", "ETIMEDOUT", "trace-fail"],
        ["ERROR", 2, 2, false, "StageTimeoutError", "ETIMEDOUT", "trace-fail"],
      ],
    );
    assert.ok(!capture.lines.join("\n").includes("Dear Sam"), "never the error's message");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Rows

test("every insert helper stamps the active trace: owner turns, audit events, notices, reminders, and jobs", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const now = new Date("2026-12-06T08:00:00.000Z");
    const written = await withLogContext({ traceId: "request-1" }, async () => {
      const turn = await recordOwnerTurn(pool, { agentId: agent.id, channel: "whatsapp", kind: "message", ownerText: "remind me to call Sam in 2h" });
      await audit(pool, { agentId: agent.id, actor: "owner:test", operation: "trace.test", target: turn.id });
      const notice = await insertNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: `digest:${randomUUID()}`, subject: "Today", body: "Nothing new.", channel: "none", destination: null, status: "suppressed", lastError: null, now });
      const reminder = await createOwnerReminder(pool, { agentId: agent.id, at: "in 2h", note: "call Sam", sourceTurnId: turn.id, message: "remind me to call Sam in 2h", now });
      return { turn, notice: notice!, reminder: reminder.reminder };
    });
    assert.equal(await traceOf(pool, "owner_turns", written.turn.id), "request-1");
    assert.equal((await pool.query<{ trace_id: string }>("select trace_id from audit_events where operation = 'trace.test'")).rows[0]!.trace_id, "request-1");
    assert.equal(await traceOf(pool, "owner_notices", written.notice.id), "request-1");
    assert.equal(await traceOf(pool, "agent_schedules", written.reminder.id), "request-1");

    // Outside any context nothing is invented for a row: the trace id stays null.
    const bare = await recordOwnerTurn(pool, { agentId: agent.id, channel: "dashboard", kind: "message", ownerText: "no trace here" });
    assert.equal(await traceOf(pool, "owner_turns", bare.id), null);

    // A one-off reminder is said under the trace of the turn that asked for it.
    await sweepDueSchedules(pool, { now: new Date(now.getTime() + 3 * 60 * 60 * 1000) });
    const occurrence = (await pool.query<{ trace_id: string }>("select trace_id from jobs where kind = 'schedule.run' and ref_id like $1", [`${written.reminder.id}:%`])).rows[0]!;
    assert.equal(occurrence.trace_id, "request-1");
  });
});

test("one trace id follows an email from the signed ingress request to its event, decision, send, send attempt and audit", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
      const url = new URL(testDatabaseUrl()!);
      url.searchParams.set("options", `-c search_path=${schema}`);
      const previous = process.env.AQD_PLATFORM_DATABASE_URL;
      process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
      try {
        const { POST } = await import("../app/api/platform/ingress/email/route");
        const feed = await seedFeed(pool, { mode: "live", manual: deterministicManualFixture() });
        const mail = feed.mail({ messageId: "<trace-1@vendor.example.com>", subject: "Invoice INV-3001", text: "Please find invoice INV-3001." });
        const signed = await ingressRequest(ingressBody(mail));
        const traceId = newTraceId();
        const headers = new Headers(signed.headers);
        headers.set(TRACE_HEADER, traceId);
        const response = await POST(new Request(signed.url, { method: "POST", headers, body: await signed.text() }));
        assert.equal(response.status, 200);
        assert.equal(response.headers.get(TRACE_HEADER), traceId, "the answer names the trace");
        const { eventId } = (await response.json()) as { eventId: string };

        const worker = testWorker(pool);
        await settle(worker);
        assert.equal(worker.transport.accepted.length, 1, "the invoice was forwarded");

        assert.equal(await traceOf(pool, "inbound_events", eventId), traceId);
        const jobs = (
          await pool.query<{ kind: string; trace_id: string }>("select kind, trace_id from jobs where agent_id = $1 and kind in ('mail.decide', 'outbox.send') order by created_at", [feed.agent.id])
        ).rows;
        assert.deepEqual(jobs.map((job) => [job.kind, job.trace_id]), [["mail.decide", traceId], ["outbox.send", traceId]]);
        const decision = (await pool.query<{ id: string; trace_id: string }>("select id, trace_id from decisions where event_id = $1", [eventId])).rows[0]!;
        assert.equal(decision.trace_id, traceId);
        const effect = (await pool.query<{ id: string; trace_id: string }>("select id, trace_id from outbox_effects where decision_id = $1", [decision.id])).rows[0]!;
        assert.equal(effect.trace_id, traceId);
        assert.deepEqual((await pool.query("select trace_id from effect_attempts where effect_id = $1", [effect.id])).rows, [{ trace_id: traceId }]);
        const audits = (await pool.query<{ operation: string; trace_id: string }>("select operation, trace_id from audit_events where target = $1 order by created_at", [effect.id])).rows;
        assert.ok(audits.length >= 2, JSON.stringify(audits));
        for (const entry of audits) assert.equal(entry.trace_id, traceId, entry.operation);

        // Without the header the request starts a trace of its own, which its rows carry and its answer names.
        const second = await POST(await ingressRequest(ingressBody(feed.mail({ messageId: "<trace-2@vendor.example.com>", subject: "Invoice INV-3002", text: "Invoice INV-3002." }))));
        const minted = second.headers.get(TRACE_HEADER);
        assert.match(minted ?? "", /^[0-9a-f]{32}$/);
        assert.equal(await traceOf(pool, "inbound_events", ((await second.json()) as { eventId: string }).eventId), minted);
      } finally {
        await closePlatformPool();
        if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
        else process.env.AQD_PLATFORM_DATABASE_URL = previous;
      }
    }),
  );
});

/**
 * Runs fn against a schema with one real email taken all the way: the signed ingress request under `traceId`, the worker's decision with
 * the real decide transaction (decision, forward and send job written together) and the fake transport's send.
 */
async function withForwardedEmail(fn: (pool: pg.Pool, story: { traceId: string; eventId: string; agentId: string; effectId: string }) => Promise<void>): Promise<void> {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
      const url = new URL(testDatabaseUrl()!);
      url.searchParams.set("options", `-c search_path=${schema}`);
      const previous = process.env.AQD_PLATFORM_DATABASE_URL;
      process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
      try {
        const { POST } = await import("../app/api/platform/ingress/email/route");
        const feed = await seedFeed(pool, { mode: "live", manual: deterministicManualFixture() });
        // The Worker's receipt time is its own clock's; a few seconds back, so a test database whose clock runs behind this one's cannot put
        // the event after the job its admission queued.
        const mail = feed.mail({ messageId: `<${randomUUID()}@vendor.example.com>`, subject: "Invoice INV-4001", text: "Please find invoice INV-4001." });
        const signed = await ingressRequest(ingressBody(mail, { receivedAt: new Date(Date.now() - 5_000).toISOString() }));
        const traceId = newTraceId();
        const headers = new Headers(signed.headers);
        headers.set(TRACE_HEADER, traceId);
        const response = await POST(new Request(signed.url, { method: "POST", headers, body: await signed.text() }));
        assert.equal(response.status, 200);
        const { eventId } = (await response.json()) as { eventId: string };
        const worker = testWorker(pool);
        await settle(worker);
        assert.equal(worker.transport.accepted.length, 1, "the invoice was forwarded");
        const effect = (await pool.query<{ id: string }>("select e.id from outbox_effects e join decisions d on d.id = e.decision_id where d.event_id = $1", [eventId])).rows[0]!;
        await fn(pool, { traceId, eventId, agentId: feed.agent.id, effectId: effect.id });
      } finally {
        await closePlatformPool();
        if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
        else process.env.AQD_PLATFORM_DATABASE_URL = previous;
      }
    }),
  );
}

test("the trace timeline of a real decision puts the decision and its forward before the send job their transaction queued", { skip }, async () => {
  await withForwardedEmail(async (pool, story) => {
    // The decide transaction stamps the decision, the forward and the outbox.send job with one instant (now() is the transaction's).
    const stamps = (
      await pool.query<{ source: string; at: Date }>(
        `select 'decision' as source, created_at as at from decisions where trace_id = $1
         union all select 'forward', created_at from outbox_effects where trace_id = $1
         union all select 'send job', created_at from jobs where trace_id = $1 and kind = 'outbox.send'`,
        [story.traceId],
      )
    ).rows;
    assert.equal(new Set(stamps.map((row) => row.at.toISOString())).size, 1, `one instant: ${JSON.stringify(stamps)}`);

    const trace = await opsTrace(pool, story.traceId);
    assert.equal(trace.kind, "trace");
    if (trace.kind !== "trace") return;
    const order = trace.entries.map((entry) => `${entry.source}:${entry.label}`);
    const at = (step: string) => order.indexOf(step);
    assert.ok(at("inbound_events:inbound") < at("jobs:mail.decide"), order.join(" → "));
    assert.ok(at("decisions:decision") < at("outbox_effects:forward"), order.join(" → "));
    assert.ok(at("outbox_effects:forward") < at("jobs:outbox.send"), `the send job comes after the forward that queued it: ${order.join(" → ")}`);
    assert.ok(at("jobs:outbox.send") < at("effect_attempts:send attempt"), order.join(" → "));
    const agent = await opsTrace(pool, story.agentId);
    assert.equal(agent.kind, "agent");
    if (agent.kind === "agent") assert.match(agent.traces[0]!.line, /decision forward → forward sent → outbox\.send done/);
  });
});

test("a send the stalled-send sweep makes unknown is logged and audited under its message's trace, and a one-off reminder's sweep lines under the reminder's", { skip }, async () => {
  await withForwardedEmail(async (pool, story) => {
    // The worker died mid-send an hour ago: the effect is still authorized and its attempt started.
    await pool.query("update outbox_effects set status = 'authorized', updated_at = now() - interval '1 hour' where id = $1", [story.effectId]);
    await pool.query("update effect_attempts set status = 'started', finished_at = null, started_at = now() - interval '1 hour' where effect_id = $1", [story.effectId]);
    const logs = captureLogs();
    assert.equal(await logs.run(() => reconcileStalledEffects(pool, 0)), 1);
    const unknown = logs.named("outbox.unknown");
    assert.deepEqual(unknown.map((line) => [line.effectId, line.reason, line.traceId, line.agentId]), [[story.effectId, "stalled_after_start", story.traceId, story.agentId]]);
    const audits = (await pool.query<{ trace_id: string | null }>("select trace_id from audit_events where operation = 'outbox.unknown' and target = $1", [story.effectId])).rows;
    assert.deepEqual(audits, [{ trace_id: story.traceId }], "the audit row carries the message's trace too");

    // A one-off reminder: the sweep that makes it due logs schedule.due and job.enqueued under the turn's trace.
    const now = new Date();
    const reminder = await withLogContext({ traceId: "reminder-turn-trace" }, () =>
      createOwnerReminder(pool, { agentId: story.agentId, at: "in 2h", note: "call Sam", message: "remind me to call Sam in 2h", now }),
    );
    const sweep = captureLogs();
    await sweep.run(() => sweepDueSchedules(pool, { now: new Date(now.getTime() + 3 * 60 * 60 * 1000) }));
    const due = sweep.named("schedule.due").filter((line) => line.scheduleId === reminder.reminder.id);
    assert.deepEqual(due.map((line) => line.traceId), ["reminder-turn-trace"]);
    const queued = sweep.named("job.enqueued").filter((line) => line.queuedKind === "schedule.run");
    assert.ok(queued.length >= 1 && queued.every((line) => typeof line.traceId === "string"), "every occurrence queued is logged under a trace");
    assert.ok(queued.some((line) => line.traceId === "reminder-turn-trace"));
  });
});

test("a pool error is logged outside any context, not under the trace and job of whatever first opened the connection", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const url = new URL(testDatabaseUrl()!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const previous = process.env.AQD_PLATFORM_DATABASE_URL;
    process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
    const logs = captureLogs();
    try {
      // A job opens the pooled connection; it goes back to the pool idle.
      const pid = await logs.run(() =>
        withLogContext({ traceId: "job-trace-0001", jobId: "job-A", kind: "mail.decide" }, async () => (await getPlatformPool().query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid),
      );
      // Later, and nothing to do with that job, the server drops it.
      await pool.query("select pg_terminate_backend($1)", [pid]);
      for (let i = 0; i < 200 && logs.named("db.pool_error").length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      await closePlatformPool();
      if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
      else process.env.AQD_PLATFORM_DATABASE_URL = previous;
    }
    const [line] = logs.named("db.pool_error");
    assert.ok(line, "the dropped connection was logged");
    assert.deepEqual([line.traceId, line.jobId, line.kind, line.errorCode], [undefined, undefined, undefined, "57P01"]);
  });
});
