// The mail simulator (scripts/platform-mail-sim.ts): what it puts on the wire must be exactly what the Email Worker would,
// so the app cannot tell the difference. These tests parse its messages with the app's own MIME parser, check its
// Authentication-Results against the app's source rules, verify its signature with the app's verifier, and post it to the
// real route handler.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { enrollmentCode } from "../lib/platform/activations";
import { closePlatformPool } from "../lib/platform/db";
import { INGRESS_MAX_RAW_BYTES, IngressBody } from "../lib/platform/contracts";
import { verifyIngress } from "../lib/platform/mail/ingress";
import { parseMime } from "../lib/platform/mail/mime";
import { sourceCandidates } from "../lib/platform/mail/source";
import * as v from "valibot";
import {
  authResultsFor,
  buildIngressBody,
  buildSimMessage,
  DEFAULT_URL,
  describeFixtures,
  headerValue,
  main,
  parseSimArgs,
  sendSimulated,
  signedHeaders,
  SimUsageError,
  withBodyLine,
  withHeader,
  type Env,
  type SimOptions,
} from "../scripts/platform-mail-sim";
import { NEW_MAIL } from "./fixtures/platform-inbox";
import { seedOwner } from "./fixtures/research-data";
import { sha256Hex } from "../lib/platform/digest";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { INGRESS_CREDENTIALS, withIngressEnv } from "./helpers/platform-fixtures";

const SHARED = "agent@agents.example.org";
const ENV: Env = { AQD_AGENT_EMAIL_ADDRESS: SHARED, AQD_EMAIL_INGRESS_SECRET: INGRESS_CREDENTIALS.secret, AQD_EMAIL_INGRESS_KEY_ID: INGRESS_CREDENTIALS.keyId };
const skip = !testDatabaseUrl();

const baseOptions = (overrides: Partial<SimOptions> = {}): SimOptions => ({
  url: DEFAULT_URL,
  source: { kind: "fixture", name: "invoice-vendor" },
  to: SHARED,
  auth: "pass",
  freshId: false,
  keyId: INGRESS_CREDENTIALS.keyId,
  secret: INGRESS_CREDENTIALS.secret,
  ...overrides,
});

const send = (argv: string[]) => {
  const parsed = parseSimArgs(argv, ENV);
  assert.equal(parsed.kind, "send");
  return (parsed as Extract<typeof parsed, { kind: "send" }>).options;
};

// ---------------------------------------------------------------------------------------------------------------
// Arguments

test("a fixture and a file are the two sources, and the defaults come from the environment", () => {
  const options = send(["--fixture", "bank-change"]);
  assert.deepEqual(options.source, { kind: "fixture", name: "bank-change" });
  assert.equal(options.to, SHARED);
  assert.equal(options.auth, "pass");
  assert.equal(options.url, DEFAULT_URL);
  assert.equal(options.freshId, false);
  assert.equal(options.keyId, INGRESS_CREDENTIALS.keyId);
  assert.equal(options.secret, INGRESS_CREDENTIALS.secret);

  const full = send(["--file", "./mail.eml", "--from", "Billing@Vendor.example.com", "--to", "other@agents.example.org", "--auth", "fail", "--enroll-code", "AQD-ENROLL-0123456789abcdef01234567", "--list-id", "invoices.example.org", "--dkim-domain", "googlegroups.com", "--fresh-id", "--subject", "Hello", "--url", "http://127.0.0.1:9/x"]);
  assert.deepEqual(full.source, { kind: "file", path: "./mail.eml" });
  assert.equal(full.from, "Billing@Vendor.example.com");
  assert.equal(full.to, "other@agents.example.org");
  assert.equal(full.auth, "fail");
  assert.equal(full.enrollCode, "aqd-enroll-0123456789abcdef01234567", "the code is lowercased");
  assert.equal(full.listId, "invoices.example.org");
  assert.equal(full.dkimDomain, "googlegroups.com");
  assert.equal(full.freshId, true);
  assert.equal(full.subject, "Hello");
  assert.equal(full.url, "http://127.0.0.1:9/x");
});

