// Full loop on Steel's practice site, no person needed:
//   teach (simulated person in the live browser) -> compile the demo into instructions with the Flue compiler.
import { startTeaching } from "../lib/teach";
import { compileTask } from "../lib/compile";
import { saveTask, toMarkdown } from "../lib/procedures";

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

// The next PR adds the LLM run of these instructions in a fresh browser.
const ok = task.instructions.trim().length > 0 && task.inputs.some((i) => i.source === "secret");
console.log(ok ? "e2e ok: instructions compiled, password is a secret input" : "e2e FAILED: instructions empty or no secret input");
process.exit(ok ? 0 : 1);
