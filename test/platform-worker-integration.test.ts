// The worker with its real handlers over PostgreSQL: research jobs, mail decisions and sends, replay, and the sweeps. Only
// the model (FakeStages) and the mail provider (FakeTransport) are fakes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { listActivity } from "../lib/platform/activity";
import { getAgent } from "../lib/platform/agents";
import { revokeConnection } from "../lib/platform/connections";
import { cancelJobs, enqueueJob } from "../lib/platform/jobs";
import { EVALUATOR_VERSION } from "../lib/platform/policy";
import { confirmScope, getResearchRun, startResearch, submitAnswers } from "../lib/platform/research";
import { StageInputError } from "../lib/platform/stages";
import { approveVersion, proposalDigest } from "../lib/platform/skills";
import { importCsv } from "../lib/platform/sources/import";
import { ACTOR, invoiceCsv, seedGmailRun, seedOwner } from "./fixtures/research-data";
import { FakeStages } from "./fixtures/research-stages";
import { deferred, recordingLogger, settle, testWorker, waitFor } from "./fixtures/platform-inbox/worker-harness";
import type { FlueStoreState } from "../lib/platform/flue-store";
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

/** An owner with examples and a research run that has been started: its interpret job is queued. */
async function startedRun(pool: pg.Pool) {
  const owner = await seedOwner(pool);
  await importCsv(pool, { agentId: owner.agent.id, skillId: owner.skill.id, csv: invoiceCsv(40), actor: ACTOR });
  const run = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
  return { owner, runId: run.id };
}

const runState = async (pool: pg.Pool, runId: string) => row<{ status: string; error: string | null }>(pool, "select status, error from research_runs where id = $1", [runId]);

test("a research job that fails for good fails its run with a reason the owner can read, so the owner is not left waiting and can start again", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const marker = `SECRET-${randomUUID()}`;
    const log = recordingLogger();

    // A permanent error in the middle of the pipeline: the stage is given an input it can never accept.
    const stages = new FakeStages({
      researchBatch: () => {
        throw new StageInputError(`${marker} is over the limit`);
      },
    });
    const worker = testWorker(pool, { stages, logger: log.logger });
    const { owner, runId } = await startedRun(pool);
    await settle(worker); // interpret
    await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId, scope: { source: { kind: "import" } }, actor: ACTOR });
    await settle(worker);
    let state = await runState(pool, runId);
    assert.equal(state.status, "failed");
    assert.match(state.error ?? "", /^Researching batch \d could not be completed, so research stopped\. Start the research again\.$/);
    assert.equal(await countRows(pool, "select 1 from jobs where status in ('queued', 'leased')"), 0, "its jobs ended with it, and none is left to run");
    assert.equal((await row<{ n: number }>(pool, "select count(*)::int as n from audit_events where operation = 'research.fail' and target = $1 and actor = 'worker'", [runId])).n, 1);
    assert.ok(log.named("research.run_failed").length >= 1);
    assert.equal((await settle(worker)), 0, "nothing keeps running for the failed run");
    assert.equal((await rows(pool, "select 1 from research_runs where status = 'failed'")).length, 1);

    // The owner can start the research again, as after any failed run.
    const again = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
    assert.equal(again.status, "queued");

    // An error that is not a validation error, thrown on every attempt (a socket error, a Flue boot failure).
    const flaky = testWorker(pool, {
      stages: new FakeStages({
        interpret: () => {
          throw new Error(`${marker} socket hang up`);
        },
      }),
      logger: log.logger,
    });
    await settle(flaky);
    const job = await row<{ status: string; attempts: number; last_error: string }>(pool, "select status, attempts, last_error from jobs where kind = 'research.interpret' and ref_id = $1", [again.id]);
    assert.deepEqual([job.status, job.attempts], ["failed", 5], "retried until its attempts were used up");
    state = await runState(pool, again.id);
    assert.equal(state.status, "failed");
    assert.match(state.error ?? "", /^Understanding the goal could not be completed, so research stopped\. Start the research again\.$/);
    assert.ok(!JSON.stringify([state, job]).includes(marker), "the owner and the job row see nothing of the error's message");
    assert.ok(!log.text().includes(marker));
    assert.equal((await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR })).status, "queued");
  });
});

