// The run manager: starts an LLM run of a taught task in a fresh Steel browser, keeps it in memory, and finalizes it.
//
//   startRun ─► Steel session + Playwright ─► Flue "teach-runner" instance (id = run id) ─► the model calls browser tools
//   The model ends a turn by calling finish_run, request_approval or ask_person. A turn that settles is handled in onSettled().
//   approve() / answer() dispatch the person's decision to the instance as a signal; stopRun() aborts it.
//
// A run lives in `store.runs` (memory, so a server restart loses live runs; finished ones are read back from runs/run-<id>/run.json).
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { init, type AgentReply, type DispatchReceipt, type SkillDefinition, type ToolDefinition } from "@flue/runtime";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { RUNNER_MODEL } from "../agents/runner";
import { trackTabs } from "./browser-tools";
import { pageKey, type Approval } from "./guards";
import { ensureFlue, registeredAgent } from "./flue";
import { errorFields, log } from "./log";
import { loadProcedureRun, ProcedureConflictError, ProcedureNotFoundError } from "./procedures";
import { SkillConflictError, SkillValidationError } from "./skills";
import { addEvent, clearWaiting, isFinished, redactAll, runWaitingCheckpoint } from "./run-state";
import { BrowserProfileError, closeBrowserSession, createBrowserSession } from "./browser-profile";
import { assignOwner } from "./ownership";
import { RUNS_DIR, isSafeId, store } from "./store";
import type { TaughtTask } from "./task-schema";
import { formatTrail } from "./trail";
import type { RecordedStep, RunStatus, RunView } from "./types";
import { FINISHED } from "./types";
import type { WhatsAppIntent } from "./whatsapp/contracts";

export const HARD_LIMIT_MS = 13.5 * 60_000; // Steel's free plan ends a session at 15 minutes; the session is created with 14
export const PERSON_WAIT_LIMIT_MS = 10 * 60_000;
const MAX_NUDGES = 2;
const TAKEOVER_DRAIN_MS = 45_000;

/** A run: the public RunView fields plus private state that is never serialised (see toView). */
export type Run = RunView & {
  ownerId?: string;
  whatsappIntent?: WhatsAppIntent;
  whatsappEmailAttempts?: Set<string>;
  emailDraftDigest?: string;
  task: TaughtTask;
  skill: SkillDefinition;
  trail: string;
  inputs: Record<string, string>;
  secrets: Record<string, string>;
  autoApprove: boolean;
  /** Steel's interactive live-view link; becomes controlUrl while a person takes over. */
  debugUrl: string;
  browser: Browser;
  releaseBrowser: () => Promise<void>;
  context: BrowserContext;
  page: Page;
  agent: ReturnType<typeof init>;
  /** Actions taken (not snapshots). */
  actions: number;
  /** What a person last approved; lets one guarded action through (see lib/guards.ts). */
  approval?: Approval;
  nudges: number;
  /** Which dispatched submission is being watched; an older one settling is ignored. */
  gen: number;
  dispatching?: Promise<DispatchReceipt>;
  settlement?: Promise<AgentReply>;
  /** Set by the finish_run tool; the run is finalized when the turn settles. */
  result?: { outcome: "succeeded" | "failed"; summary: string; evidence: string };
  waitingSince?: number;
  /** Set once finalizing starts; makes finalize idempotent and shuts the tools. */
  finalizing?: Promise<void>;
  timer?: ReturnType<typeof setInterval>;
  /** Browser actions of this run run one at a time (see serial() in lib/browser-tools.ts). */
  queue?: Promise<void>;
  /** Cached for the agent: the tool set and the system prompt are built once per run. */
  tools?: ToolDefinition[];
  prompt?: string;
};

/**
 * Only the RunView fields. Secrets, inputs, the page and the browser are never serialised, and every string in the view is
 * redacted here, so no path (the GET route, run.json, a summary the model wrote, a URL with a secret in it) can bypass redaction.
 */
export function toView(run: Run): RunView {
  return redactAll(run, rawView(run));
}

