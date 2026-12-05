// The crash scenario shared by the recovery tests: a worker process is killed with SIGKILL while a stage waits on the
// model, and a second worker process then runs the same stage with the same input on the same Flue database file.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { testDatabaseUrl, withTestSchema } from "../helpers/platform-db";
import { seedStageJob, type StageSeed } from "./platform-stage-inputs";

const CHILD = path.join(import.meta.dirname, "platform-stage-child.ts");

export type Worker = {
  process: ChildProcess;
  output: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

export type StageOutcome = { ok: boolean; value?: unknown; reason?: string; detail?: string; attemptId?: string };

function startWorker(env: Record<string, string>): Worker {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { process: child, output: () => output, exited };
}

async function until<T>(what: string, check: () => Promise<T | false | null | undefined>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function finish(worker: Worker, timeoutMs: number): Promise<StageOutcome> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`The worker did not finish within ${timeoutMs}ms. Output:\n${worker.output()}`)), timeoutMs);
  });
  try {
    const { code } = await Promise.race([worker.exited, timedOut]);
    if (code !== 0) throw new Error(`The worker exited with code ${code}. Output:\n${worker.output()}`);
  } finally {
    clearTimeout(timer);
  }
  const line = worker.output().split("\n").find((entry) => entry.startsWith("RESULT "));
  if (!line) throw new Error(`The worker printed no result. Output:\n${worker.output()}`);
  return JSON.parse(line.slice("RESULT ".length)) as StageOutcome;
}

export type CrashScenario = {
  pool: pg.Pool;
  seed: StageSeed;
  /** The attempt row the first worker left behind (dispatched, with a receipt). */
  dispatched: { id: string; status: string; receipt: { uid: string; submissionId: string } };
  /** Runs another worker on the same input and database and returns what its stage call returned. */
  runWorker(): Promise<StageOutcome>;
};

/**
 * Starts worker one (its model never answers), waits until its attempt has a receipt and its model call has begun,
 * kills it with SIGKILL, and hands the test a way to run further workers on the same state.
 */
export async function withCrashedWorker(stage: "classify" | "research", fn: (scenario: CrashScenario) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "aqd-platform-recovery-"));
  const workers: Worker[] = [];
  try {
    await withTestSchema(async (pool) => {
      const seed = await seedStageJob(pool, stage === "classify" ? "mail.decide" : "research.evidence");
      const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
      const env = {
        AQD_TEST_PLATFORM_DB_URL: testDatabaseUrl()!,
        CHILD_SCHEMA: schema,
        PLATFORM_FLUE_DB: path.join(directory, "platform-flue.db"),
        CHILD_STAGE: stage,
        CHILD_SEED: JSON.stringify({ ...seed, runId: randomUUID(), eventId: randomUUID(), versionId: randomUUID() }),
      };

      const first = startWorker({ ...env, CHILD_MODE: "stall" });
      workers.push(first);
      const dispatched = await until(
        "the first worker's dispatched attempt",
        async () => {
          if (!/^MODEL_CALL_STARTED$/m.test(first.output())) {
            if (first.process.exitCode !== null) throw new Error(`The first worker exited early. Output:\n${first.output()}`);
            return false;
          }
          const { rows } = await pool.query("select id, status, receipt from stage_attempts where job_id = $1 and receipt is not null", [seed.jobId]);
          return rows[0];
        },
        60_000,
      );
      first.process.kill("SIGKILL");
      const died = await first.exited;
      if (died.signal !== "SIGKILL" || first.output().includes("RESULT ")) throw new Error(`The first worker was supposed to die by SIGKILL mid-stage. Output:\n${first.output()}`);

      await fn({
        pool,
        seed,
        dispatched,
        async runWorker() {
          const worker = startWorker({ ...env, CHILD_MODE: "settle" });
          workers.push(worker);
          return finish(worker, 120_000);
        },
      });
    });
  } finally {
    for (const worker of workers) worker.process.kill("SIGKILL");
    await Promise.all(workers.map((worker) => worker.exited));
    await rm(directory, { recursive: true, force: true });
  }
}
