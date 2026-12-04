import { createHash } from "node:crypto";
import path from "node:path";
import { RUNS_DIR } from "../store";
import { FINISHED } from "../types";
import { chatStore, type ChatState } from "./chat-store";
import {
  WhatsAppBackendError,
  type ChatContext,
  type ChatDecision,
  type IncomingMessage,
  type MessageTarget,
  type RunControl,
  type WhatsAppBackend,
  type WhatsAppIntent,
  type WhatsAppMessenger,
  type WhatsAppRun,
  type WhatsAppSkill,
} from "./contracts";

const WORKING_DELAY = 2500;
const RUN_TIMEOUT = 20 * 60_000;
const INPUT_TIMEOUT = 24 * 60 * 60_000;
const HISTORY_LIMIT = 128;
const CHAT_TURNS = 8;
const CHAT_TURN_LENGTH = 800;
const REPLY_LIMIT = 3500;
const VALID_PHONE = /^\+[1-9]\d{1,14}$/;
const CREDENTIAL = /\b(passwords?|passcodes?|otp|pin|one[- ]time (?:code|password)|(?:security|verification|authenticator) code|api key)\b/i;
const CREDENTIAL_ASSIGNMENT = /\b(?:password|passcode|otp|pin|one[- ]time (?:code|password)|(?:security|verification|authenticator) code|api key)\s*(?:[:=]|is\b)\s*\S/i;
const errorMessage = "I couldn’t complete that request. Please try again.";
const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
const targetKey = (target: MessageTarget) => JSON.stringify([target.jid, target.id]);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const limit = (value: string, size: number) => value.replaceAll("\0", "").trim().slice(0, size);
const deliveryId = (target: MessageTarget, purpose: string) => digest(JSON.stringify([target.jid, target.id, purpose])).slice(0, 32).toUpperCase();
const runRequestId = (message: IncomingMessage) => digest(JSON.stringify([message.phone, message.target.id])).slice(0, 32);
const checkpointCode = (run: WhatsAppRun) => digest(JSON.stringify([run.id, run.checkpoint])).slice(0, 6).toUpperCase();
const dashboard = (url?: string) => url ? `\n${url}` : "";

function draftApprovalChoice(text: string): "approve" | "decline" | undefined {
  const choice = normalize(text).replace(/[.!]$/, "");
  if (/^(?:yes|1(?: approve(?: (?:and )?(?:to )?send)?)?)$/.test(choice)) return "approve";
  if (/^(?:no|2(?: decline)?)$/.test(choice)) return "decline";
}

function recognizedInputs(skill: WhatsAppSkill, inputs: Record<string, string>) {
  return Object.fromEntries(
    skill.inputs.flatMap(({ name, source }) => {
      const value = Object.hasOwn(inputs, name) ? inputs[name] : undefined;
      return source !== "secret" && typeof value === "string" && value.trim() ? [[name, limit(value, 2000)]] : [];
    }),
  );
}

function draftPreview(run: WhatsAppRun) {
  if (run.waiting?.kind !== "approval" || !run.waiting.draft) return undefined;
  const { to, subject, body } = run.waiting.draft;
  const preview = [
    "I drafted this email.",
    `To: ${to}\nSubject: ${subject}`,
    body,
    "Reply *YES* to send or *NO* to keep it unsent.\n1 — Approve and send\n2 — Don’t send",
  ].join("\n\n").replaceAll("\0", "");
  return preview.length <= REPLY_LIMIT ? preview : undefined;
}

function waitingText(run: WhatsAppRun) {
  if (!run.waiting || !run.checkpoint) return undefined;
  const code = checkpointCode(run);
  if (run.waiting.kind === "approval") {
    if (run.waiting.draft) return draftPreview(run)
      ?? `I drafted an email. Open the dashboard to review the full draft and choose whether to send it.${dashboard(run.dashboardUrl)}`;
    return [
      `*Approval needed*\n${limit(run.waiting.action, 600)}`,
      run.waiting.reason ? limit(run.waiting.reason, 700) : "",
      `Reply *approve ${code}* or *decline ${code}*.`,
    ].filter(Boolean).join("\n\n");
  }
  const { question, takeOver } = run.waiting;
  if (takeOver || CREDENTIAL.test(question)) {
    return `*Your help is needed in the browser*\nOpen the Teach Agent dashboard to complete the requested step and continue the run.${dashboard(run.dashboardUrl)}`;
  }
  return limit(question || "The agent needs your input.", 800);
}

