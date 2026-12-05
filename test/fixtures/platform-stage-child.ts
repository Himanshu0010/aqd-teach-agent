// A child process for the crash-recovery tests (test/platform-stages-recovery*.test.ts). It plays the platform worker:
// it boots the platform Flue runtime on a FILE-backed database, wires a scripted model, and runs one stage through the
// real stage runner against the test's PostgreSQL schema, then prints the outcome.
//
// Configuration comes from the environment (set by the test):
//   AQD_TEST_PLATFORM_DB_URL, CHILD_SCHEMA   the PostgreSQL schema holding the job
//   PLATFORM_FLUE_DB                         the Flue SQLite file shared by every child of one test
//   CHILD_SEED                               JSON {agentId, skillId, jobId, runId, eventId, versionId}
//   CHILD_STAGE                              "classify" or "research"
//   CHILD_MODE                               "stall": the model call starts and never answers (the test kills this process)
//                                            "settle": the model answers with the stage's result
import pg from "pg";
import { stopPlatformFlue } from "../../lib/platform/flue";
import { createPlatformStages } from "../../lib/platform/stages";
import { callTool, installFauxModel } from "./platform-stage-faux";
import { classification, classifyInput, findings, researchInput } from "./platform-stage-inputs";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const seed = JSON.parse(env("CHILD_SEED")) as { agentId: string; skillId: string; jobId: string; runId: string; eventId: string; versionId: string };
const stage = env("CHILD_STAGE");
const mode = env("CHILD_MODE");

const faux = installFauxModel();
faux.setResponses([
  async () => {
    process.stdout.write("MODEL_CALL_STARTED\n");
    if (mode === "stall") await new Promise((resolve) => setTimeout(resolve, 10 * 60_000));
    return stage === "classify" ? callTool("save_classification", classification()) : callTool("save_findings", findings());
  },
]);

const pool = new pg.Pool({ connectionString: env("AQD_TEST_PLATFORM_DB_URL"), options: `-c search_path=${env("CHILD_SCHEMA")}`, max: 2 });
const stages = createPlatformStages({ db: pool, budgets: { classify: 100_000, research: 100_000 } });
const scope = { agentId: seed.agentId, skillId: seed.skillId, jobId: seed.jobId };

try {
  const result =
    stage === "classify"
      ? await stages.classify(classifyInput(scope, { eventId: seed.eventId, versionId: seed.versionId }))
      : await stages.researchBatch(researchInput(scope, { runId: seed.runId }));
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
} finally {
  await stopPlatformFlue();
  await pool.end();
}
process.exit(0);
