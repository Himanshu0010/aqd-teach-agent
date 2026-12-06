// The operator's read-only views (lib/platform/ops.ts) and its two controls (lib/platform/ops-actions.ts), against seeded schemas: the
// status counts, a trace merged from every traced table in time order, the foreign-key fallback for rows written before trace ids, the agent
// summary, and the guardrails and audit rows of retry and schedule-now.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { newTraceId } from "../lib/log";
import { leaseJobs } from "../lib/platform/jobs";
import { migrations } from "../lib/platform/migrations";
import { codeOf, jobErrorOf, maskActor, maskHandle, maskOwner, opsAgent, opsAgents, opsJobs, opsStatus, opsTrace, redactOpsOutput, stageErrorOf, traceLine, type TraceEntry } from "../lib/platform/ops";
import { OPERATOR_ACTOR, OpsActionError, retryJob, scheduleNow } from "../lib/platform/ops-actions";
import { sweepDueSchedules } from "../lib/platform/owner/schedules";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";
import { seedJob, seedMailStory, seedTurnStory } from "./helpers/platform-ops";
import { seedLiveSkill } from "./platform-outbox-fixtures";

const skip = !testDatabaseUrl();
const BASE = new Date(Date.now() - 60 * 60 * 1000);
const sources = (entries: readonly TraceEntry[]) => entries.map((entry) => `${entry.source}:${entry.label}`);

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers

test("masking and codes: addresses and phones masked, owner ids cut, free text hidden, codes kept", () => {
  assert.equal(maskHandle("finance@example.com"), "f…@example.com");
  assert.equal(maskHandle("+971501234567"), "+97…4567");
  assert.equal(maskHandle("971501234567"), "+97…4567", "a phone without its + is still masked");
  assert.equal(maskHandle(null), null);
  assert.equal(maskOwner("3f2a9c1e-1111-2222-3333-444455556666"), "3f2a9c1e…");
  assert.equal(maskActor("owner:3f2a9c1e-1111-2222-3333-444455556666"), "owner:3f2a9c1e…");
  assert.equal(maskActor("worker"), "worker");
  assert.equal(codeOf("matched:invoice-to-finance"), "matched:invoice-to-finance");
  assert.equal(codeOf("conflict:a,b"), "conflict:a,b");
  assert.equal(codeOf("No rule matched this message."), "(text)");
  assert.equal(codeOf(null), null);
  assert.equal(jobErrorOf("DatabaseError 23505"), "DatabaseError 23505");
  assert.equal(jobErrorOf("ValiError"), "ValiError");
  assert.equal(jobErrorOf("Lease expired on the final attempt."), "lease_expired_final");
  assert.equal(jobErrorOf("TypeError: cannot read 'x' of the mail from bob@example.com"), "TypeError");
  assert.equal(jobErrorOf("network error: Error: socket hang up near bob@example.com"), "(text)");
  assert.equal(stageErrorOf("model_error: AgentTimeoutError submission sub_1"), "model_error");
  assert.equal(stageErrorOf("schema: /rules/0/id"), "schema");
});

test("redactOpsOutput drops content-named fields and masks strings at any depth, and keeps every array entry", () => {
  const out = redactOpsOutput({ id: "x", body: "secret body", nested: [{ subject: "s", count: 2, to: "bob@example.com" }], textLength: 12, entries: Array.from({ length: 80 }, (_, i) => i) });
  assert.deepEqual(out, { id: "x", nested: [{ count: 2, to: "b…@example.com" }], textLength: 12, entries: Array.from({ length: 80 }, (_, i) => i) });
});

test("traceLine names the first steps and flags a failure or an unknown outcome", () => {
  const entry = (label: string, status: string | null): TraceEntry => ({ at: BASE.toISOString(), source: "jobs", id: randomUUID(), label, status, detail: "", traceId: null, agentId: null });
  assert.deepEqual(traceLine([entry("inbound", "admitted"), entry("mail.decide", "done")]), { line: "inbound admitted → mail.decide done", problem: false });
  const long = traceLine(Array.from({ length: 8 }, (_, i) => entry(`step${i}`, i === 7 ? "unknown" : null)));
  assert.match(long.line, /step5 → … \(\+2\)$/);
  assert.equal(long.problem, true);
});

// ---------------------------------------------------------------------------------------------------------------
// Status

