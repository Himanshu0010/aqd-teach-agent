// The worker with its real handlers over PostgreSQL: research jobs, mail decisions and sends, replay, and the sweeps. Only
// the model (FakeStages) and the mail provider (FakeTransport) are fakes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { getAgent } from "../lib/platform/agents";
import { revokeConnection } from "../lib/platform/connections";
import { cancelJobs, enqueueJob } from "../lib/platform/jobs";
import { EVALUATOR_VERSION } from "../lib/platform/policy";
import { confirmScope, getResearchRun, startResearch, submitAnswers } from "../lib/platform/research";
import { approveVersion, proposalDigest } from "../lib/platform/skills";
import { importCsv } from "../lib/platform/sources/import";
import { ACTOR, invoiceCsv, seedGmailRun, seedOwner } from "./fixtures/research-data";
import { FakeStages } from "./fixtures/research-stages";
import { recordingLogger, settle, testWorker } from "./fixtures/platform-inbox/worker-harness";
import { effectState, seedEffect, seedLiveSkill } from "./platform-outbox-fixtures";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { AGENT_ADDRESS, countRows, deliver, deterministicManualFixture, newAgent, seedFeed, withIngressEnv } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const MINUTE = 60_000;

const row = async <T extends Record<string, unknown>>(pool: pg.Pool, sql: string, params: unknown[] = []) => (await pool.query<T>(sql, params)).rows[0]!;
const rows = async <T extends Record<string, unknown>>(pool: pg.Pool, sql: string, params: unknown[] = []) => (await pool.query<T>(sql, params)).rows;

// ---------------------------------------------------------------------------------------------------------------
// Research and replay

test("the worker takes a research run from its first description to a manual ready for approval, and runs the replay job of the approved version", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages({ proposal: { category: true } });
    const worker = testWorker(pool, { stages });
    const owner = await seedOwner(pool);
    await importCsv(pool, { agentId: owner.agent.id, skillId: owner.skill.id, csv: invoiceCsv(40), actor: ACTOR });

    const started = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
    assert.equal(await settle(worker), 1, "interpretation ran");
    assert.equal((await getResearchRun(pool, owner.agent.id, owner.skill.id, started.id))!.status, "awaiting_scope");

    await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: started.id, scope: { source: { kind: "import" } }, actor: ACTOR });
    await settle(worker);
    let run = (await getResearchRun(pool, owner.agent.id, owner.skill.id, started.id))!;
    assert.equal(run.status, "needs_answers");
    assert.deepEqual(run.progress, { batches: 2, done: 2 });
    assert.equal(stages.researchInputs.length, 2);
    assert.equal(stages.synthesisInputs.length, 1);

    await submitAnswers(pool, {
      agentId: owner.agent.id,
      skillId: owner.skill.id,
      runId: started.id,
      answers: { "q-bank-changes": "always", "q-attachments": "review", "q-new-vendors": "review" },
      recipients: [{ id: "finance", address: "finance@example.com", label: "Finance" }],
      actor: ACTOR,
    });
    await settle(worker);
    run = (await getResearchRun(pool, owner.agent.id, owner.skill.id, started.id))!;
    assert.equal(run.status, "ready_for_review");
    assert.deepEqual(await rows(pool, "select distinct status from jobs"), [{ status: "done" }], "every job of the run finished");

    // Approve, then the worker runs the fresh replay of that version over the held-out messages.
    const current = (await getAgent(pool, owner.agent.id))!;
    const version = await approveVersion(pool, {
      agentId: owner.agent.id,
      skillId: owner.skill.id,
      runId: started.id,
      revision: run.revision,
      expectedDigest: proposalDigest({ manual: run.proposal, recipients: run.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: current.revision }),
      approvedBy: ACTOR,
      evaluatorVersion: EVALUATOR_VERSION,
    });
    await enqueueJob(pool, { kind: "replay.fresh", agentId: owner.agent.id, refId: version.id, payload: { versionId: version.id } });
    assert.equal(await settle(worker), 1);
    assert.equal(await countRows(pool, "select 1 from replay_items where version_id = $1 and kind = 'fresh' and agent_id = $2", [version.id, owner.agent.id]), 8, "one fresh item per held-out message");
    assert.equal((await row<{ status: string }>(pool, "select status from jobs where kind = 'replay.fresh'")).status, "done");
  });
});

