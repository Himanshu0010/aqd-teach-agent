// The runner's browser tools: Playwright on the run's current page, as Flue tools.
//
// Every action tool takes a `why` (shown live to the person watching), logs a RunEvent, and returns a short result plus the URL.
// They do not snapshot after each action: the model decides when it needs to look (browser_snapshot), which keeps context small.
//
// What the prompt only asks for, this file enforces: secrets are typed by code and redacted from everything the model or the log sees,
// risky clicks are refused until a person approved, pages the site opens become the current tab, and the run has an action budget.
import { defineTool } from "@flue/runtime";
import type { Locator, Page } from "playwright-core";
import * as v from "valibot";
import { APPROVAL_WINDOW, captchaSign, pageKey, countAction, isSpaceKey, isSubmitKey, needsApproval, truncateSnapshot, uncountAction, useApproval } from "./guards";
import { GONE_MESSAGE } from "./run-prompt";
import { addEvent, assertInCharge, redact, redactAll, setWaiting } from "./run-state";
import { isEmailSendButton } from "./email-authorization";
import { emailDraftDigest, readEmailComposer } from "./email-composer";
import type { Run } from "./runs";

export const MAX_ACTIONS = 120;
export { APPROVAL_WINDOW };

const Why = v.pipe(v.string(), v.minLength(1), v.maxLength(300), v.description("One short sentence saying why you do this; the person watching sees it live."));
const Ref = v.pipe(v.string(), v.minLength(1), v.description("The ref of the element from the latest browser_snapshot, like e12 (without the brackets)."));

/** Thrown when the approval guard says no; the model gets the message as a tool error. */
class Refusal extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- tabs ----------------------------------------------------------------------------------------------------------------

const openPages = (run: Run) => run.context.pages().filter((p) => !p.isClosed());

/** The page the tools act on. If it was closed (a popup closed itself), fall back to the newest open one. */
export function livePage(run: Run): Page {
  if (run.page && !run.page.isClosed()) return run.page;
  const pages = openPages(run);
  const last = pages.at(-1);
  if (!last) throw new Error("The browser has no open page left.");
  run.page = last;
  return last;
}

/** Pages the site opens (target=_blank, window.open) become the current page. Call once when the run starts. */
export function trackTabs(run: Run) {
  run.context.on("page", (page) => {
    run.page = page;
    page.on("close", () => {
      if (run.page === page) run.page = openPages(run).at(-1) ?? page;
    });
  });
}

async function listTabs(run: Run) {
  const current = livePage(run);
  return Promise.all(
    openPages(run).map(async (p, index) => ({
      index,
      url: p.url(),
      title: await p.title().catch(() => ""),
      current: p === current,
    })),
  );
}

// ---- reading an element --------------------------------------------------------------------------------------------------

type Label = { own: string; form: string; /** A text field or editable area: Space only types a space there. */ editable: boolean };

/**
 * Runs in the page (Playwright serialises it with toString()). It must not declare named inner functions: tsx/esbuild wraps those in a
 * `__name(...)` helper that does not exist in the page. Anonymous arrow callbacks are fine. A source string does not work either:
 * on some pages (google.com) evaluate() of a string returns undefined.
 */
export async function labelOf(loc: Locator): Promise<Label> {
  return loc.evaluate((node) => {
    const el = node as HTMLElement & { value?: string; type?: string; form?: HTMLFormElement | null; labels?: NodeListOf<HTMLLabelElement> | null; alt?: string };
    const buttonLike = ["button", "submit", "reset", "image"].includes((el.type ?? "").toLowerCase());
    const named = (el.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => (id ? (document.getElementById(id)?.textContent ?? "") : ""))
      .join(" ");
    const own = [
      el.getAttribute("aria-label"),
      named,
      el.getAttribute("title"),
      buttonLike ? el.value : "",
      el.alt,
      el.labels ? Array.from(el.labels).map((l) => l.textContent).join(" ") : "",
      el.innerText,
      el.textContent,
      buttonLike ? el.getAttribute("name") : "",
    ]
      .map((t) => (t ?? "").replace(/\s+/g, " ").trim().slice(0, 200))
      .filter((t, i, all) => t && all.indexOf(t) === i)
      .join(" | ");
    const f = el.form ?? el.closest("form");
    const b = f?.querySelector<HTMLElement & { value?: string }>('button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]');
    const form = b ? (b.getAttribute("aria-label") || b.value || b.innerText || b.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200) : "";
    const tag = el.tagName.toLowerCase();
    const editable =
      tag === "textarea" || el.isContentEditable || (tag === "input" && !["button", "submit", "reset", "image", "checkbox", "radio", "file", "color", "range"].includes((el.type ?? "").toLowerCase()));
    return { own, form, editable };
  }, undefined, { timeout: 5000 });
}

