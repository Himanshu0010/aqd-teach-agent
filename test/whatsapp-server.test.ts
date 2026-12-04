import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmp = await mkdtemp(path.join(tmpdir(), "aqd-wa-rpc-"));
process.env.AQD_RUNS_DIR = tmp;
process.env.AQD_WHATSAPP_RPC_TOKEN = "test-only-token-with-at-least-32-characters";
process.env.AQD_PUBLIC_URL = "https://example.com/";
const { POST } = await import("../app/api/internal/whatsapp/route");
const { findUserByPhone, provisionTestUsers } = await import("../lib/auth");
const { assignOwner } = await import("../lib/ownership");
const { saveTask } = await import("../lib/procedures");
const { runDir } = await import("../lib/runs");
after(() => rm(tmp, { recursive: true, force: true }));

const first = "+12025550100";
const second = "+12025550101";
const firstSkill = "whats-first-skill";
const secondSkill = "whats-second-skill";
const run = "whats-run-first";
const task = {
  title: "Find the example page", goal: "Confirm the public page is available.", start_url: "https://example.com/",
  inputs: [], instructions: "Open the page.", approval_before: [], done_when: [], stop_and_ask_if: [], questions: [],
};

function call(body: object, headers: Record<string, string> = {}) {
  return POST(new Request("http://127.0.0.1:4310/api/internal/whatsapp", {
    method: "POST",
    headers: { host: "127.0.0.1:4310", authorization: `Bearer ${process.env.AQD_WHATSAPP_RPC_TOKEN}`, ...headers },
    body: JSON.stringify(body),
  }));
}

test("WhatsApp RPC authenticates its worker, scopes saved skills/runs, and keeps Steel URLs private", async () => {
  await provisionTestUsers([first, second]);
  const one = await findUserByPhone(first);
  const two = await findUserByPhone(second);
  assert.ok(one && two);
  await assignOwner("teaching", firstSkill, one.id);
  await assignOwner("teaching", secondSkill, two.id);
  await saveTask(firstSkill, task);
  await saveTask(secondSkill, { ...task, title: "Private to second account" });
  await assignOwner("run", run, one.id);
  await writeFile(path.join(runDir(run), "run.json"), JSON.stringify({
    id: run, procedureId: firstSkill, status: "waiting_approval",
    waiting: { kind: "approval", action: "Submit", reason: "Confirm request" },
    events: [{ n: 5, tool: "request_approval" }],
    viewerUrl: "https://steel.example/private-viewer",
    controlUrl: "https://steel.example/private-control",
  }));
  const list = { op: "listSkills", phone: first };
  assert.equal((await call(list, { authorization: "Bearer wrong" })).status, 404);
  assert.equal((await call(list, { "cf-ray": "forwarded" })).status, 404);
  assert.equal((await call(list, { host: "public.example" })).status, 404);
  assert.equal((await call(list, { origin: "https://example.com" })).status, 404);
  assert.equal((await call({ ...list, phone: "+12025550102" })).status, 403);
  assert.deepEqual((await (await call(list)).json()).result.map(({ id }: { id: string }) => id), [firstSkill]);
  assert.equal((await (await call({ op: "getSkill", phone: first, skillId: secondSkill })).json()).result, null);
  assert.equal((await (await call({ op: "getRun", phone: second, runId: run })).json()).result, null);
  const view = (await (await call({ op: "getRun", phone: first, runId: run })).json()).result;
  assert.equal(view.checkpoint, "5");
  assert.equal(view.dashboardUrl, `https://example.com/?skill=${firstSkill}&run=${run}`);
  assert.doesNotMatch(JSON.stringify(view), /private-viewer|private-control/);
  const result = await call({ op: "controlRun", phone: first, runId: run, control: { action: "approve", checkpoint: "3" } });
  assert.equal((await result.json()).result, false);
  const selection = await call({ op: "selectSkill", phone: first, skillId: secondSkill, message: "Run Find the example page" });
  assert.deepEqual((await selection.json()).result, { inputs: {} });
  const blocked = await call({ op: "startRun", phone: first, skillId: secondSkill, inputs: {}, requestId: "example-message" });
  assert.equal(blocked.status, 404);
  await saveTask(firstSkill, { ...task, inputs: [{ name: "password", source: "secret", description: "Secret password", example: "" }] });
  const secret = await call({ op: "startRun", phone: first, skillId: firstSkill, inputs: {}, requestId: "secret-message" });
  assert.equal(secret.status, 400);
  assert.equal((await readFile(path.join(runDir(run), "run.json"), "utf8")).includes("private-viewer"), true);
});
