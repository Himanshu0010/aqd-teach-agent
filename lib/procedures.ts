// A taught procedure lives in runs/<id>/: task.json (the instructions) and instructions.md (the same, readable).
// Older sessions have procedure.json (a rigid step list); those are converted on read and flagged `legacy`.
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";
import { compileTask } from "./compile";
import { legacyStepText } from "./legacy";
import { log } from "./log";
import {
  generatedSkill,
  parseTaskSkill,
  readSkillFile,
  replaceFile,
  skillDocument,
  SkillConflictError,
  withSkillLock,
  writeSkillFile,
} from "./skills";
export { CompileInputError } from "./compile";
import { RUNS_DIR, isSafeId } from "./store";
import { TaughtTask } from "./task-schema";
import type { ProcedureDetail, ProcedureSummary, RecordedStep } from "./types";

const readJson = async <T>(file: string): Promise<T | undefined> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

const SOURCE_LABEL = { ask_person: "ask a person", secret: "secret", matter: "from the matter" } as const;

export function toMarkdown(t: TaughtTask): string {
  const list = (title: string, items: string[]) => (items.length ? ["", `## ${title}`, ...items.map((i) => `- ${i}`)] : []);
  return [
    `# ${t.title}`,
    "",
    t.goal,
    "",
    `Start: ${t.start_url}`,
    ...(t.inputs.length
      ? [
          "",
          "## Inputs",
          ...t.inputs.map((i) => `- **{{${i.name}}}** (${SOURCE_LABEL[i.source]}): ${i.description}${i.example ? ` e.g. "${i.example}"` : ""}`),
        ]
      : []),
    "",
    "## Instructions",
    "",
    t.instructions.trim(),
    ...list("Ask for approval before", t.approval_before),
    ...list("Done when", t.done_when),
    ...list("Stop and ask a person if", t.stop_and_ask_if),
    ...list("Questions for the reviewer", t.questions),
    "",
  ].join("\n");
}

export async function saveTask(id: string, task: TaughtTask): Promise<void> {
  if (!isSafeId(id)) throw new Error("Bad procedure id");
  const valid = v.parse(TaughtTask, task);
  const dir = path.join(RUNS_DIR, id);
  await withSkillLock(id, async () => {
    const existing = await readSkillFile(id);
    const previous = existing === undefined ? undefined : await getProcedure(id);
    const isGenerated = previous && existing === generatedSkill(id, previous.task);
    await replaceFile(path.join(dir, "instructions.md"), toMarkdown(valid));
    if (existing === undefined || isGenerated) await writeSkillFile(id, generatedSkill(id, valid));
    try {
      await replaceFile(path.join(dir, "task.json"), JSON.stringify(valid, null, 2));
    } catch (error) {
      // Restore the existing generated file if committing its structured task failed.
      if (isGenerated && existing !== undefined) await writeSkillFile(id, existing);
      throw error;
    }
  });
}

/** The old procedure.json shape (only what the conversion reads). */
type LegacyProcedure = {
  title: string;
  goal: string;
  start_url: string;
  inputs: TaughtTask["inputs"];
  steps: { instruction: string; value?: string; requires_approval?: boolean; approval_reason?: string }[];
  done_when: string[];
  stop_and_ask_if: string[];
  questions: string[];
};

function fromLegacy(p: LegacyProcedure): TaughtTask {
  return {
    title: p.title,
    goal: p.goal,
    start_url: p.start_url,
    inputs: p.inputs ?? [],
    instructions: p.steps.map((s, i) => `${i + 1}. ${legacyStepText(s)}`).join("\n"),
    approval_before: p.steps
      .filter((s) => s.requires_approval)
      .map((s) => (s.approval_reason ? `${s.instruction} (${s.approval_reason})` : s.instruction)),
    done_when: p.done_when ?? [],
    stop_and_ask_if: p.stop_and_ask_if ?? [],
    questions: p.questions ?? [],
  };
}

/** What is on disk for one session: a readable procedure, or the reason it cannot be read. undefined when there is nothing there. */
export type Inspected = { detail: ProcedureDetail; error?: undefined } | { detail?: undefined; error: string; createdAt: number; canRebuild: boolean };

export async function inspectProcedure(id: string): Promise<Inspected | undefined> {
  if (!isSafeId(id)) return undefined;
  const dir = path.join(RUNS_DIR, id);
  const session = await readJson<{ startedAt?: number }>(path.join(dir, "session.json"));
  let task: TaughtTask | undefined;
  let legacy = false;
  let problem: string | undefined;
  // What the log line says about the problem: a code and the schema paths, never the messages (they quote the taught values).
  let problemFields: { reason: string; issuePaths?: string[] } | undefined;
  const raw = await readFile(path.join(dir, "task.json"), "utf8").catch(() => undefined);
  let saved: unknown;
  if (raw !== undefined) {
    try {
      saved = JSON.parse(raw);
    } catch {
      problem = "task.json is not valid JSON";
      problemFields = { reason: "invalid_json" };
    }
  }
  if (saved !== undefined) {
    const parsed = v.safeParse(TaughtTask, saved);
    if (parsed.success) task = parsed.output;
    else {
      problem = `task.json is not valid (${parsed.issues.slice(0, 3).map((i) => `${v.getDotPath(i) ?? "root"}: ${i.message}`).join("; ")})`;
      problemFields = { reason: "invalid_task", issuePaths: parsed.issues.slice(0, 3).map((i) => (v.getDotPath(i) ?? "root").split(".").map((part) => (/^[A-Za-z0-9_-]{1,40}$/.test(part) ? part : "*")).join(".")) };
    }
  }
  if (!task) {
    // No task.json, or an unreadable one: the old procedure.json is the fallback.
    const old = await readJson<LegacyProcedure>(path.join(dir, "procedure.json"));
    if (old && Array.isArray(old.steps)) {
      task = fromLegacy(old);
      legacy = true;
      if (problemFields) log.warn("procedure.unreadable", { procedureId: id, ...problemFields, fallback: "legacy" });
    }
  }
  const steps = await readJson<RecordedStep[]>(path.join(dir, "steps.json"));
  if (!task) {
    if (!problem && !Array.isArray(steps)) return undefined;
    const canRebuild = Array.isArray(steps) && steps.some((step) => step?.kind && step.kind !== "navigate");
    if (problemFields) log.warn("procedure.unreadable", { procedureId: id, ...problemFields, fallback: null });
    const error = problem ?? (canRebuild
      ? "The recording was saved. Build its Flue skill to run it."
      : "No browser actions were recorded. Start a new teaching and demonstrate the task in the live browser.");
    return { error, createdAt: session?.startedAt ?? 0, canRebuild };
  }
  const narration = await readFile(path.join(dir, "narration.txt"), "utf8").catch(() => "");
  return { detail: { id, task, narration, createdAt: session?.startedAt ?? 0, legacy, recordedSteps: Array.isArray(steps) ? steps.length : 0 } };
}