/**
 * Refuse a click or submit that looks risky unless the run is auto-approved or a person approved exactly this. An approval names the
 * action it covers, lasts for the next few actions (see countAction), and is used up by the first guarded action.
 */
function guard(run: Run, label: Label, what: string, includeForm: boolean) {
  if (run.autoApprove) return;
  const hit = needsApproval(label.own) ? label.own : includeForm && needsApproval(label.form) ? label.form : "";
  if (!hit) return;
  const approval = run.approval?.emailDigest ? undefined : run.approval;
  const decision = useApproval(approval, hit, pageKey(run.page.url()));
  if (approval) run.approval = decision.approval;
  if (decision.allowed) return;
  const covered = run.approval
    ? ` The approval you have is for "${run.approval.action.slice(0, 120)}"${run.approval.page ? ` on ${run.approval.page}` : ""}, which does not cover this.`
    : "";
  throw new Refusal(
    `Refused: ${what} looks like an action that submits, pays, sends, signs, deletes or confirms ("${hit.slice(0, 80)}").${covered} ` +
      "Call request_approval first, saying exactly what will happen (name the button), and end your turn. After the person approves you can do it.",
  );
}

type DraftPause = { waitingForEmailApproval: true };
type DraftApproval = { emailDigest: string };

const useEmailSendButton = "Use the Send button with browser_review_email and browser_click.";
const fullDraftUnavailable = "I cannot read the full email draft. Leave it open and ask the person to review it in the browser.";
const namedEmailSend = /(?:^|\|)\s*send (?:an? )?e-?mail\b/i;

async function inspectDraft(run: Run, page: Page, loc: Locator, label: string): Promise<DraftPause | DraftApproval | undefined> {
  const composer = await readEmailComposer(loc);
  assertInCharge(run);
  if (!composer && !namedEmailSend.test(label)) return undefined;
  const email = composer?.draft;
  if (!email) throw new Refusal(fullDraftUnavailable);
  const digest = emailDraftDigest(page.url(), email);
  if (run.whatsappEmailAttempts?.has(digest)) throw new Refusal("Send was already attempted for this draft. Verify the outcome without sending it again.");
  const draft = { to: email.address, subject: email.subject, body: email.body };
  if (draft.subject.length > 250 || draft.body.length > 2800) throw new Refusal("The complete draft is too long to review in WhatsApp. Ask the person to review it in the browser.");
  const visibleDraft = redactAll(run, draft);
  if (visibleDraft.to !== draft.to || visibleDraft.subject !== draft.subject || visibleDraft.body !== draft.body) {
    throw new Refusal("The draft contains protected information. Ask the person to review it in the browser.");
  }
  if (run.approval?.emailDigest === digest) return { emailDigest: digest };

  run.approval = undefined;
  run.emailDraftDigest = digest;
  const action = `Click Send to email ${email.address}`;
  const reason = "Send the exact draft shown to the user.";
  setWaiting(run, { kind: "approval", action, reason, draft });
  addEvent(run, { kind: "approval", tool: "request_approval", text: `Waiting for approval: ${action}`, detail: reason });
  return { waitingForEmailApproval: true };
}

async function guardKeyboardActivation(run: Run, loc: Locator, label: Label, key: string) {
  if (run.whatsappIntent && (
    namedEmailSend.test(label.own) || namedEmailSend.test(label.form) || await readEmailComposer(loc)
  )) throw new Refusal(useEmailSendButton);
  guard(run, label, `pressing ${key} here`, true);
}

const cleanRef = (ref: string) => {
  const r = ref.trim().replace(/^\[?ref=/, "").replace(/\]$/, "");
  if (!/^[a-z]*\d+[a-z0-9]*$/i.test(r)) throw new Error(`"${ref}" is not a ref. Use a ref like e12 from the latest browser_snapshot.`);
  return r;
};

/** The focused element of the page or of any of its frames, if there is one. */
async function focusedLocator(page: Page): Promise<Locator | undefined> {
  // A focused iframe is itself focused in its parent. Inspect its contents first.
  for (const frame of page.frames().reverse()) {
    const loc = frame.locator(":focus").first();
    if ((await loc.count().catch(() => 0)) > 0) return loc;
  }
  return undefined;
}

const byRef = (page: Page, ref: string) => page.getByRef(cleanRef(ref));

/** Let a click or navigation start to take effect before the model looks again. */
async function settle(run: Run) {
  try {
    const page = livePage(run);
    await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
    await sleep(500);
  } catch {
    // the page went away; livePage() will say so on the next call
  }
}

