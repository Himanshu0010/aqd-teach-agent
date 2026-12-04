import type { RunStatus, RunWaiting } from "../types";

export type MessageTarget = { jid: string; id: string };

export type IncomingMessage = {
  target: MessageTarget;
  phone: string;
  text: string;
  /** WhatsApp message timestamp in epoch seconds, when provided by the transport. */
  timestamp?: number;
  /** WhatsApp message ID of the quoted message, when present. */
  quotedId?: string;
};

export type WhatsAppMessenger = {
  markRead?(target: MessageTarget): Promise<void>;
  react(target: MessageTarget, emoji: string): Promise<void>;
  reply(target: MessageTarget, text: string, deliveryId?: string): Promise<string | undefined>;
};

export type WhatsAppSkillSummary = { id: string; title: string; goal: string };
export type WhatsAppSkill = WhatsAppSkillSummary & {
  inputs: { name: string; description: string; source: "matter" | "ask_person" | "secret" }[];
  dashboardUrl?: string;
};

export type SkillSelection = {
  skillId?: string;
  inputs: Record<string, string>;
  clarification?: string;
};

export type WhatsAppIntent = { request: string; emailRecipient?: string };
export type ChatContext = {
  message: string;
  history: { role: "user" | "assistant"; text: string }[];
  pending?: { skillId?: string; request: string; inputs: Record<string, string> };
  run?: {
    title: string;
    status: RunStatus;
    waiting?: RunWaiting;
    /** This message arrived after delivery of the current, complete approval prompt. */
    promptDelivered?: boolean;
    approvalPrompt?: string;
    quotesPrompt?: boolean;
    dashboardUrl?: string;
  };
};

export type ChatDecision =
  | { kind: "reply"; text: string; clarification?: boolean; pending?: ChatContext["pending"] }
  | { kind: "start"; skillId: string; inputs: Record<string, string>; intent: WhatsAppIntent }
  | { kind: "control"; action: "approve" | "decline" | "answer" | "revise" | "stop"; text?: string };

export type WhatsAppRun = {
  id: string;
  skillId: string;
  status: RunStatus;
  waiting?: RunWaiting;
  /** Changes with each new approval or request for a person. */
  checkpoint?: string;
  summary?: string;
  error?: string;
  dashboardUrl?: string;
};

export type RunControl =
  | { action: "approve" | "decline"; checkpoint: string }
  | { action: "answer"; checkpoint: string; text: string }
  | { action: "revise"; checkpoint: string; text: string }
  | { action: "stop" };

export type WhatsAppBackend = {
  authorize(phone: string): Promise<boolean>;
  listSkills(phone: string): Promise<WhatsAppSkillSummary[]>;
  getSkill(phone: string, skillId: string): Promise<WhatsAppSkill | undefined>;
  selectSkill(phone: string, message: string, skillId?: string): Promise<SkillSelection>;
  respond(phone: string, context: ChatContext): Promise<ChatDecision>;
  startRun(phone: string, skillId: string, inputs: Record<string, string>, requestId: string, intent?: WhatsAppIntent): Promise<WhatsAppRun>;
  getRun(phone: string, runId: string): Promise<WhatsAppRun | undefined>;
  controlRun(phone: string, runId: string, control: RunControl): Promise<boolean>;
};

export class WhatsAppBackendError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "WhatsAppBackendError";
  }
}