function rawView(run: Run): RunView {
  const browserOpen = !run.finalizing && !isFinished(run);
  return {
    id: run.id,
    source: run.source,
    procedureId: run.procedureId,
    status: run.status,
    model: run.model,
    viewerUrl: browserOpen ? run.viewerUrl : undefined,
    controlUrl: browserOpen ? run.controlUrl : undefined,
    manualControl: run.manualControl,
    events: run.events.map((e) => ({ ...e })),
    waiting: run.waiting ? { ...run.waiting } : undefined,
    waitingCheckpoint: runWaitingCheckpoint(run),
    summary: run.summary,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    finalUrl: run.finalUrl,
    hasScreenshot: run.hasScreenshot,
    error: run.error,
  };
}

/** A problem with what the caller asked for (unknown procedure, missing input): the route answers 400. */
export class RunInputError extends Error {}

export const runDir = (id: string) => path.join(RUNS_DIR, `run-${id}`);

/** The run, from memory while the server knows it, else from runs/run-<id>/run.json (finished runs only). */
export async function getRunView(id: string): Promise<RunView | undefined> {
  if (!isSafeId(id)) return undefined;
  const live = store.runs.get(id);
  if (live) return toView(live);
  try {
    const saved = JSON.parse(await readFile(path.join(runDir(id), "run.json"), "utf8")) as RunView;
    if (FINISHED.includes(saved.status)) {
      delete saved.viewerUrl;
      delete saved.controlUrl;
    }
    return saved;
  } catch {
    return undefined;
  }
}

const sleepless = <T>(p: Promise<T> | undefined) => Promise.resolve(p).catch(() => undefined);

// ---- start ----------------------------------------------------------------------------------------------------------------

