import type { RunStatus, RunWaiting } from "../types";

export type MessageTarget = {
  jid: string;
  id: string;
  /**
   * The message starts the conversation instead of answering one, so there is nothing to quote: `id` is only a stable name for it (a
   * notice id), which the transport uses to make the send idempotent. The agent's own notices to its owner are sent this way.
   */
  unsolicited?: true;
};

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
  /** Whether a message can go out right now (the connection is up). Left out, the messenger is assumed to be ready. */
  ready?(): boolean;
  markRead?(target: MessageTarget): Promise<void>;
  react(target: MessageTarget, emoji: string): Promise<void>;
  reply(target: MessageTarget, text: string, deliveryId?: string): Promise<string | undefined>;
};

/**
 * What kind of skill a catalog entry is. A browser skill is recorded with Steel and can be started over WhatsApp. An
 * email skill belongs to a personal agent and handles mail on its own from the inbox, so WhatsApp can only report its
 * status. Omitted means `browser`: entries for browser skills are exactly what they were before email skills existed.
 */
export type WhatsAppSkillKind = "browser" | "email";

export type WhatsAppSkillSummary = {
  id: string;
  title: string;
  goal: string;
  kind?: WhatsAppSkillKind;
  /** A one-line status, set for email skills (mode, version, recent decisions). */
  status?: string;
};
export type WhatsAppSkill = WhatsAppSkillSummary & {
  /** Always empty for an email skill: there is nothing to fill in over WhatsApp. */
  inputs: { name: string; description: string; source: "matter" | "ask_person" | "secret" }[];
  dashboardUrl?: string;
};

export type SkillSelection = {
  skillId?: string;
  inputs: Record<string, string>;
  /**
   * A question for the person. When the request names an email skill it is that skill's status reply instead, and no
   * `skillId` is returned: email skills are never started, configured, or approved over WhatsApp.
   */
  clarification?: string;
};

export type WhatsAppIntent = { request: string; emailRecipient?: string };
export type ChatContext = {
  message: string;
  history: { role: "user" | "assistant"; text: string }[];
  /**
   * When the oldest turn of `history` was written (epoch milliseconds), absent when there is none. The history lives in the bot's own
   * process and database, which the app cannot reach, so the app compares this with the owner's last forget: a history that has a turn
   * from before it is left out of the model's input, and the decision says when the owner forgot (`forgotAt`) so that the bot erases it.
   */
  historySince?: number;
  /**
   * What the personal agent knows about this person (profile, memory, earlier skills, the rolling summary), as one block of text
   * written by `renderOwnerContext`, or absent when there is nothing. The backend fills it; the chat model reads it as data.
   */
  owner?: string;
  /**
   * The person's own clock now, as `formatLocal` writes it ("Tue 10 Nov 2026, 14:05 (Asia/Dubai)"), so the model can turn "tomorrow at nine" into
   * a reminder time. The backend fills it, from their zone; the chat model reads it as data.
   */
  localTime?: string;
  /**
   * True when this message was kept as the owner's turn and queued for the memory review (`afterOwnerTurn`), so the chat model can say that
   * what they said may be remembered, without promising or denying it. The backend fills it; absent, nothing from this chat is reviewed.
   */
  memoryReview?: boolean;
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

export type ChatDecision = (
  | {
      kind: "reply";
      text: string;
      clarification?: boolean;
      pending?: ChatContext["pending"];
      /**
       * What the bot keeps in its short history in place of `text` when the reply is a view of what the agent stored about the owner
       * (MEMORY, PROFILE, REMINDERS): the same marker the owner's conversation log keeps. A copy of the view in the bot's history would
       * outlive the entry the owner forgets.
       */
      logAs?: string;
    }
  | { kind: "start"; skillId: string; inputs: Record<string, string>; intent: WhatsAppIntent }
  | { kind: "control"; action: "approve" | "decline" | "answer" | "revise" | "stop"; text?: string }
) & {
  /**
   * When the owner last forgot (FORGET ALL on WhatsApp, or the dashboard's forget), in epoch milliseconds, set on every decision for an
   * owner who ever did. The bot erases what it wrote at or before it: its short history of the chat, a pending request, and the turns it
   * stored. The bot's conversation store is another process and database, which the app's own forget cannot reach.
   */
  forgotAt?: number;
};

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

/** A message the agent sends its owner on its own (a digest, a reminder), claimed by the bot to deliver to the owner's chat. */
export type WhatsAppNotice = {
  id: string;
  phone: string;
  text: string;
  /** What the bot keeps in its short history in place of `text`. A reminder's text is the owner's own note, which a forget has to be able to reach. */
  logAs?: string;
  /** The notice's own trace id (the turn or the occurrence it came from): the bot delivers and answers for it under that trace. */
  traceId?: string;
};

export type NoticeAck = { sent: boolean; providerId?: string };

export type WhatsAppBackend = {
  authorize(phone: string): Promise<boolean>;
  listSkills(phone: string): Promise<WhatsAppSkillSummary[]>;
  getSkill(phone: string, skillId: string): Promise<WhatsAppSkill | undefined>;
  selectSkill(phone: string, message: string, skillId?: string): Promise<SkillSelection>;
  respond(phone: string, context: ChatContext): Promise<ChatDecision>;
  startRun(phone: string, skillId: string, inputs: Record<string, string>, requestId: string, intent?: WhatsAppIntent): Promise<WhatsAppRun>;
  getRun(phone: string, runId: string): Promise<WhatsAppRun | undefined>;
  controlRun(phone: string, runId: string, control: RunControl): Promise<boolean>;
  /**
   * Claims up to `limit` of the agent's own messages to its owners for the phones this bot serves, each held for two minutes. The bot sends each
   * to the phone's chat and answers with `ackNotice`. Not tied to one phone: the notices are for whoever they are for.
   */
  claimNotices(limit: number): Promise<WhatsAppNotice[]>;
  /**
   * Records what happened to a claimed notice: `sent` when WhatsApp took it, or not sent when the bot proves nothing went out. A notice nobody
   * answers for becomes unknown when its hold runs out and is never sent again. False when the notice is not one this bot may answer.
   */
  ackNotice(id: string, result: NoticeAck): Promise<boolean>;
};

export class WhatsAppBackendError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "WhatsAppBackendError";
  }
}
