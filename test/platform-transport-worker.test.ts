import assert from "node:assert/strict";
import { test } from "node:test";
import * as v from "valibot";
import { SendBody } from "../lib/platform/contracts";
import { sha256Hex } from "../lib/platform/digest";
import { SIGNING_HEADERS, verifyRequest } from "../lib/platform/mail/signing";
import { CloudflareRestTransport, CloudflareWorkerTransport, createTransport, FakeTransport } from "../lib/platform/transport";
import { readResponseText, type MailMessage } from "../lib/platform/transport/types";

const SECRET = "worker-transport-test-secret-0123456789abcdef";
const KEY_ID = "send-test";
const URL_ = "https://email.example.workers.dev/send";

const message = (overrides: Partial<MailMessage> = {}): MailMessage => ({
  effectKey: sha256Hex("effect"),
  from: "agent@agents.example.com",
  to: "finance@example.com",
  subject: "Fwd: Invoice 42",
  text: "Please find the invoice.",
  ...overrides,
});

type Captured = { url: string; init: RequestInit };

/** A fetch that records the request and answers with the given response, or throws. */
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
const transportWith = (fetchImpl: typeof fetch, extra: { timeoutMs?: number } = {}) =>
  new CloudflareWorkerTransport({ url: URL_, keyId: KEY_ID, secret: SECRET, fetch: fetchImpl, ...extra });
const signal = () => new AbortController().signal;

test("the Worker transport POSTs a signed SendBody that the Worker's verifier accepts", async () => {
  const { fetch, requests } = fakeFetch(respond(200, { accepted: true, messageId: "<abc@agents.example.com>" }));
  const outcome = await transportWith(fetch).send(message(), signal());
  assert.deepEqual(outcome, { status: "accepted", providerMessageId: "<abc@agents.example.com>" });

  assert.equal(requests.length, 1);
  const { url, init } = requests[0]!;
  assert.equal(url, URL_);
  assert.equal(init.method, "POST");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("content-type"), "application/json");
  const body = init.body as string;
  assert.deepEqual(v.parse(SendBody, JSON.parse(body)), { v: 1, ...message() });

  const verified = await verifyRequest({ keys: { [KEY_ID]: SECRET }, method: "POST", pathname: "/send", headers, body });
  assert.deepEqual(verified, { ok: true, keyId: KEY_ID });
  assert.ok(headers.get(SIGNING_HEADERS.signature));
});

test("the signature covers the pathname of the configured URL, so a Worker mounted elsewhere still verifies", async () => {
  const { fetch, requests } = fakeFetch(respond(200, { accepted: true, messageId: null }));
  const transport = new CloudflareWorkerTransport({ url: "https://example.org/mail/send", keyId: KEY_ID, secret: SECRET, fetch });
  await transport.send(message(), signal());
  const { init } = requests[0]!;
  const ok = await verifyRequest({ keys: { [KEY_ID]: SECRET }, method: "POST", pathname: "/mail/send", headers: new Headers(init.headers), body: init.body as string });
  assert.equal(ok.ok, true);
  const wrong = await verifyRequest({ keys: { [KEY_ID]: SECRET }, method: "POST", pathname: "/send", headers: new Headers(init.headers), body: init.body as string });
  assert.deepEqual(wrong, { ok: false, reason: "bad_signature" });
});

test("a 200 without a message id still counts as accepted, with no provider id", async () => {
  for (const body of [{ accepted: true }, { accepted: true, messageId: null }]) {
    const outcome = await transportWith(fakeFetch(respond(200, body)).fetch).send(message(), signal());
    assert.deepEqual(outcome, { status: "accepted", providerMessageId: null });
  }
});

test("a 200 that does not say accepted is unknown, never accepted", async () => {
  for (const body of ["", "<html>ok</html>", { accepted: false }, { ok: true }, []]) {
    const outcome = await transportWith(fakeFetch(respond(200, body)).fetch).send(message(), signal());
    assert.equal(outcome.status, "unknown", JSON.stringify(body));
  }
});

