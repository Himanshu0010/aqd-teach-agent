import assert from "node:assert/strict";
import { test } from "node:test";
import PostalMime from "postal-mime";
import { base64Lines, buildRawMessage, encodeSubject, firstAuthenticationResults, isAddress, toBase64, validateSendBody } from "../src/message";
import { AGENT, EFFECT_KEY, NOW, sendBody } from "./fakes";

const encoder = new TextEncoder();
const head = (text: string) => encoder.encode(text);

// ---------------------------------------------------------------------------------------------------------------
// firstAuthenticationResults

test("firstAuthenticationResults returns the value of the first Authentication-Results field", () => {
  const raw = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass\r\nFrom: a@example.com\r\n\r\nbody";
  assert.equal(firstAuthenticationResults(head(raw)), "mx.cloudflare.net; spf=pass; dkim=pass");
});

test("firstAuthenticationResults ignores later fields, so a forged one further down is never read", () => {
  const raw = [
    "Authentication-Results: mx.cloudflare.net; spf=fail",
    "Received: from somewhere",
    "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
    "",
    "body",
  ].join("\r\n");
  assert.equal(firstAuthenticationResults(head(raw)), "mx.cloudflare.net; spf=fail");
});

test("firstAuthenticationResults unfolds continuation lines", () => {
  const raw = "Authentication-Results: mx.cloudflare.net;\r\n spf=pass smtp.mailfrom=alice@example.com;\r\n\tdkim=pass header.d=example.com\r\nFrom: a@example.com\r\n\r\n";
  assert.equal(firstAuthenticationResults(head(raw)), "mx.cloudflare.net; spf=pass smtp.mailfrom=alice@example.com; dkim=pass header.d=example.com");
});

test("firstAuthenticationResults matches the field name in any letter case and handles bare LF line ends", () => {
  assert.equal(firstAuthenticationResults(head("authentication-RESULTS:mx.cloudflare.net; dmarc=pass\nFrom: a@example.com\n\nbody")), "mx.cloudflare.net; dmarc=pass");
});

test("firstAuthenticationResults is null when the header block has none, even if the body mentions it", () => {
  assert.equal(firstAuthenticationResults(head("From: a@example.com\r\nSubject: hi\r\n\r\nAuthentication-Results: mx.cloudflare.net; spf=pass")), null);
  assert.equal(firstAuthenticationResults(head("")), null);
  assert.equal(firstAuthenticationResults(head("\r\nAuthentication-Results: mx.cloudflare.net")), null);
});

test("firstAuthenticationResults does not take a similarly named field or a quoted mention", () => {
  assert.equal(firstAuthenticationResults(head("X-Authentication-Results: mx.cloudflare.net; spf=pass\r\nARC-Authentication-Results: i=1; mx.cloudflare.net\r\n\r\n")), null);
});

test("firstAuthenticationResults cuts a very long value at 8192 characters", () => {
  const value = firstAuthenticationResults(head(`Authentication-Results: ${"x".repeat(20_000)}\r\n\r\n`));
  assert.equal(value?.length, 8192);
});

// ---------------------------------------------------------------------------------------------------------------
// isAddress and validateSendBody

test("isAddress accepts plain addresses and refuses anything that could carry a header", () => {
  for (const good of ["agent@agents.example.com", "first.last+tag@sub.example.org", "o'brien@example.co.uk", "A_B-C%d@Example.COM"]) {
    assert.equal(isAddress(good), true, good);
  }
  for (const bad of [
    "",
    "no-at-sign",
    "a@b",
    "a@b..com",
    ".a@example.com",
    "a..b@example.com",
    "a@example.com\r\nBcc: evil@example.com",
    "a@example.com\nBcc: evil@example.com",
    "a@example.com, b@example.com",
    "<a@example.com>",
    "Name <a@example.com>",
    '"a b"@example.com',
    "a b@example.com",
    "a@exam ple.com",
    "a@example.com;",
    "a@-example.com",
    "é@example.com",
    `${"a".repeat(65)}@example.com`,
    `a@${"b".repeat(250)}.com`,
  ]) {
    assert.equal(isAddress(bad), false, JSON.stringify(bad));
  }
  assert.equal(isAddress(undefined), false);
  assert.equal(isAddress(42), false);
});