test("a replay job for a version that does not exist, or is another agent's, fails for good and replays nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const worker = testWorker(pool);
    const owner = await seedOwner(pool);
    const intruder = await newAgent(pool);
    await importCsv(pool, { agentId: owner.agent.id, skillId: owner.skill.id, csv: invoiceCsv(40), actor: ACTOR });
    const run = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
    await settle(worker);
    await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: run.id, scope: { source: { kind: "import" } }, actor: ACTOR });
    await settle(worker);
    await submitAnswers(pool, {
      agentId: owner.agent.id,
      skillId: owner.skill.id,
      runId: run.id,
      answers: { "q-bank-changes": "always" },
      recipients: [{ id: "finance", address: "finance@example.com", label: "Finance" }],
      actor: ACTOR,
    });
    await settle(worker);
    const ready = (await getResearchRun(pool, owner.agent.id, owner.skill.id, run.id))!;
    const capability = (await getAgent(pool, owner.agent.id))!.revision;
    const version = await approveVersion(pool, {
      agentId: owner.agent.id,
      skillId: owner.skill.id,
      runId: run.id,
      revision: ready.revision,
      expectedDigest: proposalDigest({ manual: ready.proposal, recipients: ready.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: capability }),
      approvedBy: ACTOR,
      evaluatorVersion: EVALUATOR_VERSION,
    });
    const classifyCalls = worker.stages.classifyInputs.length;
    const freshBefore = await countRows(pool, "select 1 from replay_items where kind = 'fresh'"); // The run's own pre-approval simulation.

    // The owner's version, asked for by a job of another agent: it looks exactly like a version that does not exist.
    const foreign = await enqueueJob(pool, { kind: "replay.fresh", agentId: intruder.id, refId: "foreign", payload: { versionId: version.id } });
    const missing = await enqueueJob(pool, { kind: "replay.fresh", agentId: owner.agent.id, refId: "missing", payload: { versionId: randomUUID() } });
    await settle(worker);
    const states = await rows<{ id: string; status: string; attempts: number }>(pool, "select id, status, attempts from jobs where id = any($1::uuid[])", [[foreign.id, missing.id]]);
    assert.equal(states.length, 2);
    assert.ok(states.every((state) => state.status === "failed" && state.attempts === 1), "a ReplayError is not retried");
    assert.equal(await countRows(pool, "select 1 from replay_items where kind = 'fresh'"), freshBefore, "nothing was replayed for either job");
    assert.equal(await countRows(pool, "select 1 from replay_items where version_id is not null"), 0);
    assert.equal(worker.stages.classifyInputs.length, classifyCalls, "and no message was sent to the classifier");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Mail

