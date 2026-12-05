// The Worker's copy of the signing module, checked against the same fixed vector as test/platform-signing.test.ts in
// the app. Do not change the vector without changing both.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { canonicalString, signRequest, SIGNING_HEADERS, verifyRequest } from "../src/signing";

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

test("the vector's constants agree with Node's crypto", () => {
  assert.equal(createHash("sha256").update(VECTOR.body).digest("hex"), VECTOR.bodySha256);
  assert.equal(createHmac("sha256", VECTOR.secret).update(VECTOR.canonical).digest("hex"), VECTOR.signature);
});

test("the Worker's canonicalString matches the vector", () => {
  assert.equal(
    canonicalString({ method: VECTOR.method, pathname: VECTOR.pathname, timestamp: VECTOR.timestamp, keyId: VECTOR.keyId, bodySha256: VECTOR.bodySha256 }),
    VECTOR.canonical,
  );
});

test("the Worker's signRequest produces the vector's signature", async () => {
  const headers = await signRequest({ secret: VECTOR.secret, keyId: VECTOR.keyId, method: VECTOR.method, pathname: VECTOR.pathname, body: VECTOR.body, timestamp: VECTOR.timestamp });
  assert.equal(headers[SIGNING_HEADERS.signature], VECTOR.signature);
  assert.equal(headers[SIGNING_HEADERS.keyId], VECTOR.keyId);
  assert.equal(headers[SIGNING_HEADERS.timestamp], String(VECTOR.timestamp));
});

test("the Worker's verifyRequest accepts the vector and refuses a tampered body, wrong key, and stale timestamp", async () => {
  const headers = { "x-aqd-key-id": VECTOR.keyId, "x-aqd-timestamp": String(VECTOR.timestamp), "x-aqd-signature": VECTOR.signature };
  const base = { keys: { [VECTOR.keyId]: VECTOR.secret }, method: VECTOR.method, pathname: VECTOR.pathname, headers, body: VECTOR.body, nowSeconds: VECTOR.timestamp };
  assert.deepEqual(await verifyRequest(base), { ok: true, keyId: VECTOR.keyId });
  assert.deepEqual(await verifyRequest({ ...base, body: `${VECTOR.body}x` }), { ok: false, reason: "bad_signature" });
  assert.deepEqual(await verifyRequest({ ...base, keys: { [VECTOR.keyId]: "another-secret-another-secret-another" } }), { ok: false, reason: "bad_signature" });
  assert.deepEqual(await verifyRequest({ ...base, keys: { other: VECTOR.secret } }), { ok: false, reason: "unknown_key" });
  assert.deepEqual(await verifyRequest({ ...base, nowSeconds: VECTOR.timestamp + 301 }), { ok: false, reason: "stale" });
  assert.deepEqual(await verifyRequest({ ...base, headers: {} }), { ok: false, reason: "missing_headers" });
});
