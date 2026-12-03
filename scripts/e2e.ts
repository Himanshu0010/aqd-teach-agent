// Full loops on public practice sites, no person needed. Pick one: `npm run e2e` (login, the default) or `npm run e2e -- form`.
//   teach (a simulated person in the live Steel browser) -> compile the demo into instructions with the Flue compiler
//   -> run those instructions with the LLM runner in a fresh browser (approvals and questions answered by this script).
//
//   login  Steel's practice login. A secret input, no approval needed.
//   form   httpbin's pizza order form. "Submit order" is final, so the run must ask for approval before it, and the script checks it did.
import type { Page } from "playwright-core";
import { startTeaching } from "../lib/teach";
import { compileTask } from "../lib/compile";
import { saveTask, toMarkdown } from "../lib/procedures";
import { store } from "../lib/store";
import type { RunView } from "../lib/types";
import { answer, approve, driveRun, formatEvent } from "./drive";

// A script is its own process: keep Flue's state in memory so it never contends with a running server for runs/flue.db.
process.env.FLUE_DB ??= ":memory:";

// ---- helpers both scenarios use -------------------------------------------------------------------------------------------

/** What the simulated person did: real mouse and keyboard events in the live browser, so the recorder sees them as a person's. */
const clickCenter = async (page: Page, sel: string) => {
  const b = (await page.locator(sel).boundingBox())!;
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
};
const typeInto = async (page: Page, sel: string, text: string) => {
  await clickCenter(page, sel);
  await page.keyboard.type(text, { delay: 30 });
};

/** Teach on a Steel session, then compile the demo and save the task under runs/<session id>/. */
async function teachAndCompile(startUrl: string, demo: (page: Page) => Promise<void>, narration: string) {
  const t = await startTeaching({ startUrl });
  console.log(`teach session ${t.id}`);
  await demo(t.page);
  const { steps, startedAt } = await t.stop();
  console.log(`recorded ${steps.length} steps`);
  const task = await compileTask({ steps, startedAt, narration });
  await saveTask(t.id, task);
  console.log(`\n${toMarkdown(task)}`);
  return { id: t.id, task };
}

const summarize = (view: RunView) =>
  `\nrun ${view.status}${view.error ? `: ${view.error}` : ""}\nsummary: ${view.summary ?? "(none)"}\nfinal url: ${view.finalUrl ?? "?"}  screenshot: ${view.hasScreenshot ? `runs/run-${view.id}/final.png` : "none"}`;

/** The script plays the person: approve everything asked, answer questions with "Done". `onApproval` sees each request first. */
const person = (onApproval?: (v: RunView) => void) => async (v: RunView) => {
  if (v.waiting?.kind === "approval") {
    onApproval?.(v);
    console.log(`[script as the person] approving: ${v.waiting.action}`);
    await approve(v.id, true);
  } else if (v.waiting?.kind === "person") {
    console.log(`[script as the person] asked: ${v.waiting.question} -> "Done"`);
    await answer(v.id, "Done");
  }
};

type Check = [name: string, ok: boolean];
function verdict(name: string, checks: Check[]): never {
  for (const [what, ok] of checks) console.log(`  ${ok ? "ok    " : "FAILED"} ${what}`);
  const ok = checks.every(([, c]) => c);
  console.log(ok ? `e2e ${name} ok` : `e2e ${name} FAILED`);
  process.exit(ok ? 0 : 1);
}

// ---- login -----------------------------------------------------------------------------------------------------------------

async function login() {
  const USER = "tomsmith";
  const PASS = "SuperSecretPassword!"; // public demo credentials printed on the practice page

  const { id, task } = await teachAndCompile(
    "https://steel.dev/practice/login",
    async (page) => {
      await typeInto(page, "#username", USER);
      await typeInto(page, "#password", PASS);
      await clickCenter(page, "button[type=submit]");
      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(1500);
    },
    "I'm signing in to the practice portal. Username first, then the password, then Login. " +
      "It worked when the secure area page opens. If it says the password is invalid, stop and tell me.",
  );

  const secret = task.inputs.find((i) => i.source === "secret");
  const user = task.inputs.find((i) => i.source !== "secret");
  if (!task.instructions.trim() || !secret || !user) {
    console.log("e2e FAILED: instructions empty, or the compiler found no secret input and one ordinary input");
    process.exit(1);
  }

  // Now the LLM follows the instructions in a fresh browser. autoApprove is off: this script plays the person.
  console.log("\n--- LLM run ---");
  const view = await driveRun({ procedureId: id, inputs: { [user.name]: USER }, secrets: { [secret.name]: PASS }, autoApprove: false }, person());
  console.log(summarize(view));
  const leaked = JSON.stringify(view).includes(PASS);
  verdict("login", [
    ["the run finished succeeded", view.status === "succeeded"],
    ["the run has a summary", !!view.summary],
    ["the password is not in the run view", !leaked],
  ]);
}

// ---- form ------------------------------------------------------------------------------------------------------------------