test("a live skill's invoice is forwarded exactly once, a bank change goes to review, a delivery report is skipped, and a redelivery changes nothing", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { mode: "live", manual: deterministicManualFixture() });
      const worker = testWorker(pool);
      const invoice = feed.mail({ messageId: "<w-inv-1@vendor.example.com>", subject: "Invoice INV-2001 for March services", text: "Please find invoice INV-2001. Amount due: EUR 640.00." });
      const bank = feed.mail({ subject: "Updated payment instructions", text: "Our bank details have changed. Please pay the new account from now on." });
      const dsn = feed.mail({ envelopeFrom: "", subject: "Delivery Status Notification (Failure)", text: "Delivery to the following recipient failed permanently: finance@example.com" });

      assert.equal((await deliver(pool, invoice)).status, "admitted");
      await deliver(pool, bank);
      await deliver(pool, dsn);
      await settle(worker);

      const decisions = await rows<{ action: string; rule_id: string | null; reason: string }>(pool, "select action, rule_id, reason from decisions where agent_id = $1 order by action", [feed.agent.id]);
      assert.deepEqual(decisions.map((decision) => [decision.action, decision.rule_id]), [
        ["forward", "invoice-subject-to-finance"],
        ["review", "bank-change"],
        ["skip", null],
      ]);
      assert.equal(decisions[2]!.reason, "loop");
      assert.equal(worker.transport.accepted.length, 1);
      const sent = worker.transport.accepted[0]!;
      assert.deepEqual([sent.from, sent.to, sent.subject], [AGENT_ADDRESS, "finance@example.com", "Fwd: Invoice INV-2001 for March services"]);
      assert.equal(await countRows(pool, "select 1 from outbox_effects where status = 'sent'"), 1);
      assert.equal(worker.stages.classifyInputs.length, 0, "a manual with no category never calls the classifier");

      // The Worker retries the same delivery, and an operator re-runs the same job: still one send.
      assert.equal((await deliver(pool, invoice)).status, "duplicate");
      assert.equal(await settle(worker), 0);
      const decideJob = await row<{ id: string }>(pool, "select id from jobs where kind = 'mail.decide' order by created_at limit 1");
      await pool.query("update jobs set status = 'queued', attempts = 0, run_after = now() where id = $1", [decideJob.id]);
      await settle(worker);
      assert.equal(worker.transport.calls.length, 1, "the effect key makes a second decision and a second send impossible");
    }),
  );
});

test("in shadow mode the same mail is decided and logged, and nothing is queued to send", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { mode: "shadow", manual: deterministicManualFixture() });
      const worker = testWorker(pool);
      await deliver(pool, feed.mail({ subject: "Invoice INV-2002", text: "Please find invoice INV-2002. Amount due: EUR 12.00." }));
      await deliver(pool, feed.mail({ subject: "Bank notice", text: "Our bank details have changed, use the new account." }));
      await settle(worker);

      assert.deepEqual(await rows(pool, "select action, mode from decisions where agent_id = $1 order by action", [feed.agent.id]), [
        { action: "forward", mode: "shadow" },
        { action: "review", mode: "shadow" },
      ]);
      assert.equal(await countRows(pool, "select 1 from outbox_effects"), 0);
      assert.equal(await countRows(pool, "select 1 from jobs where kind = 'outbox.send'"), 0);
      assert.equal(worker.transport.calls.length, 0);
    }),
  );
});

test("a send the provider rejects before accepting is queued again by the send handler, and the next attempt delivers it once", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { mode: "live", manual: deterministicManualFixture() });
      const worker = testWorker(pool);
      worker.transport.script({ kind: "reject", permanent: false, error: "temporarily unavailable" });
      await deliver(pool, feed.mail({ subject: "Invoice INV-2003", text: "Please find invoice INV-2003. Amount due: EUR 55.00." }));

      let released = 0;
      for (let tick = 0; tick < 6 && worker.transport.accepted.length === 0; tick++) released += (await worker.tickOnce()).released;
      assert.equal(released, 1, "the handler handed the rejected send back itself");
      assert.equal(worker.transport.calls.length, 2, "rejected once, then sent");
      assert.equal(worker.transport.accepted.length, 1);
      const effect = await row<{ id: string; status: string }>(pool, "select id, status from outbox_effects");
      const state = await effectState(pool, effect.id);
      assert.equal(state.status, "sent");
      assert.deepEqual(state.attempts.map((attempt) => attempt.status), ["rejected", "accepted"]);
      assert.equal(state.counter, 1, "the cap unit of the rejected attempt was returned");
    }),
  );
});

