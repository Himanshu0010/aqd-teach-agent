// The Flue journal on disk (docs/platform/ARCHITECTURE.md, "Retention"). The platform's Flue runtime keeps every stage's
// conversation (the evidence excerpts, the mail the classifier saw, the model's replies) in one SQLite file, and Flue offers
// no way to delete a single conversation, so the file cannot be pruned row by row. Nothing in it is needed once a stage has
// settled, since the result is stored in PostgreSQL, so retention is handled by rotation: the whole file (with its -wal and
// -shm) is deleted and a fresh one is created, at most `FLUE_STORE_MAX_AGE_MS` after the previous one was created.
//
// How old a file is comes from a small marker next to it (`<db>.created`, an ISO timestamp), not from file times, which
// differ between file systems. A file with no marker is of unknown age and counts as overdue. These helpers touch files
// only; stopping and restarting the runtime around a rotation is `rotatePlatformFlue` in flue.ts.
import { chmod, rm, stat, writeFile, readFile } from "node:fs/promises";

/** The longest a Flue journal lives before it is rotated. Rotation also runs when the worker starts and finds an older one. */
export const FLUE_STORE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** `none`: nothing on disk to age. `fresh`: within its age. `due`: past it, rotate when idle. `overdue`: twice past it, or of unknown age, rotate now. */
export type FlueStoreState = "none" | "fresh" | "due" | "overdue";

const SIDE_FILES = ["", "-wal", "-shm", "-journal"] as const;
const filesOf = (dbPath: string) => SIDE_FILES.map((suffix) => `${dbPath}${suffix}`);
export const flueStoreMarker = (dbPath: string) => `${dbPath}.created`;

const isMemory = (dbPath: string) => dbPath === ":memory:";

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** When the journal was created, from its marker; null when there is no valid marker. */
export async function flueStoreCreatedAt(dbPath: string): Promise<Date | null> {
  try {
    const created = new Date((await readFile(flueStoreMarker(dbPath), "utf8")).trim());
    return Number.isNaN(created.getTime()) ? null : created;
  } catch {
    return null;
  }
}

/** Whether the journal at `dbPath` is within its age limit as of `now`. */
export async function flueStoreState(dbPath: string, now: Date, maxAgeMs: number = FLUE_STORE_MAX_AGE_MS): Promise<FlueStoreState> {
  if (isMemory(dbPath) || !(await exists(dbPath))) return "none";
  const created = await flueStoreCreatedAt(dbPath);
  if (created === null) return "overdue";
  const age = now.getTime() - created.getTime();
  return age >= 2 * maxAgeMs ? "overdue" : age >= maxAgeMs ? "due" : "fresh";
}

/** Records `now` as when the journal was created, unless a valid marker is already there (`replace` writes it anyway). */
export async function markFlueStore(dbPath: string, now: Date, options: { replace?: boolean } = {}): Promise<void> {
  if (isMemory(dbPath)) return;
  if (options.replace !== true && (await flueStoreCreatedAt(dbPath)) !== null) return;
  await writeFile(flueStoreMarker(dbPath), `${now.toISOString()}\n`, { mode: 0o600 });
}

/** Deletes the journal and its side files, and its marker. Returns the names removed. Nothing may have the file open. */
export async function removeFlueStore(dbPath: string): Promise<string[]> {
  if (isMemory(dbPath)) return [];
  const removed: string[] = [];
  for (const file of [...filesOf(dbPath), flueStoreMarker(dbPath)]) {
    if (await exists(file)) {
      await rm(file, { force: true });
      removed.push(file);
    }
  }
  return removed;
}

/** Makes the journal readable by its owner only. SQLite gives a -wal or -shm file the mode of the main file, so this covers them as they appear. */
export async function restrictFlueStore(dbPath: string): Promise<void> {
  if (isMemory(dbPath)) return;
  for (const file of [...filesOf(dbPath), flueStoreMarker(dbPath)]) {
    try {
      await chmod(file, 0o600);
    } catch {
      // The file is not there (yet), or this process does not own it. Nothing to tighten.
    }
  }
}
