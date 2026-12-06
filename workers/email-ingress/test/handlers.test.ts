import assert from "node:assert/strict";
import { test } from "node:test";
import PostalMime from "postal-mime";
import * as v from "valibot";
import { IngressBody, SendBody } from "../../../lib/platform/contracts";
import { handleEmail, handleFetch, MAX_DRAIN_BYTES, MAX_RAW_BYTES, MAX_SEND_BODY_BYTES, TRACE_HEADER } from "../src/handlers";
import { signRequest, verifyRequest } from "../src/signing";
import {
  AGENT,
  EFFECT_KEY,
  INGRESS_SECRET,
  INGRESS_URL,
  makeDeps,
  makeEnv,
  NOW,
  rawMail,
  sendBody,
  sha256Hex,
  signedRequest,
  inbound,
  SEND_SECRET,
} from "./fakes";

const decodeBase64 = (value: string) => Buffer.from(value, "base64");

// ---------------------------------------------------------------------------------------------------------------
// handleEmail

test("handleEmail posts a signed IngressBody that the app's contract accepts", async () => {
  const raw = rawMail();
  const message = inbound(raw, { from: "alice@example.com", to: AGENT });
  const { deps, calls } = makeDeps(200);
  assert.equal(await handleEmail(message, makeEnv(), deps), "delivered");

  assert.equal(calls.length, 1);
  const { url, init } = calls[0]!;
  assert.equal(url, INGRESS_URL);
  assert.equal(init.method, "POST");
  const body = init.body as string;
  const headers = new Headers(init.headers);
  assert.equal(headers.get("content-type"), "application/json");
  // The delivery's trace starts at the Worker: 32 hex characters, the shape the app adopts.
  assert.match(headers.get(TRACE_HEADER) ?? "", /^[0-9a-f]{32}$/);

  const parsed = v.parse(IngressBody, JSON.parse(body));
  assert.equal(parsed.v, 1);
  assert.deepEqual(parsed.envelope, { from: "alice@example.com", to: AGENT });
  assert.equal(parsed.receivedAt, NOW.toISOString());
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.rawSize, Buffer.byteLength(raw));
  assert.equal(parsed.rawSha256, sha256Hex(raw));
  assert.equal(decodeBase64(parsed.raw!).toString("utf8"), raw);
  assert.equal(parsed.cfAuthenticationResults, "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass");

  const verified = await verifyRequest({
    keys: { "ingress-test": INGRESS_SECRET },
    method: "POST",
    pathname: "/api/platform/ingress/email",
    headers,
    body,
    nowSeconds: Math.floor(NOW.getTime() / 1000),
  });
  assert.deepEqual(verified, { ok: true, keyId: "ingress-test" });
  assert.equal(message.rejections.length, 0);
});

test("handleEmail accepts any 2xx answer as success", async () => {
  for (const status of [200, 201, 202, 204]) {
    const { deps } = makeDeps(new Response(null, { status }));
    assert.equal(await handleEmail(inbound(rawMail()), makeEnv(), deps), "delivered", String(status));
  }
});

test("handleEmail reads the first Authentication-Results from the raw headers, even when a later one disagrees", async () => {
  const raw = rawMail({
    auth: "mx.cloudflare.net;\r\n spf=pass smtp.mailfrom=alice@example.com;\r\n dkim=pass header.d=example.com",
    extraHeaders: ["Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass; header.from=attacker.example"],
  });
  const { deps, calls } = makeDeps();
  await handleEmail(inbound(raw), makeEnv(), deps);
  const body = v.parse(IngressBody, JSON.parse(calls[0]!.init.body as string));
  assert.equal(body.cfAuthenticationResults, "mx.cloudflare.net; spf=pass smtp.mailfrom=alice@example.com; dkim=pass header.d=example.com");
});

test("handleEmail sends null when the message carries no Authentication-Results", async () => {
  const { deps, calls } = makeDeps();
  await handleEmail(inbound(rawMail({ auth: null })), makeEnv(), deps);
  assert.equal(v.parse(IngressBody, JSON.parse(calls[0]!.init.body as string)).cfAuthenticationResults, null);
});

