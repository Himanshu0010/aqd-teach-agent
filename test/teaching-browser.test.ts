import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { chromium, type Browser } from "playwright-core";
import type Steel from "steel-sdk";

const tmp = await mkdtemp(path.join(tmpdir(), "aqd-browser-prep-"));
process.env.AQD_RUNS_DIR = tmp;
const { openTeachingBrowser } = await import("../lib/teach");
const { store } = await import("../lib/store");
const { GET: browserStatus, POST: openBrowser } = await import("../app/api/browser/route");
const { GET: sessionStatus, PATCH: navigate, DELETE: close } = await import("../app/api/browser/[id]/route");
const { POST: start } = await import("../app/api/teach/route");
const { credentialsPath, login, provisionTestUsers } = await import("../lib/auth");
after(() => rm(tmp, { recursive: true, force: true }));

function fixture(id: string) {
  const log: string[] = [];
  class FakePage extends EventEmitter {
    constructor(private href: string, private focused: boolean) { super(); }
    isClosed() { return false; }
    url() { return this.href; }
    mainFrame() { return this; }
    frames() { return [this]; }
    async evaluate(script: string | (() => unknown)) {
      if (typeof script === "function") return this.focused ? "focused" : "hidden";
      log.push(script.includes("_flush") && !script.includes("_installed") ? "flush" : "recorder");
    }
    async goto(url: string) {
      this.href = url;
      this.emit("framenavigated", this);
    }
  }
  const loginPage = new FakePage("about:blank", false);
  const taskPage = new FakePage("https://training.test/account?oauth=private#token", true);
  let receive: ((source: { page: FakePage }, payload: string) => void) | undefined;
  const context = Object.assign(new EventEmitter(), {
    pages: () => [loginPage, taskPage],
    exposeBinding: async (_: string, callback: NonNullable<typeof receive>) => { receive = callback; log.push("binding"); },
    addInitScript: async () => { log.push("init"); },
  });
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context],
    isConnected: () => true,
    close: async () => { log.push("disconnect"); },
  }) as unknown as Browser;
  const steel = {
    sessions: {
      create: async () => ({ id, websocketUrl: "wss://training.test/cdp", debugUrl: "https://training.test/view" }),
      release: async () => { log.push("release"); return { success: true }; },
      retrieve: async () => ({ status: "released" }),
      agentTraces: async () => ({ total: 0 }),
    },
  } as unknown as Steel;
  return { log, browser, steel, taskPage, input: (text: string) => receive?.({ page: taskPage }, JSON.stringify({ kind: "fill", value: text, ts: Date.now() })) };
}

test("preparation attaches no recorder or files until teaching starts on the current tab", async (t) => {
  const id = "prepare-then-teach";
  const f = fixture(id);
  t.mock.method(chromium, "connectOverCDP", async () => f.browser);
  const handle = await openTeachingBrowser({ startUrl: "https://training.test/login" }, f.steel);
  f.input("entered during setup");
  await handle.navigate("https://training.test/account?oauth=private#token");
  assert.equal(handle.status, "prepared");
  assert.deepEqual(f.log, []);
  await assert.rejects(stat(path.join(tmp, id)), { code: "ENOENT" });

  const pending = handle.start();
  assert.ok(pending);
  assert.equal(handle.start(), pending);
  assert.equal(handle.discard(), undefined);
  const teaching = await pending;
  assert.equal(teaching.page, f.taskPage);
  assert.equal(teaching.id, handle.id);
  assert.equal(handle.status, "recording");
  assert.equal(f.log.filter((entry) => entry === "binding").length, 1);
  f.input("entered while teaching");

  const stopped = teaching.stop();
  assert.equal(teaching.stop(), stopped);
  const saved = await stopped;
  assert.equal(saved.startUrl, "https://training.test/account");
  assert.deepEqual(saved.steps.map(({ value }) => value), ["entered while teaching"]);
  assert.deepEqual(f.log.filter((entry) => entry === "release" || entry === "disconnect"), ["release", "disconnect"]);
  assert.equal(handle.status, "closed");
});

test("a browser belongs to one signed-in account and can close without a teaching", async (t) => {
  const id = "prepare-then-close";
  const f = fixture(id);
  t.mock.method(chromium, "connectOverCDP", async () => f.browser);
  const handle = await openTeachingBrowser({}, f.steel);
  await mkdir(tmp, { recursive: true });
  await provisionTestUsers(["+12025550100", "+12025550101"]);
  const accounts = JSON.parse(await readFile(credentialsPath, "utf8")) as { phone: string; password: string }[];
  const [first, second] = await Promise.all(accounts.map(({ phone, password }) => login(phone, password)));
  assert.ok(first.status === "ok" && second.status === "ok");
  store.teachingBrowsers.set(first.user.id, Promise.resolve(handle));

  const origin = "http://localhost:4310";
  const route = { params: Promise.resolve({ id }) };
  const request = (method: string, token?: string, body?: object) => new Request(`${origin}/api/browser/${id}`, {
    method,
    headers: token ? { origin, cookie: `aqd_session=${token}` } : {},
    body: body && JSON.stringify(body),
  });
  const response = await browserStatus(request("GET", first.token));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).id, id);
  assert.equal((await sessionStatus(request("GET", second.token), route)).status, 404);
  assert.equal((await close(request("DELETE", second.token), route)).status, 404);
  assert.equal((await start(request("POST", second.token, { browserId: id }))).status, 404);
  assert.equal((await sessionStatus(request("GET"), route)).status, 401);
  assert.equal((await (await openBrowser(request("POST", first.token, {}))).json()).id, id);
  assert.equal((await navigate(request("PATCH", first.token, { startUrl: "javascript:alert(1)" }), route)).status, 400);
  assert.equal((await navigate(request("PATCH", first.token, { startUrl: "https://training.test/fixture" }), route)).status, 200);
  assert.equal(f.taskPage.url(), "https://training.test/fixture");
  assert.ok(!f.log.includes("binding"));

  assert.deepEqual(await (await close(request("DELETE", first.token), route)).json(), { ok: true });
  assert.equal((await browserStatus(request("GET", first.token))).status, 404);
  await assert.rejects(stat(path.join(tmp, id)), { code: "ENOENT" });
  assert.deepEqual(f.log, ["release", "disconnect"]);
  store.teachingBrowsers.delete(first.user.id);
});
