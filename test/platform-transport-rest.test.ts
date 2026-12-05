import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Hex } from "../lib/platform/digest";
import { CloudflareRestTransport } from "../lib/platform/transport";
import type { MailMessage, SendOutcome } from "../lib/platform/transport/types";

const TOKEN = "cf-token-test-value";
const ACCOUNT = "0123456789abcdef0123456789abcdef";

const message = (overrides: Partial<MailMessage> = {}): MailMessage => ({
  effectKey: sha256Hex("effect"),
  from: "agent@agents.example.com",
  to: "finance@example.com",
  subject: "Fwd: Invoice 42",
  text: "Please find the invoice.",
  ...overrides,
});

type Captured = { url: string; init: RequestInit };

function fakeFetch(answer: Response | Error | (() => Promise<Response>)): { fetch: typeof fetch; requests: Captured[] } {
  const requests: Captured[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init: init ?? {} });
    if (answer instanceof Error) throw answer;
    if (typeof answer === "function") return answer();
    return answer.clone();
  };
  return { fetch: impl as typeof fetch, requests };
}

const respond = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const success = (result: Record<string, unknown>) => ({ success: true, errors: [], messages: [], result });
const failure = (code: number, text: string) => ({ success: false, errors: [{ code, message: `email.sending.error.${text}` }], messages: [], result: null });
const send = (fetchImpl: typeof fetch, input: MailMessage = message(), extra: { timeoutMs?: number } = {}, signal = new AbortController().signal): Promise<SendOutcome> =>
  new CloudflareRestTransport({ apiToken: TOKEN, accountId: ACCOUNT, fetch: fetchImpl, ...extra }).send(input, signal);