test("handleEmail sends an empty message and a bounce (empty envelope sender) as valid bodies", async () => {
  const { deps, calls } = makeDeps();
  await handleEmail(inbound("", { from: "" }), makeEnv(), deps);
  const body = v.parse(IngressBody, JSON.parse(calls[0]!.init.body as string));
  assert.equal(body.rawSize, 0);
  assert.equal(body.rawSha256, sha256Hex(""));
  assert.equal(body.raw, "");
  assert.equal(body.envelope.from, "");
});

test("handleEmail reassembles a message that arrives in many small chunks", async () => {
  const raw = rawMail({ body: "line\r\n".repeat(5_000) });
  const chunks = raw.match(/[\s\S]{1,997}/g)!;
  const { deps, calls } = makeDeps();
  await handleEmail(inbound(chunks), makeEnv(), deps);
  const body = v.parse(IngressBody, JSON.parse(calls[0]!.init.body as string));
  assert.equal(decodeBase64(body.raw!).toString("utf8"), raw);
  assert.equal(body.rawSha256, sha256Hex(raw));
});

test("handleEmail sends a message of exactly 512 KiB whole, and one byte more as truncated", async () => {
  const exact = new Uint8Array(MAX_RAW_BYTES).fill(0x61);
  const over = new Uint8Array(MAX_RAW_BYTES + 1).fill(0x61);

  const whole = makeDeps();
  await handleEmail(inbound(exact), makeEnv(), whole.deps);
  const sentWhole = v.parse(IngressBody, JSON.parse(whole.calls[0]!.init.body as string));
  assert.equal(sentWhole.truncated, false);
  assert.equal(sentWhole.rawSize, MAX_RAW_BYTES);

  const cut = makeDeps();
  await handleEmail(inbound(over), makeEnv(), cut.deps);
  const sentCut = v.parse(IngressBody, JSON.parse(cut.calls[0]!.init.body as string));
  assert.equal(sentCut.truncated, true);
  assert.equal(sentCut.rawSize, MAX_RAW_BYTES + 1);
});

test("handleEmail sends an oversize message as raw null and truncated, hashes every byte, and drains the stream", async () => {
  const head = `${rawMail({ auth: "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass" }).split("\r\n\r\n")[0]}\r\n\r\n`;
  const filler = "x".repeat(1000);
  const lines = Array.from({ length: 700 }, () => `${filler}\r\n`);
  const chunks = [head, ...lines];
  const whole = chunks.join("");
  assert.ok(Buffer.byteLength(whole) > MAX_RAW_BYTES);

  const message = inbound(chunks);
  const { deps, calls } = makeDeps();
  assert.equal(await handleEmail(message, makeEnv(), deps), "delivered");

  const body = v.parse(IngressBody, JSON.parse(calls[0]!.init.body as string));
  assert.equal(body.raw, null);
  assert.equal(body.truncated, true);
  assert.equal(body.rawSize, Buffer.byteLength(whole));
  assert.equal(body.rawSha256, sha256Hex(whole), "the digest covers the whole message, not the part that was kept");
  assert.equal(body.cfAuthenticationResults, "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass", "headers are still read from the start of a message that is cut");
  assert.equal(message.reads, chunks.length, "every chunk was read");
  assert.ok((calls[0]!.init.body as string).length < 4096, "no mail content goes in a truncated body");
});

test("handleEmail refuses a message past the drain limit without calling the app", async () => {
  const megabyte = new Uint8Array(1024 * 1024).fill(0x62);
  const chunks = (function* () {
    for (let index = 0; index < MAX_DRAIN_BYTES / megabyte.byteLength + 2; index++) yield megabyte;
  })();
  const message = inbound(chunks);
  const { deps, calls } = makeDeps();
  assert.equal(await handleEmail(message, makeEnv(), deps), "rejected");
  assert.equal(calls.length, 0);
  assert.equal(message.rejections.length, 1);
  assert.ok(message.cancelled, "the rest of the stream was cancelled");
  assert.ok(message.reads <= MAX_DRAIN_BYTES / megabyte.byteLength + 3, "reading stopped near the limit instead of running to the end");
});

