// Plain data types shared by the server and the UI.
import type { Procedure } from "./procedure-schema";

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

export type ProcedureSummary = {
  id: string;
  title: string;
  goal: string;
  steps: number;
  createdAt: number;
};

export type ProcedureDetail = {
  id: string;
  procedure: Procedure;
  markdown: string;
  narration: string;
  createdAt: number;
};

export type TeachStopResult = {
  id: string;
  steps: number;
  steelTraceEvents: number;
  narration?: string;
  narrationError?: string;
  compileError?: string;
  procedureId?: string;
};

export type RunStatus =
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "stopped_for_approval"
  | "needs_repair"
  | "verify_failed"
  | "error";

export type RunEvent = {
  n: number;
  action: string;
  instruction: string;
  status: "ok" | "failed" | "declined";
  detail?: string;
  ms?: number;
};

export type RunView = {
  id: string;
  procedureId: string;
  status: RunStatus;
  viewerUrl: string;
  events: RunEvent[];
  pendingApproval?: { n: number; instruction: string; reason: string };
  finalUrl?: string;
  hasScreenshot?: boolean;
  error?: string;
  startedAt: number;
  endedAt?: number;
};

export const FINISHED: RunStatus[] = ["succeeded", "stopped_for_approval", "needs_repair", "verify_failed", "error"];
