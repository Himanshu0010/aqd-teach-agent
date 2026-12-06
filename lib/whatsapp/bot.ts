// The WhatsApp bot: one conversation per owner's phone, serialised per chat.
//
// Logs (docs/platform/ARCHITECTURE.md, "Logs and traces"), each incoming message under its own trace (scripts/whatsapp.ts starts it,
// and lib/whatsapp/backend.ts carries it to the app on every call for that message): `whatsapp.message_received` (masked phone, the
// message id, a length bucket), `whatsapp.message_ignored` (not authorized, a duplicate), `whatsapp.turn` (what the turn came to: a
// reply, a clarification, a start, a control, empty, a secure redirect, or an error; with its duration), `whatsapp.reply_sent` or
// `whatsapp.reply_failed`. Each notice is delivered under the notice's own trace: `whatsapp.notice_sent`, `whatsapp.notice_failed`,
// `whatsapp.notice_acked`. The notice poll logs `whatsapp.notices_claimed` only when it found some, and its failures once per change.
// Never the text of a message, a reply or a notice.
//
// The background loops (run polling, the notice poll, the history sweep) never run in the context of the message that happened to wake
// them: their entry points and timers start from an empty log context (`withoutLogContext`), or one owner's trace would be carried into
// another owner's calls. A run is polled under the trace of the message that started it (kept in `state.active.traceId`), and each
// notice poll under a new trace of its own, which its claim call carries to the app.
import { createHash } from "node:crypto";
import path from "node:path";
import { currentTraceId, errorFields, lengthBucket, log, maskPhoneNumber, newTraceId, withLogContext, withoutLogContext } from "../log";
import { ownerTurnRetentionDays } from "../platform/config";
import { RUNS_DIR } from "../store";
import { FINISHED } from "../types";
import { chatStore, type ActiveRun, type ChatState, type HistoryTurn } from "./chat-store";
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
  type WhatsAppNotice,
  type WhatsAppRun,
  type WhatsAppSkill,
} from "./contracts";

const WORKING_DELAY = 2500;
/** How often the bot asks the app for the agent's own messages to its owners (docs/platform/PERSONAL_LAYER.md, PR D). */
const NOTICE_POLL = 30_000;
/** Most notices claimed at a time: each is held for two minutes while the bot sends it. */
const NOTICE_BATCH = 10;
/** How often the bot drops the short history that has aged out and the stored turns past their retention. */
const SWEEP_INTERVAL = 60 * 60_000;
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
const targetKey = (target: MessageTarget) => JSON.stringify([target.jid, target.id]);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const limit = (value: string, size: number) => value.replaceAll("\0", "").trim().slice(0, size);
const deliveryId = (target: MessageTarget, purpose: string) => digest(JSON.stringify([target.jid, target.id, purpose])).slice(0, 32).toUpperCase();
const runRequestId = (message: IncomingMessage) => digest(JSON.stringify([message.phone, message.target.id])).slice(0, 32);
const dashboard = (url?: string) => url ? `\n${url}` : "";

function recognizedInputs(skill: WhatsAppSkill, inputs: Record<string, string>) {
  return Object.fromEntries(
    skill.inputs.flatMap(({ name, source }) => {
      const value = Object.hasOwn(inputs, name) ? inputs[name] : undefined;
      return source !== "secret" && typeof value === "string" && value.trim() ? [[name, limit(value, 2000)]] : [];
    }),
  );
}

function approvalPreview(run: WhatsAppRun) {
  if (run.waiting?.kind !== "approval") return undefined;
  const { action, reason, draft } = run.waiting;
  const details = draft
    ? [action, `To: ${draft.to}\nSubject: ${draft.subject}`, draft.body]
    : [action, reason];
  const preview = ["*Approval needed*", ...details, "Tell me whether to proceed or what to change.\n1 — Proceed\n2 — Decline"]
    .filter(Boolean).join("\n\n").replaceAll("\0", "");
  return preview.length <= REPLY_LIMIT ? preview : undefined;
}

