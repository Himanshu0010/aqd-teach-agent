// Full loop on Steel's practice site, no person needed:
//   teach (simulated person in the live browser) -> compile the demo into instructions with the Flue compiler
//   -> run those instructions with the LLM runner in a fresh browser (approvals and questions answered by this script).
import { startTeaching } from "../lib/teach";
import { compileTask } from "../lib/compile";
import { saveTask, toMarkdown } from "../lib/procedures";
import { answer, approve, driveRun } from "./drive";

// A script is its own process: keep Flue's state in memory so it never contends with a running server for runs/flue.db.
process.env.FLUE_DB ??= ":memory:";

const USER = "tomsmith";
const PASS = "SuperSecretPassword!"; // public demo credentials printed on the practice page

const t = await startTeaching({ startUrl: "https://steel.dev/practice/login" });
console.log(`teach session ${t.id}`);
const { page } = t;
const clickCenter = async (sel: string) => {
  const b = (await page.locator(sel).boundingBox())!;
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
};
await clickCenter("#username");
await page.keyboard.type(USER, { delay: 30 });
await clickCenter("#password");
await page.keyboard.type(PASS, { delay: 30 });
await clickCenter("button[type=submit]");
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(1500);
const { steps, startedAt } = await t.stop();
console.log(`recorded ${steps.length} steps`);

const narration =
  "I'm signing in to the practice portal. Username first, then the password, then Login. " +
  "It worked when the secure area page opens. If it says the password is invalid, stop and tell me.";
const task = await compileTask({ steps, startedAt, narration });
await saveTask(t.id, task);
console.log(`\n${toMarkdown(task)}`);

const secret = task.inputs.find((i) => i.source === "secret");
const user = task.inputs.find((i) => i.source !== "secret");
if (!task.instructions.trim() || !secret || !user) {
  console.log("e2e FAILED: instructions empty, or the compiler found no secret input and one ordinary input");
  process.exit(1);
}

// Now the LLM follows the instructions in a fresh browser. autoApprove is off: this script plays the person.
console.log("\n--- LLM run ---");
const view = await driveRun(
  { procedureId: t.id, inputs: { [user.name]: USER }, secrets: { [secret.name]: PASS }, autoApprove: false },
  async (v) => {
    if (v.waiting?.kind === "approval") {
      console.log(`[script as the person] approving: ${v.waiting.action}`);
      await approve(v.id, true);
    } else if (v.waiting?.kind === "person") {
      console.log(`[script as the person] asked: ${v.waiting.question} -> "Done"`);
      await answer(v.id, "Done");
    }
  },
);

console.log(`\nrun ${view.status}${view.error ? `: ${view.error}` : ""}\nsummary: ${view.summary ?? "(none)"}\nfinal url: ${view.finalUrl ?? "?"}  screenshot: ${view.hasScreenshot ? `runs/run-${view.id}/final.png` : "none"}`);
const leaked = JSON.stringify(view).includes(PASS);
if (leaked) console.log("e2e FAILED: the password appears in the run view");
const ok = view.status === "succeeded" && !leaked && !!view.summary;
console.log(ok ? "e2e ok: the LLM followed the instructions and finished succeeded" : "e2e FAILED");
process.exit(ok ? 0 : 1);
