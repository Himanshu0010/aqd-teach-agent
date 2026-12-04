import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { Run } from "../lib/runs";
import type { RunView } from "../lib/types";

const dir = await mkdtemp(path.join(tmpdir(), "aqd-run-feed-"));
process.env.AQD_RUNS_DIR = dir;
const { GET } = await import("../app/api/runs/route");
const { GET: readRun } = await import("../app/api/runs/[id]/route");
const { credentialsPath, login, provisionTestUsers } = await import("../lib/auth");
const { assignOwner } = await import("../lib/ownership");
const { runDir } = await import("../lib/runs");
const { store } = await import("../lib/store");
after(() => rm(dir, { recursive: true, force: true }));

test("the live and persisted WhatsApp run feed is limited to the signed-in owner", async () => {
  await provisionTestUsers(["+12025550100", "+12025550101"]);
  const accounts = JSON.parse(await readFile(credentialsPath, "utf8")) as { phone: string; password: string }[];
  const sessions = await Promise.all(accounts.map(({ phone, password }) => login(phone, password)));
  const [first, second] = sessions;
  assert.ok(first.status === "ok" && second.status === "ok");
  const headers = (token: string) => ({ cookie: `aqd_session=${token}` });
  const base = "http://localhost:4310/api/runs";
  const startedAt = Date.now();
  const view: RunView = {
    id: "wa-active-owner",
    procedureId: "owner-skill",
    source: "whatsapp",
    status: "running",
    model: "test-model",
    viewerUrl: "https://test.example/live-capability",
    controlUrl: "https://test.example/control-capability",
    startedAt,
    events: [],
  };
  await assignOwner("run", view.id, first.user.id);
  store.runs.set(view.id, { ...view, ownerId: first.user.id, inputs: {}, secrets: {} } as Run);
  const finished = { ...view, id: "wa-persisted", status: "succeeded", endedAt: startedAt, summary: "Private run result" };
  const foreign = { ...view, id: "wa-persisted-other", status: "failed", endedAt: startedAt + 1 };
  const dashboard = { ...finished, id: "dashboard-only", source: undefined };
  for (const [record, owner] of [[finished, first.user.id], [foreign, second.user.id], [dashboard, first.user.id]] as const) {
    await assignOwner("run", record.id, owner);
    await writeFile(path.join(runDir(record.id), "run.json"), JSON.stringify(record));
  }

  assert.equal((await GET(new Request(`${base}?source=whatsapp`))).status, 401);
  const result = await GET(new Request(`${base}?source=whatsapp`, { headers: headers(first.token) }));
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  const body = await result.text();
  assert.deepEqual(JSON.parse(body), [
    { id: view.id, procedureId: view.procedureId, startedAt, status: "running" },
    { id: finished.id, procedureId: view.procedureId, startedAt, endedAt: startedAt, status: "succeeded" },
  ]);
  assert.doesNotMatch(body, /capability|Private run result/);
  const other = await GET(new Request(`${base}?source=whatsapp`, { headers: headers(second.token) }));
  assert.deepEqual((await other.json()).map(({ id }: { id: string }) => id), [foreign.id]);
  const ctx = { params: Promise.resolve({ id: view.id }) };
  const url = `${base}/${view.id}`;
  assert.equal((await readRun(new Request(url, { headers: headers(second.token) }), ctx)).status, 404);
  const live = await readRun(new Request(url, { headers: headers(first.token) }), ctx);
  assert.equal((await live.json()).viewerUrl, view.viewerUrl);
});
