import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentApiError, errorMessage, isAbort, isStale, request, skillPath } from "../app/components/agent/client";

type Call = { path: string; init: RequestInit };

/** A fetch that answers with `respond` and remembers what it was asked. */
function fake(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call = { path: String(input), init };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetcher, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function failure(promise: Promise<unknown>): Promise<AgentApiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AgentApiError, `expected an AgentApiError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the request to fail");
}

test("a GET returns the parsed body and is never cached", async () => {
  const { fetcher, calls } = fake(() => json({ skills: [] }));
  assert.deepEqual(await request("/api/agent/skills", {}, fetcher), { skills: [] });
  assert.equal(calls[0]!.init.method, "GET");
  assert.equal(calls[0]!.init.cache, "no-store");
  assert.equal(calls[0]!.init.body, undefined);
  assert.equal(calls[0]!.init.headers, undefined);
});

test("a JSON body is sent as JSON, a form is sent as multipart without a hand-set content type", async () => {
  const { fetcher, calls } = fake(() => json({ ok: true }, 201));
  await request("/api/agent/skills", { method: "POST", json: { title: "T", goal: "G" } }, fetcher);
  assert.equal(calls[0]!.init.method, "POST");
  assert.deepEqual(calls[0]!.init.headers, { "content-type": "application/json" });
  assert.equal(calls[0]!.init.body, JSON.stringify({ title: "T", goal: "G" }));

  const form = new FormData();
  form.append("audio", new Blob(["x"], { type: "audio/webm" }), "n.webm");
  await request("/api/agent/skills/new/narration", { method: "POST", form }, fetcher);
  assert.equal(calls[1]!.init.body, form);
  assert.equal(calls[1]!.init.headers, undefined, "the browser sets the multipart boundary");
});

test("a POST with no body sends none", async () => {
  const { fetcher, calls } = fake(() => json({ connection: {} }, 201));
  await request("/api/agent/connections", { method: "POST" }, fetcher);
  assert.equal(calls[0]!.init.body, undefined);
  assert.equal(calls[0]!.init.headers, undefined);
});

test("an empty success body is undefined, and a success that is not JSON is refused", async () => {
  assert.equal(await request("/x", { method: "DELETE" }, fake(() => new Response(null, { status: 204 })).fetcher), undefined);
  const error = await failure(request("/x", {}, fake(() => new Response("<html>oops</html>", { status: 200 })).fetcher));
  assert.equal(error.code, "bad_response");
});

test("an error answer keeps its message, code and status", async () => {
  const { fetcher } = fake(() => json({ error: "Version 2 did not approve other@example.test as a recipient.", code: "invalid_request" }, 400));
  const error = await failure(request("/api/agent/skills/1/activation", { method: "POST", json: {} }, fetcher));
  assert.equal(error.status, 400);
  assert.equal(error.code, "invalid_request");
  assert.equal(error.message, "Version 2 did not approve other@example.test as a recipient.");
  assert.equal(errorMessage(error), error.message);
});

test("a signed-out answer (error only, no code) gets the signed_out code", async () => {
  const error = await failure(request("/api/agent", {}, fake(() => json({ error: "Sign in to continue." }, 401)).fetcher));
  assert.equal(error.status, 401);
  assert.equal(error.code, "signed_out");
  assert.equal(error.message, "Sign in to continue.");
});

test("platform_not_configured carries what the deployment can do", async () => {
  const platform = { configured: false, sharedAddress: null, outboundDisabled: false, gmailAvailable: false, narrationAvailable: false, isOperator: false };
  const error = await failure(request("/api/agent", {}, fake(() => json({ error: "Not configured.", code: "platform_not_configured", platform }, 503)).fetcher));
  assert.equal(error.status, 503);
  assert.equal(error.code, "platform_not_configured");
  assert.deepEqual(error.platform, platform);
});

test("an error that is not JSON still reads as a sentence", async () => {
  const cases: [number, RegExp][] = [
    [401, /Sign in/],
    [403, /from the app/],
    [404, /could not be found/],
    [413, /too large/],
    [502, /our side/],
    [418, /request failed/],
  ];
  for (const [status, words] of cases) {
    const error = await failure(request("/x", {}, fake(() => new Response("Bad gateway", { status })).fetcher));
    assert.equal(error.status, status);
    assert.match(error.message, words, String(status));
    assert.equal(error.platform, undefined);
  }
});

test("a network failure and a timeout are told apart from a refusal", async () => {
  const down = await failure(request("/x", {}, (async () => { throw new TypeError("fetch failed"); }) as typeof fetch));
  assert.equal(down.code, "network");
  assert.equal(down.status, 0);

  const hang = (async (_input: unknown, init: RequestInit = {}) =>
    new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  // Node does not keep the process alive for AbortSignal.timeout, so hold the event loop open while the request waits.
  const keepAlive = setInterval(() => undefined, 1000);
  try {
    const slow = await failure(request("/x", { timeoutMs: 20 }, hang));
    assert.equal(slow.code, "timeout");
  } finally {
    clearInterval(keepAlive);
  }
});

test("a request the caller cancelled stays a cancellation", async () => {
  const controller = new AbortController();
  const hang = (async (_input: unknown, init: RequestInit = {}) =>
    new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  const pending = request("/x", { signal: controller.signal }, hang);
  controller.abort();
  await assert.rejects(pending, (error) => isAbort(error) && !(error instanceof AgentApiError));
});

test("errorMessage falls back for anything that is not an API error", () => {
  assert.equal(errorMessage(new Error("internal detail")), "Something went wrong. Try again.");
  assert.equal(errorMessage("nope", "Could not load."), "Could not load.");
  assert.equal(errorMessage(new AgentApiError(404, "not_found", "That could not be found.")), "That could not be found.");
});

test("isStale is for conflicts the owner fixes by reloading", () => {
  assert.equal(isStale(new AgentApiError(409, "stale_approval", "x")), true);
  assert.equal(isStale(new AgentApiError(409, "invalid_state", "x")), true);
  assert.equal(isStale(new AgentApiError(409, "conflict", "x")), true);
  assert.equal(isStale(new AgentApiError(409, "invalid_proposal", "x")), false);
  assert.equal(isStale(new AgentApiError(404, "stale_approval", "x")), false);
  assert.equal(isStale(new Error("x")), false);
});

test("skillPath puts the id in the path safely", () => {
  assert.equal(skillPath("abc"), "/api/agent/skills/abc");
  assert.equal(skillPath("abc", "/research"), "/api/agent/skills/abc/research");
  assert.equal(skillPath("a/b?c"), "/api/agent/skills/a%2Fb%3Fc");
  assert.equal(skillPath("new", "/narration"), "/api/agent/skills/new/narration");
});