test("opsStatus counts the queue by kind and status, lists running and failed or dead jobs, and reads sends, notices, schedules, agents, skills, inbound mail and migrations", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const agentId = seed.agent.id;
    await seedJob(pool, agentId, { status: "queued", runAfterMs: -120_000 });
    await seedJob(pool, agentId, { status: "queued", runAfterMs: 60 * 60_000 });
    const running = await seedJob(pool, agentId, { kind: "notice.send", status: "leased", attempts: 1 });
    const dead = await seedJob(pool, agentId, { status: "leased", attempts: 5, maxAttempts: 5, leaseMs: -30_000 });
    await seedJob(pool, agentId, { status: "done", attempts: 1 });
    const failed = await seedJob(pool, agentId, { kind: "replay.fresh", status: "failed", attempts: 5, lastError: "DatabaseError 23505" });
    await seedJob(pool, agentId, { status: "failed", attempts: 5, updatedAgoMs: 2 * 24 * 60 * 60_000 });
    await seedJob(pool, agentId, { kind: "summary.roll", status: "cancelled" });
    await seedMailStory(pool, seed, { traceId: newTraceId(), base: BASE });
    await pool.query("update outbox_effects set status = 'unknown' where id = (select id from outbox_effects limit 1)");
    await seedTurnStory(pool, agentId, { traceId: newTraceId(), base: BASE });
    await pool.query(
      `insert into agent_schedules (agent_id, kind, status, repeat, local_time, created_by, next_run_at) values
         ($1, 'daily_digest', 'active', 'weekdays', 540, 'system', now() - interval '20 minutes'),
         ($1, 'weekly_review', 'active', 'weekly', 570, 'system', now() + interval '2 days'),
         ($1, 'shadow_check', 'paused', 'daily', 600, 'system', now() + interval '1 day')`,
      [agentId],
    );
    await newAgent(pool);

    const status = await opsStatus(pool);
    assert.ok(Math.abs(Date.parse(status.at) - Date.now()) < 60_000);
    assert.equal(status.health.queued, 2);
    assert.ok(status.health.oldestQueuedAgeMs! >= 110_000, "the oldest due job has waited about two minutes");
    assert.equal(status.health.inFlight, 1, "the live lease counts; the expired one does not");
    assert.equal(status.health.unknownEffects, 1);
    assert.equal(status.health.failedJobs, 1, "only the failure of the last 24 hours");
    assert.ok(status.health.alerts.some((alert) => /failed for good/.test(alert)));
    assert.deepEqual(status.jobs.byKind["mail.decide"], { queued: 2, leased: 1, done: 2 }, "the dead job counts as leased, the story's decision (an hour ago) as done, and the old failure is outside the window");
    assert.deepEqual(status.jobs.byKind["replay.fresh"], { failed: 1 });
    assert.deepEqual(status.jobs.byKind["summary.roll"], { cancelled: 1 });
    assert.deepEqual(status.jobs.running.map((job) => job.id).sort(), [running, dead].sort());
    const live = status.jobs.running.find((job) => job.id === running)!;
    assert.match(live.leaseOwner ?? "", /^platform-worker:4242:/);
    assert.ok(live.leaseExpiresInMs! > 0);
    assert.ok(status.jobs.running.find((job) => job.id === dead)!.leaseExpiresInMs! < 0);
    assert.deepEqual(
      status.jobs.failed.map((job) => [job.id, job.state, job.error]).sort(),
      [[dead, "dead", null], [failed, "failed", "DatabaseError 23505"]].sort(),
    );
    assert.deepEqual(status.effects, { unknown: 1 });
    assert.deepEqual(status.notices, { sent: 1 });
    assert.deepEqual([status.schedules.active, status.schedules.paused, status.schedules.due, status.schedules.overdue], [2, 1, 1, 1]);
    assert.equal(status.schedules.overdueList[0]!.kind, "daily_digest");
    assert.ok(status.schedules.overdueList[0]!.lateMs >= 19 * 60_000);
    assert.equal(status.agents, 2);
    assert.deepEqual(status.skills.byMode, { live: 1 });
    assert.deepEqual(status.skills.byKind, { email_triage: 1 });
    assert.equal(status.skills.byState.approved, 1);
    assert.equal(status.inbound.lastReceivedAt, BASE.toISOString());
    assert.deepEqual(status.inbound.last24h, { admitted: 1 });
    assert.deepEqual(status.migrations.applied.map((migration) => migration.name), migrations.map((migration) => migration.name));
    assert.deepEqual(status.migrations.pending, []);
  });
});

