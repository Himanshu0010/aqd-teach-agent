// The app's side of the WhatsApp bot (the loopback RPC in app/api/internal/whatsapp/route.ts): every call runs under the trace of the
// message the bot is handling. Logs `whatsapp.responded` once per message (whether a command or the model answered, what the decision
// was, how long it took), `owner.command` (the command's name and outcome), and the failures of the additions to a reply (by class and
// code). Never the message, the reply or what the agent knows about the owner.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { findUserByPhone, listWhatsAppPhones } from "../auth";
import { errorFields, log } from "../log";
import { BrowserProfileError } from "../browser-profile";
import { isOwner } from "../ownership";
import type { PersonalAgent } from "../platform/agents";
import { memoryReviewEnabled } from "../platform/config";
import { getPlatformPool, isPlatformConfigured, type Queryable } from "../platform/db";
import { findOwnerCommand, loggedReply } from "../platform/owner/commands";
import { ownerContext, renderOwnerContext } from "../platform/owner/context";
// Registers MEMORY, FORGET <n> and FORGET ALL in the command registry (long-term memory, docs/platform/PERSONAL_LAYER.md).
import "../platform/owner/memory-commands";
import { ackWhatsAppNotice, claimWhatsAppNotices, type ServedPhones } from "../platform/owner/notices";
import { ownerZone } from "../platform/owner/profile";
import { createOwnerReminder, ReminderError, reminderReply, undeliverableNote } from "../platform/owner/reminders";
import { formatLocal } from "../platform/owner/time";
import { failureFields, recordOwnerTurnSafely, setTurnReply, type OwnerTurn } from "../platform/owner/turns";
import { dashboardUrl, emailSkillsForPhone, emailSkillStatus, personalAgentForPhone } from "../platform/whatsapp";
import { getProcedure, listProcedures } from "../procedures";
import { answer, approve, getRunView, reviseApproval, RunInputError, startRun, stopRun } from "../runs";
import { runWaitingCheckpoint } from "../run-state";
import { replaceFile } from "../skills";
import { RUNS_DIR } from "../store";
import type { ProcedureDetail, RunView } from "../types";
import type { ChatContext, ChatDecision, WhatsAppBackend, WhatsAppIntent, WhatsAppRun, WhatsAppSkill } from "./contracts";
import { WhatsAppBackendError } from "./contracts";
import { respondToWhatsApp, selectOwnedSkill, type RemindDecision } from "./selection";

async function userId(phone: string): Promise<string> {
  const user = await findUserByPhone(phone);
  if (!user) throw new WhatsAppBackendError(403, "This number does not have access to Teach Agent.");
  return user.id;
}

function skillView({ id, task }: ProcedureDetail): WhatsAppSkill {
  return { id, title: task.title, goal: task.goal, inputs: task.inputs.map(({ name, description, source }) => ({ name, description, source })), dashboardUrl: dashboardUrl(id) };
}

/**
 * The sender's own email skills as status-only catalog entries (no inputs, never started from here). Empty when the
 * platform is not configured, which leaves every browser flow exactly as it was. The catalog is an addition to the
 * browser skills, so a platform that cannot be read (not migrated, database down) is logged and the entries left out
 * rather than failing the whole turn.
 */
async function emailSkills(phone: string): Promise<WhatsAppSkill[]> {
  if (!isPlatformConfigured()) return [];
  try {
    return (await emailSkillsForPhone(phone)).map((skill) => ({
      id: skill.id, title: skill.title, goal: skill.goal, inputs: [], dashboardUrl: skill.dashboardUrl,
      kind: "email" as const, status: emailSkillStatus(skill),
    }));
  } catch (error) {
    // The class and database code only: a database message can quote what was being read.
    log.warn("whatsapp.email_skills_unavailable", errorFields(error));
    return [];
  }
}

/** The sender's personal agent and the database it lives in: the owner's side of the conversation. */
type OwnerSide = { db: Queryable; agent: PersonalAgent };

/**
 * The sender's personal agent, or null when there is none to talk about: the platform is not configured (the browser flow then
 * runs exactly as before), or it cannot be read. What the agent knows about the owner, the commands and the conversation log
 * are additions to a reply, so a platform that fails is logged by class and code and left out rather than failing the turn.
 */
