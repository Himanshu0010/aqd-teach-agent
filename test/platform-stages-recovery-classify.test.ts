// What a worker crash does to a classify attempt. The classify agent's durability is a 30 second timeout (the stage has a
// 25 second budget), and a replacement process can take over a dead worker's Flue submission only after Flue's 30 second
// lease runs out. By then the submission's timeout has passed, so Flue settles it as failed. The stage runner must turn
// that into a model_error for the job (which falls back to review), mark the attempt failed, and start a new attempt, with
// a new key and a new instance, the next time the same input comes in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withCrashedWorker } from "./fixtures/platform-stage-crash";
import { classification } from "./fixtures/platform-stage-inputs";
import { testDatabaseUrl } from "./helpers/platform-db";

const skip = !testDatabaseUrl();

test("a crashed classify attempt settles as a timeout in the replacement worker, and the next call starts a new attempt", { skip, timeout: 170_000 }, async () => {
  await withCrashedWorker("classify", async ({ pool, seed, dispatched, runWorker }) => {
    const recovered = await runWorker();
    assert.equal(recovered.ok, false, JSON.stringify(recovered));
    assert.equal(recovered.reason, "model_error");
    assert.match(recovered.detail ?? "", /timeout/i);
    assert.equal(recovered.attemptId, dispatched.id, "the replacement re-attached to the original attempt and submission");

    let rows = (await pool.query("select id, status, error from stage_attempts where job_id = $1", [seed.jobId])).rows;
    assert.deepEqual(rows.map((row) => [row.id, row.status]), [[dispatched.id, "failed"]]);
    assert.match(rows[0].error, /^model_error: /);

    const retried = await runWorker();
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.deepEqual(retried.value, classification());
    assert.notEqual(retried.attemptId, dispatched.id);
    rows = (await pool.query("select id, status, idempotency_key, receipt from stage_attempts where job_id = $1 order by created_at", [seed.jobId])).rows;
    assert.deepEqual(rows.map((row) => row.status), ["failed", "settled"]);
    assert.notEqual(rows[0].idempotency_key, rows[1].idempotency_key);
    assert.notEqual(rows[0].receipt.submissionId, rows[1].receipt.submissionId);
  });
});