test("opsJobs filters by status (dead included), kind and agent, newest change first, within a limit", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const a = (await newAgent(pool)).id;
    const b = (await newAgent(pool)).id;
    const failedA = await seedJob(pool, a, { status: "failed", attempts: 5, lastError: "Some free text from a provider" });
    const dead = await seedJob(pool, a, { status: "leased", attempts: 5, maxAttempts: 5, leaseMs: -1000 });
    const leased = await seedJob(pool, a, { status: "leased", attempts: 1 });
    await seedJob(pool, b, { kind: "notice.send", status: "failed", attempts: 5, updatedAgoMs: 1000 });

    assert.deepEqual((await opsJobs(pool, { status: "failed", agentId: a })).map((job) => [job.id, job.error]), [[failedA, "(text)"]]);
    assert.deepEqual((await opsJobs(pool, { status: "dead" })).map((job) => [job.id, job.status]), [[dead, "dead"]]);
    assert.deepEqual((await opsJobs(pool, { status: "leased" })).map((job) => job.id), [leased], "a dead job is not listed as leased");
    assert.deepEqual((await opsJobs(pool, { kind: "notice.send" })).map((job) => job.agentId), [b]);
    assert.equal((await opsJobs(pool, {})).length, 4);
    assert.equal((await opsJobs(pool, { limit: 2 })).length, 2);
    await assert.rejects(opsJobs(pool, { limit: 0 }), RangeError);
    await assert.rejects(opsJobs(pool, { agentId: "not-a-uuid" }), RangeError);
    await assert.rejects(opsJobs(pool, { status: "running" as never }), RangeError);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Traces

test("opsTrace merges every row of a trace from every traced table, in time order, whichever id it is given", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const trace = newTraceId();
    const story = await seedMailStory(pool, seed, { traceId: trace, base: BASE });
    // Another email of the same agent, in its own trace, must not appear.
    await seedMailStory(pool, seed, { traceId: newTraceId(), base: new Date(BASE.getTime() + 1500) });

    const result = await opsTrace(pool, trace);
    assert.equal(result.kind, "trace");
    if (result.kind !== "trace") return;
    assert.deepEqual(result.traceIds, [trace]);
    assert.deepEqual(result.matched, [], "a bare trace id names no row");
    assert.equal(result.truncated, false);
    assert.deepEqual(sources(result.entries), [
      "inbound_events:inbound",
      "jobs:mail.decide",
      "stage_attempts:classify",
      "decisions:decision",
      "outbox_effects:forward",
      "jobs:outbox.send",
      "effect_attempts:send attempt",
      "audit_events:outbox.sent",
    ]);
    const times = result.entries.map((entry) => entry.at);
    assert.deepEqual(times, [...times].sort());
    const decision = result.entries.find((entry) => entry.source === "decisions")!;
    assert.equal(decision.status, "forward");
    assert.match(decision.detail, /rule invoice-to-finance · reason matched:invoice-to-finance · to f…@example\.com/);
    assert.match(result.entries.find((entry) => entry.source === "stage_attempts")!.detail, /1234 tokens/);
    assert.match(result.entries.find((entry) => entry.source === "jobs" && entry.label === "mail.decide")!.detail, /attempt 1\/5 · 2 s/);
    assert.match(result.entries.find((entry) => entry.source === "inbound_events")!.detail, /from sender:v…@vendor\.example\.com/);

    for (const id of [story.eventId, story.decideJobId, story.effectId, story.sendAttemptId, story.auditId, story.messageId, story.messageId.slice(1, -1)]) {
      const byId = await opsTrace(pool, id);
      assert.equal(byId.kind, "trace", id);
      if (byId.kind !== "trace") continue;
      assert.deepEqual(byId.traceIds, [trace], id);
      assert.deepEqual(byId.entries.map((entry) => entry.id), result.entries.map((entry) => entry.id), `the same timeline from ${id}`);
    }
    assert.deepEqual(await opsTrace(pool, "nothing-here"), { kind: "not_found", query: "nothing-here" }, "an unknown id finds nothing");
    assert.equal((await opsTrace(pool, randomUUID())).kind, "not_found");
    assert.equal((await opsTrace(pool, "")).kind, "not_found");
    assert.equal((await opsTrace(pool, "x".repeat(400))).kind, "not_found");
    assert.equal((await opsTrace(pool, "bad\u0000id")).kind, "not_found");
  });
});

