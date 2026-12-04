// Plain data types shared by the server and the UI.
import type { TaughtTask } from "./task-schema";

/** One step captured by lib/recorder.js (or a navigation seen by the server). */
export type RecordedStep = {
  kind: "navigate" | "new_tab" | "click" | "fill" | "select" | "check" | "uncheck" | "press" | "upload";
  ts: number;
  tab?: number;
  url?: string;
  frameUrl?: string;
  target?: { role: string; name: string; tag?: string; type?: string; css: string };
  value?: string;
  optionText?: string;
  files?: string[];
  key?: string;
};

/** `error` is set when the session is on disk but its task.json cannot be read (and there is no legacy file to fall back to). */
export type ProcedureSummary = { id: string; title: string; goal: string; createdAt: number; legacy: boolean; error?: string };
export type ProcedureDetail = { id: string; task: TaughtTask; narration: string; createdAt: number; legacy: boolean; recordedSteps: number };

export type TeachStopResult = {
  id: string;
  steps: number;
  steelTraceEvents: number;
  narration?: string;
  narrationError?: string;
  compileError?: string;
  profileWarning?: string;
  procedureId?: string;
};

export type RunStatus = "starting" | "running" | "waiting_approval" | "waiting_person" | "succeeded" | "failed" | "stopped" | "error";
export const FINISHED: RunStatus[] = ["succeeded", "failed", "stopped", "error"];

/** One line in the run log. `text` is the model's own short "why" for an action, or a status note. */
export type RunEvent = { n: number; at: number; kind: "action" | "note" | "approval" | "person" | "finish" | "error"; tool: string; text: string; ok: boolean; detail?: string };

export type RunWaiting =
  | { kind: "approval"; action: string; reason: string; draft?: { to: string; subject: string; body: string } }
  | { kind: "person"; question: string; takeOver: boolean };

export type RunView = {
  id: string;
  source?: "whatsapp";
  procedureId: string;
  status: RunStatus;
  model: string;
  /** Watch-only view while the browser is open. */
  viewerUrl?: string;
  /** Interactive live view while the person has control. */
  controlUrl?: string;
  /** Exposes an owner-initiated pause and eventual handoff without changing the pending task status. */
  manualControl?: "pausing" | "active";
  events: RunEvent[];
  waiting?: RunWaiting;
  waitingCheckpoint?: string;
  summary?: string;
  startedAt: number;
  endedAt?: number;
  finalUrl?: string;
  hasScreenshot?: boolean;
  error?: string;
};