test("a 4xx with { accepted: false } is a permanent rejection carrying the Worker's reason", async () => {
  for (const status of [400, 401, 413]) {
    const outcome = await transportWith(fakeFetch(respond(status, { accepted: false, error: "from must be the agent address" })).fetch).send(message(), signal());
    assert.equal(outcome.status, "rejected");
    assert.ok(outcome.status === "rejected" && outcome.permanent && outcome.acceptedByProvider === undefined, "the Worker refused before sending, so nothing was accepted");
    assert.match(outcome.status === "rejected" ? outcome.error : "", new RegExp(`${status}.*from must be the agent address`));
  }
});

test("a 4xx without { accepted: false } (an edge or proxy answer) is unknown", async () => {
  for (const response of [respond(403, "Forbidden"), respond(429, { error: "slow down" }), respond(404, "<html>")]) {
    const outcome = await transportWith(fakeFetch(response).fetch).send(message(), signal());
    assert.equal(outcome.status, "unknown", String(response.status));
  }
});

test("5xx, including the Worker's own 502 after a failed binding call, is unknown and keeps the Worker's error text", async () => {
  const outcome = await transportWith(fakeFetch(respond(502, { accepted: false, error: "The send failed: destination not verified" })).fetch).send(message(), signal());
  assert.equal(outcome.status, "unknown");
  assert.match(outcome.status === "unknown" ? outcome.error : "", /502.*destination not verified/);
  for (const status of [500, 503, 504]) {
    assert.equal((await transportWith(fakeFetch(respond(status, "bad")).fetch).send(message(), signal())).status, "unknown", String(status));
  }
});

test("a network error is unknown", async () => {
  const outcome = await transportWith(fakeFetch(new TypeError("fetch failed")).fetch).send(message(), signal());
  assert.deepEqual(outcome, { status: "unknown", error: "network error: TypeError: fetch failed" });
});

test("a timeout is unknown and the request carries an abort signal that fires", async () => {
  let seen: AbortSignal | undefined;
  const hanging = (async (_input: unknown, init?: RequestInit) => {
    seen = init?.signal ?? undefined;
    const abort = init?.signal;
    await new Promise((_resolve, reject) => {
      if (abort?.aborted) reject(abort.reason);
      abort?.addEventListener("abort", () => reject(abort.reason), { once: true });
    });
    return new Response();
  }) as typeof fetch;
  const outcome = await transportWith(hanging, { timeoutMs: 30 }).send(message(), signal());
  assert.deepEqual(outcome, { status: "unknown", error: "the request timed out" });
  assert.ok(seen?.aborted);
});

test("the caller's abort signal stops the request and is reported as such", async () => {
  const hanging = (async (_input: unknown, init?: RequestInit) => {
    const abort = init?.signal;
    await new Promise((_resolve, reject) => {
      if (abort?.aborted) reject(abort.reason);
      abort?.addEventListener("abort", () => reject(abort.reason), { once: true });
    });
    return new Response();
  }) as typeof fetch;
  const controller = new AbortController();
  const pending = transportWith(hanging, { timeoutMs: 10_000 }).send(message(), controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { status: "unknown", error: "the request was aborted by the caller" });
});

test("a message that is not a valid send body is rejected permanently before any request is made", async () => {
  const { fetch, requests } = fakeFetch(respond(200, { accepted: true }));
  const outcome = await transportWith(fetch).send(message({ to: "not an address", effectKey: "short" }), signal());
  assert.equal(outcome.status, "rejected");
  assert.ok(outcome.status === "rejected" && outcome.permanent && outcome.acceptedByProvider === undefined);
  assert.equal(requests.length, 0);
});

test("redirects are not followed, so a signed request never leaves for another host", async () => {
  const { fetch, requests } = fakeFetch(respond(200, { accepted: true }));
  await transportWith(fetch).send(message(), signal());
  assert.equal(requests[0]!.init.redirect, "error");
});

test("the constructor refuses a URL that is not http or https", () => {
  assert.throws(() => new CloudflareWorkerTransport({ url: "ftp://example.com/send", keyId: KEY_ID, secret: SECRET }), /http or https/);
  assert.throws(() => new CloudflareWorkerTransport({ url: "not a url", keyId: KEY_ID, secret: SECRET }));
});

