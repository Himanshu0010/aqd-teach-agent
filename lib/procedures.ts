// A taught procedure lives in runs/<id>/: task.json (the instructions) and instructions.md (the same, readable).
// Older sessions have procedure.json (a rigid step list); those are converted on read and flagged `legacy`.
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";
import { compileTask } from "./compile";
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
  await writeFile(path.join(dir, "task.json"), JSON.stringify(valid, null, 2));
  await writeFile(path.join(dir, "instructions.md"), toMarkdown(valid));
}

/** The old procedure.json shape (only what the conversion reads). */
type LegacyProcedure = {
  title: string;
  goal: string;
  start_url: string;
  inputs: TaughtTask["inputs"];
  steps: { instruction: string; requires_approval?: boolean; approval_reason?: string }[];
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
    instructions: p.steps.map((s, i) => `${i + 1}. ${s.instruction}`).join("\n"),
    approval_before: p.steps
      .filter((s) => s.requires_approval)
      .map((s) => (s.approval_reason ? `${s.instruction} (${s.approval_reason})` : s.instruction)),
    done_when: p.done_when ?? [],
    stop_and_ask_if: p.stop_and_ask_if ?? [],
    questions: p.questions ?? [],
  };
}

export async function getProcedure(id: string): Promise<ProcedureDetail | undefined> {
  if (!isSafeId(id)) return undefined;
  const dir = path.join(RUNS_DIR, id);
  let task: TaughtTask | undefined;
  let legacy = false;
  const saved = await readJson<unknown>(path.join(dir, "task.json"));
  if (saved !== undefined) {
    const parsed = v.safeParse(TaughtTask, saved);
    if (!parsed.success) return undefined;
    task = parsed.output;
  } else {
    const old = await readJson<LegacyProcedure>(path.join(dir, "procedure.json"));
    if (!old) return undefined;
    task = fromLegacy(old);
    legacy = true;
  }
  const session = await readJson<{ startedAt?: number }>(path.join(dir, "session.json"));
  const narration = await readFile(path.join(dir, "narration.txt"), "utf8").catch(() => "");
  const steps = await readJson<unknown[]>(path.join(dir, "steps.json"));
  return { id, task, narration, createdAt: session?.startedAt ?? 0, legacy, recordedSteps: Array.isArray(steps) ? steps.length : 0 };
}

export async function listProcedures(): Promise<ProcedureSummary[]> {
  const entries = await readdir(RUNS_DIR, { withFileTypes: true }).catch(() => []);
  const list: ProcedureSummary[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith("run-")) continue;
    const d = await getProcedure(e.name);
    if (d) list.push({ id: d.id, title: d.task.title, goal: d.task.goal, createdAt: d.createdAt, legacy: d.legacy });
  }
  return list.sort((a, b) => b.createdAt - a.createdAt);
}

/** Rebuild the instructions from the saved demo (steps.json, narration.txt, session.json). Overwrites task.json; procedure.json is left alone. */
export async function recompile(id: string): Promise<ProcedureDetail> {
  if (!isSafeId(id)) throw new Error("Bad procedure id");
  const dir = path.join(RUNS_DIR, id);
  const steps = await readJson<RecordedStep[]>(path.join(dir, "steps.json"));
  if (!steps) throw new Error("This session has no recorded steps (steps.json) to rebuild from.");
  const session = await readJson<{ startedAt?: number }>(path.join(dir, "session.json"));
  const narration = await readFile(path.join(dir, "narration.txt"), "utf8").catch(() => "");
  const task = await compileTask({ steps, startedAt: session?.startedAt ?? steps[0]?.ts ?? Date.now(), narration });
  await saveTask(id, task);
  const detail = await getProcedure(id);
  if (!detail) throw new Error("Saved the instructions but could not read them back.");
  return detail;
}