export async function getProcedure(id: string): Promise<ProcedureDetail | undefined> {
  return (await inspectProcedure(id))?.detail;
}

async function withSavedProcedure<T>(id: string, operation: (detail: ProcedureDetail) => Promise<T>): Promise<T> {
  const exists = isSafeId(id) && await stat(path.join(RUNS_DIR, id)).then((info) => info.isDirectory(), () => false);
  if (!exists) throw new ProcedureNotFoundError("Teaching not found.");
  return withSkillLock(id, async () => {
    const found = await inspectProcedure(id);
    if (!found) throw new ProcedureNotFoundError("Teaching not found.");
    if (!found.detail) throw new ProcedureConflictError(found.error);
    return operation(found.detail);
  });
}

/** Legacy teachings get a skill file when it is first opened or run. */
async function loadSkill(id: string, task: TaughtTask) {
  const generated = generatedSkill(id, task);
  const content = await readSkillFile(id);
  if (content === undefined) await writeSkillFile(id, generated);
  return skillDocument(content ?? generated, generated);
}

export async function getProcedureSkill(id: string) {
  return withSavedProcedure(id, ({ task }) => loadSkill(id, task));
}

export async function saveProcedureSkill(id: string, content: string, revision: string) {
  return withSavedProcedure(id, async ({ task }) => {
    const current = await loadSkill(id, task);
    if (current.revision !== revision) {
      throw new SkillConflictError("The skill changed since you opened it. Reload the latest version before saving.");
    }
    parseTaskSkill(id, content);
    if (content !== current.content) await writeSkillFile(id, content);
    return skillDocument(content, generatedSkill(id, task));
  });
}

/** Read a consistent task and skill snapshot before opening the browser. */
export async function loadProcedureRun(id: string) {
  return withSavedProcedure(id, async (detail) => {
    const { content } = await loadSkill(id, detail.task);
    return { task: detail.task, skill: parseTaskSkill(id, content) };
  });
}

export async function listProcedures(canRead?: (id: string) => Promise<boolean> | boolean): Promise<ProcedureSummary[]> {
  const entries = await readdir(RUNS_DIR, { withFileTypes: true }).catch(() => []);
  const list: ProcedureSummary[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith("run-")) continue;
    if (canRead && !(await canRead(e.name))) continue;
    const r = await inspectProcedure(e.name);
    if (!r) continue;
    if (r.detail) list.push({ id: r.detail.id, title: r.detail.task.title, goal: r.detail.task.goal, createdAt: r.detail.createdAt, legacy: r.detail.legacy });
    else list.push({ id: e.name, title: "Saved recording", goal: "", createdAt: r.createdAt, legacy: false, error: r.error });
  }
  return list.sort((a, b) => b.createdAt - a.createdAt);
}

/** The caller asked about a session that is not there. Routes answer 404. */
export class ProcedureNotFoundError extends Error {}
/** The session exists but cannot be rebuilt (no recording). Routes answer 409. */
export class ProcedureConflictError extends Error {}

/** Rebuild the instructions from the saved demo (steps.json, narration.txt, session.json). Overwrites task.json; procedure.json is left alone. */
export async function recompile(id: string): Promise<ProcedureDetail> {
  if (!isSafeId(id)) throw new Error("Bad procedure id");
  const dir = path.join(RUNS_DIR, id);
  const exists = await stat(dir).then((s) => s.isDirectory(), () => false);
  if (!exists) throw new ProcedureNotFoundError("No such session.");
  const steps = await readJson<RecordedStep[]>(path.join(dir, "steps.json"));
  if (!Array.isArray(steps)) throw new ProcedureConflictError("This session has no recorded steps (steps.json) to rebuild from.");
  const session = await readJson<{ startedAt?: number; startUrl?: string }>(path.join(dir, "session.json"));
  const narration = await readFile(path.join(dir, "narration.txt"), "utf8").catch(() => "");
  const task = await compileTask({ steps, startedAt: session?.startedAt ?? steps[0]?.ts ?? Date.now(), startUrl: session?.startUrl, narration });
  await saveTask(id, task);
  const detail = await getProcedure(id);
  if (!detail) throw new Error("Saved the instructions but could not read them back.");
  return detail;
}