test("opsTrace follows foreign keys for rows written before trace ids: an email's event, decision, forward and sends, a turn's review, memory, reminder and notice", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const mail = await seedMailStory(pool, seed, { traceId: null, base: BASE });
    const other = await seedMailStory(pool, seed, { traceId: null, base: new Date(BASE.getTime() + 500) });
    const turn = await seedTurnStory(pool, seed.agent.id, { traceId: null, base: new Date(BASE.getTime() + 10_000) });

    for (const id of [mail.eventId, mail.effectId, mail.sendJobId, mail.attemptId]) {
      const result = await opsTrace(pool, id);
      assert.equal(result.kind, "trace");
      if (result.kind !== "trace") continue;
      assert.deepEqual(result.traceIds, [], "no row has a trace id");
      assert.deepEqual(
        new Set(result.entries.map((entry) => entry.id)),
        new Set([mail.eventId, mail.decideJobId, mail.attemptId, mail.decisionId, mail.effectId, mail.sendJobId, mail.sendAttemptId, mail.auditId]),
        `the whole email from ${id}, and nothing of the other email or the turn`,
      );
      assert.ok(!result.entries.some((entry) => entry.id === other.eventId));
    }

    const fromTurn = await opsTrace(pool, turn.turnId);
    assert.equal(fromTurn.kind, "trace");
    if (fromTurn.kind !== "trace") return;
    assert.deepEqual(sources(fromTurn.entries), [
      "owner_turns:whatsapp message",
      "jobs:memory.review",
      "agent_memories:memory notes",
      "agent_schedules:schedule reminder",
      "jobs:schedule.run",
      "owner_notices:notice reminder",
      "jobs:notice.send",
    ]);
    const fromNotice = await opsTrace(pool, turn.noticeId);
    assert.ok(fromNotice.kind === "trace" && fromNotice.entries.length === 7, "the same story from the notice");
    const notice = fromTurn.entries.find((entry) => entry.source === "owner_notices")!;
    assert.match(notice.detail, /whatsapp · to \+97…4567 · attempts 1/);
    assert.match(fromTurn.entries[0]!.detail, /26 chars · replied/);
  });
});

test("opsTrace follows a job queued before trace ids by its own id, the trace the worker ran it under, and names that trace for the logs", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    // The event and its decide job predate migration 007; the job ran after it, under its own id (lib/platform/worker.ts `traceIdOf`).
    const mail = await seedMailStory(pool, seed, { traceId: null, base: BASE });
    for (const [table, id] of [["decisions", mail.decisionId], ["outbox_effects", mail.effectId], ["jobs", mail.sendJobId], ["effect_attempts", mail.sendAttemptId], ["audit_events", mail.auditId]] as const) {
      await pool.query(`update ${table} set trace_id = $2 where id = $1`, [id, mail.decideJobId]);
    }
    // A row nothing links to by a key: only the job's trace finds it.
    const unlinked = (await pool.query<{ id: string }>(
      "insert into audit_events (agent_id, actor, operation, target, detail, created_at, trace_id) values ($1, 'worker', 'decision.classifier_cached', null, '{}'::jsonb, $2, $3) returning id",
      [seed.agent.id, new Date(BASE.getTime() + 2_100), mail.decideJobId],
    )).rows[0]!.id;
    for (const id of [mail.eventId, mail.decideJobId]) {
      const result = await opsTrace(pool, id);
      assert.equal(result.kind, "trace");
      if (result.kind !== "trace") continue;
      assert.deepEqual(result.traceIds, [mail.decideJobId], `the log trace of the story, from ${id}`);
      assert.ok(result.entries.some((entry) => entry.id === unlinked), `the row only the job's trace reaches, from ${id}`);
      assert.equal(result.entries.length, 9);
    }
    const [job] = await opsJobs(pool, { kind: "mail.decide" });
    assert.deepEqual([job!.id, job!.traceId], [mail.decideJobId, mail.decideJobId], "the jobs list names the trace its log lines carry");
  });
});