test("a run whose job lost its lease on the last attempt (a worker killed during a long stage) is failed by the next sweep", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const log = recordingLogger();
    const worker = testWorker(pool, { logger: log.logger });
    const { runId } = await startedRun(pool);
    const other = await startedRun(pool);
    // The first run's job was on its last attempt when its worker died; the second run's job still has attempts to spend.
    await pool.query(
      `update jobs set status = 'leased', attempts = max_attempts, lease_owner = 'dead-worker:1:ab', lease_until = now() - interval '1 minute'
       where kind = 'research.interpret' and ref_id = $1`,
      [runId],
    );
    await pool.query(
      `update jobs set status = 'leased', attempts = 1, lease_owner = 'dead-worker:1:ab', lease_until = now() - interval '1 minute'
       where kind = 'research.interpret' and ref_id = $1`,
      [other.runId],
    );

    await worker.tickOnce(); // The queue fails the job on its last attempt; the second run's job is taken over and run.
    await worker.tickOnce(); // Nothing is left that could move the first run on.
    const state = await runState(pool, runId);
    assert.equal(state.status, "failed");
    assert.match(state.error ?? "", /^Understanding the goal could not be completed/);
    assert.equal((await runState(pool, other.runId)).status, "awaiting_scope", "a run whose job could still run is not touched");
    assert.equal(log.named("research.stalled_runs_failed").length, 1);
    assert.equal(log.named("research.stalled_runs_failed")[0]!.fields.runs, 1);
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

test("mail decisions are not leased while the shared agent address is unusable, so they spend no attempt, and they are decided once it is back", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { mode: "shadow", manual: deterministicManualFixture() });
      const log = recordingLogger();
      const worker = testWorker(pool, { logger: log.logger });
      await deliver(pool, feed.mail({ subject: "Invoice INV-2004", text: "Please find invoice INV-2004. Amount due: EUR 7.00." }));
      const decideJob = () => row<{ status: string; attempts: number; last_error: string | null }>(pool, "select status, attempts, last_error from jobs where kind = 'mail.decide'");

      // Far more ticks than a job has attempts, with the address missing and then not an address.
      for (const address of [undefined, undefined, undefined, undefined, undefined, undefined, "not an address"]) {
        const result = await withIngressEnv(() => worker.tickOnce(), { AQD_AGENT_EMAIL_ADDRESS: address });
        assert.deepEqual(result, { leased: 0, done: 0, retried: 0, failed: 0, lost: 0, released: 0 });
      }
      assert.deepEqual(await decideJob(), { status: "queued", attempts: 0, last_error: null }, "waiting costs nothing: every attempt is still there");
      assert.equal(await countRows(pool, "select 1 from decisions"), 0);
      assert.equal(log.named("mail.decide_waiting").length, 1, "said once, not on every poll");
      assert.equal(log.named("mail.decide_waiting")[0]!.level, "warn");
      assert.equal(log.named("mail.decide_waiting")[0]!.fields.variable, "AQD_AGENT_EMAIL_ADDRESS");
      assert.deepEqual(log.named("job.error"), []);
      assert.equal(log.named("worker.loop_error").length, 0);
      const health = await worker.health();
      assert.equal(health.queued, 1, "the operator sees the waiting decision in the queue");
      assert.notEqual(health.oldestQueuedAgeMs, null);

      // Work that does not need the address is not held up by it.
      const research = await startedRun(pool);
      assert.equal((await withIngressEnv(() => worker.tickOnce(), { AQD_AGENT_EMAIL_ADDRESS: undefined })).leased, 1, "research still runs");
      assert.equal((await runState(pool, research.runId)).status, "awaiting_scope");

      await settle(worker);
      assert.equal(await countRows(pool, "select 1 from decisions"), 1, "decided once the address is back");
      assert.deepEqual(await decideJob(), { status: "done", attempts: 1, last_error: null });
      assert.equal(log.named("mail.decide_resumed").length, 1);
    }),
  );
});