test("the REST transport posts the documented body and stores the returned message id", async () => {
  const { fetch, requests } = fakeFetch(respond(200, success({ message_id: "<abc123@agents.example.com>", delivered: ["finance@example.com"], permanent_bounces: [], queued: [] })));
  const outcome = await send(fetch);
  assert.deepEqual(outcome, { status: "accepted", providerMessageId: "<abc123@agents.example.com>" });

  assert.equal(requests.length, 1);
  const { url, init } = requests[0]!;
  assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/email/sending/send`);
  assert.equal(init.method, "POST");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
  assert.equal(headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(init.body as string), {
    from: "agent@agents.example.com",
    to: "finance@example.com",
    subject: "Fwd: Invoice 42",
    text: "Please find the invoice.",
    headers: { "X-AQD-Effect": sha256Hex("effect") },
  });
});

test("a queued receipt counts as accepted, and a missing message id is stored as null", async () => {
  const queued = await send(fakeFetch(respond(200, success({ message_id: "<q@example.com>", delivered: [], permanent_bounces: [], queued: ["finance@example.com"] }))).fetch);
  assert.deepEqual(queued, { status: "accepted", providerMessageId: "<q@example.com>" });
  const bare = await send(fakeFetch(respond(200, success({ delivered: ["finance@example.com"] }))).fetch);
  assert.deepEqual(bare, { status: "accepted", providerMessageId: null });
});

test("a permanent bounce or a suppressed recipient in a 200 is a permanent rejection after the provider accepted the request", async () => {
  const bounced = await send(fakeFetch(respond(200, success({ message_id: "<b@example.com>", delivered: [], permanent_bounces: ["Finance@Example.com"], queued: [] }))).fetch);
  assert.equal(bounced.status, "rejected");
  assert.ok(bounced.status === "rejected" && bounced.permanent && bounced.acceptedByProvider === true && /bounce/.test(bounced.error));
  const suppressed = await send(fakeFetch(respond(200, success({ delivered: [], suppressed_recipients: ["finance@example.com"] }))).fetch);
  assert.ok(suppressed.status === "rejected" && suppressed.permanent && suppressed.acceptedByProvider === true && /suppressed/.test(suppressed.error));
});

test("a bounce for some other address does not reject this send", async () => {
  const outcome = await send(fakeFetch(respond(200, success({ message_id: "<m@example.com>", delivered: ["finance@example.com"], permanent_bounces: ["other@example.com"] }))).fetch);
  assert.equal(outcome.status, "accepted");
});

test("a 200 that is not a success envelope is unknown", async () => {
  for (const body of ["", "<html>", { success: false, errors: [] }, { success: true }, { success: true, result: null }]) {
    assert.equal((await send(fakeFetch(respond(200, body)).fetch)).status, "unknown", JSON.stringify(body));
  }
});

test("400, 401, 403, and 404 are permanent rejections carrying Cloudflare's error code", async () => {
  const cases: [number, number, string][] = [
    [400, 10001, "invalid_request_schema"],
    [401, 10101, "authentication.unauthorized"],
    [403, 10204, "email.sender_not_configured"],
    [404, 10000, "not_found"],
  ];
  for (const [status, code, text] of cases) {
    const outcome = await send(fakeFetch(respond(status, failure(code, text))).fetch);
    assert.equal(outcome.status, "rejected", String(status));
    assert.ok(outcome.status === "rejected" && outcome.permanent, String(status));
    assert.ok(outcome.status === "rejected" && outcome.acceptedByProvider === undefined, "a refusal is proven to precede acceptance, so its cap unit is returned");
    assert.ok(outcome.status === "rejected" && outcome.error.includes(`${status}`) && outcome.error.includes(`${code}`) && outcome.error.includes(text), outcome.status === "rejected" ? outcome.error : "");
  }
});

test("409 (sending not ready) and 429 (throttled) are rejected without being permanent: nothing was sent, so a retry is safe", async () => {
  for (const [status, code, text] of [[409, 10206, "email.sending_not_ready"], [429, 10004, "throttled"]] as const) {
    const outcome = await send(fakeFetch(respond(status, failure(code, text))).fetch);
    assert.equal(outcome.status, "rejected", String(status));
    assert.ok(outcome.status === "rejected" && !outcome.permanent && outcome.acceptedByProvider === undefined, String(status));
  }
});

test("5xx and other unexpected statuses are unknown, because Cloudflare may have accepted the message", async () => {
  for (const status of [500, 502, 503, 504, 408, 302]) {
    assert.equal((await send(fakeFetch(respond(status, failure(10002, "internal_server"))).fetch)).status, "unknown", String(status));
  }
  const outcome = await send(fakeFetch(respond(503, "<html>upstream</html>")).fetch);
  assert.deepEqual(outcome, { status: "unknown", error: "Cloudflare answered 503" });
});

test("a network error is unknown", async () => {
  const outcome = await send(fakeFetch(new TypeError("fetch failed")).fetch);
  assert.deepEqual(outcome, { status: "unknown", error: "network error: TypeError: fetch failed" });
});

test("a timeout is unknown, and the caller's abort is reported as such", async () => {
  const hanging = (async (_input: unknown, init?: RequestInit) => {
    const abort = init?.signal;
    await new Promise((_resolve, reject) => {
      if (abort?.aborted) reject(abort.reason);
      abort?.addEventListener("abort", () => reject(abort.reason), { once: true });
    });
    return new Response();
  }) as typeof fetch;
  assert.deepEqual(await send(hanging, message(), { timeoutMs: 30 }), { status: "unknown", error: "the request timed out" });
  const controller = new AbortController();
  const pending = send(hanging, message(), { timeoutMs: 10_000 }, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { status: "unknown", error: "the request was aborted by the caller" });
});

test("redirects are not followed", async () => {
  const { fetch, requests } = fakeFetch(respond(200, success({ message_id: "<m@example.com>", delivered: ["finance@example.com"] })));
  await send(fetch);
  assert.equal(requests[0]!.init.redirect, "error");
});

test("the constructor refuses a malformed account id or an empty token, and honors a base URL", async () => {
  assert.throws(() => new CloudflareRestTransport({ apiToken: TOKEN, accountId: "../evil" }), /account id/);
  assert.throws(() => new CloudflareRestTransport({ apiToken: "  ", accountId: ACCOUNT }), /token/);
  const { fetch, requests } = fakeFetch(respond(200, success({ delivered: ["finance@example.com"] })));
  await new CloudflareRestTransport({ apiToken: TOKEN, accountId: ACCOUNT, fetch, baseUrl: "http://127.0.0.1:9/client/v4/" }).send(message(), new AbortController().signal);
  assert.equal(requests[0]!.url, `http://127.0.0.1:9/client/v4/accounts/${ACCOUNT}/email/sending/send`);
});
