// Recorder check against Steel Cloud, no person and no Claude needed.
// Clicks and types with real input events (what a person's live-view clicks become), then
// checks that our recorder and Steel's traces saw the steps and the password is in neither.
import { startTeaching } from "../lib/teach";

const PASSWORD = "practice-pass-123";
const t = await startTeaching({ startUrl: "https://steel.dev/practice/login" });
console.log("session", t.id);
const { page } = t;
const clickCenter = async (selector: string) => {
  const box = (await page.locator(selector).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
};
await clickCenter("#username");
await page.keyboard.type("aisha.test", { delay: 40 });
await clickCenter("#password");
await page.keyboard.type(PASSWORD, { delay: 40 });
await clickCenter("button[type=submit]");
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(2000);
const { steps, traces, dir } = await t.stop();

for (const s of steps)
  console.log(s.kind.padEnd(9), s.target ? `${s.target.role} "${s.target.name}" ${s.target.css}` : (s.url ?? ""), s.value !== undefined ? `= ${s.value}` : "");

const checks: Record<string, boolean> = {
  "recorder saw username fill": steps.some((s) => s.kind === "fill" && s.value === "aisha.test"),
  "recorder masked password": steps.some((s) => s.kind === "fill" && s.target?.type === "password" && s.value === "{{secret}}"),
  "recorder saw submit click": steps.some((s) => s.kind === "click" && s.target?.role === "button"),
  "steel traces returned events": traces.total > 0,
  "password absent from both logs": !JSON.stringify({ steps, traces }).includes(PASSWORD),
};
for (const [k, ok] of Object.entries(checks)) console.log(ok ? "PASS" : "FAIL", k);
console.log("saved to", dir);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