test("handleEmail temp-fails, without a permanent rejection, when the app answers 400 or 401 because that can only be configuration drift", async () => {
  for (const status of [400, 401]) {
    const message = inbound(rawMail());
    const { deps } = makeDeps(status);
    await assert.rejects(handleEmail(message, makeEnv(), deps), new RegExp(`answered ${status}`), String(status));
    assert.deepEqual(message.rejections, [], `${status} must not bounce the sender`);
  }
});

test("handleEmail throws, without rejecting, for every other answer so Cloudflare temp-fails the SMTP transaction", async () => {
  for (const status of [400, 401, 500, 502, 503, 504, 429, 403, 404, 408, 302]) {
    const message = inbound(rawMail());
    const { deps } = makeDeps(status);
    await assert.rejects(handleEmail(message, makeEnv(), deps), /answered \d+/, String(status));
    assert.deepEqual(message.rejections, [], `${status} must not become a permanent rejection`);
  }
});

test("handleEmail throws on a network error and on an unreadable stream, without rejecting", async () => {
  const message = inbound(rawMail());
  await assert.rejects(handleEmail(message, makeEnv(), makeDeps(new TypeError("fetch failed")).deps), /fetch failed/);
  assert.deepEqual(message.rejections, []);

  const broken = inbound("x");
  const failing = new ReadableStream<Uint8Array>({
    pull() {
      throw new Error("stream broke");
    },
  });
  Object.defineProperty(broken, "raw", { value: failing });
  const { deps, calls } = makeDeps();
  await assert.rejects(handleEmail(broken, makeEnv(), deps), /stream broke/);
  assert.equal(calls.length, 0);
  assert.deepEqual(broken.rejections, []);
});

test("handleEmail throws when the Worker is not configured to reach the app", async () => {
  for (const missing of ["INGRESS_URL", "INGRESS_KEY_ID", "INGRESS_SECRET"] as const) {
    const { deps, calls } = makeDeps();
    await assert.rejects(handleEmail(inbound(rawMail()), makeEnv({ [missing]: "" }), deps), /INGRESS_URL, INGRESS_KEY_ID, or INGRESS_SECRET/);
    assert.equal(calls.length, 0);
  }
});

test("handleEmail does not follow redirects and bounds the wait for a slow app", async () => {
  const { deps, calls } = makeDeps();
  await handleEmail(inbound(rawMail()), makeEnv(), deps);
  assert.equal(calls[0]!.init.redirect, "manual");
  assert.ok(calls[0]!.init.signal instanceof AbortSignal);
});

// ---------------------------------------------------------------------------------------------------------------
// handleFetch: routing