test("--help and --list need nothing else", () => {
  assert.deepEqual(parseSimArgs(["--help"], {}), { kind: "help" });
  assert.deepEqual(parseSimArgs(["-h"], {}), { kind: "help" });
  assert.deepEqual(parseSimArgs(["--list"], {}), { kind: "list" });
  const text = describeFixtures();
  for (const mail of NEW_MAIL) assert.ok(text.includes(mail.name), `${mail.name} is listed`);
  assert.match(text, /dsn\s+agent A\s+expected: skip \(loop\)/);
});

test("bad command lines are refused with a readable message", () => {
  const refuses = (argv: string[], env: Env, pattern: RegExp) => assert.throws(() => parseSimArgs(argv, env), (error) => error instanceof SimUsageError && pattern.test(error.message), argv.join(" "));
  refuses([], ENV, /exactly one of --file and --fixture/);
  refuses(["--file", "a.eml", "--fixture", "dsn"], ENV, /exactly one of --file and --fixture/);
  refuses(["--fixture", "dsn", "--bogus"], ENV, /Unknown option/);
  refuses(["--fixture"], ENV, /--fixture needs a value/);
  refuses(["--fixture", "--auth"], ENV, /--fixture needs a value/);
  refuses(["--fixture", "dsn", "--fixture", "dsn"], ENV, /given twice/);
  refuses(["--fixture", "dsn", "--auth", "maybe"], ENV, /pass or fail/);
  refuses(["--fixture", "dsn", "--dkim-domain", "googlegroups.com"], ENV, /goes with --list-id/);
  refuses(["--fixture", "dsn", "--enroll-code", "nope"], ENV, /aqd-enroll-/);
  refuses(["--fixture", "dsn", "--url", "ftp://example.com/x"], ENV, /http or https/);
  refuses(["--fixture", "dsn", "--url", "not a url"], ENV, /http or https/);
  refuses(["--fixture", "dsn"], { ...ENV, AQD_AGENT_EMAIL_ADDRESS: undefined }, /--to|AQD_AGENT_EMAIL_ADDRESS/);
  refuses(["--fixture", "dsn"], { ...ENV, AQD_EMAIL_INGRESS_SECRET: undefined }, /AQD_EMAIL_INGRESS_SECRET/);
  refuses(["--fixture", "dsn"], { ...ENV, AQD_EMAIL_INGRESS_KEY_ID: "" }, /AQD_EMAIL_INGRESS_KEY_ID/);
});

// ---------------------------------------------------------------------------------------------------------------
// The message

const candidatesOf = async (message: ReturnType<typeof buildSimMessage>, relays: string[] = []) => {
  const mail = await parseMime(message.raw, { cfAuthenticationResults: message.authResults });
  return { mail, candidates: sourceCandidates(mail, message.envelope, { trustedRelayDomains: relays }) };
};

test("every fixture becomes a message the app parses, authenticated as the sender it names", async () => {
  for (const fixture of NEW_MAIL) {
    const message = buildSimMessage(baseOptions({ source: { kind: "fixture", name: fixture.name } }));
    assert.ok(message.raw.startsWith(`Authentication-Results: ${message.authResults}\r\n`), `${fixture.name}: Cloudflare's header is on top`);
    assert.ok(!message.raw.replace(/\r\n/g, "").includes("\n"), `${fixture.name}: CRLF throughout`);
    const { mail, candidates } = await candidatesOf(message);
    assert.equal(mail.malformed, false, fixture.name);
    assert.deepEqual(mail.authResults?.issuer, "mx.cloudflare.net");
    assert.ok(candidates.some((candidate) => candidate === `sender:${mail.from.address.toLowerCase()}`), `${fixture.name}: ${candidates.join(",")}`);
    assert.equal(message.envelope.to, SHARED);
  }
});

