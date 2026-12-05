// Crash recovery: a worker is killed with SIGKILL while a stage is waiting on the model, and a fresh worker process
// that calls the same stage with the same input gets the result from the SAME Flue submission, with exactly one attempt
// row. The parent never boots Flue itself: both workers are child processes on one file-backed Flue database.
//
// This runs the research stage. Flue's submission lease is 30 seconds, so a replacement process can take over a dead
// worker's submission only after that long; the classify stage's own 30 second timeout is therefore already spent by
// then (see platform-stages-recovery-classify.test.ts for what happens to a crashed classify attempt).
import assert from "node:assert/strict";
import { test } from "node:test";
import { withCrashedWorker } from "./fixtures/platform-stage-crash";
import { findings } from "./fixtures/platform-stage-inputs";
import { testDatabaseUrl } from "./helpers/platform-db";

const skip = !testDatabaseUrl();

test("a worker killed mid-stage is recovered by a fresh worker from the same submission, with one attempt row", { skip, timeout: 170_000 }, async () => {
  await withCrashedWorker("research", async ({ pool, seed, dispatched, runWorker }) => {
    assert.equal(dispatched.status, "dispatched");
    assert.match(dispatched.receipt.submissionId, /^sub_/);

    const outcome = await runWorker();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.deepEqual(outcome.value, findings());
    assert.equal(outcome.attemptId, dispatched.id, "the result belongs to the original attempt");

    const rows = (await pool.query("select id, status, receipt, result from stage_attempts where job_id = $1", [seed.jobId])).rows;
    assert.equal(rows.length, 1, "exactly one attempt row");
    assert.equal(rows[0].status, "settled");
    assert.equal(rows[0].receipt.submissionId, dispatched.receipt.submissionId, "the settled result came from the same Flue submission");
    assert.equal(rows[0].receipt.uid, dispatched.receipt.uid);
    assert.deepEqual(rows[0].result, findings());
  });
});