test("GET /health answers 200", async () => {
  const response = await handleFetch(new Request("https://worker.example/health"), makeEnv(), makeDeps().deps);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test("every other method and path answers 404", async () => {
  const { deps } = makeDeps();
  for (const [method, path] of [["GET", "/send"], ["POST", "/health"], ["GET", "/"], ["POST", "/"], ["POST", "/other"], ["DELETE", "/send"], ["GET", "/health/extra"], ["POST", "/send/extra"]] as const) {
    const response = await handleFetch(new Request(`https://worker.example${path}`, { method, body: method === "POST" ? "{}" : undefined }), makeEnv(), deps);
    assert.equal(response.status, 404, `${method} ${path}`);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// handleFetch: POST /send

const post = async (body: unknown, options: Parameters<typeof signedRequest>[1] = {}, env = makeEnv()) => {
  const response = await handleFetch(await signedRequest(typeof body === "string" ? body : JSON.stringify(body), options), env, makeDeps().deps);
  return { response, env, json: (await response.json()) as Record<string, unknown> };
};

test("POST /send verifies the signature, builds the message, sends it once, and answers accepted with a message id", async () => {
  const { response, env, json } = await post(sendBody());
  assert.equal(response.status, 200);
  assert.equal(json.accepted, true);
  assert.match(json.messageId as string, /^<[0-9a-f-]{36}@agents\.example\.com>$/);

  assert.equal(env.sent.length, 1);
  const sent = env.sent[0]!;
  assert.equal(sent.from, AGENT);
  assert.equal(sent.to, "finance@example.com");
  const parsed = await PostalMime.parse(sent.raw);
  assert.equal(parsed.subject, "Fwd: Invoice 42");
  assert.equal(parsed.text?.trim(), "Please find the invoice.");
  assert.equal(parsed.messageId, json.messageId);
  assert.equal(parsed.headers.find((header) => header.key === "x-aqd-effect")?.value, EFFECT_KEY);
  assert.equal(parsed.date, NOW.toISOString());
  assert.ok(/text\/plain/.test(parsed.headers.find((header) => header.key === "content-type")?.value ?? ""));
});

test("POST /send answers with the message id the binding reports when it reports one", async () => {
  const env = makeEnv({ SEND_EMAIL: { send: async () => ({ messageId: "<from-cloudflare@example.com>" }) } });
  const { json } = await post(sendBody(), {}, env);
  assert.deepEqual(json, { accepted: true, messageId: "<from-cloudflare@example.com>" });
});

test("POST /send accepts exactly the body the app's SendBody contract produces", async () => {
  const body = v.parse(SendBody, { v: 1, effectKey: EFFECT_KEY, from: AGENT, to: "Finance@Example.com", subject: "Fwd: Invoice 42", text: "Hello" });
  const { response, env } = await post(body);
  assert.equal(response.status, 200);
  assert.equal(env.sent[0]!.to, "finance@example.com");
});

test("POST /send encodes a non-ASCII subject as RFC 2047 and keeps the text intact", async () => {
  const { env } = await post(sendBody({ subject: "Fwd: Rechnung für März 😀", text: "Grüße\nund Tschüss" }));
  const raw = env.sent[0]!.raw;
  assert.match(raw, /^Subject: =\?UTF-8\?B\?/m);
  assert.ok(!/[^\x00-\x7f]/.test(raw), "the message is pure ASCII on the wire");
  const parsed = await PostalMime.parse(raw);
  assert.equal(parsed.subject, "Fwd: Rechnung für März 😀");
  assert.equal(parsed.text?.replace(/\r\n/g, "\n").trim(), "Grüße\nund Tschüss");
});

test("POST /send with a signature that does not match answers 401 and sends nothing", async () => {
  for (const options of [
    { secret: "another-secret-another-secret-another-0" },
    { keyId: "unknown-key" },
    { timestamp: Math.floor(NOW.getTime() / 1000) - 3600 },
    { timestamp: Math.floor(NOW.getTime() / 1000) + 3600 },
    { sendBody: JSON.stringify(sendBody({ to: "attacker@example.com" })) },
    { signedPath: "/other" },
  ]) {
    const { response, env, json } = await post(sendBody(), options);
    assert.equal(response.status, 401, JSON.stringify(options));
    assert.equal(json.accepted, false);
    assert.equal(env.sent.length, 0, JSON.stringify(options));
  }
});

test("POST /send without signature headers, or with a mangled one, answers 401 and sends nothing", async () => {
  const env = makeEnv();
  const bare = new Request("https://worker.example/send", { method: "POST", body: JSON.stringify(sendBody()) });
  assert.equal((await handleFetch(bare, env, makeDeps().deps)).status, 401);
  const mangled = await signedRequest(JSON.stringify(sendBody()), { headers: { "x-aqd-signature": "zz".repeat(32) } });
  assert.equal((await handleFetch(mangled, env, makeDeps().deps)).status, 401);
  assert.equal(env.sent.length, 0);
});

test("POST /send verifies the signature before it parses the body", async () => {
  // A body that is not JSON, under a bad signature, is 401 (not 400): nothing about the body was looked at.
  const { response } = await post("this is not json", { secret: "another-secret-another-secret-another-0" });
  assert.equal(response.status, 401);
  // Under a good signature the same body is 400.
  const parsed = await post("this is not json");
  assert.equal(parsed.response.status, 400);
  assert.equal(parsed.env.sent.length, 0);
});

test("POST /send refuses header injection through from, to, subject, and effectKey", async () => {
  const attacks: Record<string, unknown>[] = [
    { to: "finance@example.com\r\nBcc: evil@example.com" },
    { to: "finance@example.com\nBcc: evil@example.com" },
    { to: "finance@example.com,evil@example.com" },
    { to: "finance@example.com evil@example.com" },
    { to: "<finance@example.com>" },
    { to: "Finance <finance@example.com>" },
    { from: `${AGENT}\r\nBcc: evil@example.com` },
    { from: "someone.else@example.com" },
    { from: "Agent <agent@agents.example.com>" },
    { subject: "Invoice\r\nBcc: evil@example.com" },
    { subject: "Invoice\nBcc: evil@example.com" },
    { subject: "Invoice\rBcc: evil@example.com" },
    { subject: "Invoice\u0000" },
    { effectKey: `${"a".repeat(63)}\n` },
    { effectKey: `${"a".repeat(60)}\r\nX` },
    { text: "" },
    { v: 2 },
  ];
  for (const attack of attacks) {
    const { response, env, json } = await post(sendBody(attack));
    assert.equal(response.status, 400, JSON.stringify(attack));
    assert.equal(json.accepted, false);
    assert.equal(env.sent.length, 0, JSON.stringify(attack));
  }
});

test("POST /send refuses unknown fields and a body that is not an object", async () => {
  assert.equal((await post({ ...sendBody(), bcc: "evil@example.com" })).response.status, 400);
  assert.equal((await post({ ...sendBody(), headers: { "X-Evil": "1" } })).response.status, 400);
  for (const body of ["[]", "null", '"text"', "42"]) {
    const result = await post(body);
    assert.equal(result.response.status, 400, body);
    assert.equal(result.env.sent.length, 0);
  }
});

test("POST /send refuses a body that is not valid UTF-8", async () => {
  const bytes = Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d]);
  const headers = await signRequest({ secret: SEND_SECRET, keyId: "send-test", method: "POST", pathname: "/send", body: bytes, timestamp: Math.floor(NOW.getTime() / 1000) });
  const request = new Request("https://worker.example/send", { method: "POST", headers, body: bytes });
  const env = makeEnv();
  assert.equal((await handleFetch(request, env, makeDeps().deps)).status, 400);
  assert.equal(env.sent.length, 0);
});

test("POST /send answers 413 for an oversize body, by Content-Length or by streaming, without sending", async () => {
  const env = makeEnv();
  const huge = JSON.stringify(sendBody({ text: "x".repeat(MAX_SEND_BODY_BYTES) }));
  const declared = await signedRequest(huge);
  assert.equal((await handleFetch(declared, env, makeDeps().deps)).status, 413);

  const streamed = new Request("https://worker.example/send", {
    method: "POST",
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_SEND_BODY_BYTES + 1));
        controller.close();
      },
    }),
    // @ts-expect-error duplex is required by Node for a streamed request body
    duplex: "half",
  });
  assert.equal((await handleFetch(streamed, env, makeDeps().deps)).status, 413);
  assert.equal(env.sent.length, 0);
});