test("a delivery report is sent with the null envelope sender, as a bounce is, unless a sender is given", async () => {
  const dsn = buildSimMessage(baseOptions({ source: { kind: "fixture", name: "dsn" } }));
  assert.equal(dsn.envelope.from, "");
  assert.doesNotMatch(dsn.authResults, /spf=/, "there is no envelope domain for SPF to check");
  const { mail } = await candidatesOf(dsn);
  assert.equal(mail.headers["return-path"], "<>");

  const named = buildSimMessage(baseOptions({ source: { kind: "fixture", name: "dsn" }, from: "postmaster@mx.example.net" }));
  assert.equal(named.envelope.from, "postmaster@mx.example.net");
});

test("--auth fail reports failing checks, so the message authenticates as nothing", async () => {
  const message = buildSimMessage(baseOptions({ auth: "fail" }));
  assert.match(message.authResults, /dkim=fail/);
  assert.match(message.authResults, /spf=fail/);
  assert.match(message.authResults, /dmarc=fail/);
  assert.deepEqual((await candidatesOf(message)).candidates, []);
});

test("--from changes the From header, the envelope sender, and the domain that authenticates", async () => {
  const message = buildSimMessage(baseOptions({ from: "Owner@Team.example.org" }));
  assert.equal(message.envelope.from, "owner@team.example.org");
  assert.equal(headerValue(message.raw, "From"), "owner@team.example.org");
  assert.match(message.authResults, /header\.d=team\.example\.org/);
  assert.match(message.authResults, /dmarc=pass header\.from=team\.example\.org/);
  assert.ok((await candidatesOf(message)).candidates.includes("sender:owner@team.example.org"));
  assert.throws(() => buildSimMessage(baseOptions({ from: "not an address" })), SimUsageError);
});

test("through a relay, only the relay authenticates, and a list identity is offered only when the relay is trusted", async () => {
  const message = buildSimMessage(baseOptions({ listId: "invoices.example.org", dkimDomain: "GoogleGroups.com" }));
  assert.equal(headerValue(message.raw, "List-Id"), "<invoices.example.org>");
  assert.equal(message.authResults, "mx.cloudflare.net; dkim=pass header.d=googlegroups.com header.s=sim header.b=SimRelay1");
  assert.deepEqual((await candidatesOf(message)).candidates, [], "no relay is trusted by default");
  assert.deepEqual((await candidatesOf(message, ["googlegroups.com"])).candidates, ["list:invoices.example.org"]);
  assert.deepEqual((await candidatesOf(message, ["lists.example.net"])).candidates, []);
  const failed = buildSimMessage(baseOptions({ listId: "invoices.example.org", dkimDomain: "googlegroups.com", auth: "fail" }));
  assert.deepEqual((await candidatesOf(failed, ["googlegroups.com"])).candidates, [], "a failed signature does not offer the list");
});

test("the enrollment code goes into the body once, never the subject, the subject can be replaced, and a fresh id differs each time", () => {
  const code = enrollmentCode("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222");
  const once = buildSimMessage(baseOptions({ enrollCode: code }));
  assert.equal(headerValue(once.raw, "Subject"), "Invoice INV-1008 for April services", "the subject is left alone");
  assert.equal(once.raw.split(code).length - 1, 1, "the code appears once");
  assert.ok(once.raw.slice(once.raw.indexOf("\r\n\r\n")).includes(code), "and it is in the body");
  const twice = buildSimMessage(baseOptions({ enrollCode: code, subject: "Replaced" }));
  assert.equal(headerValue(twice.raw, "Subject"), "Replaced");
  assert.equal(twice.raw.split(code).length - 1, 1);
  assert.equal(headerValue(buildSimMessage(baseOptions({ subject: "Line one\r\nBcc: attacker@example.com" })).raw, "Bcc"), null, "a line break in the subject cannot add a header");

  const a = buildSimMessage(baseOptions({ freshId: true }));
  const b = buildSimMessage(baseOptions({ freshId: true }));
  assert.notEqual(headerValue(a.raw, "Message-ID"), headerValue(b.raw, "Message-ID"));
  assert.match(headerValue(a.raw, "Message-ID")!, /^<sim-[0-9a-f]{16}@vendor\.example\.com>$/);
  assert.equal(headerValue(buildSimMessage(baseOptions()).raw, "Message-ID"), "<inv-1008@vendor.example.com>", "without --fresh-id the id is the file's, so a repeat is a repeat");
});