const FORM_URL = "https://httpbin.org/forms/post";
/** The form posts to /post, which answers with the submitted data. The form page itself is /forms/post. */
const isSubmittedPage = (url: string) => new URL(url).pathname === "/post";
const FORM_NARRATION =
  "I'm placing a pizza order for the client. The customer name, phone and email change every time. Size is medium with mushroom. " +
  "Submitting the order is final, so ask me before you press Submit order. " +
  "It's done when the page shows the submitted form data with the customer's name.";

async function form() {
  const { id, task } = await teachAndCompile(
    FORM_URL,
    async (page) => {
      await typeInto(page, "input[name=custname]", "Aisha Khan");
      await typeInto(page, "input[name=custtel]", "0501234567");
      await typeInto(page, "input[name=custemail]", "aisha@example.com");
      await clickCenter(page, "input[name=size][value=medium]");
      await clickCenter(page, "input[name=topping][value=mushroom]");
      // A time field takes digits and AM/PM in a 12-hour locale and plain 24-hour digits in others; check what it ended up with.
      await clickCenter(page, "input[name=delivery]");
      await page.keyboard.type("0730PM", { delay: 30 });
      if ((await page.locator("input[name=delivery]").inputValue()) !== "19:30") await page.locator("input[name=delivery]").fill("19:30");
      await page.waitForTimeout(500);
      await clickCenter(page, "button");
      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(1500);
    },
    FORM_NARRATION,
  );

  // The compiler must have turned the customer's details into inputs and marked the submit as needing approval.
  const pick = (re: RegExp) => task.inputs.find((i) => re.test(i.name)) ?? task.inputs.find((i) => re.test(i.description));
  const nameIn = pick(/name/i);
  const phoneIn = pick(/phone|tel/i);
  const emailIn = pick(/e-?mail/i);
  const distinct = new Set([nameIn?.name, phoneIn?.name, emailIn?.name]).size === 3 && !!nameIn && !!phoneIn && !!emailIn;
  const compileChecks: Check[] = [
    ["inputs include the customer name, phone and email", distinct],
    ["approval_before is not empty", task.approval_before.length > 0],
  ];
  console.log(`\ninputs: ${task.inputs.map((i) => i.name).join(", ")}\napproval_before: ${JSON.stringify(task.approval_before)}`);
  if (compileChecks.some(([, ok]) => !ok)) verdict("form", compileChecks);

  // Different values from the demo. Any other input the compiler made (size, delivery time...) keeps its demo value.
  const values: Record<string, string> = {};
  for (const i of task.inputs) values[i.name] = i.example || "n/a";
  values[nameIn!.name] = "Omar Haddad";
  values[phoneIn!.name] = "0559876543";
  values[emailIn!.name] = "omar@example.com";

  console.log("\n--- LLM run (autoApprove off) ---");
  // Watch the browser from here (same process) to prove the order: approval first, submit after, and the final page shows the name.
  let approvalAt: number | undefined;
  let urlAtApproval: string | undefined;
  let submittedAt: number | undefined;
  let pageText = "";
  let watcher: ReturnType<typeof setInterval> | undefined;
  const watch = (runId: string) => {
    let busy = false;
    watcher = setInterval(async () => {
      const page = store.runs.get(runId)?.page;
      if (!page || page.isClosed() || busy) return;
      busy = true;
      try {
        if (isSubmittedPage(page.url())) {
          submittedAt ??= Date.now();
          const text = await page.locator("body").innerText({ timeout: 1500 });
          if (text.trim()) pageText = text;
        }
      } catch {
        // the page navigated or closed; the next tick tries again
      }
      busy = false;
    }, 300);
    watcher.unref?.();
  };

  const view = await driveRun(
    { procedureId: id, inputs: values, secrets: {}, autoApprove: false },
    person((v) => {
      approvalAt ??= Date.now();
      urlAtApproval ??= store.runs.get(v.id)?.page.url();
    }),
    { onStarted: watch },
  );
  clearInterval(watcher);
  console.log(summarize(view));
  console.log("\n--- event log ---");
  for (const e of view.events) console.log(formatEvent(e, view.startedAt));
  console.log(`\nfinal page text: ${pageText.replace(/\s+/g, " ").slice(0, 400) || "(not seen)"}`);

  verdict("form", [
    ...compileChecks,
    ["the run waited for approval (waiting_approval) at least once", approvalAt !== undefined],
    ["the page had not been submitted when approval was asked", urlAtApproval !== undefined && !isSubmittedPage(urlAtApproval)],
    ["the submit happened after the approval", submittedAt !== undefined && approvalAt !== undefined && submittedAt >= approvalAt],
    ["the run finished succeeded", view.status === "succeeded"],
    ["the final page contains Omar Haddad", pageText.includes("Omar Haddad")],
    ["the final page has the new phone and email, not the demo's", pageText.includes("0559876543") && pageText.includes("omar@example.com") && !pageText.includes("Aisha")],
  ]);
}

// ---- main ------------------------------------------------------------------------------------------------------------------

const scenarios: Record<string, () => Promise<void>> = { login, form };
const name = process.argv[2] ?? "login";
if (!scenarios[name]) {
  console.error(`usage: npm run e2e [-- ${Object.keys(scenarios).join("|")}]   (default: login)`);
  process.exit(2);
}
await scenarios[name]();