const explain = (e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  const first = msg.split("\n")[0].slice(0, 300);
  if (/getByRef|ref|waiting for|strict mode|not attached|Timeout/i.test(msg) && !(e instanceof Refusal)) {
    return `${first} (The ref may be stale or hidden. Take a fresh browser_snapshot and use a ref from it.)`;
  }
  return first;
};

// ---- the action wrapper ----------------------------------------------------------------------------------------------------

type Ctx = { run: Run; page: Page };

/**
 * Wraps one action: checks the run is in the model's hands and inside its budget, runs it, logs a RunEvent with the model's `why`,
 * redacts the result, and turns a failure into a tool error the model can read.
 */
function act<D extends { why: string }>(run: Run | undefined, name: string, fn: (data: D, ctx: Ctx) => Promise<string | DraftPause>) {
  return ({ data }: { data: D }) => serial(run, () => doAct(run, name, fn, data));
}

/** One browser action at a time per run: a model may call several tools in one turn, and they must not race on one page. */
function serial<T>(run: Run | undefined, job: () => Promise<T>): Promise<T> {
  if (!run) return job();
  const next = (run.queue ?? Promise.resolve()).then(job, job);
  run.queue = next.then(() => undefined, () => undefined);
  return next;
}

async function doAct<D extends { why: string }>(run: Run | undefined, name: string, fn: (data: D, ctx: Ctx) => Promise<string | DraftPause>, data: D) {
  {
    if (!run) throw new Error(GONE_MESSAGE);
    assertInCharge(run);
    if (run.actions >= MAX_ACTIONS) {
      addEvent(run, { kind: "action", tool: name, text: data.why, ok: false, detail: "action limit reached" });
      throw new Error(`Action limit reached (${MAX_ACTIONS} actions). Do not act any more: call finish_run now and say how far you got.`);
    }
    run.actions++;
    run.approval = countAction(run.approval, name);
    const before = run.page;
    try {
      const page = livePage(run);
      const result = await fn(data, { run, page });
      if (typeof result !== "string") return { output: { status: "pending_approval" }, terminate: true };
      await settle(run);
      const now = livePage(run);
      addEvent(run, { kind: "action", tool: name, text: data.why });
      return {
        output: redactAll(run, {
          result,
          url: now.url(),
          ...(now !== before ? { note: "A different tab is now the current page." } : {}),
        }),
      };
    } catch (e) {
      if (e instanceof Refusal) {
        run.actions--; // a refusal is not an action
        uncountAction(run.approval, name);
      }
      const message = redact(run, explain(e));
      addEvent(run, { kind: "action", tool: name, text: data.why, ok: false, detail: message });
      throw new Error(message);
    }
  }
}

// ---- the tools -------------------------------------------------------------------------------------------------------------

/** The value of a task input, resolved in code so a secret never passes through the model. */
function resolveInput(run: Run, name: string): string {
  const def = run.task.inputs.find((i) => i.name === name);
  if (!def) throw new Error(`There is no input named "${name}". Inputs: ${run.task.inputs.map((i) => i.name).join(", ") || "none"}.`);
  const value = def.source === "secret" ? run.secrets[name] : run.inputs[name];
  if (value === undefined || value === "") throw new Error(`Input "${name}" has no value for this run. Ask the person with ask_person.`);
  return value;
}

