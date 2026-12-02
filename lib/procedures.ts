// Procedures are saved next to the teaching session that produced them: runs/<id>/procedure.json.
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { toMarkdown } from "./compile";
import { RUNS_DIR, isSafeId } from "./store";
import type { Procedure } from "./procedure-schema";
import type { ProcedureDetail, ProcedureSummary } from "./types";

const readJson = async <T>(file: string): Promise<T | undefined> =>
  JSON.parse(await readFile(file, "utf8").catch(() => "null")) ?? undefined;

export async function saveProcedure(id: string, procedure: Procedure) {
  const dir = path.join(RUNS_DIR, id);
  await writeFile(path.join(dir, "procedure.json"), JSON.stringify(procedure, null, 2));
  await writeFile(path.join(dir, "procedure.md"), toMarkdown(procedure));
}

export async function getProcedure(id: string): Promise<ProcedureDetail | undefined> {
  if (!isSafeId(id)) return undefined;
  const dir = path.join(RUNS_DIR, id);
  const procedure = await readJson<Procedure>(path.join(dir, "procedure.json"));
  if (!procedure) return undefined;
  const session = await readJson<{ startedAt: number }>(path.join(dir, "session.json"));
  const narration = await readFile(path.join(dir, "narration.txt"), "utf8").catch(() => "");
  return { id, procedure, markdown: toMarkdown(procedure), narration, createdAt: session?.startedAt ?? 0 };
}

export async function listProcedures(): Promise<ProcedureSummary[]> {
  const entries = await readdir(RUNS_DIR, { withFileTypes: true }).catch(() => []);
  const list: ProcedureSummary[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith("run-")) continue;
    const d = await getProcedure(e.name);
    if (d) list.push({ id: d.id, title: d.procedure.title, goal: d.procedure.goal, steps: d.procedure.steps.length, createdAt: d.createdAt });
  }
  return list.sort((a, b) => b.createdAt - a.createdAt);
}
