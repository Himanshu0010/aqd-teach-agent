// The app's request lines (lib/http-log.ts, docs/platform/ARCHITECTURE.md "Logs and traces"): one `http.request` per request with the
// route and never the query string, a trace per request echoed in `x-aqd-trace-id` (adopted from the header only for our own
// processes' calls), quiet polls at debug, and sign-in logged by outcome with the phone masked and never the password.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { routeTemplate, withRequestLog } from "../lib/http-log";
import { captureLogs, currentTraceId, lengthBucket, log, maskPhoneNumber, newTraceId, TRACE_HEADER } from "../lib/log";

// The sign-in store lives under the working directory's runs/, as in test/auth.test.ts.
const cwd = process.cwd();
const temp = await mkdtemp(path.join(tmpdir(), "aqd-http-log-"));
process.chdir(temp);
const auth = await import("../lib/auth");
const { POST: login } = await import("../app/api/auth/login/route");
const { GET: health } = await import("../app/api/health/route");
process.chdir(cwd);
after(() => rm(temp, { recursive: true, force: true }));

const ID = "0b8f3c1e-2a4d-4e6f-8a9b-1c2d3e4f5a6b";

test("a request is one http.request line with the route template, the path without its query, the status, the duration and the notes, under a new trace its answer names", async () => {
  const logs = captureLogs();
  const sent = newTraceId();
  const request = new Request(`http://localhost:4310/api/agent/skills/${ID}/approve?q=owner+words+CANARY`, { method: "POST", headers: { [TRACE_HEADER]: sent } });
  let inside: string | null = null;
  const response = await logs.run(() =>
    withRequestLog(request, async (note) => {
      inside = currentTraceId();
      note({ agentId: "agent-1" });
      log.info("inside.handler", {});
      return Response.json({ ok: true }, { status: 201 });
    }),
  );
  assert.equal(response.status, 201);
  const traceId = response.headers.get(TRACE_HEADER);
  assert.match(traceId ?? "", /^[0-9a-f]{32}$/);
  assert.notEqual(traceId, sent, "a browser-facing route never takes the trace a request names");
  assert.equal(inside, traceId);
  const [handler, line] = logs.records;
  assert.deepEqual([handler!.event, handler!.traceId], ["inside.handler", traceId]);
  assert.deepEqual(
    [line!.event, line!.severity, line!.method, line!.route, line!.path, line!.status, line!.agentId, line!.traceId],
    ["http.request", "INFO", "POST", "/api/agent/skills/[id]/approve", `/api/agent/skills/${ID}/approve`, 201, "agent-1", traceId],
  );
  assert.equal(typeof line!.durationMs, "number");
  assert.ok(!logs.lines.join("\n").includes("CANARY"), "the query string is never logged");
});

test("a request runs under a new trace until its route adopts the header's, once the caller authenticated; an invalid header is never adopted", async () => {
  const logs = captureLogs();
  const sent = newTraceId();
  const before: (string | null)[] = [];
  const adopted = await logs.run(() =>
    withRequestLog(new Request("http://127.0.0.1:4310/api/internal/whatsapp", { method: "POST", headers: { [TRACE_HEADER]: sent } }), (note) => {
      before.push(currentTraceId());
      log.info("before.auth", {});
      return note.adoptTrace(() => {
        log.info("after.auth", {});
        return new Response(null, { status: 204 });
      });
    }),
  );
  assert.equal(adopted.headers.get(TRACE_HEADER), sent, "the answer names the adopted trace");
  assert.notEqual(before[0], sent, "until the route adopts it, the request is under a trace of its own");
  assert.deepEqual(logs.records.map((record) => [record.event, record.traceId]), [["before.auth", before[0]], ["after.auth", sent], ["http.request", sent]]);

  const invalid = captureLogs();
  const replaced = await invalid.run(() => withRequestLog(new Request("http://127.0.0.1:4310/x", { headers: { [TRACE_HEADER]: "not a trace; drop table" } }), (note) => note.adoptTrace(() => new Response(null, { status: 204 }))));
  assert.match(replaced.headers.get(TRACE_HEADER) ?? "", /^[0-9a-f]{32}$/);
  assert.deepEqual(invalid.records.map((record) => record.traceId), [replaced.headers.get(TRACE_HEADER)]);
});

test("a route that never adopts (a refused caller) keeps its own trace, whatever trace the request names", async () => {
  const logs = captureLogs();
  const victim = newTraceId();
  const refused = await logs.run(() =>
    withRequestLog(new Request("http://127.0.0.1:4310/api/internal/whatsapp", { method: "POST", headers: { [TRACE_HEADER]: victim } }), () => {
      log.warn("refused.caller", {});
      return Response.json({ error: "Not found." }, { status: 404 });
    }),
  );
  assert.notEqual(refused.headers.get(TRACE_HEADER), victim);
  assert.ok(logs.records.length === 2 && logs.records.every((record) => record.traceId !== victim), "no line carries the trace an outsider named");
});