async function ownerSide(phone: string): Promise<OwnerSide | null> {
  if (!isPlatformConfigured()) return null;
  try {
    const agent = await personalAgentForPhone(phone);
    return agent ? { db: getPlatformPool(), agent } : null;
  } catch (error) {
    log.warn("whatsapp.owner_unavailable", { part: "agent", ...failureFields(error) });
    return null;
  }
}

const COMMAND_FAILED = "I couldn't do that just now. Try again in a moment.";

/**
 * A message that is exactly a registered owner command (HELP, PROFILE, ...) is answered here, by code, before any model is
 * asked: the reply is the command's own text, so it is the same every time and works while the model is down. The message is kept in
 * the owner's conversation log as a `command` turn (nothing for the memory review or the summary to read), with a short marker in place
 * of the reply when the reply is a view of what the agent stored about them (`logAs`): a copy of it in the log would outlive the entry
 * the owner forgets with FORGET <n>.
 */
async function answerCommand(side: OwnerSide, phone: string, message: string): Promise<ChatDecision | undefined> {
  const command = findOwnerCommand(message);
  if (!command) return undefined;
  let text: string;
  let logged: string;
  try {
    text = await command.run({ db: side.db, agent: side.agent, phone, text: message.trim(), now: new Date() });
    logged = loggedReply(command, { text: message.trim(), reply: text });
    log.info("owner.command", { command: command.name, outcome: "ok" });
  } catch (error) {
    log.warn("owner.command", { command: command.name, outcome: "failed", ...failureFields(error) });
    text = logged = COMMAND_FAILED;
  }
  await recordOwnerTurnSafely(side.db, { agentId: side.agent.id, channel: "whatsapp", kind: "command", ownerText: message, replyText: logged }, { review: false });
  // The bot keeps the same marker in its own short history, for the same reason the log does.
  return { kind: "reply", text, ...(logged === text ? {} : { logAs: logged }) };
}

/**
 * When the owner last forgot, in epoch milliseconds: null when never, undefined when it cannot be read. The bot's short history of the
 * chat and the turns it stored live in another process and database, which a forget here cannot reach, so every decision tells the bot
 * when the owner forgot and it erases what it wrote up to then.
 */
async function lastForget(side: OwnerSide): Promise<number | null | undefined> {
  try {
    const { rows } = await side.db.query<{ forgot_at: Date | null }>("select forgot_at from personal_agents where id = $1", [side.agent.id]);
    return rows[0]?.forgot_at?.getTime() ?? null;
  } catch (error) {
    log.warn("whatsapp.owner_unavailable", { part: "forgot_at", ...failureFields(error) });
    return undefined;
  }
}

/** The bot's history as the model may see it: nothing of it once the owner forgot after its oldest turn, or when that cannot be told. */
function historyAfterForget(context: ChatContext, forgotAt: number | null | undefined): ChatContext["history"] {
  if (context.history.length === 0 || forgotAt === null) return context.history;
  // An unreadable forget leaves no way to know what the owner has forgotten, and a bot that did not say when its history began is as unknown.
  if (forgotAt === undefined || context.historySince === undefined || forgotAt >= context.historySince) return [];
  return context.history;
}

/** What the agent knows about the owner, as the block the chat model reads; undefined when there is nothing or it cannot be read. */
async function ownerBlock(side: OwnerSide): Promise<string | undefined> {
  try {
    const text = renderOwnerContext(await ownerContext(side.db, side.agent.id, { purpose: "whatsapp" }), "whatsapp");
    return text === "" ? undefined : text;
  } catch (error) {
    log.warn("whatsapp.owner_unavailable", { part: "context", ...failureFields(error) });
    return undefined;
  }
}

/**
 * Whether the memory review reads this message after the turn: it was kept as the owner's turn (`recordOwnerTurnSafely` queues the review
 * of a `message` turn) and the review is on. The chat model is told, so that it neither promises nor denies that what was said is remembered.
 */
function reviewedAfterTurn(turn: OwnerTurn | null): boolean {
  if (turn === null) return false;
  try {
    return memoryReviewEnabled();
  } catch {
    return false;
  }
}

/** The owner's own clock now ("Tue 10 Nov 2026, 14:05 (Asia/Dubai)"), for the model to turn "tomorrow at nine" into a reminder time; undefined when it cannot be read. */
async function ownerClock(side: OwnerSide): Promise<string | undefined> {
  try {
    return formatLocal(new Date(), await ownerZone(side.db, side.agent.id));
  } catch (error) {
    log.warn("whatsapp.owner_unavailable", { part: "zone", ...failureFields(error) });
    return undefined;
  }
}

