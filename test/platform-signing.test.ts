import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { canonicalString, signRequest, SIGNING_HEADERS, verifyRequest } from "../lib/platform/mail/signing";

// The fixed vector below is asserted verbatim by workers/email-ingress/test as well. Do not change it without changing both.
const VECTOR = {
  secret: "aqd-test-vector-secret-0123456789abcdef",
  keyId: "ingress-2026",
  method: "POST",
  pathname: "/api/platform/ingress/email",
  timestamp: 1767225600,
  body: '{"v":1,"envelope":{"from":"alice@example.com","to":"agent@agents.example.org"}}',
  bodySha256: "b18e9d4565bc4d1bb165b9246649849c8ebd82c16a9b76338b021fa501800f13",
  canonical:
    "POST\n/api/platform/ingress/email\n1767225600\ningress-2026\nb18e9d4565bc4d1bb165b9246649849c8ebd82c16a9b76338b021fa501800f13",
  signature: "aa06ba61828e7787437c12ce6c52eb1ac0c9baa69c669cf251714b37e430a534",
} as const;

const KEYS = { [VECTOR.keyId]: VECTOR.secret, "ingress-2025": "an-older-secret-that-is-still-accepted-0000" };

const signedHeaders = (overrides: Partial<Parameters<typeof signRequest>[0]> = {}) =>
  signRequest({
    secret: VECTOR.secret,
    keyId: VECTOR.keyId,
    method: VECTOR.method,
    pathname: VECTOR.pathname,
    body: VECTOR.body,
    timestamp: VECTOR.timestamp,
    ...overrides,
  });

const verify = (headers: Headers | Record<string, string>, overrides: Partial<Parameters<typeof verifyRequest>[0]> = {}) =>
  verifyRequest({
    keys: KEYS,
    method: VECTOR.method,
    pathname: VECTOR.pathname,
    headers,
    body: VECTOR.body,
    nowSeconds: VECTOR.timestamp,
    ...overrides,
  });

// ---------------------------------------------------------------------------------------------------------------
// The algorithm, pinned by a fixed vector

test("the vector's constants agree with Node's crypto", () => {
  assert.equal(createHash("sha256").update(VECTOR.body).digest("hex"), VECTOR.bodySha256);
  assert.equal(createHmac("sha256", VECTOR.secret).update(VECTOR.canonical).digest("hex"), VECTOR.signature);
});

test("canonicalString joins method, path, timestamp, key id, and body digest with newlines", () => {
  const canonical = canonicalString({
    method: VECTOR.method,
    pathname: VECTOR.pathname,
    timestamp: String(VECTOR.timestamp),
    keyId: VECTOR.keyId,
    bodySha256: VECTOR.bodySha256,
  });
  assert.equal(canonical, VECTOR.canonical);
});

test("canonicalString takes the timestamp as a number or as the decimal string from the header", () => {
  const parts = { method: "POST", pathname: VECTOR.pathname, keyId: VECTOR.keyId, bodySha256: VECTOR.bodySha256 };
  assert.equal(canonicalString({ ...parts, timestamp: VECTOR.timestamp }), VECTOR.canonical);
  assert.equal(canonicalString({ ...parts, timestamp: String(VECTOR.timestamp) }), VECTOR.canonical);
  for (const bad of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e21]) assert.throws(() => canonicalString({ ...parts, timestamp: bad }), /timestamp/, String(bad));
});

test("canonicalString upper-cases the method", () => {
  const parts = { pathname: "/send", timestamp: "1", keyId: "k", bodySha256: VECTOR.bodySha256 };
  assert.equal(canonicalString({ ...parts, method: "post" }), canonicalString({ ...parts, method: "POST" }));
});