function waitingText(run: WhatsAppRun) {
  if (!run.waiting || !run.checkpoint) return undefined;
  if (run.waiting.kind === "approval") {
    return approvalPreview(run) ?? `Open the dashboard to review the full action before deciding.${dashboard(run.dashboardUrl)}`;
  }
  const { question, takeOver } = run.waiting;
  if (takeOver || CREDENTIAL.test(question)) {
    return `*Your help is needed in the browser*\nOpen the Teach Agent dashboard to complete the requested step and continue the run.${dashboard(run.dashboardUrl)}`;
  }
  return limit(question || "The agent needs your input.", 800);
}

function deliveredApproval(active: ActiveRun | undefined, run: WhatsAppRun | undefined, message: IncomingMessage, receivedAt: number) {
  const prompt = active?.phase === "running" && active.prompt;
  if (!prompt || !run?.checkpoint || prompt.checkpoint !== run.checkpoint || !prompt.messageId || prompt.sentAt === undefined) return undefined;
  if (receivedAt < prompt.sentAt || (message.timestamp !== undefined && message.timestamp < Math.floor(prompt.sentAt / 1000))) return undefined;
  if (message.quotedId && message.quotedId !== prompt.messageId) return undefined;
  if (!prompt.approvalPrompt || prompt.approvalPrompt !== approvalPreview(run)) return undefined;
  return prompt;
}

function needsSensitiveInput(skill: WhatsAppSkill) {
  return skill.inputs.some(({ name, source, description }) => source === "secret" || CREDENTIAL.test(name.replaceAll("_", " ")) || CREDENTIAL.test(description));
}

function recentHistory(state: ChatState, now: number): HistoryTurn[] {
  return state.history && now - state.history.updatedAt < INPUT_TIMEOUT ? state.history.turns : [];
}

/** When a turn was written: a turn kept before turns carried their time counts as written when the history was last updated. */
const writtenAt = (state: ChatState, turn: HistoryTurn) => turn.at ?? state.history?.updatedAt ?? 0;

/** The history as the backend is told it: the words only. When each turn was written is the bot's business (see `historySince`). */
const plainHistory = (turns: HistoryTurn[]): ChatContext["history"] => turns.map(({ role, text }) => ({ role, text }));

function remember(state: ChatState, now: number, ...turns: ChatContext["history"]) {
  const safe = turns.filter(({ text }) => text.trim() && !CREDENTIAL_ASSIGNMENT.test(text))
    .map(({ role, text }) => ({ role, text: text.replaceAll("\0", "").trim() }));
  if (safe.length) {
    state.history = {
      updatedAt: now,
      // The turns already there keep the time they have: a turn without one is given the history's time before the history moves on.
      turns: [...recentHistory(state, now).map((turn) => ({ ...turn, at: writtenAt(state, turn) })), ...safe.map(({ role, text }) => ({ role, text: limit(text, CHAT_TURN_LENGTH), at: now }))].slice(-CHAT_TURNS),
    };
  }
  return safe;
}

type Reaction = "👀" | "⏳" | "✅" | "⚠️" | "❓";
type Options = { messenger: WhatsAppMessenger; stateDirectory?: string; pollIntervalMs?: number; workingDelayMs?: number; noticePollMs?: number };

