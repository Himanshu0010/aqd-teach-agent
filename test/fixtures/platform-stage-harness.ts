// Shared setup for the platform stage tests that run the real stage runner against a real Flue runtime with an
// in-memory database and a scripted model. Importing this module configures the process: `PLATFORM_FLUE_DB=:memory:`
// and a faux provider registered as `faux/test`. Each test file runs in its own process, so each gets its own runtime.
import type pg from "pg";
import { stopPlatformFlue } from "../../lib/platform/flue";
import { createPlatformStages, type PlatformStagesOptions, type PlatformStagesRunner, type StageEvent } from "../../lib/platform/stages";
import { testDatabaseUrl, withTestSchema } from "../helpers/platform-db";
import { installFauxModel } from "./platform-stage-faux";

process.env.PLATFORM_FLUE_DB = ":memory:";

export const faux = installFauxModel();
/** PostgreSQL tests skip unless AQD_TEST_PLATFORM_DB_URL is set. */
export const skip = !testDatabaseUrl();

/** Pass to `after()` so the process can exit once the runtime has drained. */
export const stopRuntime = () => stopPlatformFlue();

/** All attempts of a job, oldest first. */
export const attemptsOf = async (pool: pg.Pool, jobId: string) =>
  (
    await pool.query(
      `select id, status, receipt, result, error, idempotency_key, instance_id, input_digest, attachment_revision, flue_agent, stage
       from stage_attempts where job_id = $1 order by created_at`,
      [jobId],
    )
  ).rows;

/** A stage runner on a throwaway schema, plus the events its observer saw. */
export async function withStages(
  fn: (stages: PlatformStagesRunner, pool: pg.Pool, events: StageEvent[]) => Promise<void>,
  options: Partial<PlatformStagesOptions> = {},
): Promise<void> {
  await withTestSchema(async (pool) => {
    const events: StageEvent[] = [];
    await fn(createPlatformStages({ db: pool, onStage: (event) => events.push(event), ...options }), pool, events);
  });
}

/** Polls until `check` returns a truthy value; fails the test after `timeoutMs`. */
export async function waitFor<T>(check: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for a condition.");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