test("a worker given the shared address in its options decides mail whatever the environment says", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const feed = await seedFeed(pool, { mode: "shadow", manual: deterministicManualFixture() });
      const worker = testWorker(pool, { sharedAddress: AGENT_ADDRESS });
      await deliver(pool, feed.mail({ subject: "Invoice INV-2006", text: "Please find invoice INV-2006. Amount due: EUR 9.00." }));
      await withIngressEnv(() => settle(worker), { AQD_AGENT_EMAIL_ADDRESS: undefined });
      assert.equal(await countRows(pool, "select 1 from decisions"), 1);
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

test("the Flue journal is rotated when it is past its age and the worker is idle, at once when it is overdue, and a failed rotation is logged and retried", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const log = recordingLogger();
    let clock = new Date("2026-07-01T10:00:00.000Z");
    let state: FlueStoreState = "fresh";
    const rotations: Date[] = [];
    let failing = false;
    const gate = deferred();
    const worker = testWorker(pool, {
      logger: log.logger,
      now: () => clock,
      handlers: { "mail.decide": async () => (await gate.promise, "done") },
      flueStore: {
        state: async () => state,
        rotate: async (now) => {
          if (failing) throw new Error("disk full");
          rotations.push(now);
          state = "fresh";
          return ["a.db", "a.db-wal"];
        },
      },
    });
    const agent = await newAgent(pool);
    const advance = (ms: number) => void (clock = new Date(clock.getTime() + ms));

    await worker.tickOnce();
    assert.equal(rotations.length, 0, "a fresh journal is left alone");

    // Due, but a handler is running: wait for an idle moment instead of cutting the stage's runtime under it.
    advance(61 * MINUTE); // The worker looks at the journal about once an hour.
    await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: randomUUID(), payload: { eventId: randomUUID() } });
    const busy = worker.tickOnce();
    await waitFor(async () => (await worker.health()).inFlight === 1, 5000, "the handler to start");
    state = "due";
    advance(61 * MINUTE);
    await worker.tickOnce();
    assert.equal(rotations.length, 0, "due and busy: not rotated");

    // Overdue: rotate without waiting for an idle moment.
    state = "overdue";
    advance(2 * MINUTE);
    await worker.tickOnce();
    assert.equal(rotations.length, 1, "overdue: rotated while busy");
    assert.deepEqual(log.named("flue.rotated")[0]!.fields, { reason: "overdue", filesRemoved: 2, inFlight: 1 });
    gate.resolve();
    await busy;

    // Due and idle: rotate on the next look. A rotation that fails is logged and tried again within five minutes.
    state = "due";
    failing = true;
    advance(61 * MINUTE);
    await worker.tickOnce();
    assert.equal(rotations.length, 1);
    assert.equal(log.named("sweep.flue_rotation_failed").length, 1);
    assert.ok(!log.text().includes("disk full"), "only the class of the failure is logged");
    failing = false;
    advance(6 * MINUTE);
    await worker.tickOnce();
    assert.equal(rotations.length, 2, "due and idle: rotated");
    assert.equal(state, "fresh");
    advance(61 * MINUTE);
    await worker.tickOnce();
    assert.equal(rotations.length, 2, "a fresh journal is not rotated again");
  });
});