test("a recurring failure's line is debug even for a 5xx; a thrown error carries the request's trace for onRequestError, which never reads the header", async () => {
  const logs = captureLogs({ level: "debug" });
  await logs.run(() => withRequestLog(new Request("http://localhost:4310/api/x"), (note) => (note.recurring(), new Response(null, { status: 503 }))));
  assert.deepEqual(logs.records.map((record) => [record.severity, record.status]), [["DEBUG", 503]]);

  const { onRequestError } = await import("../instrumentation");
  const previous = process.env.NEXT_RUNTIME;
  process.env.NEXT_RUNTIME = "nodejs";
  try {
    const victim = newTraceId();
    let thrown: unknown;
    let response: Response | undefined;
    const failing = captureLogs();
    await failing.run(async () => {
      try {
        response = await withRequestLog(new Request("http://localhost:4310/api/y", { headers: { [TRACE_HEADER]: victim } }), () => {
          throw Object.assign(new Error('invalid input syntax for type uuid: "CANARY-483920"'), { code: "22P02" });
        });
      } catch (error) {
        thrown = error;
      }
      const context = { routerKind: "App Router", routePath: "/api/y", routeType: "route", renderSource: undefined, revalidateReason: undefined } as const;
      await onRequestError(thrown, { path: "/api/y?q=owner+words", method: "GET", headers: { [TRACE_HEADER]: victim } }, context as never);
      // A page's error: no wrapped route marked it, so no trace at all, and never the header's.
      await onRequestError(new Error("page failed"), { path: "/", method: "GET", headers: { [TRACE_HEADER]: victim } }, { ...context, routePath: "/", routeType: "render" } as never);
    });
    assert.equal(response, undefined);
    const request = failing.named("http.request")[0]!;
    const [routeFailure, pageFailure] = failing.named("http.request_failed");
    assert.equal(routeFailure!.traceId, request.traceId, "onRequestError names the trace the request ran under");
    assert.notEqual(routeFailure!.traceId, victim);
    assert.equal(pageFailure!.traceId, undefined, "a page's error names no trace");
    assert.deepEqual([routeFailure!.errorName, routeFailure!.errorCode, routeFailure!.path, routeFailure!.error], ["Error", "22P02", "/api/y", undefined]);
    assert.ok(!failing.lines.join("\n").includes("CANARY") && !failing.lines.join("\n").includes(victim), "neither the message nor the named trace is logged");
  } finally {
    if (previous === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = previous;
  }
});

test("a quiet route's success is debug, its failure is not; a 5xx is an error; a throw is logged as 500 and goes on to Next", async () => {
  const logs = captureLogs({ level: "debug" });
  await logs.run(async () => {
    const quiet = await health(new Request("http://localhost:4310/api/health"));
    assert.equal(quiet.status, 200);
    assert.match(quiet.headers.get(TRACE_HEADER) ?? "", /^[0-9a-f]{32}$/);
    await withRequestLog(new Request("http://localhost:4310/api/x"), () => new Response(null, { status: 404 }), { quiet: true });
    await withRequestLog(new Request("http://localhost:4310/api/x"), (note) => (note.quiet(), Response.json([])));
    await withRequestLog(new Request("http://localhost:4310/api/x"), () => new Response(null, { status: 503 }));
    await assert.rejects(
      withRequestLog(new Request("http://localhost:4310/api/x"), () => {
        throw Object.assign(new Error("quoted CANARY-ROW"), { code: "23505" });
      }),
      /quoted CANARY-ROW/,
    );
  });
  assert.deepEqual(
    logs.records.map((record) => [record.severity, record.status]),
    [["DEBUG", 200], ["INFO", 404], ["DEBUG", 200], ["ERROR", 503], ["ERROR", 500]],
  );
  assert.deepEqual([logs.records[4]!.errorName, logs.records[4]!.errorCode], ["Error", "23505"]);
  assert.ok(!logs.lines.join("\n").includes("CANARY-ROW"), "a thrown error's message is not logged");
});

test("a route may name its own pattern (the path is then left out) and set its line's level, but never below error for a 5xx", async () => {
  const logs = captureLogs({ level: "debug" });
  const looked = "lookup-CANARY-1234";
  await logs.run(async () => {
    await withRequestLog(new Request(`http://localhost:4310/api/ops/trace/${looked}`), (note) => (note.level("warn"), new Response(null, { status: 401 })), { route: "/api/ops/trace/[id]" });
    await withRequestLog(new Request("http://localhost:4310/api/ops/status"), (note) => (note.level("debug"), new Response(null, { status: 404 })), { route: "/api/ops/status" });
    await withRequestLog(new Request("http://localhost:4310/api/ops/status"), (note) => (note.level("debug"), new Response(null, { status: 503 })), { route: "/api/ops/status" });
  });
  assert.deepEqual(
    logs.records.map((record) => [record.severity, record.route, record.path, record.status]),
    [["WARNING", "/api/ops/trace/[id]", undefined, 401], ["DEBUG", "/api/ops/status", undefined, 404], ["ERROR", "/api/ops/status", undefined, 503]],
  );
  assert.ok(!logs.lines.join("\n").includes(looked), "the id in the path is never logged");
});

test("a response whose headers cannot change still names the trace, and a request inside a logged request adds notes, not a line", async () => {
  const logs = captureLogs();
  const redirect = await logs.run(() =>
    withRequestLog(new Request("http://localhost:4310/api/a"), async (note) => {
      const inner = await withRequestLog(new Request("http://localhost:4310/api/b"), async (innerNote) => {
        innerNote({ inner: true });
        return Response.redirect("http://localhost:4310/elsewhere", 302);
      });
      note({ outer: true });
      return inner;
    }),
  );
  assert.equal(redirect.status, 302);
  assert.match(redirect.headers.get(TRACE_HEADER) ?? "", /^[0-9a-f]{32}$/);
  assert.equal(redirect.headers.get("location"), "http://localhost:4310/elsewhere");
  assert.deepEqual(logs.records.map((record) => [record.event, record.route, record.inner, record.outer]), [["http.request", "/api/a", true, true]]);
});

test("route templates hide ids and keep words; phones are masked in any form; lengths are buckets", () => {
  assert.equal(routeTemplate(`/api/agent/memory/${ID}/confirm`), "/api/agent/memory/[id]/confirm");
  assert.equal(routeTemplate("/api/runs/12345/stop"), "/api/runs/[id]/stop");
  assert.equal(routeTemplate("/api/agent/skills/new/narration"), "/api/agent/skills/new/narration");
  assert.equal(maskPhoneNumber("+919876543321"), "+91…3321");
  assert.equal(maskPhoneNumber("919876543321"), "+91…3321");
  assert.equal(maskPhoneNumber("919876543321@s.whatsapp.net"), "+91…3321");
  assert.equal(maskPhoneNumber("+1 (202) 555-0100"), "+12…0100");
  assert.equal(maskPhoneNumber("12345"), "…");
  assert.equal(maskPhoneNumber(undefined), "…");
  assert.deepEqual([0, 1, 20, 21, 100, 101, 500, 2000, 2001].map(lengthBucket), ["0", "1-20", "1-20", "21-100", "21-100", "101-500", "101-500", "501-2000", "2000+"]);
});

test("sign-in is logged by outcome with the phone masked, never the password or the session token", async () => {
  const phones = ["+12025550100", "+12025550101"];
  process.chdir(temp);
  try {
    await auth.provisionTestUsers(phones);
  } finally {
    process.chdir(cwd);
  }
  const credentials = JSON.parse(await readFile(auth.credentialsPath, "utf8")) as { phone: string; password: string }[];
  const post = (body: unknown) =>
    new Request("http://localhost:4310/api/auth/login", { method: "POST", headers: { origin: "http://localhost:4310", "content-type": "application/json" }, body: JSON.stringify(body) });
  const logs = captureLogs();
  const ok = await logs.run(() => login(post(credentials[0])));
  const wrong = await logs.run(() => login(post({ phone: credentials[0]!.phone, password: credentials[1]!.password })));
  const malformed = await logs.run(() => login(post({ phone: "+12025550100" })));
  assert.deepEqual([ok.status, wrong.status, malformed.status], [200, 401, 400]);
  const lines = logs.named("auth.login");
  assert.deepEqual(lines.map((line) => [line.outcome, line.phone ?? null]), [["ok", "+12…0100"], ["invalid", "+12…0100"], ["invalid", null]]);
  assert.equal(typeof lines[0]!.userId, "string");
  assert.deepEqual(logs.named("http.request").map((line) => line.status), [200, 401, 400]);
  const everything = logs.lines.join("\n");
  const cookie = ok.headers.get("set-cookie") ?? "";
  const token = /=([^;]+)/.exec(cookie)?.[1] ?? "";
  assert.ok(token.length > 10, "a session cookie was set");
  for (const secret of [credentials[0]!.password, credentials[1]!.password, token, "+12025550100", "2025550100"]) assert.ok(!everything.includes(secret), "nothing secret or unmasked is logged");
});