test("canonicalString rejects parts that could shift a newline between fields or are not what the protocol carries", () => {
  const ok = { method: "POST", pathname: "/send", timestamp: "1767225600", keyId: "key-1", bodySha256: VECTOR.bodySha256 };
  assert.doesNotThrow(() => canonicalString(ok));
  assert.throws(() => canonicalString({ ...ok, method: "PO\nST" }), /HTTP method/);
  assert.throws(() => canonicalString({ ...ok, method: "" }), /HTTP method/);
  assert.throws(() => canonicalString({ ...ok, pathname: "/send\n1" }), /pathname/);
  assert.throws(() => canonicalString({ ...ok, pathname: "/send?x=1" }), /pathname/);
  assert.throws(() => canonicalString({ ...ok, pathname: "send" }), /pathname/);
  assert.throws(() => canonicalString({ ...ok, timestamp: "1.5" }), /timestamp/);
  assert.throws(() => canonicalString({ ...ok, timestamp: "-1" }), /timestamp/);
  assert.throws(() => canonicalString({ ...ok, keyId: "key\n1" }), /key id/);
  assert.throws(() => canonicalString({ ...ok, keyId: "" }), /key id/);
  assert.throws(() => canonicalString({ ...ok, keyId: "k".repeat(65) }), /key id/);
  assert.throws(() => canonicalString({ ...ok, bodySha256: VECTOR.bodySha256.toUpperCase() }), /digest/);
  assert.throws(() => canonicalString({ ...ok, bodySha256: "abc" }), /digest/);
});

test("signRequest reproduces the fixed vector", async () => {
  assert.deepEqual(await signedHeaders(), {
    [SIGNING_HEADERS.keyId]: VECTOR.keyId,
    [SIGNING_HEADERS.timestamp]: String(VECTOR.timestamp),
    [SIGNING_HEADERS.signature]: VECTOR.signature,
  });
  assert.deepEqual(Object.keys(SIGNING_HEADERS).sort(), ["keyId", "signature", "timestamp"]);
  assert.equal(SIGNING_HEADERS.keyId, "x-aqd-key-id");
  assert.equal(SIGNING_HEADERS.timestamp, "x-aqd-timestamp");
  assert.equal(SIGNING_HEADERS.signature, "x-aqd-signature");
});

test("signRequest signs a string body as its UTF-8 bytes, the same as a Uint8Array", async () => {
  const body = '{"subject":"Rechnung für März ✓"}';
  assert.deepEqual(await signedHeaders({ body }), await signedHeaders({ body: new TextEncoder().encode(body) }));
  const canonical = canonicalString({
    method: "POST",
    pathname: VECTOR.pathname,
    timestamp: String(VECTOR.timestamp),
    keyId: VECTOR.keyId,
    bodySha256: createHash("sha256").update(body, "utf8").digest("hex"),
  });
  const expected = createHmac("sha256", VECTOR.secret).update(canonical).digest("hex");
  assert.equal((await signedHeaders({ body }))[SIGNING_HEADERS.signature], expected);
});

test("signRequest signs binary bodies and the empty body", async () => {
  const bytes = Uint8Array.from([0, 255, 10, 13, 128]);
  const headers = await signedHeaders({ body: bytes });
  assert.equal((await verify(headers, { body: bytes })).ok, true);
  const empty = await signedHeaders({ body: "" });
  assert.equal((await verify(empty, { body: "" })).ok, true);
  assert.equal((await verify(empty, { body: new Uint8Array() })).ok, true);
});

test("signRequest defaults the timestamp to the current time and accepts a lowercase method", async () => {
  const before = Math.floor(Date.now() / 1000);
  const headers = await signedHeaders({ timestamp: undefined, method: "post" });
  const after = Math.floor(Date.now() / 1000);
  const stamped = Number(headers[SIGNING_HEADERS.timestamp]);
  assert.ok(stamped >= before && stamped <= after);
  assert.deepEqual(await verify(headers, { nowSeconds: undefined }), { ok: true, keyId: VECTOR.keyId });
});

test("signRequest rejects an empty secret and an invalid timestamp or key id", async () => {
  await assert.rejects(signedHeaders({ secret: "" }), /non-empty secret/);
  await assert.rejects(signedHeaders({ timestamp: 1.5 }), /timestamp/);
  await assert.rejects(signedHeaders({ timestamp: -5 }), /timestamp/);
  await assert.rejects(signedHeaders({ timestamp: Number.NaN }), /timestamp/);
  await assert.rejects(signedHeaders({ keyId: "bad key" }), /key id/);
  await assert.rejects(signedHeaders({ pathname: "/send?x=1" }), /pathname/);
});

// ---------------------------------------------------------------------------------------------------------------
// verifyRequest

test("verifyRequest accepts the signed request from a plain header record, a Headers object, and mixed-case names", async () => {
  const headers = await signedHeaders();
  assert.deepEqual(await verify(headers), { ok: true, keyId: VECTOR.keyId });
  assert.deepEqual(await verify(new Headers(headers)), { ok: true, keyId: VECTOR.keyId });
  const shouting = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toUpperCase(), value]));
  assert.deepEqual(await verify(shouting), { ok: true, keyId: VECTOR.keyId });
  const padded = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, `  ${value} `]));
  assert.deepEqual(await verify(padded), { ok: true, keyId: VECTOR.keyId });
});

