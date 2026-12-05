// The Email Worker carries its own copy of the signing module (a Worker bundle cannot import from lib/). These tests
// keep the two copies from drifting: the files must be byte-identical, and both must produce and accept the same
// fixed vector that test/platform-signing.test.ts and workers/email-ingress/test/signing.test.ts also pin.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import * as app from "../lib/platform/mail/signing";
import * as worker from "../workers/email-ingress/src/signing";

const VECTOR = {
  secret: "aqd-test-vector-secret-0123456789abcdef",
  keyId: "ingress-2026",
  method: "POST",
  pathname: "/api/platform/ingress/email",
  timestamp: 1767225600,
  body: '{"v":1,"envelope":{"from":"alice@example.com","to":"agent@agents.example.org"}}',
  bodySha256: "b18e9d4565bc4d1bb165b9246649849c8ebd82c16a9b76338b021fa501800f13",
  signature: "aa06ba61828e7787437c12ce6c52eb1ac0c9baa69c669cf251714b37e430a534",
} as const;

const read = (path: string) => readFile(new URL(path, import.meta.url));

test("workers/email-ingress/src/signing.ts is byte-identical to lib/platform/mail/signing.ts", async () => {
  const [appSource, workerSource] = await Promise.all([read("../lib/platform/mail/signing.ts"), read("../workers/email-ingress/src/signing.ts")]);
  assert.ok(appSource.equals(workerSource), "the two signing modules differ; copy lib/platform/mail/signing.ts over the Worker's copy");
});

for (const [name, impl] of [["app", app], ["worker", worker]] as const) {
  test(`the ${name} copy signs the fixed vector with the expected signature`, async () => {
    const headers = await impl.signRequest({
      secret: VECTOR.secret,
      keyId: VECTOR.keyId,
      method: VECTOR.method,
      pathname: VECTOR.pathname,
      body: VECTOR.body,
      timestamp: VECTOR.timestamp,
    });
    assert.deepEqual(headers, {
      "x-aqd-key-id": VECTOR.keyId,
      "x-aqd-timestamp": String(VECTOR.timestamp),
      "x-aqd-signature": VECTOR.signature,
    });
  });

  test(`the ${name} copy verifies the fixed vector and refuses a changed body`, async () => {
    const headers = { "x-aqd-key-id": VECTOR.keyId, "x-aqd-timestamp": String(VECTOR.timestamp), "x-aqd-signature": VECTOR.signature };
    const input = { keys: { [VECTOR.keyId]: VECTOR.secret }, method: VECTOR.method, pathname: VECTOR.pathname, headers, nowSeconds: VECTOR.timestamp };
    assert.deepEqual(await impl.verifyRequest({ ...input, body: VECTOR.body }), { ok: true, keyId: VECTOR.keyId });
    assert.deepEqual(await impl.verifyRequest({ ...input, body: `${VECTOR.body} ` }), { ok: false, reason: "bad_signature" });
  });
}

test("a request signed by one copy verifies under the other, in both directions", async () => {
  const sign = { secret: VECTOR.secret, keyId: VECTOR.keyId, method: "POST", pathname: "/send", body: '{"v":1}', timestamp: VECTOR.timestamp };
  const verify = { keys: { [VECTOR.keyId]: VECTOR.secret }, method: "POST", pathname: "/send", body: '{"v":1}', nowSeconds: VECTOR.timestamp };
  assert.equal((await worker.verifyRequest({ ...verify, headers: await app.signRequest(sign) })).ok, true);
  assert.equal((await app.verifyRequest({ ...verify, headers: await worker.signRequest(sign) })).ok, true);
});
