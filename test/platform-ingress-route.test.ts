import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { captureLogs, newTraceId, TRACE_HEADER } from "../lib/log";
import { closePlatformPool } from "../lib/platform/db";
import { sha256Hex } from "../lib/platform/digest";
import { MAX_INGRESS_BODY_BYTES } from "../lib/platform/mail/ingress";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import {
  countRows,
  failJobInserts,
  inboundMail,
  ingressBody,
  ingressRequest,
  INGRESS_CREDENTIALS,
  seedFeed,
  withIngressEnv,
} from "./helpers/platform-fixtures";

const route = await import("../app/api/platform/ingress/email/route");
const { POST } = route;

const skip = !testDatabaseUrl();
const UNREACHABLE_DATABASE = "postgresql://postgres:unused@127.0.0.1:1/none";

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    await closePlatformPool();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Runs fn with the route's database pointed at the test schema, the ingress credentials set, and the logs collected. */
async function withRoute(fn: (pool: pg.Pool) => Promise<void>, logs: string[] = []): Promise<void> {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
      const url = new URL(testDatabaseUrl()!);
      url.searchParams.set("options", `-c search_path=${schema}`);
      await withEnv({ AQD_PLATFORM_DATABASE_URL: url.toString() }, () => collecting(logs, () => fn(pool)));
    }),
  );
}

/** Every line any test of this file logged through the route, info included: none may ever carry mail content or a secret. */
const everything: string[] = [];

/**
 * Runs fn while its log lines are captured: the warnings and errors (the request's own `http.request` line aside) go into `logs` as the
 * JSON lines the process would print, and every line into `everything`.
 */
async function collecting<T>(logs: string[], fn: () => Promise<T>): Promise<T> {
  const capture = captureLogs();
  try {
    return await capture.run(fn);
  } finally {
    everything.push(...capture.lines);
    capture.records.forEach((record, index) => {
      if ((record.severity === "WARNING" || record.severity === "ERROR") && record.event !== "http.request") logs.push(capture.lines[index]!);
    });
  }
}

const json = async (response: Response) => (await response.json()) as Record<string, unknown>;

// ---------------------------------------------------------------------------------------------------------------
// With a database

test("a signed delivery is committed and answered 200 with its status and event id", { skip }, async () => {
  const logs: string[] = [];
  await withRoute(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const mail = feed.mail({ messageId: "<route-1@vendor.example.com>", text: "Text that must never reach a log." });

    const response = await POST(await ingressRequest(ingressBody(mail)));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await json(response);
    assert.equal(body.status, "admitted");
    assert.match(String(body.eventId), /^[0-9a-f-]{36}$/);

    const event = (await pool.query<{ agent_id: string; mode: string }>("select agent_id, mode from inbound_events where id = $1", [body.eventId])).rows[0];
    assert.equal(event?.agent_id, feed.agent.id);
    assert.equal(event?.mode, "live");
    assert.equal(await countRows(pool, "select 1 from jobs where kind = 'mail.decide' and ref_id = $1", [body.eventId]), 1);

    // The Worker retrying the same delivery is answered 200 with the same event.
    const again = await json(await POST(await ingressRequest(ingressBody(mail))));
    assert.deepEqual(again, { status: "duplicate", eventId: body.eventId });
  }, logs);
  assert.deepEqual(logs, [], "an accepted delivery logs no warning and no error");
  assert.doesNotMatch(everything.join("\n"), /never reach a log|route-1@vendor/, "nor its text or its Message-ID");
});

test("mail from a stranger and mail to another address are answered 200 so the Worker does not retry them", { skip }, async () => {
  await withRoute(async (pool) => {
    await seedFeed(pool, { mode: "live" });
    const stranger = await json(await POST(await ingressRequest(ingressBody(inboundMail({ from: "someone@elsewhere.example.net" })))));
    assert.equal(stranger.status, "unassigned");
    const misaddressed = await json(await POST(await ingressRequest(ingressBody(inboundMail({ from: "someone@elsewhere.example.net", envelopeTo: "other@agents.example.org" })))));
    assert.equal(misaddressed.status, "rejected");
    assert.equal(await countRows(pool, "select 1 from jobs where kind = 'mail.decide'"), 0);
  });
});