/**
 * Turns the model's `remind` decision into the owner's reminder and the reply they read. The model only proposed the words and the time;
 * code reads the time in the owner's zone and keeps or refuses it (a time that is past, too soon, or beyond 90 days gets a reply that says so).
 * It never fails the turn: whatever cannot be done is a plain reply.
 */
async function setReminder(side: OwnerSide | null, turn: OwnerTurn | null, decision: RemindDecision, ask: { phone: string; startedAt: Date; message: string }): Promise<ChatDecision> {
  if (!side) return { kind: "reply", text: "I can't set reminders right now." };
  try {
    // `startedAt` and the owner's phone let the reminder be refused when the owner forgot while the model was answering, and when its note
    // holds an address, link or number that the owner's message did not (the note is the model's wording of what they said).
    const result = await createOwnerReminder(side.db, {
      agentId: side.agent.id,
      at: decision.at,
      note: decision.note,
      repeat: decision.repeat ?? null,
      sourceTurnId: turn?.id ?? null,
      phone: ask.phone,
      startedAt: ask.startedAt,
      // The message in hand, so that the own-words check runs against it even when the turn for it could not be recorded.
      message: ask.message,
    });
    const channelNote = await undeliverableNote(side.db, side.agent.id);
    return { kind: "reply", text: reminderReply(result, channelNote === undefined ? {} : { channelNote }) };
  } catch (error) {
    if (error instanceof ReminderError) return { kind: "reply", text: error.message };
    log.warn("whatsapp.reminder_failed", failureFields(error));
    return { kind: "reply", text: "I couldn't set that reminder just now. Try again in a moment." };
  }
}

/** The phones this bot serves, each with the owner of the account it belongs to: who a notice may be delivered to. */
async function servedPhones(): Promise<ServedPhones> {
  const served = new Map<string, string>();
  for (const phone of await listWhatsAppPhones()) {
    const user = await findUserByPhone(phone);
    if (user) served.set(user.phone, user.id);
  }
  return served;
}

const CONTROL_REPLY = { approve: "Approved.", decline: "Declined.", revise: "Sent your changes.", answer: "Passed on your answer.", stop: "Asked the run to stop." } as const;

/** What the agent said, as the log keeps it: a reply is its text, a start or a control decision gets a short rendered line. */
function renderedReply(decision: ChatDecision, skills: readonly WhatsAppSkill[]): string {
  if (decision.kind === "reply") return decision.text;
  if (decision.kind === "start") return `Starting ${skills.find((skill) => skill.id === decision.skillId)?.title ?? "the skill"}.`;
  return CONTROL_REPLY[decision.action];
}

function runView(run: RunView): WhatsAppRun {
  const wait = run.waiting;
  return {
    id: run.id, skillId: run.procedureId, status: run.status, waiting: wait,
    checkpoint: runWaitingCheckpoint(run),
    summary: run.summary,
    error: run.error ? "The skill encountered a browser or model error. Open the dashboard for details." : undefined,
    dashboardUrl: dashboardUrl(run.procedureId, run.id),
  };
}

const ownSkill = async (owner: string, id: string) => await isOwner("teaching", id, owner) ? getProcedure(id) : undefined;
const ownRun = async (owner: string, id: string) => await isOwner("run", id, owner) ? getRunView(id) : undefined;
const skills = (owner: string) => listProcedures((id) => isOwner("teaching", id, owner));
const dispatchDirectory = path.join(RUNS_DIR, ".whatsapp", "dispatches");
const startInFlight = new Map<string, Promise<WhatsAppRun>>();

