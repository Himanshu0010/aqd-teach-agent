import { readdir, stat } from "node:fs/promises";
import { isOwner } from "./ownership";
import { getRunView, runDir } from "./runs";
import { isSafeId, RUNS_DIR, store } from "./store";
import { FINISHED, type RunView } from "./types";

export type WhatsAppRunSummary = Pick<RunView, "id" | "procedureId" | "status" | "startedAt" | "endedAt">;

const RECENT_LIMIT = 6;
const RECENT_WINDOW = 14 * 24 * 60 * 60_000;

function summarize({ id, procedureId, status, startedAt, endedAt }: RunView): WhatsAppRunSummary {
  return { id, procedureId, status, startedAt, endedAt };
}

export async function listWhatsAppRuns(userId: string): Promise<WhatsAppRunSummary[]> {
  const cutoff = Date.now() - RECENT_WINDOW;
  const live = [...store.runs.values()];
  const own = live.filter((run) => run.source === "whatsapp" && run.ownerId === userId);
  const active = own.filter((run) => !FINISHED.includes(run.status));
  const recent: WhatsAppRunSummary[] = own
    .filter((run) => FINISHED.includes(run.status) && (run.endedAt ?? run.startedAt) >= cutoff)
    .map(summarize);
  const liveIds = new Set(live.map(({ id }) => id));
  const entries = await readdir(RUNS_DIR, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = await Promise.all(entries.flatMap((entry) => {
    const id = entry.name.slice(4);
    if (!entry.isDirectory() || !entry.name.startsWith("run-") || !isSafeId(id) || liveIds.has(id)) return [];
    return stat(runDir(id)).then((directory) => ({ id, mtime: directory.mtimeMs }), () => undefined);
  }));
  const candidates = files
    .filter((file) => file !== undefined)
    .filter((file) => file.mtime >= cutoff)
    .sort((a, b) => b.mtime - a.mtime);
  let loaded = 0;
  for (const { id } of candidates) {
    if (!(await isOwner("run", id, userId))) continue;
    const run = await getRunView(id);
    if (run?.source !== "whatsapp" || !FINISHED.includes(run.status) || (run.endedAt ?? run.startedAt) < cutoff) continue;
    recent.push(summarize(run));
    if (++loaded >= RECENT_LIMIT) break;
  }

  return [
    ...active.sort((a, b) => b.startedAt - a.startedAt).map(summarize),
    ...recent.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt)).slice(0, RECENT_LIMIT),
  ];
}
