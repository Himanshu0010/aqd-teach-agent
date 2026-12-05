// What a worker crash does to a classify attempt. A replacement process can take over a dead worker's Flue submission only
// after Flue's 30 second lease runs out. The classify agent's own timeout is 90 seconds (ClassifyMail.durability; the
// stage reader still waits 25 seconds), so that timeout is not yet spent when the lease expires: the replacement takes the
// SAME submission over and settles it, with exactly one attempt row. With the former 30 second timeout the submission was
// already timed out by then and Flue settled it as failed, so this test is the canary for that setting: if it starts
// failing with a `model_error` and a timeout, the classify timeout has fallen back to the lease length.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withCrashedWorker } from "./fixtures/platform-stage-crash";
import { classification } from "./fixtures/platform-stage-inputs";
import { testDatabaseUrl } from "./helpers/platform-db";

const skip = !testDatabaseUrl();

test("a crashed classify attempt is recovered from the same submission by a replacement worker, with one attempt row", { skip, timeout: 170_000 }, async () => {
  await withCrashedWorker("classify", async ({ pool, seed, dispatched, runWorker }) => {
    assert.equal(dispatched.status, "dispatched");
    assert.match(dispatched.receipt.submissionId, /^sub_/);

    const recovered = await runWorker();
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.deepEqual(recovered.value, classification());
    assert.equal(recovered.attemptId, dispatched.id, "the replacement re-attached to the original attempt and submission");

    const rows = (await pool.query("select id, status, receipt, result, error from stage_attempts where job_id = $1", [seed.jobId])).rows;
    assert.equal(rows.length, 1, "exactly one attempt row");
    assert.equal(rows[0].status, "settled");
    assert.equal(rows[0].error, null);
    assert.equal(rows[0].receipt.submissionId, dispatched.receipt.submissionId, "the settled result came from the same Flue submission");
    assert.equal(rows[0].receipt.uid, dispatched.receipt.uid);
    assert.deepEqual(rows[0].result, classification());
  });
});