function needsSensitiveInput(skill: WhatsAppSkill) {
  return skill.inputs.some(({ name, source, description }) => source === "secret" || CREDENTIAL.test(name.replaceAll("_", " ")) || CREDENTIAL.test(description));
}

function recentHistory(state: ChatState, now: number) {
  return state.history && now - state.history.updatedAt < INPUT_TIMEOUT ? state.history.turns : [];
}

function remember(state: ChatState, now: number, ...turns: ChatContext["history"]) {
  const safe = turns.filter(({ text }) => text.trim() && !CREDENTIAL_ASSIGNMENT.test(text))
    .map(({ role, text }) => ({ role, text: text.replaceAll("\0", "").trim() }));
  if (safe.length) {
    state.history = {
      updatedAt: now,
      turns: [...recentHistory(state, now), ...safe.map(({ role, text }) => ({ role, text: limit(text, CHAT_TURN_LENGTH) }))].slice(-CHAT_TURNS),
    };
  }
  return safe;
}

type Reaction = "👀" | "⏳" | "✅" | "⚠️" | "❓";
type Options = { messenger: WhatsAppMessenger; stateDirectory?: string; pollIntervalMs?: number; workingDelayMs?: number };

export function createWhatsAppBot(backend: WhatsAppBackend, {
  messenger,
  stateDirectory = path.join(RUNS_DIR, ".whatsapp", "chats"),
  pollIntervalMs = 2000,
  workingDelayMs = WORKING_DELAY,
}: Options) {
  const stateStore = chatStore(stateDirectory);
  const locks = new Map<string, Promise<unknown>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const reactions = new Map<string, { last?: Reaction; tail: Promise<void> }>();
  const working = new Set<string>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let scanning = false;
  const polling = new Set<string>();
  let closed = false;

  function serial<T>(phone: string, fn: () => Promise<T>) {
    const work = (locks.get(phone) ?? Promise.resolve()).catch(() => {}).then(fn);
    locks.set(phone, work);
    return work.finally(() => { if (locks.get(phone) === work) locks.delete(phone); });
  }

  function react(target: MessageTarget, emoji: Reaction) {
    const key = targetKey(target);
    let queue = reactions.get(key);
    if (!queue) {
      queue = { tail: Promise.resolve() };
      reactions.set(key, queue);
    }
    const state = queue;
    const write = state.tail.catch(() => {}).then(async () => {
      if (closed || state.last === emoji) return;
      await messenger.react(target, emoji);
      state.last = emoji;
    });
    state.tail = write;
    return write;
  }

  function cancelTimer(key: string) {
    clearTimeout(timers.get(key));
    timers.delete(key);
  }

  function scheduleWorking(target: MessageTarget, receivedAt: number) {
    const key = targetKey(target);
    if (timers.has(key) || working.has(key) || closed) return;
    const timer = setTimeout(() => {
      timers.delete(key);
      void react(target, "⏳").then(() => { if (reactions.has(key)) working.add(key); }).catch(() => {});
    }, Math.max(0, receivedAt + workingDelayMs - Date.now()));
    timers.set(key, timer);
    timer.unref?.();
  }

  async function finishReaction(target: MessageTarget, emoji: Reaction) {
    const key = targetKey(target);
    cancelTimer(key);
    try {
      await react(target, emoji);
    } finally {
      reactions.delete(key);
      working.delete(key);
    }
  }

  async function finish(state: ChatState, text: string, reaction: "✅" | "⚠️") {
    const active = state.active;
    if (!active) return;
    cancelTimer(targetKey(active.target));
    state.active = { ...active, phase: "finishing", text, reaction };
    if ("inputs" in state.active) delete state.active.inputs;
    await stateStore.save(state);
    await deliverFinished(state);
  }

  async function deliverFinished(state: ChatState) {
    const active = state.active;
    if (closed || active?.phase !== "finishing") return;
    if (!active.replied) {
      await messenger.reply(active.target, active.text, deliveryId(active.target, "final"));
      active.replied = true;
      await stateStore.save(state, remember(state, Date.now(), { role: "assistant", text: active.text }));
    }
    await finishReaction(active.target, active.reaction);
    delete state.active;
    await stateStore.save(state);
  }

  async function updateRun(state: ChatState, run: WhatsAppRun) {
    const active = state.active;
    if (active?.phase !== "running") return;
    if (FINISHED.includes(run.status)) {
      const success = run.status === "succeeded";
      const status = success ? "Completed" : run.status === "stopped" ? "Stopped" : "Couldn’t complete";
      return finish(state, `*${status}: ${limit(active.title, 150)}*${run.summary || run.error ? `\n\n${limit(run.summary || run.error || "", 3000)}` : ""}`, success ? "✅" : "⚠️");
    }
    const notice = waitingText(run);
    if (!notice || !run.checkpoint || active.prompt?.checkpoint === run.checkpoint) return;
    const messageId = await messenger.reply(active.target, notice, deliveryId(active.target, run.checkpoint));
    if (run.waiting?.kind === "approval" && run.waiting.draft && !messageId) throw new Error("Draft prompt delivery was not confirmed.");
    const sentAt = Date.now();
    active.prompt = { checkpoint: run.checkpoint, messageId, sentAt };
    await stateStore.save(state, remember(state, sentAt, { role: "assistant", text: notice }));
  }

  async function tick(phone: string) {
    const state = await stateStore.read(phone);
    const active = state.active;
    if (!active || closed) return;
    if (!(await backend.authorize(phone))) {
      const key = targetKey(active.target);
      cancelTimer(key);
      reactions.delete(key);
      working.delete(key);
      delete state.active;
      delete state.pending;
      await stateStore.save(state);
      return;
    }
    if (active.phase === "finishing") return deliverFinished(state);
    scheduleWorking(active.target, active.receivedAt);
    if (Date.now() - active.receivedAt > RUN_TIMEOUT) {
      return finish(state, "I lost contact with the run. Check the Teach Agent dashboard before trying again.", "⚠️");
    }
    if (active.phase === "starting") {
      let run;
      try {
        run = await backend.startRun(phone, active.skillId, active.inputs, active.requestId, active.intent);
      } catch (error) {
        if (!(error instanceof WhatsAppBackendError) || error.status === 429 || error.status >= 500) throw error;
        return finish(state, error.message || errorMessage, "⚠️");
      }
      state.active = {
        phase: "running",
        target: active.target,
        requestId: active.requestId,
        receivedAt: active.receivedAt,
        skillId: active.skillId,
        title: active.title,
        runId: run.id,
      };
      await stateStore.save(state);
      return updateRun(state, run);
    }
    const run = await backend.getRun(phone, active.runId);
    if (!run) return finish(state, "I couldn’t recover this run. Check the Teach Agent dashboard before starting again.", "⚠️");
    return updateRun(state, run);
  }

  async function poll() {
    if (scanning || closed) return;
    scanning = true;
    try {
      for (const phone of await stateStore.activePhones()) {
        if (polling.has(phone)) continue;
        polling.add(phone);
        void serial(phone, () => tick(phone)).catch(() => {}).finally(() => { polling.delete(phone); });
      }
    } finally {
      scanning = false;
    }
  }

  function wake() {
    void poll().catch(() => {});
  }

  function resume() {
    if (closed) return;
    pollTimer ??= setInterval(wake, pollIntervalMs);
    pollTimer.unref?.();
    wake();
  }

  async function close() {
    closed = true;
    clearInterval(pollTimer);
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    if (locks.size) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([Promise.allSettled(locks.values()), new Promise((resolve) => { timeout = setTimeout(resolve, 1000); })]);
      } finally {
        clearTimeout(timeout);
      }
    }
    await stateStore.close();
  }

  async function conversationalReply(state: ChatState, message: IncomingMessage, text: string, reaction: Reaction = "✅") {
    const replyText = limit(text, REPLY_LIMIT);
    await messenger.reply(message.target, replyText);
    await stateStore.save(state, remember(state, Date.now(), { role: "assistant", text: replyText }));
    await finishReaction(message.target, reaction).catch(() => {});
  }

  async function openSecurely(state: ChatState, message: IncomingMessage, url?: string) {
    delete state.pending;
    await conversationalReply(state, message, `Open the Teach Agent dashboard to continue securely.${dashboard(url)}`, "❓");
  }

  async function prepareRun(
    state: ChatState,
    message: IncomingMessage,
    decision: Extract<ChatDecision, { kind: "start" }>,
    request: string,
    receivedAt: number,
  ) {
    if (state.active) {
      return conversationalReply(state, message, "There is already a run in progress. You can watch it in the dashboard.");
    }

    const skill = await backend.getSkill(state.phone, decision.skillId);
    if (!skill) return conversationalReply(state, message, "That skill is no longer available in your account.", "❓");
    if (needsSensitiveInput(skill)) return openSecurely(state, message, skill.dashboardUrl);

    const previousInputs = state.pending?.skillId === skill.id ? state.pending.inputs : {};
    const inputs = recognizedInputs(skill, { ...previousInputs, ...decision.inputs });
    const intent: WhatsAppIntent = {
      request: limit(decision.intent.request || request, 8000),
      emailRecipient: decision.intent.emailRecipient && limit(decision.intent.emailRecipient, 200),
    };

    delete state.pending;
    state.active = {
      phase: "starting",
      target: message.target,
      requestId: runRequestId(message),
      receivedAt,
      skillId: skill.id,
      title: skill.title,
      inputs,
      intent,
    };
    await stateStore.save(state);
    resume();
  }

  async function controlActive(
    state: ChatState,
    message: IncomingMessage,
    decision: Extract<ChatDecision, { kind: "control" }>,
    run: WhatsAppRun | undefined,
    receivedAt: number,
  ) {
    const active = state.active;
    if (!run || active?.phase !== "running" || FINISHED.includes(run.status)) {
      return conversationalReply(state, message, "There is no active browser run to update.", "❓");
    }

    let control: RunControl;
    if (decision.action === "stop") {
      control = { action: "stop" };
    } else {
      const waiting = run.waiting;
      const checkpoint = run.checkpoint;
      if (!waiting || !checkpoint || active.prompt?.checkpoint !== checkpoint) {
        return conversationalReply(state, message, "The run is no longer waiting for that response.", "❓");
      }
      if (decision.action === "answer") {
        if (waiting.kind !== "person") return conversationalReply(state, message, waitingText(run)!, "❓");
        if (waiting.takeOver || CREDENTIAL.test(waiting.question)) return openSecurely(state, message, run.dashboardUrl);
        const answer = limit(decision.text ?? "", 2000);
        if (!answer || CREDENTIAL_ASSIGNMENT.test(answer) || (message.quotedId && message.quotedId !== active.prompt.messageId)) {
          return conversationalReply(state, message, waitingText(run)!, "❓");
        }
        control = { action: "answer", checkpoint, text: answer };
      } else {
        const quoted = message.quotedId && message.quotedId === active.prompt.messageId;
        if (waiting.kind !== "approval") return conversationalReply(state, message, waitingText(run)!, "❓");
        if (waiting.draft) {
          const choice = draftApprovalChoice(message.text);
          const sentAt = active.prompt.sentAt;
          const delayed = sentAt !== undefined && !!message.timestamp && Math.floor(message.timestamp) < Math.floor(sentAt / 1000);
          if (!draftPreview(run) || !active.prompt.messageId || sentAt === undefined || receivedAt < sentAt || delayed
            || (message.quotedId && !quoted) || choice !== decision.action) {
            return conversationalReply(state, message, waitingText(run)!, "❓");
          }
        } else if (!quoted && !new RegExp(`\\b${checkpointCode(run)}\\b`, "i").test(message.text)) {
          return conversationalReply(state, message, waitingText(run)!, "❓");
        }
        control = { action: decision.action, checkpoint };
      }
    }

    if (!(await backend.controlRun(state.phone, run.id, control))) {
      return conversationalReply(state, message, "The run moved on before I could apply that response.", "❓");
    }
    const confirmations = {
      approve: run.waiting?.kind === "approval" && run.waiting.draft ? "I’ll send the email." : "Approved. The run will continue.",
      decline: run.waiting?.kind === "approval" && run.waiting.draft ? "I won’t send this draft." : "Declined. I’ll send the result here.",
      answer: "I passed your update to the agent.",
      stop: "I’ve asked the agent to stop. I’ll send its final status here.",
    };
    return conversationalReply(state, message, confirmations[control.action]);
  }

  async function applyConversation(state: ChatState, message: IncomingMessage, text: string, receivedAt: number) {
    const previous = state.pending;
    const pending = previous && previous.expiresAt > receivedAt && typeof previous.request === "string" ? previous : undefined;
    if (!pending) delete state.pending;
    const active = state.active;
    const run = active?.phase === "running" ? await backend.getRun(state.phone, active.runId) : undefined;
    const waiting = run?.waiting;
    const browserOnly = waiting?.kind === "person" && (waiting.takeOver || CREDENTIAL.test(waiting.question));
    if (CREDENTIAL_ASSIGNMENT.test(text) || (browserOnly && /^\d{4,8}$/.test(text))) {
      return openSecurely(state, message, run?.dashboardUrl);
    }
    const history = recentHistory(state, receivedAt);
    const context: ChatContext = {
      message: text,
      history,
      pending: pending && { skillId: pending.skillId, request: pending.request, inputs: pending.inputs },
      run: active && {
        title: active.title,
        status: run?.status ?? (active.phase === "starting" ? "starting" : "running"),
        waiting: browserOnly ? { kind: "person", question: "The user needs to complete a step in the browser.", takeOver: true } : waiting,
        approvalCode: run?.checkpoint && waiting?.kind === "approval" && !waiting.draft ? checkpointCode(run) : undefined,
        dashboardUrl: run?.dashboardUrl,
        quotesPrompt: !!(active.phase === "running" && run?.checkpoint && active.prompt?.checkpoint === run.checkpoint && message.quotedId && message.quotedId === active.prompt.messageId),
      },
    };
    await stateStore.save(state, remember(state, receivedAt, { role: "user", text }));

    const draftChoice = waiting?.kind === "approval" && waiting.draft && draftApprovalChoice(text);
    if (draftChoice) return controlActive(state, message, { kind: "control", action: draftChoice }, run, receivedAt);

    let decision: ChatDecision;
    try {
      decision = await backend.respond(state.phone, context);
    } catch (error) {
      if (normalize(text) === "status" && active) {
        return conversationalReply(state, message, (run && waitingText(run)) ?? `I’m working on *${limit(active.title, 150)}*.${dashboard(run?.dashboardUrl)}`);
      }
      throw error;
    }

    if (decision.kind === "start") {
      return prepareRun(state, message, decision, pending?.request ?? text, receivedAt);
    }
    if (decision.kind === "control") return controlActive(state, message, decision, run, receivedAt);

    const followUp = decision.pending;
    if (followUp && !active) {
      const skill = followUp.skillId ? await backend.getSkill(state.phone, followUp.skillId) : undefined;
      if (skill && needsSensitiveInput(skill)) return openSecurely(state, message, skill.dashboardUrl);
      state.pending = {
        skillId: skill?.id,
        request: limit(followUp.request || pending?.request || text, 8000),
        inputs: skill ? recognizedInputs(skill, followUp.inputs) : {},
        expiresAt: receivedAt + INPUT_TIMEOUT,
      };
    } else {
      delete state.pending;
    }
    return conversationalReply(state, message, decision.text || errorMessage, decision.clarification ? "❓" : "✅");
  }

  async function handle(message: IncomingMessage) {
    if (closed || !VALID_PHONE.test(message.phone) || !message.target.id || !message.target.jid) return;
    const receivedAt = Date.now();
    await serial(message.phone, async () => {
      if (closed || !(await backend.authorize(message.phone))) return;
      const state = await stateStore.read(message.phone);
      const id = message.target.id;
      if (state.seen.includes(id)) return;
      state.seen = [...state.seen.slice(-(HISTORY_LIMIT - 1)), id];
      const key = targetKey(message.target);
      await stateStore.save(state);
      await messenger.markRead?.(message.target).catch(() => {});
      await react(message.target, "👀").catch(() => {});
      scheduleWorking(message.target, receivedAt);
      const text = limit(message.text, 4096);
      try {
        if (!text) return await conversationalReply(state, message, "Tell me what you’d like me to do.", "❓");
        await applyConversation(state, message, text, receivedAt);
      } catch (error) {
        if (state.active?.requestId === runRequestId(message)) return;
        await conversationalReply(state, message, error instanceof WhatsAppBackendError && error.status < 500 ? (error.message || errorMessage) : errorMessage, "⚠️").catch(() => {});
      } finally {
        if (state.active?.requestId !== runRequestId(message)) {
          cancelTimer(key);
          reactions.delete(key);
          working.delete(key);
        } else {
          // The first poll may have tried to take the same chat lock during this turn.
          wake();
        }
      }
    });
  }

  return { handle, resume, close, ready: () => stateStore.ready() };
}