test("a message whose decision job failed for good gets a visible review decision, and nothing is sent for it", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const log = recordingLogger();
      const feed = await seedFeed(pool, { sender: "billing@vendor.example.com", mode: "live" });
      const worker = testWorker(pool, { logger: log.logger, handlers: { "mail.decide": async () => "done" } });
      const failed = await deliver(pool, feed.mail({ subject: "Invoice that could not be decided", text: "Pay EUR 640 to IBAN DE00 1234." }));
      const queued = await deliver(pool, feed.mail({ subject: "Still waiting", text: "Another invoice, EUR 20." }));
      assert.equal(failed.status, "admitted");
      await pool.query("update jobs set status = 'failed', attempts = max_attempts, last_error = 'Error' where kind = 'mail.decide' and ref_id = $1", [failed.eventId]);
      await pool.query("update jobs set run_after = now() + interval '1 day' where kind = 'mail.decide' and ref_id = $1", [queued.eventId]);

      await worker.tickOnce();
      const decision = await row<{ action: string; reason: string; mode: string; recipient: string | null }>(pool, "select action, reason, mode, recipient from decisions where event_id = $1", [failed.eventId]);
      assert.deepEqual(decision, { action: "review", reason: "decide_failed", mode: "live", recipient: null });
      assert.equal(await countRows(pool, "select 1 from decisions where event_id = $1", [queued.eventId]), 0, "a message still waiting for its job is not given a decision");
      assert.equal(await countRows(pool, "select 1 from outbox_effects"), 0, "nothing was queued to send");
      assert.equal(log.named("decide.failed_recorded")[0]!.fields.messages, 1);

      // The owner sees it in Activity, as held for them, without the text.
      const items = await listActivity(pool, feed.agent.id, { action: "review" });
      assert.deepEqual(items.map((item) => item.kind === "decision" && [item.reason, item.subject]), [[ "decide_failed", "Invoice that could not be decided"]]);
      assert.ok(!JSON.stringify(items).includes("IBAN"));

      // Running again changes nothing, and a late success of the job cannot overwrite the decision either.
      await worker.tickOnce();
      assert.equal(await countRows(pool, "select 1 from decisions where event_id = $1", [failed.eventId]), 1);
    }),
  );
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
    assert.deepEqual(log.named("retention.purged")[0]!.fields, { evidenceRefs: 2, replayItems: 0, mailsCleared: 0, payloadsCleared: 0, classificationsCleared: 0, unroutedDeleted: 0 });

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

test("health reports the queue, the oldest due job, unknown sends and unknown owner notices, and recent failures", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const worker = testWorker(pool, { handlers: { "mail.decide": async () => "done" } });
    const empty = await worker.health();
    assert.deepEqual(empty, { queued: 0, oldestQueuedAgeMs: null, unknownEffects: 0, unknownNotices: 0, failedJobs: 0, inFlight: 0, overdueSchedules: 0, stalledJobs: 0, deadJobs: 0, alerts: [] });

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
    // Two notices to the owner whose outcome nobody knows (a message that may or may not have reached them), and one that did go: only the first two count.
    for (const [status, key] of [["unknown", "a"], ["unknown", "b"], ["sent", "c"], ["failed", "d"]] as const) {
      await pool.query(
        "insert into owner_notices (agent_id, kind, channel, destination, dedupe_key, subject, body, status) values ($1, 'daily_digest', 'whatsapp', '+12025550100', $2, 's', 'Your update', $3)",
        [agent.id, `health:${key}`, status],
      );
    }

    // One that became unknown three days ago is not counted: nothing an operator can do settles a notice, and it stays in the ledger for
    // 90 days, so counting it would keep the alert on every health line for three months.
    await pool.query(
      "insert into owner_notices (agent_id, kind, channel, destination, dedupe_key, subject, body, status, updated_at) values ($1, 'daily_digest', 'whatsapp', '+12025550100', 'health:old', 's', 'Your update', 'unknown', now() - interval '3 days')",
      [agent.id],
    );

    const health = await worker.health();
    assert.equal(health.queued, 2, "the due job and the later one");
    assert.ok(health.oldestQueuedAgeMs !== null && health.oldestQueuedAgeMs >= 3_000 && health.oldestQueuedAgeMs < 30_000, String(health.oldestQueuedAgeMs));
    assert.equal(health.unknownEffects, 1);
    assert.equal(health.unknownNotices, 2, "notices that became unknown in the last day, as failed jobs are counted; the one from three days ago is not");
    assert.equal(health.failedJobs, 1, "only failures of the last day");
    assert.equal(health.inFlight, 0);
    assert.deepEqual(
      health.alerts,
      ["1 send(s) with an unknown outcome need a person", "2 notice(s) to an owner with an unknown outcome in the last 24 hours need a person", "1 job(s) failed for good in the last 24 hours"],
      "the queue wait is within its target, the other three are not",
    );
    await pool.query("update jobs set run_after = now() - interval '2 minutes' where ref_id = 'due'");
    assert.match((await worker.health()).alerts[0]!, /^the oldest due job has waited 1[2-9]\d s$/);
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