test("readResponseText cuts an oversized body at 64 KiB", async () => {
  const text = await readResponseText(new Response("x".repeat(200_000)));
  assert.equal(text.length, 64 * 1024);
});

// ---------------------------------------------------------------------------------------------------------------
// createTransport

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const CLEAN = {
  AQD_MAIL_TRANSPORT: undefined,
  AQD_EMAIL_SEND_URL: undefined,
  AQD_EMAIL_SEND_SECRET: undefined,
  AQD_EMAIL_SEND_KEY_ID: undefined,
  CLOUDFLARE_EMAIL_API_TOKEN: undefined,
  CLOUDFLARE_ACCOUNT_ID: undefined,
};

test("createTransport defaults to the fake transport", async () => {
  await withEnv(CLEAN, () => {
    const transport = createTransport();
    assert.ok(transport instanceof FakeTransport);
    assert.equal(transport.kind, "fake");
  });
});

test("createTransport builds the Worker transport from the environment and signs with its credential", async () => {
  await withEnv({ ...CLEAN, AQD_MAIL_TRANSPORT: "cloudflare-worker", AQD_EMAIL_SEND_URL: URL_, AQD_EMAIL_SEND_SECRET: SECRET, AQD_EMAIL_SEND_KEY_ID: KEY_ID }, async () => {
    const { fetch, requests } = fakeFetch(respond(200, { accepted: true, messageId: "<id@example.com>" }));
    const transport = createTransport({ fetch });
    assert.ok(transport instanceof CloudflareWorkerTransport);
    assert.equal(transport.kind, "cloudflare-worker");
    assert.deepEqual(await transport.send(message(), signal()), { status: "accepted", providerMessageId: "<id@example.com>" });
    assert.equal(new Headers(requests[0]!.init.headers).get(SIGNING_HEADERS.keyId), KEY_ID);
  });
});

test("createTransport builds the REST transport from the environment", async () => {
  await withEnv({ ...CLEAN, AQD_MAIL_TRANSPORT: "cloudflare-rest", CLOUDFLARE_EMAIL_API_TOKEN: "token-123", CLOUDFLARE_ACCOUNT_ID: "abc123" }, async () => {
    const { fetch, requests } = fakeFetch(respond(200, { success: true, errors: [], messages: [], result: { message_id: "<m@example.com>", delivered: ["finance@example.com"], permanent_bounces: [], queued: [] } }));
    const transport = createTransport({ fetch });
    assert.ok(transport instanceof CloudflareRestTransport);
    assert.equal((await transport.send(message(), signal())).status, "accepted");
    assert.equal(requests[0]!.url, "https://api.cloudflare.com/client/v4/accounts/abc123/email/sending/send");
  });
});

test("createTransport honors an explicit kind over the environment", async () => {
  await withEnv({ ...CLEAN, AQD_MAIL_TRANSPORT: "cloudflare-worker" }, () => {
    assert.ok(createTransport({ kind: "fake" }) instanceof FakeTransport);
  });
});

test("createTransport names the missing variable and never its value", async () => {
  await withEnv({ ...CLEAN, AQD_MAIL_TRANSPORT: "cloudflare-worker", AQD_EMAIL_SEND_URL: URL_, AQD_EMAIL_SEND_KEY_ID: KEY_ID, AQD_EMAIL_SEND_SECRET: "too-short" }, () => {
    assert.throws(() => createTransport(), (error: Error) => /AQD_EMAIL_SEND_SECRET/.test(error.message) && !error.message.includes("too-short"));
  });
  await withEnv({ ...CLEAN, AQD_MAIL_TRANSPORT: "cloudflare-rest" }, () => {
    assert.throws(() => createTransport(), /CLOUDFLARE_EMAIL_API_TOKEN/);
  });
  await withEnv({ ...CLEAN, AQD_MAIL_TRANSPORT: "carrier-pigeon" }, () => {
    assert.throws(() => createTransport(), /AQD_MAIL_TRANSPORT/);
  });
});