export async function startRun({
  procedureId,
  ownerId,
  inputs = {},
  secrets = {},
  autoApprove = false,
  whatsappIntent,
}: {
  procedureId: string;
  ownerId?: string;
  inputs?: Record<string, string>;
  secrets?: Record<string, string>;
  autoApprove?: boolean;
  whatsappIntent?: WhatsAppIntent;
}): Promise<RunView> {
  const { task, skill } = await loadProcedureRun(procedureId).catch((error: unknown) => {
    if (error instanceof ProcedureNotFoundError || error instanceof ProcedureConflictError || error instanceof SkillConflictError) {
      throw new RunInputError(error.message);
    }
    if (error instanceof SkillValidationError) {
      throw new RunInputError(`Open the skill editor to fix SKILL.md. ${error.message}`);
    }
    throw error;
  });

  // Every input needs a value. Secrets may come from the request or from SECRET_<NAME> in the environment.
  const runInputs: Record<string, string> = {};
  const runSecrets: Record<string, string> = {};
  const missing: string[] = [];
  for (const i of task.inputs) {
    if (i.source === "secret") {
      const supplied = Object.hasOwn(secrets, i.name) ? secrets[i.name] : undefined;
      const value = supplied || (!ownerId ? process.env[`SECRET_${i.name.toUpperCase()}`] : undefined);
      if (value) runSecrets[i.name] = value;
      else missing.push(`${i.name} (secret)`);
    } else {
      const value = Object.hasOwn(inputs, i.name) ? inputs[i.name] : undefined;
      if (typeof value === "string" && value.trim()) runInputs[i.name] = value;
      else if (!whatsappIntent) missing.push(i.name);
    }
  }
  if (missing.length) throw new RunInputError(`Missing input${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}.`);

  pruneFinished();

  // The trail of the demonstration, as hints for the model.
  const dir = path.join(RUNS_DIR, procedureId);
  let trail = "";
  try {
    const steps = JSON.parse(await readFile(path.join(dir, "steps.json"), "utf8")) as RecordedStep[];
    const session = JSON.parse(await readFile(path.join(dir, "session.json"), "utf8").catch(() => "{}")) as { startedAt?: number };
    trail = formatTrail(steps, session.startedAt ?? steps[0]?.ts ?? 0);
  } catch {
    // an older or hand-made procedure without a recording
  }

  // A fresh browser, the same way teaching starts one. Until the run is in the store (where finalize owns cleanup), every failure
  // closes the browser and releases the Steel session.
  const { session, release } = await createBrowserSession({ ownerId });
  let browser: Browser | undefined;
  let created: Run | undefined;
  try {
    browser = await chromium.connectOverCDP(session.websocketUrl);
    const viewer = new URL(session.debugUrl);
    viewer.searchParams.set("interactive", "false");

    const context = browser.contexts()[0];
    const page = context.pages()[0] ?? (await context.newPage());
    if (ownerId) await assignOwner("run", session.id, ownerId);
    const r = {
      id: session.id,
      ownerId,
      source: whatsappIntent ? "whatsapp" : undefined,
      whatsappIntent,
      procedureId,
      status: "starting",
      model: RUNNER_MODEL,
      viewerUrl: viewer.toString(),
      events: [],
      startedAt: Date.now(),
      task,
      skill,
      trail,
      inputs: runInputs,
      secrets: runSecrets,
      autoApprove,
      debugUrl: session.debugUrl,
      browser,
      releaseBrowser: release,
      context,
      page,
      actions: 0,
      nudges: 0,
      gen: 0,
    } as unknown as Run;
    created = r;
    store.runs.set(r.id, r);
    // Ids, the model and the source only: never an input, a secret or the task's text.
    log.info("run.started", { runId: r.id, procedureId, source: whatsappIntent ? "whatsapp" : "dashboard", model: RUNNER_MODEL, autoApprove, inputs: Object.keys(runInputs).length });
    trackTabs(r);
    r.timer = setInterval(() => tick(r), 1000);
    r.timer.unref?.();
    browser.once("disconnected", () => {
      if (r.finalizing || isFinished(r)) return;
      void sleepless(r.agent?.abort());
      if (r.result) void finalize(r, r.result.outcome, { summary: summaryOf(r) });
      else void finalize(r, "error", { error: "The live browser connection ended." });
    });
  } catch (e) {
    log.error("run.start_failed", { runId: session.id, procedureId, ...errorFields(e) });
    if (created?.timer) clearInterval(created.timer);
    store.runs.delete(session.id);
    await sleepless(closeBrowserSession(release, browser));
    if (!ownerId) throw e;
    throw new Error("Could not connect to the Steel browser.");
  }

  const run = created as Run;
  try {
    if (run.finalizing) return toView(run);
    await run.page.goto(task.start_url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch((e: unknown) => {
      addEvent(run, { kind: "note", tool: "start", text: `Could not open the start page yet: ${String((e as Error).message).split("\n")[0]}`, ok: false });
    });
    if (run.finalizing) return toView(run);
    await ensureFlue();
    if (run.finalizing) return toView(run);
    run.agent = init(registeredAgent("teach-runner"), { id: run.id });
    addEvent(run, { kind: "note", tool: "start", text: `Started on ${task.start_url} with ${run.model}${autoApprove ? " (auto-approve on)" : ""}.` });
    await dispatchTurn(run, { message: "Start the task." });
    // The model may already have asked for approval (status waiting_*) by the time dispatch resolves; do not overwrite that.
    if (run.status === "starting") run.status = "running";
  } catch (e) {
    await finalize(run, "error", { error: errorText(e) });
    throw e;
  }
  return toView(run);
}

// ---- the turn loop --------------------------------------------------------------------------------------------------------

/** Track dispatch and settlement separately so a browser handoff can quiesce both. */
async function dispatchTurn(run: Run, request: Parameters<Run["agent"]["dispatch"]>[0]) {
  const gen = ++run.gen;
  const dispatching = run.agent.dispatch(request);
  run.dispatching = dispatching;
  let receipt: DispatchReceipt;
  try {
    receipt = await dispatching;
  } finally {
    if (run.dispatching === dispatching) run.dispatching = undefined;
  }
  const settlement = run.agent.read(receipt);
  run.settlement = settlement;
  void settlement.then(
    (reply) => {
      if (run.settlement === settlement) run.settlement = undefined;
      return onSettled(run, gen, reply);
    },
    (e: unknown) => {
      if (run.settlement === settlement) run.settlement = undefined;
      if (gen !== run.gen || run.manualControl || run.finalizing) return;
      void finalize(run, "error", { error: errorText(e) });
    },
  );
}

/** A submission settled: the model ended its turn. Decide what that means. */
async function onSettled(run: Run, gen: number, reply: AgentReply) {
  if (gen !== run.gen || run.manualControl || run.finalizing) return;
  try {
    if (run.result) return void (await finalize(run, run.result.outcome, { summary: summaryOf(run) }));
    if (run.waiting) {
      if (run.waiting.kind === "person" && run.waiting.takeOver) {
        await sleepless(run.queue);
        if (gen === run.gen && !run.manualControl && !run.finalizing) run.controlUrl = run.debugUrl;
      }
      return;
    }
    if (run.nudges >= MAX_NUDGES) {
      const said = reply.text.trim();
      addEvent(run, { kind: "error", tool: "runner", text: "The model stopped without finishing.", ok: false, detail: said.slice(0, 500) });
      return void (await finalize(run, "failed", { summary: said || "The model stopped without calling finish_run." }));
    }
    run.nudges++;
    addEvent(run, { kind: "note", tool: "runner", text: `Nudged the model to continue (${run.nudges}/${MAX_NUDGES}).` });
    await dispatchTurn(run, {
      message: {
        kind: "signal",
        type: "nudge",
        body: "You ended your turn without calling finish_run, request_approval or ask_person. Continue, or call one of them.",
      },
    });
  } catch (e) {
    await finalize(run, "error", { error: errorText(e) });
  }
}

const summaryOf = (run: Run) => (run.result ? `${run.result.summary}${run.result.evidence ? `\n\nEvidence: ${run.result.evidence}` : ""}` : undefined);

const errorText = (e: unknown) => {
  const err = e as Error & { cause?: unknown };
  const cause = err?.cause instanceof Error ? ` (${err.cause.message})` : "";
  return `${err?.message ?? String(e)}${cause}`.slice(0, 600);
};

// ---- the person answers ----------------------------------------------------------------------------------------------------

/** Approve or decline the pending request. False when the run is not waiting for approval (the route answers 409). */
export async function approve(runId: string, ok: boolean, checkpoint?: string): Promise<boolean> {
  const run = store.runs.get(runId);
  if (!run || run.manualControl || run.finalizing || run.waiting?.kind !== "approval") return false;
  const { action, draft } = run.waiting;
  const emailDigest = draft ? run.emailDraftDigest : undefined;
  if (draft && (!emailDigest || checkpoint === undefined)) return false;
  if (checkpoint !== undefined && checkpoint !== runWaitingCheckpoint(run)) return false;
  clearWaiting(run); // synchronously, so a second click cannot decide twice
  run.approval = ok ? { action, counted: 0, page: pageKey(run.page.url()), ...(emailDigest && { emailDigest }) } : undefined;
  addEvent(run, { kind: "approval", tool: "approve", text: `${ok ? "Approved" : "Declined"}: ${action}` });
  if (!ok && draft) {
    await finalize(run, "stopped", { summary: "Draft declined. No email was sent." });
    return true;
  }
  await sendSignal(
    run,
    "approval_decision",
    ok
      ? `The person approved: ${action}. You may do it now.`
      : `The person declined: ${action}. Do not do it. Take a different route if the goal allows it, ask_person if unsure, or call finish_run with outcome "failed" if the task cannot be done without it.`,
    { decision: ok ? "approved" : "declined" },
  );
  return true;
}

/** Resume preparation with the requested changes and invalidate the pending decision. */
export async function reviseApproval(runId: string, text: string, checkpoint: string): Promise<boolean> {
  const run = store.runs.get(runId);
  if (!run || run.manualControl || run.finalizing || run.waiting?.kind !== "approval" || checkpoint !== runWaitingCheckpoint(run)) return false;
  const { action } = run.waiting;
  clearWaiting(run);
  run.approval = undefined;
  addEvent(run, { kind: "person", tool: "approval_revision", text: `The person requested a change: ${text}` });
  await sendSignal(
    run,
    "approval_revision",
    `The person requested changes to the pending action ${JSON.stringify(action)}: ${JSON.stringify(text)}. The previous approval request is closed. Prepare the revised action without executing it. Ask for fresh approval before carrying it out, even if the message also asked you to proceed.`,
    {},
  );
  return true;
}

/** Give the person's answer to the model. False when the run is not waiting for a person. */
export async function answer(runId: string, text: string, checkpoint?: string): Promise<boolean> {
  const run = store.runs.get(runId);
  if (!run || run.manualControl || run.finalizing || run.waiting?.kind !== "person") return false;
  if (checkpoint !== undefined && checkpoint !== runWaitingCheckpoint(run)) return false;
  const { takeOver } = run.waiting;
  clearWaiting(run);
  addEvent(run, { kind: "person", tool: "answer", text: `The person answered: ${text}` });
  await sendSignal(
    run,
    "person_reply",
    `The person replied: ${text}${takeOver ? "\n(They had control of the browser; it may have changed. Take a new browser_snapshot before acting.)" : ""}`,
    {},
  );
  return true;
}

async function sendSignal(run: Run, type: string, body: string, attributes: Record<string, string>) {
  try {
    await dispatchTurn(run, { message: { kind: "signal", type, body, attributes } });
  } catch (e) {
    if (!run.manualControl && !run.finalizing) await finalize(run, "error", { error: errorText(e) });
  }
}

/** Pause new tools before draining the current turn and granting access to the browser. */
export async function takeOverRun(runId: string): Promise<RunView | undefined> {
  const run = store.runs.get(runId);
  if (!run?.agent || run.status === "starting" || run.finalizing || run.result || isFinished(run)) return undefined;
  if (run.manualControl || run.controlUrl) return toView(run);
  run.manualControl = "pausing";
  run.gen++;
  run.approval = undefined;
  if (run.waiting?.kind === "approval") clearWaiting(run);

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        await sleepless(run.dispatching);
        const settlement = run.settlement;
        if (settlement) {
          await run.agent.abort();
          await sleepless(settlement);
        }
        await sleepless(run.queue);
      })(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Couldn't pause the agent in time to hand over the browser.")), TAKEOVER_DRAIN_MS);
      }),
    ]);
    if (run.finalizing || isFinished(run)) return undefined;
    run.manualControl = "active";
    run.controlUrl = run.debugUrl;
    addEvent(run, { kind: "person", tool: "takeover", text: "You took control of the browser." });
    return toView(run);
  } catch {
    void sleepless(run.agent.abort());
    void finalize(run, "error", { error: "Couldn't safely pause the agent. The browser is closing." });
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

/** Yield the interactive preview and have the agent re-read the page before taking another action. */
export async function resumeRun(runId: string): Promise<RunView | undefined> {
  const run = store.runs.get(runId);
  if (!run?.agent || run.finalizing || isFinished(run) || !run.controlUrl || run.manualControl === "pausing") return undefined;
  const preserveQuestion = run.waiting?.kind === "person" && !run.waiting.takeOver;
  run.manualControl = undefined;
  run.controlUrl = undefined;
  run.approval = undefined;
  addEvent(run, { kind: "person", tool: "resume", text: "You returned control to the agent." });
  if (preserveQuestion) return toView(run);

  clearWaiting(run);
  run.nudges = 0;
  await sendSignal(
    run,
    "browser_resumed",
    "The person returned control of the live browser. Take a fresh browser_snapshot before acting. Use the current page to tell what they changed or finished. Do not duplicate completed actions. Ask for a new approval if a guarded action remains.",
    {},
  );
  return toView(run);
}

// ---- stop and finalize ------------------------------------------------------------------------------------------------------

/** Stop a run now. Returns the final view, or undefined when the run is unknown. */
export async function stopRun(runId: string): Promise<RunView | undefined> {
  const run = store.runs.get(runId);
  if (!run) return getRunView(runId);
  if (!run.finalizing) {
    run.gen++;
    void sleepless(run.agent?.abort());
    await finalize(run, "stopped", { summary: "Stopped by the person." });
  } else await run.finalizing;
  return toView(run);
}

/**
 * Finish a run, once: screenshot, final URL, close the browser and release the Steel session, then set the status and write run.json.
 * The status changes last, so a poller never sees "finished" before the screenshot exists.
 */
export function finalize(run: Run, status: RunStatus, extra: { summary?: string; error?: string } = {}): Promise<void> {
  return (run.finalizing ??= (async () => {
    if (run.timer) clearInterval(run.timer);
    run.controlUrl = undefined;
    run.manualControl = undefined;
    run.waiting = undefined;
    run.waitingSince = undefined;
    const dir = runDir(run.id);
    await mkdir(dir, { recursive: true }).catch(() => {});
    // The page the person last looked at: the current tab, or the newest open one.
    try {
      const page = run.page && !run.page.isClosed() ? run.page : run.context?.pages().filter((p) => !p.isClosed()).at(-1);
      if (page) {
        run.finalUrl = page.url();
        await page.screenshot({ path: path.join(dir, "final.png"), timeout: 10_000 });
        run.hasScreenshot = true;
      }
    } catch {
      // A missing page or screenshot must never prevent releasing the browser.
    }
    try {
      await closeBrowserSession(run.releaseBrowser, run.browser);
    } catch (e) {
      addEvent(run, {
        kind: "note",
        tool: "browser",
        text: e instanceof BrowserProfileError ? e.message : "Could not confirm that the browser was closed and its sign-in state saved.",
        ok: false,
      });
    }
    // A tool call still in flight fails fast now that the browser is gone; let it end before the secrets are cleared.
    const queue = run.queue;
    if (queue) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([sleepless(queue), new Promise((resolve) => { timeout = setTimeout(resolve, 2000); })]);
      } finally {
        clearTimeout(timeout);
      }
    }
    if (run.finalUrl) run.finalUrl = run.finalUrl.slice(0, 500);

    run.endedAt = Date.now();
    run.summary = extra.summary ?? summaryOf(run) ?? run.summary;
    if (extra.error) run.error = extra.error;
    if (status === "error" && extra.error) addEvent(run, { kind: "error", tool: "runner", text: extra.error, ok: false });
    // A run the person stopped is not a failure: a neutral note, not a red line.
    else addEvent(run, { kind: "note", tool: "runner", text: `Run ${status}.`, ok: status !== "failed" && status !== "error" });
    run.status = status;
    // The status, the duration and the counts: never the summary, the error text or a URL (the model wrote them, or they carry a secret).
    const ended = { runId: run.id, procedureId: run.procedureId, status, durationMs: (run.endedAt ?? Date.now()) - run.startedAt, actions: run.actions, events: run.events.length };
    if (status === "succeeded" || status === "stopped") log.info("run.finished", ended);
    else log.warn("run.failed", ended);
    // toView redacts every string, including a summary the model wrote or a URL that carries a secret.
    const view = toView(run);
    await writeFile(path.join(dir, "run.json"), JSON.stringify(view, null, 2)).catch(() => {});
    // Secrets and inputs are not needed any more. Keep the redacted text in the run, so a later read from memory is still clean.
    run.summary = view.summary;
    run.finalUrl = view.finalUrl;
    run.error = view.error;
    run.events = view.events;
    run.secrets = {};
    run.inputs = {};
  })());
}

/** Once a second: the hard time limit, and the longest a run may wait for a person. */
function tick(run: Run) {
  if (run.finalizing || isFinished(run)) return;
  const now = Date.now();
  const stop = (error: string) => {
    void sleepless(run.agent?.abort());
    void finalize(run, "error", { error });
  };
  if (now - run.startedAt > HARD_LIMIT_MS) stop("time limit");
  else if (run.waitingSince && now - run.waitingSince > PERSON_WAIT_LIMIT_MS) stop("Waited more than 10 minutes for a person.");
}

/** Keep memory small: forget runs that ended more than an hour ago (their run.json stays on disk). */
function pruneFinished() {
  for (const [id, r] of store.runs) if (FINISHED.includes(r.status) && r.endedAt && Date.now() - r.endedAt > 60 * 60_000) store.runs.delete(id);
}