async function startForMessage(owner: string, skillId: string, inputs: Record<string, string>, requestId: string, whatsappIntent: WhatsAppIntent) {
  const key = createHash("sha256").update(owner).update("\0").update(requestId).digest("hex");
  const pending = startInFlight.get(key);
  if (pending) return pending;

  const start = (async () => {
    await mkdir(dispatchDirectory, { recursive: true, mode: 0o700 });
    const file = path.join(dispatchDirectory, key);
    try {
      await writeFile(file, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const runId = await readFile(file, "utf8");
      const run = runId && await ownRun(owner, runId);
      if (run) return runView(run);
      throw new WhatsAppBackendError(409, "I couldn't confirm the earlier start. Check the dashboard before starting the skill again.");
    }

    try {
      const run = await startRun({ procedureId: skillId, ownerId: owner, inputs, whatsappIntent });
      await replaceFile(file, run.id);
      return runView(run);
    } catch (error) {
      if (error instanceof RunInputError) throw new WhatsAppBackendError(400, error.message);
      if (error instanceof BrowserProfileError && error.code === "busy") {
        throw new WhatsAppBackendError(409, "Your Steel browser is already in use. Finish your current teaching or run and try again.");
      }
      throw new WhatsAppBackendError(503, "I couldn't start the browser run. Check the dashboard before trying again.");
    }
  })().finally(() => startInFlight.delete(key));
  startInFlight.set(key, start);
  return start;
}

/**
 * The bot's notice claim failed (the platform database is down, most often). `repeated` when the claim before it failed too: the bot
 * polls every 30 s through an outage, and only the change is news, so the route logs a repeat at debug (lib/http-log.ts `recurring`).
 */
export class NoticeClaimFailedError extends Error {
  override name = "NoticeClaimFailedError";
  constructor(readonly repeated: boolean, options: { cause: unknown }) {
    super("The notices could not be claimed.", options);
  }
}

/** Whether the last notice claim failed. Its failures are logged when this changes (`whatsapp.notice_claim_failed`, `..._recovered`). */
let noticeClaimFailing = false;

export const whatsappServer: WhatsAppBackend = {
  authorize: async (phone) => !!(await findUserByPhone(phone)),

  async listSkills(phone) {
    const owner = await userId(phone);
    const [browser, email] = await Promise.all([skills(owner), emailSkills(phone)]);
    return [
      ...browser.filter(({ error }) => !error).map(({ id, title, goal }) => ({ id, title, goal })),
      ...email.map(({ id, title, goal, kind, status }) => ({ id, title, goal, kind, status })),
    ];
  },

  async getSkill(phone, id) {
    const detail = await ownSkill(await userId(phone), id);
    if (detail) return skillView(detail);
    return (await emailSkills(phone)).find((skill) => skill.id === id);
  },

  async selectSkill(phone, message, skillId) {
    const owner = await userId(phone);
    const ids = skillId ? [skillId] : (await skills(owner)).filter(({ error }) => !error).map(({ id }) => id);
    const owned = (await Promise.all(ids.map((id) => ownSkill(owner, id)))).filter((detail) => detail !== undefined).map(skillView);
    // A locked skill that is one of the owner's browser skills needs no email catalog.
    const email = skillId && owned.length ? [] : (await emailSkills(phone)).filter(({ id }) => !skillId || id === skillId);
    return selectOwnedSkill(message, [...owned, ...email], skillId);
  },

  async respond(phone, context: ChatContext) {
    // When this message arrived: a forget after it refuses a reminder the model proposes from it (see createOwnerReminder).
    const startedAt = new Date();
    const owner = await userId(phone);
    // The catalog is read alongside the owner's agent, so a slow platform costs one wait and not two. A command never needs it.
    const catalogReads = Promise.all([skills(owner), emailSkills(phone)]);
    void catalogReads.catch(() => undefined);
    const side = await ownerSide(phone);
    // A registered command (HELP, PROFILE, ...) is answered by code, before any model call.
    const answered = side ? await answerCommand(side, phone, context.message) : undefined;
    // Read after a command: FORGET ALL moves it, and the bot is told in this very reply.
    const forgotAt = side ? await lastForget(side) : null;
    const told = (decision: ChatDecision): ChatDecision => (typeof forgotAt === "number" ? { ...decision, forgotAt } : decision);
    const responded = (answeredBy: "command" | "model", decision: ChatDecision, extra: Record<string, string | boolean | null> = {}) =>
      log.info("whatsapp.responded", {
        ...(side ? { agentId: side.agent.id } : {}),
        answeredBy,
        decision: decision.kind,
        ...(decision.kind === "reply" && decision.clarification ? { clarification: true } : {}),
        ...extra,
        durationMs: Date.now() - startedAt.getTime(),
      });
    if (answered) {
      responded("command", answered);
      return told(answered);
    }
    // The owner's words go in their conversation log before the model is asked, and the reply is added once it is known.
    const [[summaries, email], turn, known, localTime] = await Promise.all([
      catalogReads,
      side ? recordOwnerTurnSafely(side.db, { agentId: side.agent.id, channel: "whatsapp", kind: "message", ownerText: context.message }) : null,
      side ? ownerBlock(side) : undefined,
      side ? ownerClock(side) : undefined,
    ]);
    const owned = (await Promise.all(summaries.filter(({ error }) => !error).map(({ id }) => ownSkill(owner, id)))).filter((detail) => detail !== undefined).map(skillView);
    const catalog = [...owned, ...email];
    // `owner`, `localTime` and `memoryReview` are filled here and only here: whatever the caller sent under those names is not what the agent knows about this person.
    // `historySince` is for this check alone, and is not part of what the model reads.
    const { owner: _sent, localTime: _clock, memoryReview: _review, historySince: _since, ...asked } = context;
    const proposed = await respondToWhatsApp({
      ...asked,
      history: historyAfterForget(context, forgotAt),
      ...(known === undefined ? {} : { owner: known }),
      ...(localTime === undefined ? {} : { localTime }),
      ...(reviewedAfterTurn(turn) ? { memoryReview: true } : {}),
    }, catalog);
    // A reminder the model proposed is made (or refused) here, and the bot only ever sees the reply.
    const decision = proposed.kind === "remind" ? await setReminder(side, turn, proposed, { phone, startedAt, message: context.message }) : proposed;
    if (side && turn) await setTurnReply(side.db, side.agent.id, turn.id, renderedReply(decision, catalog));
    responded("model", decision, { remind: proposed.kind === "remind", turnId: turn?.id ?? null, ownerContext: known !== undefined });
    return told(decision);
  },

  async startRun(phone, skillId, fields, requestId, intent) {
    const owner = await userId(phone);
    const detail = await ownSkill(owner, skillId);
    if (!detail) {
      // Only the sender's own email skills are recognised, so another account's id is "not found" like any unknown id.
      if ((await emailSkills(phone)).some(({ id }) => id === skillId)) {
        throw new WhatsAppBackendError(400, "That is an email skill. It is started and paused in the Teach Agent dashboard, never over WhatsApp, and I can only report its status here.");
      }
      throw new WhatsAppBackendError(404, "I could not find that skill in your account.");
    }
    if (detail.task.inputs.some(({ source }) => source === "secret")) {
      throw new WhatsAppBackendError(400, "This skill needs a secret input. Open Teach Agent to run it securely.");
    }
    const inputs = Object.fromEntries(detail.task.inputs
      .filter(({ name }) => Object.hasOwn(fields, name))
      .map(({ name }) => [name, fields[name]]));
    return startForMessage(owner, skillId, inputs, requestId, intent ?? { request: detail.task.goal || detail.task.title });
  },

  async getRun(phone, runId) {
    const run = await ownRun(await userId(phone), runId);
    return run && runView(run);
  },

  async controlRun(phone, runId, control) {
    const run = await ownRun(await userId(phone), runId);
    if (!run) return false;
    if (control.action === "stop") return !!(await stopRun(runId));
    const current = runView(run);
    if (!current.checkpoint || control.checkpoint !== current.checkpoint) return false;
    if (control.action === "answer") {
      if (run.waiting?.kind !== "person" || run.waiting.takeOver) return false;
      return answer(runId, control.text, control.checkpoint);
    }
    if (control.action === "revise") return reviseApproval(runId, control.text, control.checkpoint);
    return approve(runId, control.action === "approve", control.checkpoint);
  },

  async claimNotices(limit) {
    if (!isPlatformConfigured()) return [];
    let claimed: Awaited<ReturnType<typeof claimWhatsAppNotices>>;
    try {
      claimed = await claimWhatsAppNotices(getPlatformPool(), { limit, served: await servedPhones() });
    } catch (error) {
      const repeated = noticeClaimFailing;
      noticeClaimFailing = true;
      if (!repeated) log.warn("whatsapp.notice_claim_failed", failureFields(error));
      throw new NoticeClaimFailedError(repeated, { cause: error });
    }
    if (noticeClaimFailing) log.info("whatsapp.notice_claim_recovered", {});
    noticeClaimFailing = false;
    return claimed;
  },

  async ackNotice(id, result) {
    if (!isPlatformConfigured()) return false;
    try {
      return await ackWhatsAppNotice(getPlatformPool(), id, result, { served: await servedPhones() });
    } catch (error) {
      log.warn("whatsapp.notice_ack_failed", { noticeId: id, ...failureFields(error) });
      throw error;
    }
  },
};
