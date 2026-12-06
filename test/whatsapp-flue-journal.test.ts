// The app's own Flue runtime (lib/flue.ts) runs every WhatsApp chat turn, with the owner's profile, memory, rolling summary, message and
// history in what it is given, and it keeps what it is given. A forget cannot reach a file, and nothing rotated this one, so by default
// the runtime keeps nothing on disk (docs/platform/PERSONAL_LAYER.md, Integration item 13). FLUE_DB is deliberately left unset here,
// which is what the other WhatsApp tests avoid by setting it to ":memory:".
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { setProvider } from "@flue/runtime";

const tmp = await mkdtemp(path.join(tmpdir(), "aqd-wa-flue-journal-"));
process.env.AQD_RUNS_DIR = tmp;
delete process.env.FLUE_DB;
process.env.WHATSAPP_SELECTOR_MODEL = "faux/test";

const { legacyFlueDb } = await import("../lib/flue");
const { respondToWhatsApp } = await import("../lib/whatsapp/selection");

after(() => rm(tmp, { recursive: true, force: true }));

const CANARY = "CANARY-OWNER-WORDS-7f3a";
const OLD_CANARY = "CANARY-FROM-AN-OLD-JOURNAL-91bc";

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => entry.isDirectory() ? filesUnder(path.join(directory, entry.name)) : [path.join(directory, entry.name)]));
  return nested.flat();
}

test("the legacy runtime keeps nothing on disk by default, and an old journal an earlier build left is deleted", async () => {
  assert.equal(legacyFlueDb(), ":memory:");

  // What an earlier build left: the journal and its side files, with an owner's words in them.
  for (const suffix of ["", "-wal", "-shm", ".created"]) await writeFile(path.join(tmp, `flue.db${suffix}`), `${OLD_CANARY}\n`);

  const provider = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
  provider.setResponses([() => fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "reply", text: "Noted.", clarify: false })], { stopReason: "toolUse" })]);
  setProvider(provider.provider);

  // A chat turn as the app now makes it: the owner's context, the message and the history all go through the runtime.
  const decision = await respondToWhatsApp(
    { message: `My accountant is ${CANARY}`, history: [{ role: "user", text: `Earlier: ${CANARY}` }], owner: `Preferences:\n[id] ${CANARY}` },
    [],
  );
  assert.equal(decision.kind, "reply");

  const left = await filesUnder(tmp);
  for (const file of left) assert.ok(!(await readFile(file, "utf8")).includes(CANARY), `${path.basename(file)} holds the owner's words`);
  assert.deepEqual(left.filter((file) => path.basename(file).startsWith("flue.db")), [], "no journal, no side file, no marker");
  await assert.rejects(stat(path.join(tmp, "flue.db")));
});

test("FLUE_DB still names a journal for an operator who wants one", async () => {
  const previous = process.env.FLUE_DB;
  process.env.FLUE_DB = path.join(tmp, "kept.db");
  try {
    assert.equal(legacyFlueDb(), path.join(tmp, "kept.db"));
  } finally {
    if (previous === undefined) delete process.env.FLUE_DB;
    else process.env.FLUE_DB = previous;
  }
});
