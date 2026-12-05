import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { findUserByPhone } from "../auth";
import { BrowserProfileError } from "../browser-profile";
import { isOwner } from "../ownership";
import { isPlatformConfigured } from "../platform/db";
import { dashboardUrl, emailSkillsForPhone, emailSkillStatus } from "../platform/whatsapp";
import { getProcedure, listProcedures } from "../procedures";
import { answer, approve, getRunView, reviseApproval, RunInputError, startRun, stopRun } from "../runs";
import { runWaitingCheckpoint } from "../run-state";
import { replaceFile } from "../skills";
import { RUNS_DIR } from "../store";
import type { ProcedureDetail, RunView } from "../types";
import type { WhatsAppBackend, WhatsAppIntent, WhatsAppRun, WhatsAppSkill } from "./contracts";
import { WhatsAppBackendError } from "./contracts";
import { respondToWhatsApp, selectOwnedSkill } from "./selection";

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
    const code = (error as { code?: unknown } | null)?.code;
    console.warn(`WhatsApp could not read the email skills: ${error instanceof Error ? error.name : "Error"}${typeof code === "string" ? ` ${code}` : ""}.`);
    return [];
  }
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

  async respond(phone, context) {
    const owner = await userId(phone);
    const [summaries, email] = await Promise.all([skills(owner), emailSkills(phone)]);
    const owned = (await Promise.all(summaries.filter(({ error }) => !error).map(({ id }) => ownSkill(owner, id)))).filter((detail) => detail !== undefined).map(skillView);
    return respondToWhatsApp(context, [...owned, ...email]);
  },

  async startRun(phone, skillId, fields, requestId, intent) {
    const owner = await userId(phone);
    const detail = await ownSkill(owner, skillId);
    if (!detail) {
      // Only the sender's own email skills are recognised, so another account's id is "not found" like any unknown id.
      if ((await emailSkills(phone)).some(({ id }) => id === skillId)) {
        throw new WhatsAppBackendError(400, "That is an email skill. It handles mail on its own, and I can only report its status. Open the Teach Agent dashboard to change it.");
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
};
