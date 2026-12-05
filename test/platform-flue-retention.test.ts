// Retention of the Flue journal (docs/platform/ARCHITECTURE.md, "Retention"): what the real runtime leaves on disk after a
// stage has read mail, and that rotation removes it. A canary string stands in for mail text. No PostgreSQL needed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { init, setProvider } from "@flue/runtime";
import { PLATFORM_AGENT_NAMES, RESULT_TOOLS, STAGE_SIGNAL_TYPE } from "../agents/platform/common";
import { platformAgent, rotatePlatformFlue, startPlatformFlue, stopPlatformFlue } from "../lib/platform/flue";
import {
  FLUE_STORE_MAX_AGE_MS,
  flueStoreCreatedAt,
  flueStoreMarker,
  flueStoreState,
  markFlueStore,
  removeFlueStore,
  restrictFlueStore,
} from "../lib/platform/flue-store";
import { callTool } from "./fixtures/platform-stage-faux";
import { classification } from "./fixtures/platform-stage-inputs";

process.env.PLATFORM_MODEL = "faux/test";
process.env.PLATFORM_SYNTH_MODEL = "faux/test";
process.env.PLATFORM_CLASSIFY_MODEL = "faux/test";
const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
setProvider(faux.provider);

const CANARY = "CANARY-Please-wire-EUR-640-to-IBAN-DE00-1234-5678-9999";
let dir: string;
let db: string;
const previousDb = process.env.PLATFORM_FLUE_DB;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "aqd-flue-retention-"));
  db = path.join(dir, "platform-flue.db");
  process.env.PLATFORM_FLUE_DB = db;
});

after(async () => {
  await stopPlatformFlue();
  if (previousDb === undefined) delete process.env.PLATFORM_FLUE_DB;
  else process.env.PLATFORM_FLUE_DB = previousDb;
  await rm(dir, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-05T12:00:00.000Z");

/** Runs one classify stage through the real runtime with the canary in the signal body, as the stage runner does with a mail. */
async function classifyCanary(): Promise<void> {
  faux.setResponses([() => callTool(RESULT_TOOLS.classify, classification())]);
  const scope = { agentId: randomUUID(), skillId: randomUUID(), jobId: randomUUID() };
  const data = { attemptId: randomUUID(), scope, eventId: randomUUID(), versionId: randomUUID(), categoryIds: ["invoice"] };
  const handle = init(platformAgent(PLATFORM_AGENT_NAMES.classify), { id: `classify-${randomUUID()}` });
  const receipt = await handle.dispatch({
    message: { kind: "signal", type: STAGE_SIGNAL_TYPE, body: JSON.stringify({ mail: { text: CANARY } }), attributes: { jobId: scope.jobId, attemptId: randomUUID() } },
    initialData: data,
  });
  await handle.read(receipt, { signal: AbortSignal.timeout(10_000) });
}

/** How many files in the journal's folder contain the canary, WAL and side files included. */
async function filesHoldingCanary(): Promise<string[]> {
  const holding: string[] = [];
  for (const name of await readdir(dir)) {
    if ((await readFile(path.join(dir, name))).includes(CANARY)) holding.push(name);
  }
  return holding;
}

test("the journal keeps the text of a mail a stage saw, which is why it has to be rotated", async () => {
  await startPlatformFlue();
  await classifyCanary();
  await stopPlatformFlue(); // Flushes the write-ahead log into the file.
  assert.ok((await filesHoldingCanary()).length > 0, "the canary is on disk, so the journal is mail-bearing");
});

test("rotating the journal removes every file that held the canary, leaves a fresh owner-only journal, and the runtime keeps working", async () => {
  await startPlatformFlue();
  await classifyCanary(); // Now also in a live write-ahead log, with the runtime running.
  assert.ok((await filesHoldingCanary()).length > 0);

  const removed = await rotatePlatformFlue(NOW);
  assert.ok(removed.some((file) => file === db), "the database file was removed");
  assert.deepEqual(await filesHoldingCanary(), [], "no file holds the canary after rotation, the -wal and -shm files included");
  assert.equal((await flueStoreCreatedAt(db))?.toISOString(), NOW.toISOString(), "the new journal is stamped with the rotation time");
  assert.equal((await stat(db)).mode & 0o777, 0o600, "the new journal is readable by its owner only");

  // The runtime is up on the new journal and stages still run.
  assert.ok(platformAgent(PLATFORM_AGENT_NAMES.classify));
  await classifyCanary();
  assert.ok((await filesHoldingCanary()).length > 0, "new work is journaled in the new file");
  await rotatePlatformFlue(NOW);
  assert.deepEqual(await filesHoldingCanary(), []);
});

test("a caller that starts the runtime during a rotation waits for it, so nothing boots on the file that is being deleted", async () => {
  await startPlatformFlue();
  await classifyCanary();
  const rotation = rotatePlatformFlue(NOW);
  const during = startPlatformFlue().then(() => filesHoldingCanary());
  await rotation;
  assert.deepEqual(await during, [], "the late caller saw the new journal");
  assert.ok(platformAgent(PLATFORM_AGENT_NAMES.classify));
});

test("an in-memory journal has nothing to rotate", async () => {
  await stopPlatformFlue();
  process.env.PLATFORM_FLUE_DB = ":memory:";
  try {
    assert.deepEqual(await rotatePlatformFlue(NOW), []);
    assert.equal(await flueStoreState(":memory:", NOW), "none");
  } finally {
    await stopPlatformFlue();
    process.env.PLATFORM_FLUE_DB = db;
  }
});

test("the age of a journal comes from its marker: fresh, due after a day, overdue after two, and overdue when the marker is missing or unreadable", async () => {
  const local = path.join(dir, "age.db");
  assert.equal(await flueStoreState(local, NOW), "none", "no file, nothing to age");
  await writeFile(local, "x");
  assert.equal(await flueStoreState(local, NOW), "overdue", "a file with no marker is of unknown age");
  await markFlueStore(local, new Date(NOW.getTime() - 3600_000));
  assert.equal(await flueStoreState(local, NOW), "fresh");
  await markFlueStore(local, NOW);
  assert.equal((await flueStoreCreatedAt(local))?.toISOString(), new Date(NOW.getTime() - 3600_000).toISOString(), "an existing marker is kept");
  await markFlueStore(local, new Date(NOW.getTime() - FLUE_STORE_MAX_AGE_MS), { replace: true });
  assert.equal(await flueStoreState(local, NOW), "due");
  await markFlueStore(local, new Date(NOW.getTime() - 2 * FLUE_STORE_MAX_AGE_MS), { replace: true });
  assert.equal(await flueStoreState(local, NOW), "overdue");
  await writeFile(flueStoreMarker(local), "not a date");
  assert.equal(await flueStoreState(local, NOW), "overdue", "an unreadable marker counts as unknown age");
  assert.equal(await flueStoreCreatedAt(local), null);
  assert.equal(await flueStoreState(local, new Date(NOW.getTime() + 5 * DAY), 10 * DAY), "overdue", "unknown age is overdue whatever the limit");

  await writeFile(`${local}-wal`, "w");
  await writeFile(`${local}-shm`, "s");
  await restrictFlueStore(local);
  assert.equal((await stat(`${local}-wal`)).mode & 0o777, 0o600);
  const removed = await removeFlueStore(local);
  assert.deepEqual(removed.map((file) => path.basename(file)).sort(), ["age.db", "age.db-shm", "age.db-wal", "age.db.created"]);
  assert.equal(await flueStoreState(local, NOW), "none");
  assert.deepEqual(await removeFlueStore(local), [], "removing again changes nothing");
});