test("opsTrace of a repeating schedule's occurrence stops at the schedule: it does not pull in every notice the schedule ever sent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const schedule = (await pool.query<{ id: string }>(
      "insert into agent_schedules (agent_id, kind, status, repeat, local_time, created_by, next_run_at) values ($1, 'daily_digest', 'active', 'weekdays', 540, 'system', now() + interval '1 day') returning id",
      [agent.id],
    )).rows[0]!.id;
    const occurrence = (day: number) => new Date(BASE.getTime() - day * 86_400_000).toISOString();
    const jobs: string[] = [];
    for (const day of [1, 2, 3]) {
      const trace = newTraceId();
      jobs.push((await pool.query<{ id: string }>(
        "insert into jobs (kind, agent_id, ref_id, payload, status, trace_id) values ('schedule.run', $1, $2, $3::jsonb, 'done', $4) returning id",
        [agent.id, `${schedule}:${occurrence(day)}`, JSON.stringify({ scheduleId: schedule, occurrence: occurrence(day) }), trace],
      )).rows[0]!.id);
      await pool.query(
        "insert into owner_notices (agent_id, schedule_id, kind, channel, destination, dedupe_key, body, status, trace_id) values ($1, $2, 'daily_digest', 'whatsapp', '+12025550100', $3, 'digest', 'sent', $4)",
        [agent.id, schedule, `${schedule}:${occurrence(day)}`, trace],
      );
    }
    const result = await opsTrace(pool, jobs[0]!);
    assert.equal(result.kind, "trace");
    if (result.kind !== "trace") return;
    assert.deepEqual(sources(result.entries).sort(), ["agent_schedules:schedule daily_digest", "jobs:schedule.run", "owner_notices:notice daily_digest"].sort());
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Agents

