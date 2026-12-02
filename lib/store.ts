// Where things live: open sessions in memory (kept across dev hot reloads), files under runs/.
import path from "node:path";
import type { TeachingHandle } from "./teach";
import type { RunState } from "./runner";

export const RUNS_DIR = path.join(process.cwd(), "runs");

/** Ids are Steel session ids (uuid-like); refuse anything that could escape RUNS_DIR. */
export const isSafeId = (id: string) => /^[\w-]{8,80}$/.test(id);

type Store = { teaching: Map<string, TeachingHandle>; runs: Map<string, RunState> };
const g = globalThis as typeof globalThis & { __aqdTeachStore?: Store };
export const store: Store = (g.__aqdTeachStore ??= { teaching: new Map(), runs: new Map() });