test("header helpers read folded headers and replace them whole", () => {
  const raw = "Subject: one\r\n two\r\n\tthree\r\nFrom: a@example.com\r\nX-Other: keep\r\n\r\nSubject: not a header\r\n";
  assert.equal(headerValue(raw, "subject"), "one two three");
  assert.equal(headerValue(raw, "X-Missing"), null);
  const replaced = withHeader(raw, "Subject", "new");
  assert.equal(replaced, "Subject: new\r\nFrom: a@example.com\r\nX-Other: keep\r\n\r\nSubject: not a header\r\n");
  assert.equal(headerValue(withHeader("From: a@example.com\r\n\r\nbody", "List-Id", "<x.example.org>"), "List-Id"), "<x.example.org>", "added when absent");
  assert.throws(() => withHeader(raw, "Subject", "a\nb"), SimUsageError);
});

test("a message from a file is read, normalised to CRLF, and refused with a name-only message when it cannot be read", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aqd-mail-sim-"));
  try {
    const file = path.join(directory, "mail.eml");
    await writeFile(file, "From: Vendor <billing@vendor.example.com>\nSubject: From a file\nMessage-ID: <file-1@vendor.example.com>\nDate: Thu, 02 Apr 2026 09:15:00 +0000\n\nBody line one\nBody line two\n");
    const message = buildSimMessage(baseOptions({ source: { kind: "file", path: file } }));
    assert.ok(!/(?<!\r)\n/.test(message.raw), "every line ends in CRLF");
    assert.equal((await candidatesOf(message)).mail.subject, "From a file");

    const missing = path.join(directory, "secret-folder-name", "nope.eml");
    assert.throws(() => buildSimMessage(baseOptions({ source: { kind: "file", path: missing } })), (error) => error instanceof SimUsageError && error.message.includes("nope.eml") && !error.message.includes("secret-folder-name"));
    await writeFile(file, "Subject: no sender\r\n\r\nbody");
    assert.throws(() => buildSimMessage(baseOptions({ source: { kind: "file", path: file } })), /no usable From address/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  assert.throws(() => buildSimMessage(baseOptions({ source: { kind: "fixture", name: "no-such-fixture" } })), (error) => error instanceof SimUsageError && /Known: .*invoice-vendor/.test(error.message));
  assert.throws(() => buildSimMessage(baseOptions({ listId: "not a list" })), SimUsageError);
  assert.throws(() => buildSimMessage(baseOptions({ listId: "x.example.org", dkimDomain: "bad domain" })), SimUsageError);
});

test("Authentication-Results are written the way Cloudflare writes them, and the app reads them back", () => {
  const passing = authResultsFor({ fromDomain: "vendor.example.com", envelopeFrom: "billing@vendor.example.com", pass: true });
  assert.equal(passing, "mx.cloudflare.net; dkim=pass header.d=vendor.example.com header.s=sim header.b=SimSig001; spf=pass (mx.cloudflare.net: domain of billing@vendor.example.com designates 192.0.2.10 as permitted sender) smtp.mailfrom=billing@vendor.example.com; dmarc=pass header.from=vendor.example.com policy.dmarc=none");
});

// ---------------------------------------------------------------------------------------------------------------
// The wire

test("the body is a valid ingress body whose size and digest describe the message, and an oversize message goes as truncated with its headers", () => {
  const message = buildSimMessage(baseOptions());
  const body = buildIngressBody(message, new Date("2026-04-02T09:15:00.000Z"));
  assert.ok(v.is(IngressBody, body));
  assert.equal(body.receivedAt, "2026-04-02T09:15:00.000Z");
  assert.equal(body.truncated, false);
  assert.equal(Buffer.from(body.raw!, "base64").toString("utf8"), message.raw);
  assert.equal(body.rawSize, Buffer.byteLength(message.raw));
  assert.equal(body.rawSha256, sha256Hex(Buffer.from(message.raw)));
  assert.equal(body.cfAuthenticationResults, message.authResults);
  assert.deepEqual(body.envelope, { from: "billing@vendor.example.com", to: SHARED });

  const huge = { ...message, raw: `${message.raw}\r\n${"x".repeat(INGRESS_MAX_RAW_BYTES)}` };
  const cut = buildIngressBody(huge);
  assert.ok(v.is(IngressBody, cut));
  assert.deepEqual([cut.raw, cut.truncated], [null, true]);
  assert.equal(cut.rawSize, Buffer.byteLength(huge.raw), "the size and digest still describe the whole message");
  assert.match(Buffer.from(cut.head!, "base64").toString("utf8"), /^Authentication-Results: [\s\S]*Subject: Invoice INV-1008/);
  assert.ok(!Buffer.from(cut.head!, "base64").toString("utf8").includes("xxxx"), "the head holds only the headers");
});

test("the request is signed the way the Email Worker signs it, and the app's verifier accepts it", async () => {
  await withIngressEnv(async () => {
    const options = baseOptions();
    const rawBody = JSON.stringify(buildIngressBody(buildSimMessage(options)));
    const headers = await signedHeaders(options, rawBody);
    assert.equal(headers["content-type"], "application/json");
    const request = { rawBody, headers, method: "POST", pathname: new URL(options.url).pathname };
    assert.deepEqual(await verifyIngress(request), { ok: true, keyId: INGRESS_CREDENTIALS.keyId });
    assert.deepEqual(await verifyIngress({ ...request, rawBody: `${rawBody} ` }), { ok: false, reason: "bad_signature" }, "a changed body fails");
    assert.deepEqual(await verifyIngress({ ...request, pathname: "/other" }), { ok: false, reason: "bad_signature" }, "the path is signed");
  });
});

test("sendSimulated posts the signed body and reports the answer, JSON or not", async () => {
  const seen: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
  const answer = (status: number, text: string) => async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), method: init!.method!, headers: init!.headers as Record<string, string>, body: String(init!.body) });
    return new Response(text, { status });
  };
  const ok = await sendSimulated(baseOptions({ url: "http://127.0.0.1:4310/api/platform/ingress/email" }), answer(200, '{"status":"admitted","eventId":"e1"}'));
  assert.deepEqual(ok, { status: 200, body: { status: "admitted", eventId: "e1" } });
  assert.equal(seen[0]!.method, "POST");
  assert.ok(seen[0]!.headers["x-aqd-signature"] && seen[0]!.headers["x-aqd-timestamp"] && seen[0]!.headers["x-aqd-key-id"]);
  assert.ok(v.is(IngressBody, JSON.parse(seen[0]!.body)));
  const odd = await sendSimulated(baseOptions(), answer(502, "<html>bad gateway</html>"));
  assert.deepEqual(odd, { status: 502, body: "<html>bad gateway</html>" });
});

