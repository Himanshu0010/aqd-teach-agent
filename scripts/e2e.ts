// Full loop on Steel's practice site, no person needed:
//   teach (simulated person in the live browser) -> compile with Claude -> replay in a new browser.
import { startTeaching } from "../lib/teach";
import { compileProcedure, toMarkdown } from "../lib/compile";
import { saveProcedure } from "../lib/procedures";
import { startRun } from "../lib/runner";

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
const { procedure } = await compileProcedure({ steps, startedAt, narration });
await saveProcedure(t.id, procedure);
console.log(`\n${toMarkdown(procedure)}`);

const inputs: Record<string, string> = {};
const secrets: Record<string, string> = {};
for (const i of procedure.inputs) (i.source === "secret" ? secrets : inputs)[i.name] = i.source === "secret" ? PASS : i.example;
const run = await startRun({ procedure, procedureId: t.id, inputs, secrets, autoApprove: true });
const result = await run.done;
for (const e of result.events) console.log(`${e.n}. ${e.status.padEnd(8)} ${e.instruction}${e.detail ? ` -- ${e.detail}` : ""}`);
console.log(`\nreplay: ${result.status}, final page ${result.finalUrl}`);
process.exit(result.status === "succeeded" ? 0 : 1);
