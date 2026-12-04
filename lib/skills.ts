// Each teaching has a stable, spec-valid skill name independent of user-supplied text.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { defineSkill, type SkillDefinition } from "@flue/runtime";
import { parseSkillMarkdown } from "@flue/runtime/internal";
import * as v from "valibot";
import { isSafeId, RUNS_DIR } from "./store";
import { TaughtTask } from "./task-schema";

const DESCRIPTION = "Follow a person's saved browser procedure. Use when performing this specific taught task.";

export const MAX_SKILL_BYTES = 128 * 1024;
export type SkillDocument = { content: string; revision: string; customized: boolean };
export class SkillValidationError extends Error {}
export class SkillConflictError extends Error {}

export function taskSkillName(procedureId: string): string {
  if (!isSafeId(procedureId)) throw new Error("Bad procedure id");
  return `teaching-${createHash("sha256").update(procedureId).digest("hex").slice(0, 40)}`;
}

export function generatedSkill(procedureId: string, task: TaughtTask): string {
  const t = v.parse(TaughtTask, task);
  const list = (title: string, items: string[]) => items.length ? [`## ${title}`, ...items.map((item) => `- ${item}`), ""] : [];
  const instructions = [
    `# ${t.title}`, "", t.goal, "", `Start URL: ${t.start_url}`, "",
    "## Inputs", "", "Use the current run's inputs for {{name}} placeholders. Never invent a value; for secrets use browser_type's input field.",
    ...t.inputs.map((input) => `- {{${input.name}}} (${input.source}): ${input.description}`), "",
    "## Instructions", "", t.instructions.trim(), "",
    ...list("Ask for approval before", t.approval_before),
    ...list("Done when", t.done_when),
    ...list("Stop and ask the person if", t.stop_and_ask_if),
    ...list("Questions for the reviewer", t.questions),
  ].join("\n").trim();
  return `---\nname: ${taskSkillName(procedureId)}\ndescription: ${JSON.stringify(DESCRIPTION)}\n---\n\n${instructions}\n`;
}

export function parseTaskSkill(procedureId: string, content: string): SkillDefinition {
  try {
    const { body, allowedTools, ...metadata } = parseSkillMarkdown(content, {
      directoryName: taskSkillName(procedureId),
      path: "SKILL.md",
    });
    return defineSkill({ ...metadata, instructions: body, allowedTools: allowedTools?.join(" ") });
  } catch (error) {
    throw new SkillValidationError(error instanceof Error ? error.message.replace(/^\[flue\] /, "") : "The skill file is invalid.");
  }
}

export function skillFile(procedureId: string): string {
  return path.join(RUNS_DIR, procedureId, "skills", taskSkillName(procedureId), "SKILL.md");
}

export function skillDocument(content: string, generated: string): SkillDocument {
  return { content, revision: createHash("sha256").update(content).digest("hex"), customized: content !== generated };
}

export async function readSkillFile(procedureId: string): Promise<string | undefined> {
  try {
    return await readFile(skillFile(procedureId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeSkillFile(procedureId: string, content: string): Promise<void> {
  const file = skillFile(procedureId);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await replaceFile(file, content);
}

/** Keep readers on complete files even if a write is interrupted. */
export async function replaceFile(file: string, content: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Serialize skill edits and structured saves, including a local CLI in a separate process. */
export async function withSkillLock<T>(procedureId: string, operation: () => Promise<T>): Promise<T> {
  const lock = path.join(path.dirname(skillFile(procedureId)), ".write-lock");
  await mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new SkillConflictError("The skill is being updated. Try again shortly.");
    }
    throw error;
  }
  try {
    return await operation();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