test("the command prints what the app answered and exits 0 only for 200", async () => {
  const original = globalThis.fetch;
  const lines: string[] = [];
  try {
    globalThis.fetch = (async () => new Response('{"status":"duplicate","eventId":"e2"}', { status: 200 })) as typeof fetch;
    assert.equal(await main(["--fixture", "invoice-vendor"], ENV, (line) => lines.push(line)), 0);
    assert.equal(lines.at(-1), '200 {"status":"duplicate","eventId":"e2"}');
    globalThis.fetch = (async () => new Response('{"error":"unauthorized"}', { status: 401 })) as typeof fetch;
    assert.equal(await main(["--fixture", "invoice-vendor"], ENV, (line) => lines.push(line)), 1);
    assert.equal(lines.at(-1), '401 {"error":"unauthorized"}');
    globalThis.fetch = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch;
    assert.equal(await main(["--fixture", "invoice-vendor"], ENV, (line) => lines.push(line)), 1);
    assert.match(lines.at(-1)!, /could not be sent: connect ECONNREFUSED/);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(await main(["--bogus"], ENV, (line) => lines.push(line)), 2);
  assert.match(lines.at(-1)!, /Unknown option/);
  assert.equal(await main(["--help"], ENV, (line) => lines.push(line)), 0);
  assert.match(lines.at(-1)!, /^Usage: npm run platform:mail-sim/);
  assert.equal(await main(["--list"], ENV, (line) => lines.push(line)), 0);
  assert.match(lines.at(-1)!, /statement-and-invoice/);
});

// ---------------------------------------------------------------------------------------------------------------
// Against the real route

test("a simulated test message reaches the real ingress route, is captured under the sender's identity, and a repeat is a duplicate", { skip }, async () => {
  const route = await import("../app/api/platform/ingress/email/route");
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
      const url = new URL(testDatabaseUrl()!);
      url.searchParams.set("options", `-c search_path=${schema}`);
      const previous = process.env.AQD_PLATFORM_DATABASE_URL;
      process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
      try {
        const owner = await seedOwner(pool);
        const code = enrollmentCode(owner.agent.id, owner.skill.id);
        const toRoute = (async (input: string | URL | Request, init?: RequestInit) => route.POST(new Request(String(input), init))) as typeof fetch;
        const options = baseOptions({ enrollCode: code, receivedAt: new Date() });

        const first = await sendSimulated(options, toRoute);
        assert.equal(first.status, 200);
        const body = first.body as { status: string; eventId: string };
        assert.equal(body.status, "unassigned", "nobody enrolled the feed yet");
        const event = (await pool.query<{ source_identity: string | null; mail: { subject: string; text: string } | null }>("select source_identity, mail from inbound_events where id = $1", [body.eventId])).rows[0]!;
        assert.equal(event.source_identity, "sender:billing@vendor.example.com");
        assert.ok(event.mail?.text.includes(code), "the captured message carries the code in its text");

        const again = await sendSimulated(options, toRoute);
        assert.equal(again.status, 200, "the same message again is a repeat");
        assert.deepEqual((again.body as { status: string }).status, "duplicate");
        assert.equal((await pool.query("select 1 from inbound_events")).rowCount, 1);

        const forged = await sendSimulated({ ...options, secret: "x".repeat(40) }, toRoute);
        assert.equal(forged.status, 401, "a wrong secret is refused");
      } finally {
        await closePlatformPool();
        if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
        else process.env.AQD_PLATFORM_DATABASE_URL = previous;
      }
    }),
  );
});

