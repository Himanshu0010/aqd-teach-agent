// Research runs whose jobs failed for good: failRunOfFailedJob (the worker calls it when a research job fails) and
// failStalledRuns (its sweep, for what the first could not reach). The runs and jobs are seeded directly, so each test
// states the exact state it is about.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import type { JobKind } from "../lib/platform/contracts";
import { enqueueJob, type Job } from "../lib/platform/jobs";
import { failRunOfFailedJob, failStalledRuns } from "../lib/platform/research";
import { seedOwner } from "./fixtures/research-data";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

type Owner = Awaited<ReturnType<typeof seedOwner>>;
type JobState = "queued" | "leased" | "failed" | "done";

/** A run of the owner's skill in the given status and revision. Every run is the skill's newest when it is the only one. */
async function seedRun(pool: pg.Pool, owner: Owner, status: string, revision = 1): Promise<string> {
  const { rows } = await pool.query<{ id: string }>("insert into research_runs (agent_id, skill_id, status, revision) values ($1, $2, $3, $4) returning id", [owner.agent.id, owner.skill.id, status, revision]);
  return rows[0]!.id;
}

const PAYLOADS: Record<string, (runId: string, extra: Record<string, unknown>) => Record<string, unknown>> = {
  "research.interpret": (runId) => ({ runId }),
  "research.acquire": (runId) => ({ runId }),
  "research.evidence": (runId, extra) => ({ runId, batchIndex: extra.batchIndex ?? 0, evidenceIds: [randomUUID()] }),
  "research.synthesize": (runId, extra) => ({ runId, revision: extra.revision ?? 1 }),
};

/** A research job for the run, in the given state (a failed one has used all its attempts). */
async function seedJob(pool: pg.Pool, owner: Owner, kind: JobKind, runId: string, state: JobState, extra: Record<string, unknown> = {}): Promise<Job> {
  const job = await enqueueJob(pool, { kind, agentId: owner.agent.id, refId: randomUUID(), payload: PAYLOADS[kind]!(runId, extra) as never });
  if (state === "failed") await pool.query("update jobs set status = 'failed', attempts = max_attempts, last_error = 'Error' where id = $1", [job.id]);
  if (state === "leased") await pool.query("update jobs set status = 'leased', attempts = 1, lease_owner = 'someone', lease_until = now() + interval '1 hour' where id = $1", [job.id]);
  if (state === "done") await pool.query("update jobs set status = 'done' where id = $1", [job.id]);
  return job;
}

const runRow = async (pool: pg.Pool, runId: string) => (await pool.query<{ status: string; error: string | null }>("select status, error from research_runs where id = $1", [runId])).rows[0]!;
const statusOf = async (pool: pg.Pool, jobId: string) => (await pool.query<{ status: string }>("select status from jobs where id = $1", [jobId])).rows[0]!.status;

// ---------------------------------------------------------------------------------------------------------------
// failRunOfFailedJob

test("a research job that failed for good fails its run with the step named, cancels the run's other jobs, and is audited", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const cases: { kind: JobKind; status: string; extra?: Record<string, unknown>; revision?: number; reads: RegExp }[] = [
      { kind: "research.interpret", status: "queued", reads: /^Understanding the goal could not be completed, so research stopped\. Start the research again\.$/ },
      { kind: "research.interpret", status: "interpreting", reads: /^Understanding the goal could not be completed/ },
      { kind: "research.acquire", status: "acquiring", reads: /^Reading the mail could not be completed/ },
      { kind: "research.evidence", status: "researching", extra: { batchIndex: 2 }, reads: /^Researching batch 3 could not be completed/ },
      { kind: "research.synthesize", status: "synthesizing", extra: { revision: 2 }, revision: 2, reads: /^Writing the manual could not be completed/ },
    ];
    for (const entry of cases) {
      const owner = await seedOwner(pool);
      const runId = await seedRun(pool, owner, entry.status, entry.revision);
      const failedJob = await seedJob(pool, owner, entry.kind, runId, "failed", entry.extra);
      const sibling = await seedJob(pool, owner, "research.evidence", runId, "queued", { batchIndex: 5 });
      const leased = await seedJob(pool, owner, "research.evidence", runId, "leased", { batchIndex: 6 });

      assert.equal(await failRunOfFailedJob(pool, failedJob), true, `${entry.kind} in ${entry.status}`);
      const run = await runRow(pool, runId);
      assert.equal(run.status, "failed");
      assert.match(run.error ?? "", entry.reads);
      assert.equal(await statusOf(pool, sibling.id), "cancelled", "the run's other jobs are cancelled");
      assert.equal(await statusOf(pool, leased.id), "cancelled");
      assert.equal(await statusOf(pool, failedJob.id), "failed", "the job itself keeps its own record");
      const audit = await pool.query<{ actor: string; agent_id: string }>("select actor, agent_id from audit_events where operation = 'research.fail' and target = $1", [runId]);
      assert.deepEqual(audit.rows, [{ actor: "worker", agent_id: owner.agent.id }]);
    }
  });
});