test("verifyRequest picks the secret by key id so an old key can be accepted during rotation", async () => {
  const headers = await signedHeaders({ secret: KEYS["ingress-2025"], keyId: "ingress-2025" });
  assert.deepEqual(await verify(headers), { ok: true, keyId: "ingress-2025" });
});

test("verifyRequest reports missing headers", async () => {
  const headers = await signedHeaders();
  for (const name of Object.values(SIGNING_HEADERS)) {
    const { [name]: _removed, ...rest } = headers;
    assert.deepEqual(await verify(rest), { ok: false, reason: "missing_headers" }, name);
    assert.deepEqual(await verify({ ...headers, [name]: "   " }), { ok: false, reason: "missing_headers" }, `${name} blank`);
  }
  assert.deepEqual(await verify({}), { ok: false, reason: "missing_headers" });
  assert.deepEqual(await verify(new Headers()), { ok: false, reason: "missing_headers" });
});

test("verifyRequest rejects an unknown key id, including names that exist on Object.prototype", async () => {
  const headers = await signedHeaders();
  assert.deepEqual(await verify({ ...headers, [SIGNING_HEADERS.keyId]: "other" }), { ok: false, reason: "unknown_key" });
  for (const keyId of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.deepEqual(await verify({ ...headers, [SIGNING_HEADERS.keyId]: keyId }), { ok: false, reason: "unknown_key" }, keyId);
  }
  const inherited: Record<string, string> = Object.create({ [VECTOR.keyId]: VECTOR.secret });
  assert.deepEqual(await verify(headers, { keys: inherited }), { ok: false, reason: "unknown_key" }, "a secret inherited from a prototype is not configured");
  assert.deepEqual(await verify(headers, { keys: {} }), { ok: false, reason: "unknown_key" });
  assert.deepEqual(await verify(headers, { keys: { [VECTOR.keyId]: "" } }), { ok: false, reason: "unknown_key" });
});

test("verifyRequest treats a key id that cannot be a key id as unknown, even when it was configured", async () => {
  const headers = await signedHeaders();
  assert.deepEqual(await verify({ ...headers, [SIGNING_HEADERS.keyId]: "bad key\nid" }, { keys: { "bad key\nid": VECTOR.secret } }), { ok: false, reason: "unknown_key" });
  assert.deepEqual(await verify({ ...headers, [SIGNING_HEADERS.keyId]: "k".repeat(65) }, { keys: { ["k".repeat(65)]: VECTOR.secret } }), { ok: false, reason: "unknown_key" });
});

test("verifyRequest enforces the timestamp window of 300 seconds in both directions", async () => {
  const headers = await signedHeaders();
  assert.equal((await verify(headers, { nowSeconds: VECTOR.timestamp + 300 })).ok, true);
  assert.equal((await verify(headers, { nowSeconds: VECTOR.timestamp - 300 })).ok, true);
  assert.deepEqual(await verify(headers, { nowSeconds: VECTOR.timestamp + 301 }), { ok: false, reason: "stale" });
  assert.deepEqual(await verify(headers, { nowSeconds: VECTOR.timestamp - 301 }), { ok: false, reason: "stale" });
});

test("verifyRequest honors a custom skew window", async () => {
  const headers = await signedHeaders();
  assert.deepEqual(await verify(headers, { nowSeconds: VECTOR.timestamp + 61, maxSkewSeconds: 60 }), { ok: false, reason: "stale" });
  assert.equal((await verify(headers, { nowSeconds: VECTOR.timestamp + 60, maxSkewSeconds: 60 })).ok, true);
});

test("verifyRequest treats a timestamp that is not whole seconds as stale", async () => {
  const headers = await signedHeaders();
  for (const timestamp of ["abc", "1.5", "-1", "1e9", "0x10", "99999999999999999999"]) {
    assert.deepEqual(await verify({ ...headers, [SIGNING_HEADERS.timestamp]: timestamp }), { ok: false, reason: "stale" }, timestamp);
  }
});

test("verifyRequest refuses a body over 1 MiB before hashing it, whether it arrives as a string or bytes", async () => {
  const headers = await signedHeaders();
  assert.deepEqual(await verify(headers, { body: "x".repeat(1024 * 1024 + 1) }), { ok: false, reason: "too_large" });
  assert.deepEqual(await verify(headers, { body: new Uint8Array(1024 * 1024 + 1) }), { ok: false, reason: "too_large" });
  // 400k two-byte characters are under the character cap but over the byte cap.
  assert.deepEqual(await verify(headers, { body: "é".repeat(600_000) }), { ok: false, reason: "too_large" });
});