/** Every browser tool for this run. With no run (it is gone), each tool throws "This run's browser is gone". */
export function browserTools(run: Run | undefined) {
  const gone = async () => {
    throw new Error(GONE_MESSAGE);
  };

  const snapshot = defineTool({
    name: "browser_snapshot",
    description:
      "Look at the current page. Returns { url, title, tabs, snapshot }: an accessibility tree where every element has a ref like [ref=e12]. " +
      "Use those refs in the other tools. Take a new snapshot after anything changes the page; old refs stop working. Not counted as an action.",
    input: v.object({}),
    run: () =>
      serial(run, async () => {
      if (!run) return gone();
      assertInCharge(run);
      const page = livePage(run);
      const raw = await page.ariaSnapshot({ mode: "ai" }).catch((e: unknown) => {
        throw new Error(redact(run, `Could not read the page: ${explain(e)}`));
      });
      const sign = captchaSign(page.url(), page.frames().map((f) => f.url()), raw);
      if (sign) addEvent(run, { kind: "note", tool: "browser_snapshot", text: `Looks like a bot check (${sign}).` });
      return {
        output: redactAll(run, {
          url: page.url(),
          title: await page.title().catch(() => ""),
          tabs: await listTabs(run),
          snapshot: truncateSnapshot(raw),
          ...(sign
            ? { hint: `This looks like a CAPTCHA or bot check (${sign}). Do not try to solve it. Call ask_person with take_over true so the person can do it in the browser.` }
            : {}),
        }),
      };
    }),
  });

  const ClickInput = v.object({ ref: Ref, why: Why });
  const click = defineTool({
    name: "browser_click",
    description: "Click an element by its ref. Clicks on anything that submits, pays, sends, signs or deletes are refused until request_approval was approved.",
    input: ClickInput,
    run: act(run, "browser_click", async (d: v.InferOutput<typeof ClickInput>, { run, page }) => {
      const loc = byRef(page, d.ref);
      const label = await labelOf(loc);
      if (run.whatsappIntent && (isEmailSendButton(label.own) || namedEmailSend.test(label.own))) {
        const review = await inspectDraft(run, page, loc, label.own);
        if (review && "emailDigest" in review) {
          assertInCharge(run);
          run.approval = undefined;
          (run.whatsappEmailAttempts ??= new Set()).add(review.emailDigest);
        } else if (review) return review;
        else guard(run, label, "this click", false);
      } else {
        guard(run, label, "this click", false);
      }
      assertInCharge(run);
      await loc.click({ timeout: 8000 });
      return "Clicked.";
    }),
  });

  const reviewEmail = defineTool({
    name: "browser_review_email",
    description: "Pause a WhatsApp run for the user's approval of the email draft they can see in chat. Fill To, Subject and Message first, then pass the Send button ref. This tool never clicks Send.",
    input: ClickInput,
    run: act(run, "browser_review_email", async (d: v.InferOutput<typeof ClickInput>, { run, page }) => {
      if (!run.whatsappIntent) throw new Refusal("Use the regular approval flow for dashboard runs.");
      const loc = byRef(page, d.ref);
      const { own } = await labelOf(loc);
      if (!isEmailSendButton(own) && !namedEmailSend.test(own)) throw new Refusal("Use the email composer's Send button ref.");
      const result = await inspectDraft(run, page, loc, own);
      if (!result) throw new Refusal(fullDraftUnavailable);
      if ("emailDigest" in result) return "This exact draft was approved. Use browser_click on Send.";
      return result;
    }),
  });

  const TypeInput = v.object({
    ref: Ref,
    why: Why,
    text: v.optional(v.string(), undefined),
    input: v.optional(v.pipe(v.string(), v.description("The name of a task input. Use this for secrets: the value is filled in for you and you never see it.")), undefined),
    submit: v.optional(v.pipe(v.boolean(), v.description("Press Enter after typing. Refused for submitting forms until approved.")), undefined),
  });
  const type = defineTool({
    name: "browser_type",
    description:
      "Fill a text field with a value (replaces what is there). Set exactly one of `text` (a literal) or `input` (the name of a task input; required for secrets). " +
      "Optionally press Enter afterwards with `submit`.",
    input: TypeInput,
    run: act(run, "browser_type", async (d: v.InferOutput<typeof TypeInput>, { run, page }) => {
      if ((d.text === undefined) === (d.input === undefined)) throw new Error("Set exactly one of `text` or `input`.");
      const value = d.input !== undefined ? resolveInput(run, d.input) : d.text!;
      const loc = byRef(page, d.ref);
      if (d.submit) {
        const label = await labelOf(loc);
        await guardKeyboardActivation(run, loc, label, "Enter");
      }
      assertInCharge(run);
      await loc.fill(value, { timeout: 8000 });
    if (d.submit) {
      assertInCharge(run);
      await loc.press("Enter", { timeout: 8000 });
    }
      return d.input !== undefined ? `Typed the value of input "${d.input}".${d.submit ? " Pressed Enter." : ""}` : `Typed the text.${d.submit ? " Pressed Enter." : ""}`;
    }),
  });

  const SelectInput = v.object({ ref: Ref, option: v.pipe(v.string(), v.description("The visible label of the option (or its value).")), why: Why });
  const select = defineTool({
    name: "browser_select",
    description: "Choose an option in a <select> dropdown by its visible label.",
    input: SelectInput,
    run: act(run, "browser_select", async (d: v.InferOutput<typeof SelectInput>, { page }) => {
      const loc = byRef(page, d.ref);
      await loc.selectOption({ label: d.option }, { timeout: 8000 }).catch(() => loc.selectOption({ value: d.option }, { timeout: 8000 }));
      return `Selected "${d.option}".`;
    }),
  });

  const CheckInput = v.object({ ref: Ref, checked: v.boolean(), why: Why });
  const check = defineTool({
    name: "browser_check",
    description: "Tick or untick a checkbox or radio button.",
    input: CheckInput,
    run: act(run, "browser_check", async (d: v.InferOutput<typeof CheckInput>, { page }) => {
      await byRef(page, d.ref).setChecked(d.checked, { timeout: 8000 });
      return d.checked ? "Checked." : "Unchecked.";
    }),
  });

  const PressInput = v.object({ key: v.pipe(v.string(), v.description('A key or chord, like "Enter", "Escape", "Tab", "ArrowDown", "Control+A".')), why: Why });
  const press = defineTool({
    name: "browser_press",
    description: "Press a key on the focused element. Enter (also in a chord like Control+Enter) or Space on something that submits, sends, pays or deletes is refused until approved.",
    input: PressInput,
    run: act(run, "browser_press", async (d: v.InferOutput<typeof PressInput>, { run, page }) => {
    if (run.whatsappIntent && /(?:^|\+)(?:control(?:ormeta)?|meta)\+(?:.*\+)?(?:numpad)?enter$|^alt\+s$/i.test(d.key)) {
      throw new Refusal(useEmailSendButton);
    }
      if (isSubmitKey(d.key)) {
        // Enter (also in a chord like Control+Enter) and Space can submit, send or activate the focused element. Look in every frame:
        // page.locator(":focus") does not enter iframes.
        const focused = await focusedLocator(page);
        if (focused) {
          const label = await labelOf(focused);
          if (!(isSpaceKey(d.key) && label.editable)) await guardKeyboardActivation(run, focused, label, d.key);
        }
      }
    assertInCharge(run);
      await page.keyboard.press(d.key);
      return `Pressed ${d.key}.`;
    }),
  });

  const NavigateInput = v.object({ url: v.pipe(v.string(), v.description("A full http:// or https:// address.")), why: Why });
  const navigate = defineTool({
    name: "browser_navigate",
    description: "Go to a web address in the current tab. http and https only.",
    input: NavigateInput,
    run: act(run, "browser_navigate", async (d: v.InferOutput<typeof NavigateInput>, { page }) => {
      let u: URL;
      try {
        u = new URL(d.url);
      } catch {
        throw new Error(`"${d.url}" is not a full web address.`);
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only http and https addresses are allowed.");
      await page.goto(u.toString(), { waitUntil: "domcontentloaded", timeout: 30_000 });
      return "Navigated.";
    }),
  });

  const BackInput = v.object({ why: Why });
  const back = defineTool({
    name: "browser_back",
    description: "Go back one page in the current tab.",
    input: BackInput,
    run: act(run, "browser_back", async (_d: v.InferOutput<typeof BackInput>, { page }) => {
      const r = await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
      if (!r) throw new Error("There is no previous page to go back to.");
      return "Went back.";
    }),
  });

  const WaitInput = v.object({
    seconds: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(10), v.description("How long to wait, 1 to 10 seconds. With `text`: the longest to wait for it (default 10).")), undefined),
    text: v.optional(v.pipe(v.string(), v.description("Wait until this text appears on the page.")), undefined),
    why: Why,
  });
  const wait = defineTool({
    name: "browser_wait",
    description: "Wait for some seconds, or until some text appears on the page. Use it when a page is still loading.",
    input: WaitInput,
    run: act(run, "browser_wait", async (d: v.InferOutput<typeof WaitInput>, { page }) => {
      if (d.text) {
        await page.getByText(d.text).first().waitFor({ state: "visible", timeout: (d.seconds ?? 10) * 1000 });
        return `The text "${d.text}" appeared.`;
      }
      const s = d.seconds ?? 2;
      await sleep(s * 1000);
      return `Waited ${s}s.`;
    }),
  });

  const SwitchInput = v.object({ index: v.pipe(v.number(), v.integer(), v.minValue(0), v.description("The tab index from the `tabs` list of browser_snapshot.")), why: Why });
  const switchTab = defineTool({
    name: "browser_switch_tab",
    description: "Make another open tab the current page. A tab the site opens becomes current by itself; use this to go back to an earlier one.",
    input: SwitchInput,
    run: act(run, "browser_switch_tab", async (d: v.InferOutput<typeof SwitchInput>, { run }) => {
      const pages = openPages(run);
      const target = pages[d.index];
      if (!target) throw new Error(`There is no tab ${d.index}. Open tabs: 0 to ${pages.length - 1}.`);
      run.page = target;
      await target.bringToFront();
      return `Switched to tab ${d.index}.`;
    }),
  });

  return [snapshot, click, reviewEmail, type, select, check, press, navigate, back, wait, switchTab];
}
