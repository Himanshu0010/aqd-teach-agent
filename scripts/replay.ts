// Usage: npm run replay -- <procedure id> '{"username":"tomsmith"}'
// Secrets: SECRET_<INPUT_NAME>=... in the environment, e.g. SECRET_PASSWORD. Asks before approval steps.
import readline from "node:readline/promises";
import { getProcedure } from "../lib/procedures";
import { startRun } from "../lib/runner";

const [id, inputsJson = "{}"] = process.argv.slice(2);
const detail = id ? await getProcedure(id) : undefined;
if (!detail) {
  console.error("usage: npm run replay -- <procedure id> '<inputs json>'   (ids are folder names under runs/)");
  process.exit(2);
}
const run = await startRun({
  procedure: detail.procedure,
  procedureId: detail.id,
  inputs: JSON.parse(inputsJson),
  approver: async (step) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const a = await rl.question(`\nApproval needed: ${step.instruction}\nReason: ${step.approval_reason}\nApprove? [y/N] `);
    rl.close();
    return /^y/i.test(a.trim());
  },
});
console.log(`watch: ${run.viewerUrl}`);
const result = await run.done;
for (const e of result.events) console.log(`${e.n}. ${e.status.padEnd(8)} ${e.instruction}${e.detail ? ` -- ${e.detail}` : ""}`);
console.log(`\n${result.status}, final page ${result.finalUrl}`);
process.exit(result.status === "succeeded" ? 0 : 1);
