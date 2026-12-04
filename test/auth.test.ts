import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const cwd = process.cwd();
const temp = await mkdtemp(path.join(tmpdir(), "aqd-auth-"));
process.chdir(temp);
const auth = await import("../lib/auth");
const { POST: login } = await import("../app/api/auth/login/route");
const { POST: logout } = await import("../app/api/auth/logout/route");
const { GET: session } = await import("../app/api/auth/session/route");
process.chdir(cwd);
after(() => rm(temp, { recursive: true, force: true }));

function post(url: string, body?: unknown, origin = "http://localhost:4310", cookie?: string) {
  return new Request(`http://localhost:4310${url}`, { method: "POST", headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
}

test("provisioning, login, sessions, CSRF, revocation and throttling", async () => {
  assert.equal(auth.canonicalizePhone(" +1 202 555 0100 "), "+12025550100");
  assert.equal(auth.canonicalizePhone("12025550100"), null);
  assert.equal(auth.canonicalizePhone("+1-202-555-0100"), null);
  assert.equal((await login(post("/api/auth/login", { phone: "+12025550100", password: "x" }))).status, 503);
  const phones = ["+12025550100", "+12025550101", "+12025550102"];
  await auth.provisionTestUsers(phones);
  await assert.rejects(auth.provisionTestUsers(phones), /already exist/);
  assert.equal((await stat(auth.credentialsPath)).mode & 0o777, 0o600);
  const credentials = JSON.parse(await readFile(auth.credentialsPath, "utf8")) as { phone: string; password: string }[];
  assert.deepEqual(credentials.map(({ phone }) => phone), ["+12025550100", "+12025550101", "+12025550102"]);
  assert.equal(new Set(credentials.map(({ password }) => password)).size, 3);
  assert.ok(credentials.every(({ password }) => password.length >= 32));
  const db = await readFile(path.join(temp, "runs/.auth/auth.json"), "utf8");
  for (const { password } of credentials) assert.equal(db.includes(password), false);
  assert.equal((await login(post("/api/auth/login", credentials[0], "https://evil.example"))).status, 403);
  const missingOrigin = new Request("http://localhost:4310/api/auth/login", { method: "POST" });
  assert.equal((await login(missingOrigin)).status, 403);
  assert.equal((await login(post("/api/auth/login", { ...credentials[0], password: credentials[1].password }))).status, 401);
  const response = await login(post("/api/auth/login", { ...credentials[0], phone: "+1 202 555 0100" }));
  assert.equal(response.status, 200);
  assert.equal(auth.isSameOriginMutation(new Request("http://localhost:4310/api/auth/login", { method: "POST", headers: { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310" } })), true);
  const user = (await response.json()).user;
  assert.equal(user.phone, credentials[0].phone);
  const setCookie = response.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(";")[0];
  const request = new Request("http://localhost:4310/api/auth/session", { headers: { cookie } });
  assert.deepEqual(await auth.getCurrentUser(request), user);
  assert.deepEqual((await (await session(request)).json()).user, user);
  assert.equal((await logout(post("/api/auth/logout", undefined, "https://evil.example", cookie))).status, 403);
  assert.deepEqual(await auth.getCurrentUser(request), user);
  assert.equal((await logout(post("/api/auth/logout", undefined, "http://localhost:4310", cookie))).status, 200);
  assert.equal(await auth.getCurrentUser(request), null);
  for (let index = 0; index < 5; index++) assert.equal((await login(post("/api/auth/login", { phone: credentials[1].phone, password: "wrong" }))).status, 401);
  assert.equal((await login(post("/api/auth/login", credentials[1]))).status, 429);
  const otherUser = await login(post("/api/auth/login", credentials[2]));
  assert.equal(otherUser.status, 200);
  assert.notEqual((await otherUser.json()).user.id, user.id);
});