test("a failed job fails nothing but the run step it worked on: a run that moved on, a newer synthesis revision, a finished run, and other kinds of job are left alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const stays = async (runId: string, expected: string) => assert.equal((await runRow(pool, runId)).status, expected);

    // An evidence job failing for a run that is already synthesizing, or an interpret job for one awaiting its scope.
    const synthesizing = await seedRun(pool, owner, "synthesizing");
    assert.equal(await failRunOfFailedJob(pool, await seedJob(pool, owner, "research.evidence", synthesizing, "failed")), false);
    await stays(synthesizing, "synthesizing");
    const waiting = await seedRun(pool, owner, "awaiting_scope");
    assert.equal(await failRunOfFailedJob(pool, await seedJob(pool, owner, "research.interpret", waiting, "failed")), false);
    await stays(waiting, "awaiting_scope");

    // A synthesis job of revision 1 failing late, after the owner's answers started revision 2.
    const second = await seedRun(pool, owner, "synthesizing", 2);
    assert.equal(await failRunOfFailedJob(pool, await seedJob(pool, owner, "research.synthesize", second, "failed", { revision: 1 })), false);
    await stays(second, "synthesizing");

    // A run that already ended is not rewritten.
    const cancelled = await seedRun(pool, owner, "cancelled");
    assert.equal(await failRunOfFailedJob(pool, await seedJob(pool, owner, "research.acquire", cancelled, "failed")), false);
    await stays(cancelled, "cancelled");
    const ready = await seedRun(pool, owner, "ready_for_review");
    assert.equal(await failRunOfFailedJob(pool, await seedJob(pool, owner, "research.synthesize", ready, "failed")), false);
    await stays(ready, "ready_for_review");

    // Jobs that are not research jobs, and payloads that name no run, do nothing.
    const working = await seedRun(pool, owner, "researching");
    const decision = await enqueueJob(pool, { kind: "mail.decide", agentId: owner.agent.id, refId: randomUUID(), payload: { eventId: randomUUID() } });
    assert.equal(await failRunOfFailedJob(pool, decision), false);
    const forged = { agentId: owner.agent.id, kind: "research.evidence" as const };
    assert.equal(await failRunOfFailedJob(pool, { ...forged, payload: { runId: "not-a-uuid" } }), false);
    assert.equal(await failRunOfFailedJob(pool, { ...forged, payload: null }), false);
    assert.equal(await failRunOfFailedJob(pool, { ...forged, kind: "research.synthesize", payload: { runId: working } }), false, "a synthesis job names its revision");
    await stays(working, "researching");
  });
});

test("a job of another agent that names the run fails nothing: it looks like a run that does not exist", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const intruder = await seedOwner(pool);
    const runId = await seedRun(pool, owner, "researching");
    const foreign = await seedJob(pool, intruder, "research.evidence", runId, "failed");
    assert.equal(await failRunOfFailedJob(pool, foreign), false);
    assert.deepEqual(await runRow(pool, runId), { status: "researching", error: null });
    assert.equal((await pool.query("select 1 from audit_events where operation = 'research.fail'")).rowCount, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// failStalledRuns

test("a working run with no job left to run and a job of its current step that failed for good is failed, once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const steps: { kind: JobKind; status: string; reads: RegExp; revision?: number }[] = [
      { kind: "research.interpret", status: "queued", reads: /Understanding the goal/ },
      { kind: "research.interpret", status: "interpreting", reads: /Understanding the goal/ },
      { kind: "research.acquire", status: "acquiring", reads: /Reading the mail/ },
      { kind: "research.evidence", status: "researching", reads: /Researching batch 1/ },
      { kind: "research.synthesize", status: "synthesizing", reads: /Writing the manual/, revision: 3 },
    ];
    const runs: { runId: string; reads: RegExp; agentId: string }[] = [];
    for (const step of steps) {
      const owner = await seedOwner(pool);
      const runId = await seedRun(pool, owner, step.status, step.revision);
      await seedJob(pool, owner, step.kind, runId, "failed", { revision: step.revision });
      await seedJob(pool, owner, "research.evidence", runId, "done", { batchIndex: 9 });
      runs.push({ runId, reads: step.reads, agentId: owner.agent.id });
    }

    assert.equal(await failStalledRuns(pool), 5);
    for (const { runId, reads, agentId } of runs) {
      const run = await runRow(pool, runId);
      assert.equal(run.status, "failed");
      assert.match(run.error ?? "", reads);
      assert.match(run.error ?? "", /Start the research again\.$/);
      const audit = await pool.query<{ agent_id: string; actor: string }>("select agent_id, actor from audit_events where operation = 'research.fail' and target = $1", [runId]);
      assert.deepEqual(audit.rows, [{ agent_id: agentId, actor: "worker" }], "failed under its own agent");
    }
    assert.equal(await failStalledRuns(pool), 0, "nothing is left to fail");
  });
});