test("a job found leased by a dead worker after its send began is never sent again: the effect becomes unknown", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const worker = testWorker(pool);
    const seed = await seedLiveSkill(pool);
    const effect = await seedEffect(pool, seed);
    // The crash: a send started (attempt `started`, effect `authorized`) and the worker's lease on the job then expired.
    await pool.query("update outbox_effects set status = 'authorized' where id = $1", [effect.effectId]);
    await pool.query("insert into effect_attempts (effect_id, attempt, status) values ($1, 1, 'started')", [effect.effectId]);
    await pool.query("update jobs set status = 'leased', lease_owner = 'dead-worker', lease_until = now() - interval '1 minute', attempts = 1, run_after = now() where id = $1", [effect.jobId]);

    const result = await worker.tickOnce();
    assert.equal(result.leased, 1);
    assert.equal(worker.transport.calls.length, 0, "nothing was sent");
    const state = await effectState(pool, effect.effectId);
    assert.equal(state.status, "unknown");
    assert.equal(state.attempts[0]!.status, "unknown");
    assert.equal((await row<{ status: string }>(pool, "select status from jobs where id = $1", [effect.jobId])).status, "done");
  });
});

test("mail decisions wait, retrying, while the shared agent address is not configured", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { mode: "shadow", manual: deterministicManualFixture() });
      const log = recordingLogger();
      const worker = testWorker(pool, { logger: log.logger });
      await deliver(pool, feed.mail({ subject: "Invoice INV-2004", text: "Please find invoice INV-2004. Amount due: EUR 7.00." }));

      const result = await withIngressEnv(() => worker.tickOnce(), { AQD_AGENT_EMAIL_ADDRESS: undefined });
      assert.equal(result.retried, 1);
      assert.equal(await countRows(pool, "select 1 from decisions"), 0);
      const job = await row<{ status: string; last_error: string }>(pool, "select status, last_error from jobs where kind = 'mail.decide'");
      assert.deepEqual([job.status, job.last_error], ["queued", "Error"], "the error is kept as its class only");

      await settle(worker);
      assert.equal(await countRows(pool, "select 1 from decisions"), 1, "decided once the address is back");
    }),
  );
});

test("a database error that quotes the mail never puts the mail in a job row or a log line", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { mode: "shadow", manual: deterministicManualFixture() });
      const log = recordingLogger();
      const worker = testWorker(pool, { logger: log.logger });
      const marker = `CONFIDENTIAL-${randomUUID()}`;
      await deliver(pool, feed.mail({ subject: "Invoice INV-2005", text: `Please find invoice INV-2005. ${marker} Amount due: EUR 3.00.` }));
      // Every decision insert now fails with an error whose message quotes the stored mail text.
      await pool.query(`create function quote_mail() returns trigger language plpgsql as $$
        begin raise exception 'cannot decide: %', (select mail ->> 'text' from inbound_events where id = new.event_id); end $$`);
      await pool.query("create trigger quote_mail before insert on decisions for each row execute function quote_mail()");

      await settle(worker);
      const job = await row<{ status: string; last_error: string; attempts: number }>(pool, "select status, last_error, attempts from jobs where kind = 'mail.decide'");
      assert.equal(job.status, "failed");
      assert.equal(job.attempts, 5);
      assert.match(job.last_error, /^\w+ P0001$/, "the class and SQLSTATE only");
      assert.ok(!JSON.stringify(await rows(pool, "select * from jobs")).includes(marker), "no job row holds it");
      assert.ok(!JSON.stringify(await rows(pool, "select * from audit_events")).includes(marker), "no audit event holds it");
      assert.ok(!log.text().includes(marker), "no log line holds it");
      assert.ok(log.named("job.error").length === 5);
    }),
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Sweeps

test("every tick makes a stalled send unknown, and leaves a send that is still within its deadline alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const log = recordingLogger();
    const worker = testWorker(pool, { logger: log.logger, leaseMs: 1_000, sendDeadlineMs: 2_000 });
    const seed = await seedLiveSkill(pool);
    const stalled = await seedEffect(pool, seed);
    const running = await seedEffect(pool, seed);
    for (const [effect, age] of [[stalled, "10 minutes"], [running, "1 second"]] as const) {
      await pool.query("update outbox_effects set status = 'authorized' where id = $1", [effect.effectId]);
      await pool.query("insert into effect_attempts (effect_id, attempt, status, started_at) values ($1, 1, 'started', now() - $2::interval)", [effect.effectId, age]);
    }

    await worker.tickOnce();
    assert.equal((await effectState(pool, stalled.effectId)).status, "unknown");
    assert.equal((await effectState(pool, running.effectId)).status, "authorized", "started 1 s ago, inside lease plus deadline (3 s)");
    assert.equal(worker.transport.calls.length, 0);
    assert.equal(log.named("outbox.stalled")[0]!.fields.effects, 1);
    assert.equal((await row<{ n: number }>(pool, "select count(*)::int as n from audit_events where operation = 'outbox.unknown' and target = $1", [stalled.effectId])).n, 1);
  });
});