test("verifyRequest accepts a body of exactly the cap and honors a custom cap", async () => {
  const body = "x".repeat(1024 * 1024);
  const headers = await signedHeaders({ body });
  assert.deepEqual(await verify(headers, { body }), { ok: true, keyId: VECTOR.keyId });
  const small = await signedHeaders({ body: "abcdef" });
  assert.equal((await verify(small, { body: "abcdef", maxBodyBytes: 6 })).ok, true);
  assert.deepEqual(await verify(small, { body: "abcdef", maxBodyBytes: 5 }), { ok: false, reason: "too_large" });
});

test("verifyRequest rejects a changed body, method, path, key id, or timestamp", async () => {
  const headers = await signedHeaders();
  const bad = { ok: false, reason: "bad_signature" };
  assert.deepEqual(await verify(headers, { body: `${VECTOR.body} ` }), bad);
  assert.deepEqual(await verify(headers, { body: VECTOR.body.replace("alice", "mallory") }), bad);
  assert.deepEqual(await verify(headers, { method: "PUT" }), bad);
  assert.deepEqual(await verify(headers, { pathname: "/api/platform/ingress/other" }), bad);
  assert.deepEqual(await verify({ ...headers, [SIGNING_HEADERS.keyId]: "ingress-2025" }), bad);
  const later = String(VECTOR.timestamp + 1);
  assert.deepEqual(await verify({ ...headers, [SIGNING_HEADERS.timestamp]: later }, { nowSeconds: VECTOR.timestamp + 1 }), bad);
});

test("verifyRequest rejects a signature made with another secret", async () => {
  const headers = await signedHeaders({ secret: "a-different-secret-of-sufficient-length-1234" });
  assert.deepEqual(await verify(headers), { ok: false, reason: "bad_signature" });
});

test("verifyRequest rejects malformed signatures without throwing", async () => {
  const headers = await signedHeaders();
  const signature = headers[SIGNING_HEADERS.signature];
  const candidates = [
    signature.toUpperCase(),
    signature.slice(1),
    `${signature}00`,
    `${signature.slice(0, 63)}g`,
    `0x${signature.slice(2)}`,
    "z".repeat(64),
    "0".repeat(64),
    "not a signature",
  ];
  for (const candidate of candidates) {
    assert.deepEqual(await verify({ ...headers, [SIGNING_HEADERS.signature]: candidate }), { ok: false, reason: "bad_signature" }, candidate);
  }
});

test("verifyRequest rejects a signature that differs from the valid one by a single bit anywhere", async () => {
  const headers = await signedHeaders();
  const signature = headers[SIGNING_HEADERS.signature];
  for (let index = 0; index < signature.length; index++) {
    const digit = Number.parseInt(signature[index], 16) ^ 1;
    const flipped = `${signature.slice(0, index)}${digit.toString(16)}${signature.slice(index + 1)}`;
    assert.deepEqual(await verify({ ...headers, [SIGNING_HEADERS.signature]: flipped }), { ok: false, reason: "bad_signature" }, `position ${index}`);
  }
});

test("verifyRequest never accepts a request signed for the other hop's path", async () => {
  const headers = await signedHeaders({ pathname: "/send" });
  assert.deepEqual(await verify(headers, { pathname: "/send" }), { ok: true, keyId: VECTOR.keyId });
  assert.deepEqual(await verify(headers), { ok: false, reason: "bad_signature" });
});

// ---------------------------------------------------------------------------------------------------------------
// Isomorphism: the Email Worker uses a copy of this file

test("signing.ts depends on nothing but WebCrypto and TextEncoder", async () => {
  const source = await readFile(new URL("../lib/platform/mail/signing.ts", import.meta.url), "utf8");
  const code = source.replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(code, /^\s*import\b/m, "no imports");
  assert.doesNotMatch(code, /\brequire\s*\(/, "no require");
  assert.doesNotMatch(code, /node:/, "no Node built-ins");
  assert.doesNotMatch(code, /\bBuffer\b/, "no Buffer");
  assert.doesNotMatch(code, /\bprocess\b/, "no process");
  assert.match(code, /crypto\.subtle/);
});
