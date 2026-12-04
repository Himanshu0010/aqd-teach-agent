// Reading sessions from disk: a broken task.json falls back to the legacy file, or is listed with an error. Runs in a temp working directory.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const cwd = process.cwd();
const tmp = await mkdtemp(path.join(tmpdir(), "aqd-procedures-"));
process.chdir(tmp); // RUNS_DIR is <cwd>/runs, fixed when lib/store loads
const { getProcedure, inspectProcedure, listProcedures } = await import("../lib/procedures");
process.chdir(cwd);

const task = { title: "T", goal: "G", start_url: "https://a.com", inputs: [], instructions: "1. Go", approval_before: [], done_when: [], stop_and_ask_if: [], questions: [] };
const legacy = {
  title: "Old", goal: "G", start_url: "https://a.com",
  inputs: [{ name: "user", description: "d", example: "e", source: "ask_person" }],
  steps: [{ action: "fill", instruction: "Enter the username.", value: "{{user}}", requires_approval: false, approval_reason: "" }],
  done_when: [], stop_and_ask_if: [], questions: [],
};
const write = async (id: string, files: Record<string, unknown>) => {
  const dir = path.join(tmp, "runs", id);
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
};

test("a recording saved before compilation can be found and rebuilt by its owner", async () => {
  const id = "session-uncompiled";
  await write(id, {
    "session.json": { startedAt: 3 },
    "steps.json": [{ kind: "click", ts: 4, target: { role: "button", name: "Continue", css: "button" } }],
  });
  const recording = await inspectProcedure(id);
  assert.ok(recording?.error);
  assert.equal(recording.canRebuild, true);
  assert.ok((await listProcedures((candidate) => candidate === id)).some((entry) => entry.id === id));
  assert.ok(!(await listProcedures((candidate) => candidate !== id)).some((entry) => entry.id === id));
});

test("a valid task.json is read", async () => {
  await write("session-valid-1", { "task.json": task });
  const d = await getProcedure("session-valid-1");
  assert.equal(d?.task.title, "T");
  assert.equal(d?.legacy, false);
});

test("an invalid task.json falls back to procedure.json, and the conversion keeps {{placeholders}}", async () => {
  await write("session-fallback", { "task.json": { title: 3 }, "procedure.json": legacy });
  const d = await getProcedure("session-fallback");
  assert.equal(d?.legacy, true);
  assert.match(d!.task.instructions, /\{\{user\}\}/);
});

test("an invalid task.json with no legacy file is still listed, with an error", async () => {
  await write("session-broken1", { "task.json": "{ not json at all", "session.json": { startedAt: 5 } });
  await write("session-broken2", { "task.json": { title: 3 }, "session.json": { startedAt: 7 } });
  assert.equal(await getProcedure("session-broken2"), undefined);
  const r = await inspectProcedure("session-broken2");
  assert.match(r?.error ?? "", /task\.json is not valid/);
  const list = await listProcedures();
  const broken = list.find((p) => p.id === "session-broken2");
  assert.ok(broken?.error, "listed with an error");
  assert.ok(list.some((p) => p.id === "session-valid-1"));
});

test("a task.json that is not JSON is listed with an error too", async () => {
  const r = await inspectProcedure("session-broken1");
  assert.match(r?.error ?? "", /not valid JSON/);
  assert.ok((await listProcedures()).some((p) => p.id === "session-broken1" && p.error));
});

test("a folder with neither file is not a session", async () => {
  await write("session-empty-1", { "notes.txt": "hi" });
  assert.equal(await inspectProcedure("session-empty-1"), undefined);
});