test("validateSendBody accepts a well-formed body and returns only the known fields", () => {
  const result = validateSendBody(sendBody(), AGENT);
  assert.deepEqual(result, { ok: true, body: sendBody() });
  assert.equal(validateSendBody(sendBody({ from: "AGENT@Agents.Example.com" }), AGENT).ok, true, "the agent address matches in any letter case");
  assert.equal(validateSendBody(sendBody({ subject: "" }), AGENT).ok, true, "an empty subject is allowed");
  assert.equal(validateSendBody(sendBody({ subject: "tab\tseparated" }), AGENT).ok, true);
});

test("validateSendBody refuses a body that is not an object, has unknown fields, or has the wrong version or key", () => {
  for (const input of [null, "text", 42, [], undefined]) assert.equal(validateSendBody(input, AGENT).ok, false);
  assert.equal(validateSendBody({ ...sendBody(), extra: "x" }, AGENT).ok, false);
  assert.equal(validateSendBody(sendBody({ v: 2 }), AGENT).ok, false);
  assert.equal(validateSendBody(sendBody({ effectKey: "short" }), AGENT).ok, false);
  assert.equal(validateSendBody(sendBody({ effectKey: "A".repeat(64) }), AGENT).ok, false);
  const missing: Record<string, unknown> = sendBody();
  delete missing.text;
  assert.equal(validateSendBody(missing, AGENT).ok, false);
});

test("validateSendBody pins from to the agent address and refuses an injectable to", () => {
  assert.deepEqual(validateSendBody(sendBody({ from: "someone@example.com" }), AGENT), { ok: false, error: "from must be the agent address" });
  assert.equal(validateSendBody(sendBody({ from: `${AGENT}\r\nBcc: x@example.com` }), AGENT).ok, false);
  assert.equal(validateSendBody(sendBody({ to: "a@example.com\r\nBcc: x@example.com" }), AGENT).ok, false);
  assert.equal(validateSendBody(sendBody({ to: "a@example.com,b@example.com" }), AGENT).ok, false);
  assert.equal(validateSendBody(sendBody({ to: 7 }), AGENT).ok, false);
});

test("validateSendBody refuses a subject with line breaks or control characters, or over 600 characters", () => {
  for (const subject of ["a\r\nBcc: evil@example.com", "a\nb", "a\rb", "a\u0000b", "a\u0085b", "a\u2028b", "a\u2029b", "a\u001fb", "a\u007fb", "x".repeat(601)]) {
    assert.equal(validateSendBody(sendBody({ subject }), AGENT).ok, false, JSON.stringify(subject));
  }
  assert.equal(validateSendBody(sendBody({ subject: "x".repeat(600) }), AGENT).ok, true);
  assert.equal(validateSendBody(sendBody({ subject: 5 }), AGENT).ok, false);
});

test("validateSendBody bounds the text to 1 through 30000 characters", () => {
  assert.equal(validateSendBody(sendBody({ text: "" }), AGENT).ok, false);
  assert.equal(validateSendBody(sendBody({ text: "x".repeat(30_000) }), AGENT).ok, true);
  assert.equal(validateSendBody(sendBody({ text: "x".repeat(30_001) }), AGENT).ok, false);
  assert.equal(validateSendBody(sendBody({ text: null }), AGENT).ok, false);
});

// ---------------------------------------------------------------------------------------------------------------
// Encoding

test("toBase64 and base64Lines encode like the standard", () => {
  const bytes = encoder.encode("héllo wörld ".repeat(200));
  assert.equal(toBase64(bytes), Buffer.from(bytes).toString("base64"));
  assert.equal(toBase64(new Uint8Array(100_000).fill(255)), Buffer.alloc(100_000, 255).toString("base64"), "large input is encoded in slices");
  const lines = base64Lines(bytes);
  assert.ok(lines.endsWith("\r\n"));
  for (const line of lines.split("\r\n").slice(0, -1)) assert.ok(line.length <= 76);
  assert.equal(Buffer.from(lines.replaceAll("\r\n", ""), "base64").toString("utf8"), "héllo wörld ".repeat(200));
  assert.equal(base64Lines(new Uint8Array(0)), "");
});

