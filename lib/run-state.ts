// Helpers every part of the runner uses on a Run: log an event, redact secrets, test the state. No Steel, Playwright or Flue here,
// so the browser tools, the control tools and the run manager can all import it without cycles.
import { redactDeep, redactText } from "./guards";
import type { Run } from "./runs";
import type { RunEvent, RunView, RunWaiting } from "./types";
import { FINISHED } from "./types";

/** Every secret value of the run, for redaction. */
export const secretValues = (run: Run) => Object.values(run.secrets);

export const redact = (run: Run, text: string) => redactText(secretValues(run), text);
export const redactAll = <T>(run: Run, value: T): T => redactDeep(secretValues(run), value);

/** Append a line to the run log. The text and detail are redacted here, so nothing a tool logs can leak a secret. */
export function addEvent(run: Run, e: { kind: RunEvent["kind"]; tool: string; text: string; ok?: boolean; detail?: string }): RunEvent {
  const event: RunEvent = {
    n: run.events.length + 1,
    at: Date.now(),
    kind: e.kind,
    tool: e.tool,
    text: redact(run, e.text),
    ok: e.ok ?? true,
    ...(e.detail ? { detail: redact(run, e.detail) } : {}),
  };
  run.events.push(event);
  return event;
}

export const isFinished = (run: Run) => FINISHED.includes(run.status);

export function runWaitingCheckpoint({ waiting, events }: Pick<RunView, "waiting" | "events">): string | undefined {
  if (!waiting) return undefined;
  const tool = waiting.kind === "approval" ? "request_approval" : "ask_person";
  return String(events.findLast((event) => event.tool === tool)?.n ?? events.length);
}

/** The tools only work while the model is in charge: not while a person is asked, not after the run ended. */
export function assertInCharge(run: Run) {
  if (run.finalizing || isFinished(run) || run.result) throw new Error(`This run has ended (${run.result?.outcome ?? run.status}). Stop.`);
  if (run.manualControl) throw new Error("The person is taking control of the browser. End your turn and wait to resume.");
  if (run.waiting) {
    throw new Error(
      run.waiting.kind === "approval"
        ? "You asked for approval and are waiting for the answer. End your turn now; do not use other tools."
        : "You asked the person a question and are waiting for the reply. End your turn now; do not use other tools.",
    );
  }
}

export function setWaiting(run: Run, waiting: RunWaiting) {
  run.waiting = waiting;
  run.waitingSince = Date.now();
  run.status = waiting.kind === "approval" ? "waiting_approval" : "waiting_person";
}

export function clearWaiting(run: Run) {
  run.waiting = undefined;
  run.waitingSince = undefined;
  run.emailDraftDigest = undefined;
  run.controlUrl = undefined;
  run.status = "running";
}