test("a run that something can still move on, or that waits for the owner, or that no failed job explains, is left alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const untouched: { runId: string; status: string }[] = [];
    const keep = async (status: string, revision = 1) => {
      const runId = await seedRun(pool, owner, status, revision);
      untouched.push({ runId, status });
      return runId;
    };

    // One batch failed, but another batch of the run is still queued (or running): the run may yet be moved on.
    const queued = await keep("researching");
    await seedJob(pool, owner, "research.evidence", queued, "failed", { batchIndex: 0 });
    await seedJob(pool, owner, "research.evidence", queued, "queued", { batchIndex: 3 });
    const leased = await keep("synthesizing");
    await seedJob(pool, owner, "research.synthesize", leased, "failed");
    await seedJob(pool, owner, "research.synthesize", leased, "leased");
    // A job waiting out its backoff is queued too.
    const backoff = await keep("acquiring");
    await seedJob(pool, owner, "research.acquire", backoff, "failed");
    const retry = await seedJob(pool, owner, "research.evidence", backoff, "queued");
    await pool.query("update jobs set run_after = now() + interval '1 hour' where id = $1", [retry.id]);

    // The owner is the one to move these on.
    for (const status of ["awaiting_scope", "needs_answers", "ready_for_review"]) {
      const runId = await keep(status);
      await seedJob(pool, owner, "research.interpret", runId, "failed");
    }
    // No job failed for these: nothing says why they have no job, so the sweep does not guess.
    await keep("researching");
    const finished = await keep("interpreting");
    await seedJob(pool, owner, "research.interpret", finished, "done");
    // The failed job belongs to a step the run is past, or to another revision.
    const past = await keep("researching");
    await seedJob(pool, owner, "research.acquire", past, "failed");
    const older = await keep("synthesizing", 2);
    await seedJob(pool, owner, "research.synthesize", older, "failed", { revision: 1 });
    // Ended runs stay as they ended.
    for (const status of ["failed", "cancelled"]) {
      const runId = await keep(status);
      await seedJob(pool, owner, "research.evidence", runId, "failed");
    }

    assert.equal(await failStalledRuns(pool), 0);
    for (const { runId, status } of untouched) assert.equal((await runRow(pool, runId)).status, status, `${status} run`);
    assert.equal((await pool.query("select 1 from audit_events where operation = 'research.fail'")).rowCount, 0);
  });
});

test("a failed job of another agent does not stall a run; each agent's runs are judged by its own jobs", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const other = await newAgent(pool);
    const runId = await seedRun(pool, owner, "researching");
    // A job of another agent that names the owner's run, and has failed, explains nothing about the run.
    await enqueueJob(pool, { kind: "research.evidence", agentId: other.id, refId: randomUUID(), payload: { runId, batchIndex: 0, evidenceIds: [randomUUID()] } });
    await pool.query("update jobs set status = 'failed', attempts = max_attempts where agent_id = $1", [other.id]);
    assert.equal(await failStalledRuns(pool), 0);
    assert.deepEqual(await runRow(pool, runId), { status: "researching", error: null });

    // A queued job of another agent does not keep the owner's stalled run alive either.
    await seedJob(pool, owner, "research.evidence", runId, "failed");
    await enqueueJob(pool, { kind: "research.evidence", agentId: other.id, refId: randomUUID(), payload: { runId, batchIndex: 1, evidenceIds: [randomUUID()] } });
    assert.equal(await failStalledRuns(pool), 1);
    assert.equal((await runRow(pool, runId)).status, "failed");
  });
});

test("failStalledRuns fails at most `limit` runs a call, oldest first, and refuses a limit that is not a positive whole number", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const ids: string[] = [];
    for (let index = 0; index < 3; index++) {
      const runId = await seedRun(pool, owner, "researching");
      await seedJob(pool, owner, "research.evidence", runId, "failed");
      await pool.query("update research_runs set updated_at = now() - $2::interval where id = $1", [runId, `${3 - index} minutes`]);
      ids.push(runId);
    }
    assert.equal(await failStalledRuns(pool, { limit: 2 }), 2);
    assert.deepEqual((await Promise.all(ids.map((id) => runRow(pool, id)))).map((run) => run.status), ["failed", "failed", "researching"]);
    assert.equal(await failStalledRuns(pool, { limit: 2 }), 1);
    for (const bad of [0, -1, 1.5, Number.NaN]) await assert.rejects(() => failStalledRuns(pool, { limit: bad }), RangeError, String(bad));
  });
});