test("a research run still acquiring through a revoked Gmail connection is failed by the sweep once no acquire job is left for it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    // The acquire job is replaced by one that does nothing, so only the sweep can change a run.
    const worker = testWorker(pool, { handlers: { "research.acquire": async () => "done" } });
    const orphaned = await seedOwner(pool, { gmail: true });
    const waiting = await seedOwner(pool, { gmail: true });
    const first = await seedGmailRun(pool, orphaned.agent, orphaned.skill, orphaned.connection!);
    const second = await seedGmailRun(pool, waiting.agent, waiting.skill, waiting.connection!);
    await enqueueJob(pool, { kind: "research.acquire", agentId: waiting.agent.id, refId: second.runId, payload: { runId: second.runId } });

    // The first connection is revoked through the API function, which finds no acquire job to cancel (the run's job is gone,
    // as when the process that should have settled the run died). The second is revoked behind the job's back.
    const revoked = await revokeConnection(pool, orphaned.agent.id, orphaned.connection!.id, ACTOR);
    assert.deepEqual(revoked.cancelledRunIds, []);
    await pool.query("update connections set status = 'revoked', revoked_at = now() where id = $1", [waiting.connection!.id]);

    const statusOf = async (runId: string) => (await row<{ status: string; error: string | null }>(pool, "select status, error from research_runs where id = $1", [runId]));
    await worker.tickOnce();
    const failed = await statusOf(first.runId);
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /connection was revoked/);
    assert.equal((await statusOf(second.runId)).status, "acquiring", "its acquire job was still queued when the sweep looked, so the sweep left the run to it");

    await worker.tickOnce(); // The job has run (and done nothing); no acquire job is left for the run.
    assert.equal((await statusOf(second.runId)).status, "failed");
    assert.equal((await row<{ n: number }>(pool, "select count(*)::int as n from audit_events where operation = 'research.fail' and actor = 'worker'")).n, 2);
  });
});

test("retention runs on the first tick and then at most once an hour, and a failed purge is retried after five minutes without stopping the jobs", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const log = recordingLogger();
    let clock = new Date("2026-07-01T10:00:00.000Z");
    const worker = testWorker(pool, { logger: log.logger, now: () => clock, handlers: { "mail.decide": async () => "done" } });
    const agent = await newAgent(pool);
    const expiring = async (at: Date) => {
      const owner = await seedOwner(pool);
      await importCsv(pool, { agentId: owner.agent.id, skillId: owner.skill.id, csv: invoiceCsv(2), actor: ACTOR });
      await pool.query("update evidence_refs set expires_at = $2 where agent_id = $1", [owner.agent.id, at]);
      return owner.agent.id;
    };
    const stored = (agentId: string) => countRows(pool, "select 1 from evidence_refs where agent_id = $1", [agentId]);

    const early = await expiring(new Date(clock.getTime() - MINUTE));
    const later = await expiring(new Date(clock.getTime() + 10 * MINUTE));
    await worker.tickOnce();
    assert.equal(await stored(early), 0, "the first tick purges");
    assert.equal(await stored(later), 2);
    assert.equal(log.named("retention.purged").length, 1);
    assert.deepEqual(log.named("retention.purged")[0]!.fields, { evidenceRefs: 2, replayItems: 0, mailsCleared: 0 });

    clock = new Date(clock.getTime() + 30 * MINUTE);
    await worker.tickOnce();
    assert.equal(await stored(later), 2, "half an hour later it is not time yet, though the evidence is due");
    clock = new Date(clock.getTime() + 31 * MINUTE);
    await worker.tickOnce();
    assert.equal(await stored(later), 0, "past the hour it purges again");

    // A purge that fails is logged, does not stop the tick's jobs, and is retried after five minutes.
    const third = await expiring(new Date(clock.getTime() - MINUTE));
    await pool.query("create function refuse_delete() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$");
    await pool.query("create trigger refuse_delete before delete on evidence_refs for each row execute function refuse_delete()");
    clock = new Date(clock.getTime() + 61 * MINUTE);
    const job = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: randomUUID(), payload: { eventId: randomUUID() } });
    assert.equal((await worker.tickOnce()).done, 1, "the job ran although the purge failed");
    assert.equal((await row<{ status: string }>(pool, "select status from jobs where id = $1", [job.id])).status, "done");
    assert.equal(log.named("sweep.retention_failed").length, 1);
    assert.equal(await stored(third), 2);

    clock = new Date(clock.getTime() + 4 * MINUTE);
    await worker.tickOnce();
    assert.equal(log.named("sweep.retention_failed").length, 1, "not retried before five minutes");
    await pool.query("drop trigger refuse_delete on evidence_refs");
    clock = new Date(clock.getTime() + 2 * MINUTE);
    await worker.tickOnce();
    assert.equal(await stored(third), 0, "retried after five minutes, and it worked");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Health