test("withBodyLine appends to a plain or HTML body and refuses a multipart or base64 body", () => {
  assert.equal(withBodyLine("From: a@example.com\r\nSubject: s\r\n\r\nHello\r\n", "Code X"), "From: a@example.com\r\nSubject: s\r\n\r\nHello\r\nCode X\r\n");
  assert.equal(withBodyLine("From: a@example.com\r\nSubject: s\r\n\r\nHello", "Code X"), "From: a@example.com\r\nSubject: s\r\n\r\nHello\r\nCode X\r\n");
  assert.equal(withBodyLine("From: a@example.com\r\nSubject: s", "Code X"), "From: a@example.com\r\nSubject: s\r\n\r\nCode X\r\n");
  assert.match(withBodyLine("Content-Type: text/html\r\n\r\n<p>Hi</p>\r\n", "Code X"), /<p>Code X<\/p>/);
  assert.throws(() => withBodyLine("Content-Type: multipart/alternative; boundary=b\r\n\r\n", "Code X"), SimUsageError);
  assert.throws(() => withBodyLine("Content-Transfer-Encoding: base64\r\n\r\nSGk=", "Code X"), SimUsageError);
  assert.throws(() => withBodyLine("Subject: s\r\n\r\nHi", "a\nb"), SimUsageError);
});