test("encodeSubject passes printable ASCII through and encodes everything else as RFC 2047 words", () => {
  assert.equal(encodeSubject("Fwd: Invoice 42"), "Fwd: Invoice 42");
  assert.equal(encodeSubject(""), "");
  const encoded = encodeSubject("Rechnung für März");
  assert.match(encoded, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  const trick = encodeSubject("=?utf-8?q?trick?=");
  assert.match(trick, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/, "text that looks like an encoded word is itself encoded");
  assert.equal(Buffer.from(/\?B\?([^?]+)\?=/.exec(trick)![1]!, "base64").toString("utf8"), "=?utf-8?q?trick?=");
});

test("encodeSubject keeps every encoded word within 75 characters and never splits a character", () => {
  const subject = "日本語のとても長い件名です。".repeat(8) + "😀".repeat(30);
  const encoded = encodeSubject(subject);
  const lines = encoded.split("\r\n");
  assert.ok(lines.length > 2);
  for (const [index, line] of lines.entries()) {
    assert.ok(line.length <= 75 + (index > 0 ? 1 : 0), `line ${index} is ${line.length} characters`);
    if (index > 0) assert.ok(line.startsWith(" "), "continuation lines are folded with a leading space");
  }
  const decoded = lines
    .map((line) => /=\?UTF-8\?B\?([^?]+)\?=/.exec(line)![1]!)
    .map((payload) => Buffer.from(payload, "base64").toString("utf8"))
    .join("");
  assert.equal(decoded, subject, "each word decodes on its own, so no character was split across words");
});

// ---------------------------------------------------------------------------------------------------------------
// buildRawMessage

const build = (overrides: Record<string, unknown> = {}) => {
  const validated = validateSendBody(sendBody(overrides), AGENT);
  assert.ok(validated.ok);
  return buildRawMessage({ body: validated.body, messageId: "<id-1@agents.example.com>", date: NOW });
};

test("buildRawMessage writes the documented headers in CRLF form", () => {
  const raw = build();
  const [headerBlock, body] = raw.split("\r\n\r\n") as [string, string];
  assert.deepEqual(headerBlock.split("\r\n"), [
    `From: ${AGENT}`,
    "To: finance@example.com",
    "Subject: Fwd: Invoice 42",
    "Date: Sat, 05 Dec 2026 10:00:00 +0000",
    "Message-ID: <id-1@agents.example.com>",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    `X-AQD-Effect: ${EFFECT_KEY}`,
  ]);
  assert.equal(Buffer.from(body.replaceAll("\r\n", ""), "base64").toString("utf8"), "Please find the invoice.");
  assert.ok(!/(^|[^\r])\n/.test(raw), "every line break is CRLF");
});

test("buildRawMessage output parses back to the same subject, text, and effect header with a MIME parser", async () => {
  const text = "Grüße,\nzweite Zeile\r\ndritte Zeile\n\n— Ende";
  const parsed = await PostalMime.parse(build({ subject: "Rechnung für März 😀", text }));
  assert.equal(parsed.subject, "Rechnung für März 😀");
  assert.equal(parsed.text?.replace(/\r\n/g, "\n").trim(), text.replace(/\r\n/g, "\n").trim());
  assert.equal(parsed.from?.address, AGENT);
  assert.equal(parsed.to?.[0]?.address, "finance@example.com");
  assert.equal(parsed.messageId, "<id-1@agents.example.com>");
  assert.equal(parsed.headers.find((header) => header.key === "x-aqd-effect")?.value, EFFECT_KEY);
});

test("buildRawMessage text uses CRLF line breaks whatever the input used", () => {
  const raw = build({ text: "one\ntwo\rthree\r\nfour" });
  const decoded = Buffer.from(raw.split("\r\n\r\n")[1]!.replaceAll("\r\n", ""), "base64").toString("utf8");
  assert.equal(decoded, "one\r\ntwo\r\nthree\r\nfour");
});

test("buildRawMessage cannot be given a header by the text, since the text only ever appears as base64", () => {
  const raw = build({ text: "hello\r\nBcc: evil@example.com\r\n\r\nmore" });
  const headerBlock = raw.split("\r\n\r\n")[0]!;
  assert.ok(!headerBlock.includes("evil@example.com"));
  assert.ok(!raw.includes("evil@example.com"), "the text is encoded, so it never appears in the clear");
});
