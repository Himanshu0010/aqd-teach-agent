// Where things live: open sessions in memory (kept across dev hot reloads), files under runs/.
import path from "node:path";
import type { Run } from "./runs";
import type { TeachingBrowser, TeachingHandle } from "./teach";

export const RUNS_DIR = process.env.AQD_RUNS_DIR
  ? path.resolve(/* turbopackIgnore: true */ process.env.AQD_RUNS_DIR)
  : path.join(process.cwd(), "runs");

/** Ids are Steel session ids (uuid-like); refuse anything that could escape RUNS_DIR. */
export const isSafeId = (id: string) => /^[\w-]{8,80}$/.test(id);

// `runs` holds runs of the LLM runner (live ones and finished ones until the server restarts); lib/runs.ts owns the value type.
type Store = {
  teaching: Map<string, TeachingHandle>;
  teachingBrowsers: Map<string, Promise<TeachingBrowser>>;
  runs: Map<string, Run>;
};
const g = globalThis as typeof globalThis & { __aqdTeachStore?: Partial<Store> };
const shared = (g.__aqdTeachStore ??= {});
export const store: Store = {
  teaching: (shared.teaching ??= new Map()),
  teachingBrowsers: (shared.teachingBrowsers ??= new Map()),
  runs: (shared.runs ??= new Map()),
};