test("health reports the queue, the oldest due job, unknown sends, and recent failures", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const worker = testWorker(pool, { handlers: { "mail.decide": async () => "done" } });
    const empty = await worker.health();
    assert.deepEqual(empty, { queued: 0, oldestQueuedAgeMs: null, unknownEffects: 0, failedJobs: 0, inFlight: 0 });

    const agent = await newAgent(pool);
    await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "due", payload: { eventId: randomUUID() }, runAfter: new Date(Date.now() - 5_000) });
    await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "later", payload: { eventId: randomUUID() }, runAfter: new Date(Date.now() + 60 * MINUTE) });
    const failed = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "failed", payload: { eventId: randomUUID() } });
    await pool.query("update jobs set status = 'failed' where id = $1", [failed.id]);
    const old = await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: "old-failure", payload: { eventId: randomUUID() } });
    await pool.query("update jobs set status = 'failed', updated_at = now() - interval '3 days' where id = $1", [old.id]);
    const seed = await seedLiveSkill(pool);
    const effect = await seedEffect(pool, seed);
    await pool.query("update outbox_effects set status = 'unknown' where id = $1", [effect.effectId]);
    await cancelJobs(pool, { jobIds: [effect.jobId] });

    const health = await worker.health();
    assert.equal(health.queued, 2, "the due job and the later one");
    assert.ok(health.oldestQueuedAgeMs !== null && health.oldestQueuedAgeMs >= 3_000 && health.oldestQueuedAgeMs < 30_000, String(health.oldestQueuedAgeMs));
    assert.equal(health.unknownEffects, 1);
    assert.equal(health.failedJobs, 1, "only failures of the last day");
    assert.equal(health.inFlight, 0);
  });
});

test("jobs of two agents run side by side, and every stage call is scoped to its own agent and skill", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const worker = testWorker(pool, { stages });
    const a = await seedOwner(pool);
    const b = await seedOwner(pool);
    await startResearch(pool, { agentId: a.agent.id, skillId: a.skill.id, actor: ACTOR });
    await startResearch(pool, { agentId: b.agent.id, skillId: b.skill.id, actor: ACTOR });
    assert.equal(await settle(worker), 2);
    assert.deepEqual(
      stages.interpretInputs.map((input) => [input.scope.agentId, input.scope.skillId]).sort(),
      [[a.agent.id, a.skill.id], [b.agent.id, b.skill.id]].sort(),
    );
    for (const owner of [a, b]) {
      const runs = await rows<{ status: string }>(pool, "select status from research_runs where agent_id = $1", [owner.agent.id]);
      assert.deepEqual(runs, [{ status: "awaiting_scope" }]);
    }
  });
});