test("a bad signature, a stale timestamp, or a tampered body is answered 401 and stores nothing", { skip }, async () => {
  const logs: string[] = [];
  await withRoute(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const body = ingressBody(feed.mail({ text: "Secret text of a refused request." }));
    const events = await countRows(pool, "select 1 from inbound_events");
    const now = Math.floor(Date.now() / 1000);

    const wrongSecret = await POST(await ingressRequest(body, { secret: "y".repeat(48) }));
    assert.equal(wrongSecret.status, 401);
    assert.deepEqual(await json(wrongSecret), { error: "unauthorized" }, "the response does not say which check failed");
    assert.equal((await POST(await ingressRequest(body, { timestamp: now - 600 }))).status, 401);
    assert.equal((await POST(await ingressRequest(body, { keyId: "other-key" }))).status, 401);
    assert.equal((await POST(new Request("http://localhost/api/platform/ingress/email", { method: "POST", body: JSON.stringify(body) }))).status, 401, "no signature headers at all");

    const signed = await ingressRequest(body);
    const tampered = new Request(signed.url, { method: "POST", headers: signed.headers, body: JSON.stringify({ ...body, envelope: { ...body.envelope, from: "attacker@evil.example.net" } }) });
    assert.equal((await POST(tampered)).status, 401);

    assert.equal(await countRows(pool, "select 1 from inbound_events"), events);
    assert.equal(await countRows(pool, "select 1 from jobs where kind = 'mail.decide'"), 0);
  }, logs);
  assert.ok(logs.some((line) => /"event":"mail\.ingress\.signature_rejected".*"reason":"bad_signature"/.test(line)), "the operator can see why, as a code");
  assert.ok(logs.some((line) => /"event":"mail\.ingress\.signature_rejected".*"reason":"stale"/.test(line)));
  assert.doesNotMatch(everything.join("\n"), /Secret text/);
  assert.ok(!everything.join("\n").includes(INGRESS_CREDENTIALS.secret));
});

test("a request that is not signed cannot choose its trace: its lines and its answer are under a new one, and only a good signature adopts the header", { skip }, async () => {
  const victim = newTraceId();
  const capture = captureLogs();
  await withRoute(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    await capture.run(async () => {
      const unsigned = await POST(new Request("http://localhost/api/platform/ingress/email", { method: "POST", headers: { [TRACE_HEADER]: victim }, body: "{}" }));
      assert.equal(unsigned.status, 401);
      assert.match(unsigned.headers.get(TRACE_HEADER) ?? "", /^[0-9a-f]{32}$/);
      assert.notEqual(unsigned.headers.get(TRACE_HEADER), victim, "the answer does not echo the trace an outsider chose");
      const badSignature = await ingressRequest(ingressBody(feed.mail({ text: "x" })), { secret: "y".repeat(48) });
      const forged = new Headers(badSignature.headers);
      forged.set(TRACE_HEADER, victim);
      assert.equal((await POST(new Request(badSignature.url, { method: "POST", headers: forged, body: await badSignature.text() }))).status, 401);

      // The same header on a request the Email Worker signed is believed, from the signature check on.
      const signed = await ingressRequest(ingressBody(feed.mail({ messageId: "<adopted@vendor.example.com>", text: "y" })));
      const headers = new Headers(signed.headers);
      const workerTrace = newTraceId();
      headers.set(TRACE_HEADER, workerTrace);
      const accepted = await POST(new Request(signed.url, { method: "POST", headers, body: await signed.text() }));
      assert.equal(accepted.status, 200);
      assert.equal(accepted.headers.get(TRACE_HEADER), workerTrace);
      const adopted = capture.records.filter((record) => record.traceId === workerTrace).map((record) => record.event);
      for (const event of ["mail.ingress.received", "mail.ingress.verified", "mail.ingress.stored", "http.request"]) assert.ok(adopted.includes(event), `${event} is under the Worker's trace`);
    });
  });
  const named = capture.records.filter((record) => record.traceId === victim);
  assert.deepEqual(named, [], "no line carries the trace an unsigned request named");
  const rejected = capture.named("mail.ingress.signature_rejected");
  assert.equal(rejected.length, 2);
  for (const line of rejected) assert.match(String(line.traceId), /^[0-9a-f]{32}$/);
});

