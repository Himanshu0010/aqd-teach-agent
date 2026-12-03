// Run a saved task with the LLM from the terminal:
//   npm run run -- <procedureId> '{"search_term":"cats"}'
// Secrets come from SECRET_<NAME> in the environment (never from the command line). Approvals and questions are asked on stdin.
import { createInterface } from "node:readline/promises";
import { getProcedure } from "../lib/procedures";
import { stopRun } from "../lib/runs";
import { answer, approve, driveRun } from "./drive";

process.env.FLUE_DB ??= ":memory:";

const [procedureId, inputJson = "{}", ...flags] = process.argv.slice(2);
if (!procedureId) {
  console.error("usage: npm run run -- <procedureId> '{\"input\":\"value\"}' [--auto-approve]\nSecret inputs are read from SECRET_<NAME> in the environment.");
  process.exit(2);
}
let inputs: Record<string, string>;
try {
  inputs = JSON.parse(inputJson);
} catch {
  console.error("The inputs must be JSON, like '{\"search_term\":\"cats\"}'.");
  process.exit(2);
}

const detail = await getProcedure(procedureId);
if (!detail) {
  console.error(`No procedure ${procedureId} under runs/.`);
  process.exit(2);
}
console.log(`${detail.task.title}\ninputs: ${detail.task.inputs.map((i) => `${i.name}${i.source === "secret" ? " (secret, from SECRET_" + i.name.toUpperCase() + ")" : ""}`).join(", ") || "none"}\n`);

const rl = createInterface({ input: process.stdin, output: process.stdout });

// Ctrl-C stops the run (aborts the agent, closes the browser, releases the Steel session) before exiting. A second Ctrl-C quits at once.
let runId: string | undefined;
let interrupted = false;
const stopAndExit = async () => {
  await stopRun(runId!).catch((e) => console.error(String((e as Error).message || e)));
  process.exit(130);
};
const interrupt = () => {
  if (interrupted) process.exit(130);
  interrupted = true;
  console.log("\nInterrupted: stopping the run and releasing the Steel session (Ctrl-C again to quit now)...");
  if (runId) void stopAndExit(); // otherwise onStarted does it as soon as the run exists
};
process.on("SIGINT", interrupt);
rl.on("SIGINT", interrupt); // readline swallows Ctrl-C while it waits for an answer

let view;
try {
  view = await driveRun({ procedureId, inputs, secrets: {}, autoApprove: flags.includes("--auto-approve") }, async (v) => {
    if (v.waiting?.kind === "approval") {
      const a = (await rl.question(`\nApprove? ${v.waiting.action}\n  why: ${v.waiting.reason}\n  [y/N] `)).trim().toLowerCase();
      await approve(v.id, a === "y" || a === "yes");
    } else if (v.waiting?.kind === "person") {
      if (v.waiting.takeOver) console.log(`\nTake over the browser here: ${v.controlUrl}`);
      const a = await rl.question(`\n${v.waiting.question}\n  your answer${v.waiting.takeOver ? " (press Enter when you are done)" : ""}: `);
      await answer(v.id, a.trim() || "Done, I finished that in the browser.");
    }
  }, {
    onStarted: (id) => {
      runId = id;
      if (interrupted) void stopAndExit();
    },
  });
} catch (e) {
  console.error(String((e as Error).message || e));
  rl.close();
  process.exit(1);
}
rl.close();
console.log(`\nrun ${view.status}${view.error ? `: ${view.error}` : ""}\n${view.summary ?? ""}\nfinal url: ${view.finalUrl ?? "?"}\nlog: runs/run-${view.id}/run.json`);
process.exit(view.status === "succeeded" ? 0 : 1);