test("POST /send answers 502 and records no acceptance when the binding throws, without echoing more than a short error", async () => {
  const env = makeEnv({
    SEND_EMAIL: {
      send: async () => {
        throw new Error(`destination address is not a verified address ${"x".repeat(1000)}`);
      },
    },
  });
  const { response, json } = await post(sendBody(), {}, env);
  assert.equal(response.status, 502);
  assert.equal(json.accepted, false);
  assert.match(json.error as string, /destination address is not a verified address/);
  assert.ok((json.error as string).length <= 200);
});

test("POST /send answers 500 when the Worker is not configured to send", async () => {
  for (const override of [{ SEND_SECRET: "" }, { SEND_KEY_ID: "" }, { AGENT_ADDRESS: "" }, { AGENT_ADDRESS: "not an address" }]) {
    const { response, env } = await post(sendBody(), {}, makeEnv(override));
    assert.equal(response.status, 500, JSON.stringify(override));
    assert.equal(env.sent.length, 0);
  }
});

test("POST /send never reveals why a signature failed", async () => {
  const bodies = new Set<string>();
  for (const options of [{ secret: "another-secret-another-secret-another-0" }, { keyId: "unknown-key" }, { timestamp: 1 }]) {
    bodies.add(JSON.stringify((await post(sendBody(), options)).json));
  }
  assert.equal(bodies.size, 1);
});