test("opsAgent summarises one agent by its id or its owner id: owner masked, skills with mode and version, schedules, memory and notice counts, recent traces", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const agentId = seed.agent.id;
    const mailTrace = newTraceId();
    const turnTrace = newTraceId();
    await seedMailStory(pool, seed, { traceId: mailTrace, base: BASE });
    await seedTurnStory(pool, agentId, { traceId: turnTrace, base: new Date(BASE.getTime() + 60_000) });
    await pool.query("insert into agent_memories (agent_id, target, text, state, source) values ($1, 'preferences', 'a', 'active', 'dashboard'), ($1, 'notes', 'b', 'active', 'dashboard')", [agentId]);
    await pool.query("insert into owner_notices (agent_id, kind, channel, destination, dedupe_key, body, status) values ($1, 'daily_digest', 'whatsapp', '+12025550100', $2, 'x', 'queued')", [agentId, randomUUID()]);
    await pool.query("insert into agent_schedules (agent_id, kind, status, repeat, local_time, created_by, next_run_at) values ($1, 'daily_digest', 'active', 'weekdays', 540, 'system', now() + interval '1 day')", [agentId]);
    await pool.query("insert into agent_schedules (agent_id, kind, status, exact, note, created_by, next_run_at) values ($1, 'reminder', 'active', false, 'note', 'owner', now() + interval '2 hours')", [agentId]);
    const other = await newAgent(pool);

    const agent = await opsAgent(pool, agentId);
    assert.ok(agent);
    assert.equal(agent.id, agentId);
    assert.equal(agent.owner, `${seed.agent.ownerId.slice(0, 8)}…`);
    assert.deepEqual(agent.skills.map((skill) => [skill.id, skill.kind, skill.authoringState, skill.mode, skill.version, skill.generation, skill.dailyCap, skill.allowedRecipients, skill.feeds]), [
      [seed.skill.id, "email_triage", "approved", "live", 1, seed.activation.generation, 10, 1, 1],
    ]);
    assert.deepEqual(agent.schedules.map((schedule) => [schedule.kind, schedule.createdBy, schedule.status]), [["daily_digest", "system", "active"], ["reminder", "owner", "active"]], "the done reminder of the turn story is not waiting");
    assert.ok(!("note" in agent.schedules[1]!), "a reminder's words are not part of the summary");
    assert.deepEqual(agent.memoryCounts, { active: 2, pending: 1 });
    assert.deepEqual(agent.notices, { pending: 1, byStatus: { queued: 1, sent: 1 } });
    assert.deepEqual(agent.turns, { total: 1, last24h: 1 });
    assert.ok(agent.lastActivityAt !== null);
    assert.deepEqual(agent.recentTraces.map((trace) => trace.traceId), [turnTrace, mailTrace], "newest first");
    assert.match(agent.recentTraces[1]!.line, /^inbound admitted → mail\.decide done → classify settled → decision forward → forward sent → outbox\.send done → … \(\+2\)$/);
    assert.equal(agent.recentTraces[1]!.rows, 8);
    assert.equal(agent.recentTraces[1]!.problem, false);

    assert.equal((await opsAgent(pool, seed.agent.ownerId))?.id, agentId, "by owner id");
    assert.equal(await opsAgent(pool, randomUUID()), null);
    assert.equal(await opsAgent(pool, ""), null);
    assert.deepEqual((await opsAgent(pool, other.id))?.skills, []);

    const byAgent = await opsTrace(pool, agentId);
    assert.equal(byAgent.kind, "agent");
    assert.deepEqual(byAgent.kind === "agent" ? byAgent.traces.map((trace) => trace.traceId) : [], [turnTrace, mailTrace]);

    const list = await opsAgents(pool);
    assert.equal(list.length, 2);
    assert.equal(list[0]!.id, agentId, "the active agent first");
    assert.deepEqual(list[0]!.modes, { live: 1 });
    assert.equal(list[0]!.owner, agent.owner);
    assert.deepEqual(list[1]!.modes, {});
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The two controls

const auditRows = async (pool: import("pg").Pool, target: string) =>
  (await pool.query<{ actor: string; operation: string; detail: Record<string, unknown>; trace_id: string | null }>("select actor, operation, detail, trace_id from audit_events where target = $1 order by created_at", [target])).rows;

test("retry re-queues only a failed or dead job, never a running, queued, done or cancelled one, nor a send or a memory review; each retry is audited under the job's trace", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = (await newAgent(pool)).id;
    const refuse = async (id: string, code: string, pattern: RegExp) => {
      await assert.rejects(retryJob(pool, id), (error: unknown) => error instanceof OpsActionError && error.code === code && pattern.test(error.message));
      assert.deepEqual(await auditRows(pool, id), [], "a refusal writes nothing");
    };
    await refuse(await seedJob(pool, agentId, { status: "leased", attempts: 1 }), "not_retryable", /running/);
    await refuse(await seedJob(pool, agentId, { status: "leased", attempts: 2, leaseMs: -1000 }), "not_retryable", /leases it again by itself/);
    await refuse(await seedJob(pool, agentId, { status: "queued" }), "not_retryable", /already queued/);
    await refuse(await seedJob(pool, agentId, { status: "done", attempts: 1 }), "not_retryable", /done/);
    await refuse(await seedJob(pool, agentId, { status: "cancelled" }), "not_retryable", /cancelled/);
    await refuse(await seedJob(pool, agentId, { kind: "outbox.send", status: "failed", attempts: 5 }), "not_allowed", /forward is never re-run/);
    await refuse(await seedJob(pool, agentId, { kind: "memory.review", status: "failed", attempts: 3, maxAttempts: 3 }), "not_allowed", /memory is written only/);
    await assert.rejects(retryJob(pool, randomUUID()), (error: unknown) => error instanceof OpsActionError && error.code === "not_found");
    await assert.rejects(retryJob(pool, "not-a-uuid"), (error: unknown) => error instanceof OpsActionError && error.code === "not_found");

    const trace = newTraceId();
    const failed = await seedJob(pool, agentId, { status: "failed", attempts: 5, maxAttempts: 5, lastError: "DatabaseError 40001", traceId: trace, runAfterMs: 60 * 60_000 });
    const result = await retryJob(pool, failed);
    assert.deepEqual(result, { jobId: failed, kind: "mail.decide", agentId, previousStatus: "failed", attempts: 5, maxAttempts: 6, traceId: trace });
    const row = (await pool.query("select status, attempts, max_attempts, last_error, lease_owner, run_after <= now() as due from jobs where id = $1", [failed])).rows[0];
    assert.deepEqual(row, { status: "queued", attempts: 5, max_attempts: 6, last_error: null, lease_owner: null, due: true });
    assert.deepEqual(await auditRows(pool, failed), [
      { actor: OPERATOR_ACTOR, operation: "ops.job_retry", detail: { kind: "mail.decide", previousStatus: "failed", attempts: 5, maxAttempts: 6, errorCode: "DatabaseError 40001" }, trace_id: trace },
    ]);
    const leased = await leaseJobs(pool, { owner: "test-worker", kinds: ["mail.decide"], limit: 5, leaseMs: 60_000 });
    assert.deepEqual(leased.filter((job) => job.id === failed).map((job) => job.attempts), [6], "the worker leases it again, with the attempt count still going up");
    await assert.rejects(retryJob(pool, failed), /running/, "and it cannot be retried while it runs");

    const dead = await seedJob(pool, agentId, { kind: "notice.send", status: "leased", attempts: 5, maxAttempts: 5, leaseMs: -1000, traceId: null });
    const revived = await retryJob(pool, dead);
    assert.deepEqual([revived.previousStatus, revived.maxAttempts, revived.traceId], ["dead", 6, dead], "a job from before trace ids is audited under its own id, as the worker logs it");
    assert.equal((await auditRows(pool, dead))[0]!.trace_id, dead);
    const permanent = await seedJob(pool, agentId, { kind: "summary.roll", status: "failed", attempts: 1, maxAttempts: 5 });
    assert.equal((await retryJob(pool, permanent)).maxAttempts, 5, "a job that failed with attempts left keeps its limit");
  });
});