test("a signed body that is not an ingress body, or whose raw message does not match its digest, is answered 400", { skip }, async () => {
  await withRoute(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const mail = feed.mail({ text: "Body that does not match." });
    const events = await countRows(pool, "select 1 from inbound_events");

    const notJson = await POST(await ingressRequest("this is not json"));
    assert.equal(notJson.status, 400);
    assert.deepEqual(await json(notJson), { error: "malformed", reason: "invalid_json" });

    const unknownField = await POST(await ingressRequest(JSON.stringify({ ...ingressBody(mail), smuggled: true })));
    assert.equal(unknownField.status, 400);
    assert.deepEqual(await json(unknownField), { error: "malformed", reason: "invalid_body" });

    const wrongDigest = await POST(await ingressRequest(ingressBody(mail, { rawSha256: sha256Hex("another message") })));
    assert.equal(wrongDigest.status, 400);
    assert.deepEqual(await json(wrongDigest), { error: "malformed", reason: "raw_digest_mismatch" });

    assert.equal(await countRows(pool, "select 1 from inbound_events"), events);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Without one

test("a body over 1 MiB is answered 413, whether or not it says how long it is", async () => {
  await withIngressEnv(() =>
    withEnv({ AQD_PLATFORM_DATABASE_URL: UNREACHABLE_DATABASE }, async () => {
      const oversize = "x".repeat(MAX_INGRESS_BODY_BYTES + 1);
      const unannounced = await POST(new Request("http://localhost/api/platform/ingress/email", { method: "POST", body: oversize }));
      assert.equal(unannounced.status, 413);
      assert.deepEqual(await json(unannounced), { error: "too_large" });

      const announced = await POST(
        new Request("http://localhost/api/platform/ingress/email", { method: "POST", headers: { "content-length": String(MAX_INGRESS_BODY_BYTES + 1) }, body: "{}" }),
      );
      assert.equal(announced.status, 413);

      // The cap is exact: the largest body is read (and then refused for its signature, not its size).
      const atCap = await POST(new Request("http://localhost/api/platform/ingress/email", { method: "POST", body: "x".repeat(MAX_INGRESS_BODY_BYTES) }));
      assert.equal(atCap.status, 401);
    }),
  );
});

test("when the platform is not configured the answer is 503, so the Worker temp-fails and the sender retries", async () => {
  await withIngressEnv(() =>
    withEnv({ AQD_PLATFORM_DATABASE_URL: undefined }, async () => {
      const response = await POST(await ingressRequest(ingressBody(inboundMail({ from: "someone@elsewhere.example.net" }))));
      assert.equal(response.status, 503);
      assert.deepEqual(await json(response), { error: "not_configured" });
    }),
  );
});

test("missing ingress credentials are a 503 that names the variable in the log and never a value", async () => {
  const logs: string[] = [];
  const request = await ingressRequest(ingressBody(inboundMail({ from: "someone@elsewhere.example.net", text: "Never logged." })));
  await withIngressEnv(
    () =>
      withEnv({ AQD_PLATFORM_DATABASE_URL: UNREACHABLE_DATABASE }, () =>
        collecting(logs, async () => {
          const response = await POST(request);
          assert.equal(response.status, 503);
          assert.deepEqual(await json(response), { error: "unavailable" });
        }),
      ),
    { AQD_EMAIL_INGRESS_SECRET: "too short" },
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /"event":"mail\.ingress\.failed".*"reason":"config","variable":"AQD_EMAIL_INGRESS_SECRET"/);
  assert.doesNotMatch(everything.join("\n"), /too short|Never logged/);
});

test("a database error is a 503 and the log has the error class and code, never mail", async () => {
  const logs: string[] = [];
  await withIngressEnv(() =>
    withEnv({ AQD_PLATFORM_DATABASE_URL: UNREACHABLE_DATABASE }, () =>
      collecting(logs, async () => {
        const request = await ingressRequest(ingressBody(inboundMail({ from: "someone@elsewhere.example.net", subject: "Confidential subject", text: "Confidential body." })));
        const response = await POST(request);
        assert.equal(response.status, 503);
        assert.deepEqual(await json(response), { error: "unavailable" });
      }),
    ),
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /"event":"mail\.ingress\.failed".*"reason":"error","errorName":"\w+"(,"errorCode":"ECONNREFUSED")?\}$/);
  assert.doesNotMatch(everything.join("\n"), /Confidential/);
  assert.ok(!everything.join("\n").includes(INGRESS_CREDENTIALS.secret));
});

test("a fault while recording a delivery is a 503 with nothing committed, and the Worker's retry is then admitted", { skip }, async () => {
  const logs: string[] = [];
  await withRoute(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const mail = feed.mail({ messageId: "<route-fault-1@vendor.example.com>", text: "Text that must never reach a log." });
    const events = await countRows(pool, "select 1 from inbound_events");

    const removeFault = await failJobInserts(pool, "mail.decide");
    const refused = await POST(await ingressRequest(ingressBody(mail)));
    assert.equal(refused.status, 503, "the Worker must see a temporary failure, never a 200 for an event with no job");
    assert.deepEqual(await json(refused), { error: "unavailable" });
    assert.equal(await countRows(pool, "select 1 from inbound_events"), events);
    assert.equal(await countRows(pool, "select 1 from jobs where kind = 'mail.decide'"), 0);
    await removeFault();

    const retried = await POST(await ingressRequest(ingressBody(mail)));
    assert.equal(retried.status, 200);
    const body = await json(retried);
    assert.equal(body.status, "admitted");
    assert.equal(await countRows(pool, "select 1 from jobs where kind = 'mail.decide' and ref_id = $1", [body.eventId]), 1);
  }, logs);
  assert.equal(logs.length, 1, "only the failure is a warning or an error");
  assert.match(logs[0]!, /"event":"mail\.ingress\.failed".*"errorName":"\w+","errorCode":"P0001"/);
  assert.doesNotMatch(everything.join("\n"), /never reach a log|injected/);
});

test("the route accepts POST only and runs on Node", () => {
  const exported = route as Record<string, unknown>;
  assert.equal(typeof exported.POST, "function");
  for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD"]) assert.equal(exported[method], undefined, `${method} is not handled`);
  assert.equal(exported.runtime, "nodejs");
});

test("an unattributable message whose authentication ended in a transient error is a 503, so the sender retries", { skip }, async () => {
  const logs: string[] = [];
  await withRoute(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const before = await countRows(pool, "select 1 from inbound_events");
    const temperror = { dkim: [{ domain: "vendor.example.com", result: "temperror" }], spf: null, dmarc: { domain: "vendor.example.com", result: "temperror" } };
    const mail = feed.mail({ messageId: "<route-temperror@vendor.example.com>", text: "Text that must never reach a log.", auth: temperror });

    const response = await POST(await ingressRequest(ingressBody(mail)));
    assert.equal(response.status, 503);
    assert.deepEqual(await json(response), { error: "unavailable" });
    assert.equal(await countRows(pool, "select 1 from inbound_events"), before);

    const retried = await POST(await ingressRequest(ingressBody(feed.mail({ messageId: "<route-temperror@vendor.example.com>" }))));
    assert.equal(retried.status, 200);
    assert.equal((await json(retried)).status, "admitted");
  }, logs);
  assert.ok(!everything.join("\n").includes("Text that must never reach a log."), "no mail content reached the log");
  assert.ok(logs.some((line) => /"event":"mail\.ingress\.failed".*"reason":"temperror"/.test(line)), "the retry is explained by a code");
});