export function createWhatsAppBot(backend: WhatsAppBackend, {
  messenger,
  stateDirectory = path.join(RUNS_DIR, ".whatsapp", "chats"),
  pollIntervalMs = 2000,
  workingDelayMs = WORKING_DELAY,
  noticePollMs = NOTICE_POLL,
}: Options) {
  const stateStore = chatStore(stateDirectory);
  const locks = new Map<string, Promise<unknown>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const reactions = new Map<string, { last?: Reaction; tail: Promise<void> }>();
  const working = new Set<string>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let noticeTimer: ReturnType<typeof setInterval> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let sweeping = false;
  // The same window as the owner's conversation log in the app. Read now so a bad value stops the bot at start, naming the variable.
  const turnRetentionMs = ownerTurnRetentionDays() * 86_400_000;
  let delivering = false;
  let scanning = false;
  const polling = new Set<string>();
  let closed = false;
  /** Whether the last notice poll failed: its failures are logged when this changes, not every 30 s. */
  let noticePollFailing = false;
  /** What each message's turn came to, by message id, for its `whatsapp.turn` line. */
  const turnOutcomes = new Map<string, string>();
  const noteTurn = (message: IncomingMessage, outcome: string) => {
    turnOutcomes.set(message.target.id, outcome);
  };

  /** Sends one message and logs `whatsapp.reply_sent` or `whatsapp.reply_failed` (its length bucket, never its text); a failure is rethrown. */
  async function sendReply(target: MessageTarget, text: string, purpose: string, delivery?: string): Promise<string | undefined> {
    try {
      const id = await messenger.reply(target, text, delivery);
      log.info("whatsapp.reply_sent", { purpose, length: lengthBucket(text.length) });
      return id;
    } catch (error) {
      log.warn("whatsapp.reply_failed", { purpose, ...errorFields(error), connected: messenger.ready?.() ?? null });
      throw error;
    }
  }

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
      await sendReply(active.target, active.text, "run_final", deliveryId(active.target, "final"));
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
    const preview = approvalPreview(run);
    if (!notice || !run.checkpoint || (active.prompt?.checkpoint === run.checkpoint && active.prompt.approvalPrompt === preview)) return;
    const messageId = await sendReply(active.target, notice, preview ? "run_approval" : "run_question", deliveryId(active.target, preview ? `${run.checkpoint}:${digest(preview)}` : run.checkpoint));
    if (preview && !messageId) throw new Error("Approval prompt delivery was not confirmed.");
    const sentAt = Date.now();
    active.prompt = { checkpoint: run.checkpoint, messageId, sentAt, approvalPrompt: preview };
    await stateStore.save(state, remember(state, sentAt, { role: "assistant", text: notice }));
  }

  /** One poll of a phone's active run, under the trace of the message that started it (none for a run saved before runs kept one). */
  async function tick(phone: string) {
    const state = await stateStore.read(phone);
    const active = state.active;
    if (!active || closed) return;
    return withLogContext({ traceId: active.traceId }, () => advance(phone, state, active));
  }

  async function advance(phone: string, state: ChatState, active: ActiveRun) {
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
        ...(active.traceId === undefined ? {} : { traceId: active.traceId }),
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

  /** Polls every active run, outside the context of whatever called it (a message's turn, a timer): each tick takes its run's own trace. */
  function wake() {
    withoutLogContext(() => void poll().catch(() => {}));
  }

  /**
   * Tells the app that a claimed notice was never tried (the bot is closing), so it is offered again instead of becoming `unknown` when its
   * hold runs out, which would mean "not confirmed" for a message that was never sent and is never sent.
   */
  async function unsent(notice: WhatsAppNotice) {
    await backend.ackNotice(notice.id, { sent: false }).catch(() => {});
  }

  /**
   * Sends one notice (a digest or a reminder the agent decided to send its owner) to the owner's chat, answers the app, and keeps it in
   * that chat's short history so the model knows what it said when the owner replies. Serialised with the chat's own turns. It is sent
   * once: a send that fails after the connection looked up is not told to the app, so the app's hold on the notice runs out and it
   * becomes unknown (never sent again). Only a send that provably never left (the connection was down) is reported as not sent.
   */
  /**
   * The answer to the app for a notice, logged as `whatsapp.notice_acked`: whether the app recorded it. A failed answer is not retried:
   * the app's hold on the notice runs out and it becomes unknown, which is what an unanswered send must become.
   */
  async function ack(notice: WhatsAppNotice, result: { sent: boolean; providerId?: string }) {
    try {
      const recorded = await backend.ackNotice(notice.id, result);
      log.info("whatsapp.notice_acked", { noticeId: notice.id, sent: result.sent, recorded });
    } catch (error) {
      log.warn("whatsapp.notice_ack_failed", { noticeId: notice.id, sent: result.sent, ...errorFields(error), ...(error instanceof WhatsAppBackendError ? { httpStatus: error.status } : {}) });
    }
  }

  async function deliverNotice(notice: WhatsAppNotice) {
    if (!VALID_PHONE.test(notice.phone)) return;
    // Under the notice's own trace (the turn that asked for a reminder, the schedule's occurrence), so its delivery and the app's record
    // of it join the rest of its story; a notice from before traces existed gets a new one.
    await withLogContext({ traceId: notice.traceId ?? newTraceId(), noticeId: notice.id }, () =>
      serial(notice.phone, async () => {
        if (closed) return unsent(notice);
        const target: MessageTarget = { jid: `${notice.phone.slice(1)}@s.whatsapp.net`, id: notice.id, unsolicited: true };
        const text = limit(notice.text, REPLY_LIMIT);
        let providerId: string | undefined;
        try {
          providerId = await messenger.reply(target, text, deliveryId(target, "notice"));
        } catch (error) {
          const connectionDown = messenger.ready?.() === false;
          log.warn("whatsapp.notice_failed", { noticeId: notice.id, phone: maskPhoneNumber(notice.phone), ...errorFields(error), connectionDown });
          if (connectionDown) await ack(notice, { sent: false });
          return;
        }
        log.info("whatsapp.notice_sent", { noticeId: notice.id, phone: maskPhoneNumber(notice.phone), length: lengthBucket(text.length) });
        await ack(notice, { sent: true, ...(providerId === undefined ? {} : { providerId }) });
        try {
          const state = await stateStore.read(notice.phone);
          // A reminder is the owner's own note, so its history entry is a marker: a forget could not otherwise be sure to reach every copy.
          await stateStore.save(state, remember(state, Date.now(), { role: "assistant", text: notice.logAs ?? text }));
        } catch {
          // The notice is sent and answered; only the note of it in the chat's history is lost.
        }
      }),
    );
  }

  /** Asks the app for notices to send and sends them, one batch at a time. Does nothing while the connection is down: a claimed notice is held for two minutes. */
  async function pollNotices() {
    if (delivering || closed || messenger.ready?.() === false) return;
    delivering = true;
    try {
      let notices: WhatsAppNotice[];
      try {
        notices = await backend.claimNotices(NOTICE_BATCH);
      } catch (error) {
        if (!noticePollFailing) log.warn("whatsapp.notice_poll_failed", { ...errorFields(error), ...(error instanceof WhatsAppBackendError ? { httpStatus: error.status } : {}) });
        noticePollFailing = true;
        throw error;
      }
      if (noticePollFailing) log.info("whatsapp.notice_poll_recovered", {});
      noticePollFailing = false;
      if (notices.length > 0) log.info("whatsapp.notices_claimed", { notices: notices.length });
      for (const notice of notices) {
        if (closed) await unsent(notice);
        else await deliverNotice(notice).catch(() => {});
      }
    } finally {
      delivering = false;
    }
  }

  /** A notice poll under a new trace of its own, whoever woke it: the claim and its `whatsapp.notices_claimed` line share it with the app's. */
  function wakeNotices() {
    withoutLogContext(() => withLogContext({ traceId: newTraceId() }, () => void pollNotices().catch(() => {})));
  }

  /**
   * Retention for what the bot keeps of the conversation: the short history of a chat that has gone quiet for more than a day is of no
   * use to the model any more (it is dropped from the saved state), and the stored turns are deleted once they are past the same
   * retention as the owner's conversation log in the app. Nothing reads the stored turns back, so this is all the retention they have.
   * A chat's state is changed under its own lock, like every other change to it.
   */
  async function sweepHistory(now = Date.now()) {
    if (sweeping || closed) return;
    sweeping = true;
    try {
      for (const phone of await stateStore.phonesWithHistoryBefore(now - INPUT_TIMEOUT)) {
        await serial(phone, async () => {
          const state = await stateStore.read(phone);
          if (!state.history || now - state.history.updatedAt < INPUT_TIMEOUT) return;
          delete state.history;
          await stateStore.save(state);
        });
      }
      await stateStore.purgeTurns(now - turnRetentionMs);
    } finally {
      sweeping = false;
    }
  }

  function wakeSweep() {
    withoutLogContext(() => void sweepHistory().catch((error: unknown) => log.error("whatsapp.history_sweep_failed", errorFields(error))));
  }

  function resume() {
    if (closed) return;
    // The timers are made outside the caller's context too: a timer runs in the context it was created in, and the first resume() can
    // come from inside a message's turn (prepareRun).
    withoutLogContext(() => {
      pollTimer ??= setInterval(wake, pollIntervalMs);
      pollTimer.unref?.();
      noticeTimer ??= setInterval(wakeNotices, noticePollMs);
      noticeTimer.unref?.();
      sweepTimer ??= setInterval(wakeSweep, SWEEP_INTERVAL);
      sweepTimer.unref?.();
    });
    wake();
    wakeNotices();
    wakeSweep();
  }

  async function close() {
    closed = true;
    clearInterval(pollTimer);
    clearInterval(noticeTimer);
    clearInterval(sweepTimer);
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

  /** `kept` is what the short history keeps in place of the reply (a marker for a view of what the agent stored about the owner). */
  async function conversationalReply(state: ChatState, message: IncomingMessage, text: string, reaction: Reaction = "✅", kept?: string) {
    const replyText = limit(text, REPLY_LIMIT);
    await sendReply(message.target, replyText, "reply");
    await stateStore.save(state, remember(state, Date.now(), { role: "assistant", text: kept ?? replyText }));
    await finishReaction(message.target, reaction).catch(() => {});
  }

  /**
   * The owner forgot at `forgotAt` (the app says so with every decision for an owner who ever did): what this bot wrote at or before it
   * goes, from the chat's short history, from a pending request, and from the turns stored for it. The app's forget cannot reach this
   * process or its database. Done once per forget.
   */
  async function forgetBefore(state: ChatState, forgotAt: number) {
    if (forgotAt <= (state.forgotAppliedAt ?? 0)) return;
    if (state.history) {
      const turns = state.history.turns.filter((turn) => writtenAt(state, turn) > forgotAt);
      if (turns.length) state.history = { ...state.history, turns };
      else delete state.history;
    }
    // A request waiting for the owner's next answer is their words too; it lives 24 hours, so it began at its expiry minus that.
    if (state.pending && state.pending.expiresAt - INPUT_TIMEOUT <= forgotAt) delete state.pending;
    state.forgotAppliedAt = forgotAt;
    await stateStore.erase(state, forgotAt);
  }

  async function openSecurely(state: ChatState, message: IncomingMessage, url?: string) {
    noteTurn(message, "secure_redirect");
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
    const traceId = currentTraceId();
    state.active = {
      phase: "starting",
      target: message.target,
      requestId: runRequestId(message),
      receivedAt,
      skillId: skill.id,
      title: skill.title,
      ...(traceId === null ? {} : { traceId }),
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
        if (waiting.kind !== "approval") return conversationalReply(state, message, waitingText(run)!, "❓");
        if (!deliveredApproval(active, run, message, receivedAt)) {
          return conversationalReply(state, message, waitingText(run)!, "❓");
        }
        if (decision.action === "revise") {
          const revision = limit(decision.text ?? "", 2000);
          if (!revision || CREDENTIAL_ASSIGNMENT.test(revision)) return conversationalReply(state, message, waitingText(run)!, "❓");
          control = { action: "revise", checkpoint, text: revision };
        } else {
          control = { action: decision.action, checkpoint };
        }
      }
    }

    if (!(await backend.controlRun(state.phone, run.id, control))) {
      return conversationalReply(state, message, "The run moved on before I could apply that response.", "❓");
    }
    const confirmations = {
      approve: run.waiting?.kind === "approval" && run.waiting.draft ? "I’ll send the email." : "Approved. The run will continue.",
      decline: run.waiting?.kind === "approval" && run.waiting.draft ? "I won’t send this draft." : "Declined. I’ll send the result here.",
      revise: "I passed your changes to the agent for a new review.",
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
    // The app compares this with the owner's last forget, so a history written before it never reaches the model (see forgetBefore).
    const historySince = history.length ? Math.min(...history.map((turn) => writtenAt(state, turn))) : undefined;
    const approval = deliveredApproval(active, run, message, receivedAt);
    const context: ChatContext = {
      message: text,
      history: plainHistory(history),
      ...(historySince === undefined ? {} : { historySince }),
      pending: pending && { skillId: pending.skillId, request: pending.request, inputs: pending.inputs },
      run: active && {
        title: active.title,
        status: run?.status ?? (active.phase === "starting" ? "starting" : "running"),
        waiting: browserOnly ? { kind: "person", question: "The user needs to complete a step in the browser.", takeOver: true } : waiting,
        promptDelivered: Boolean(approval),
        approvalPrompt: approval?.approvalPrompt,
        dashboardUrl: run?.dashboardUrl,
        quotesPrompt: !!(active.phase === "running" && run?.checkpoint && active.prompt?.checkpoint === run.checkpoint && message.quotedId && message.quotedId === active.prompt.messageId),
      },
    };
    await stateStore.save(state, remember(state, receivedAt, { role: "user", text }));

    const decision = await backend.respond(state.phone, context);
    if (decision.forgotAt !== undefined) await forgetBefore(state, decision.forgotAt);
    noteTurn(message, decision.kind === "reply" ? (decision.clarification ? "clarification" : "reply") : decision.kind);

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
    return conversationalReply(state, message, decision.text || errorMessage, decision.clarification ? "❓" : "✅", decision.logAs);
  }

  async function handle(message: IncomingMessage) {
    if (closed || !VALID_PHONE.test(message.phone) || !message.target.id || !message.target.jid) return;
    const receivedAt = Date.now();
    const started = performance.now();
    const about = { phone: maskPhoneNumber(message.phone), messageId: message.target.id };
    log.info("whatsapp.message_received", { ...about, length: lengthBucket(message.text.length), quoted: message.quotedId !== undefined, mediaType: "text" });
    await serial(message.phone, async () => {
      if (closed) return;
      if (!(await backend.authorize(message.phone))) {
        log.info("whatsapp.message_ignored", { ...about, reason: "not_authorized" });
        return;
      }
      const state = await stateStore.read(message.phone);
      const id = message.target.id;
      if (state.seen.includes(id)) {
        log.info("whatsapp.message_ignored", { ...about, reason: "duplicate" });
        return;
      }
      state.seen = [...state.seen.slice(-(HISTORY_LIMIT - 1)), id];
      const key = targetKey(message.target);
      await stateStore.save(state);
      await messenger.markRead?.(message.target).catch(() => {});
      await react(message.target, "👀").catch(() => {});
      scheduleWorking(message.target, receivedAt);
      const text = limit(message.text, 4096);
      const turnDone = (fields: Record<string, string | number | boolean>) => {
        const outcome = turnOutcomes.get(id) ?? "reply";
        turnOutcomes.delete(id);
        log.info("whatsapp.turn", { ...about, outcome, ...fields, durationMs: Math.round(performance.now() - started) });
      };
      try {
        if (!text) {
          noteTurn(message, "empty");
          await conversationalReply(state, message, "Tell me what you’d like me to do.", "❓");
          return turnDone({});
        }
        await applyConversation(state, message, text, receivedAt);
        turnDone({});
      } catch (error) {
        turnOutcomes.set(id, "error");
        turnDone({ ...errorFields(error), ...(error instanceof WhatsAppBackendError ? { httpStatus: error.status } : {}) });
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

  return { handle, resume, close, sweep: sweepHistory, ready: () => stateStore.ready() };
}