test("schedule-now makes only an active system schedule due now, never a paused, finished or cancelled one, nor an owner's reminder; it is audited and the next sweep queues it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agentId = (await newAgent(pool)).id;
    const schedule = async (values: string) => (await pool.query<{ id: string }>(`insert into agent_schedules (agent_id, kind, status, repeat, local_time, created_by, next_run_at, note) values ${values} returning id`, [agentId])).rows[0]!.id;
    const refuse = async (id: string, code: string) => {
      await assert.rejects(scheduleNow(pool, id), (error: unknown) => error instanceof OpsActionError && error.code === code);
      assert.deepEqual(await auditRows(pool, id), []);
    };
    await refuse(await schedule("($1, 'weekly_review', 'paused', 'weekly', 570, 'system', now() + interval '1 day', null)"), "not_active");
    await refuse(await schedule("($1, 'shadow_check', 'cancelled', 'daily', 600, 'system', null, null)"), "not_active");
    const reminder = await schedule("($1, 'reminder', 'active', null, null, 'owner', now() + interval '3 hours', 'call the bank')");
    await refuse(reminder, "not_allowed");
    assert.ok((await pool.query("select next_run_at > now() + interval '2 hours' as later from agent_schedules where id = $1", [reminder])).rows[0].later, "the reminder keeps its time");
    await assert.rejects(scheduleNow(pool, randomUUID()), (error: unknown) => error instanceof OpsActionError && error.code === "not_found");

    const digest = await schedule("($1, 'daily_digest', 'active', 'weekdays', 540, 'system', now() + interval '20 hours', null)");
    const before = (await pool.query<{ next_run_at: Date }>("select next_run_at from agent_schedules where id = $1", [digest])).rows[0]!.next_run_at;
    const result = await scheduleNow(pool, digest);
    assert.equal(result.previousNextRunAt, before.toISOString());
    assert.ok(Math.abs(Date.parse(result.nextRunAt) - Date.now()) < 60_000);
    const audits = await auditRows(pool, digest);
    assert.deepEqual(audits.map((row) => [row.actor, row.operation, row.detail]), [[OPERATOR_ACTOR, "ops.schedule_now", { kind: "daily_digest", previousNextRunAt: before.toISOString() }]]);

    const swept = await sweepDueSchedules(pool, { now: new Date(Date.now() + 1000) });
    assert.equal(swept.enqueued, 1);
    const job = (await pool.query("select kind, ref_id from jobs where agent_id = $1", [agentId])).rows[0];
    assert.equal(job.kind, "schedule.run");
    assert.ok(String(job.ref_id).startsWith(`${digest}:`));
    assert.ok((await pool.query("select next_run_at > now() as later from agent_schedules where id = $1", [digest])).rows[0].later, "the schedule moved on to its next time");
  });
});
