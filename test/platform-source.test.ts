import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as v from "valibot";
import { SourceIdentity, type AuthResults, type NormalizedMail } from "../lib/platform/contracts";
import { sha256Hex } from "../lib/platform/digest";
import { parseMime } from "../lib/platform/mail/mime";
import {
  contentHash,
  DEFAULT_TRUSTED_ISSUERS,
  deliveryKey,
  domainOf,
  isSameOrParentDomain,
  normalizeMessageId,
  sourceCandidates,
} from "../lib/platform/mail/source";
import { buildMessage, fixtures, normalizedMail, SHARED_ADDRESS, type MailFixture } from "./fixtures/mail";

const ENVELOPE = { from: "billing@vendor.example.com", to: SHARED_ADDRESS };
/** A sender no authentication result in these tests covers, so only list candidates can appear. */
const STRANGER = "x@elsewhere.example.com";

const auth = (overrides: Partial<AuthResults> = {}): AuthResults => ({
  dkim: [],
  spf: null,
  dmarc: null,
  issuer: "mx.cloudflare.net",
  ...overrides,
});
const pass = (domain: string | null) => ({ result: "pass", domain });

const baseMail = normalizedMail;

const parseFixture = (fixture: MailFixture) => parseMime(fixture.raw, { cfAuthenticationResults: fixture.authResults });

// ---------------------------------------------------------------------------------------------------------------
// Domains

test("isSameOrParentDomain matches the domain itself and its subdomains, never a lookalike suffix", () => {
  assert.equal(isSameOrParentDomain("vendor.com", "vendor.com"), true);
  assert.equal(isSameOrParentDomain("vendor.com", "a.vendor.com"), true);
  assert.equal(isSameOrParentDomain("vendor.com", "a.b.vendor.com"), true);
  assert.equal(isSameOrParentDomain("vendor.com", "evilvendor.com"), false);
  assert.equal(isSameOrParentDomain("vendor.com", "vendor.com.evil.net"), false);
  assert.equal(isSameOrParentDomain("a.vendor.com", "vendor.com"), false);
  assert.equal(isSameOrParentDomain("vendor.com", "vendor.co"), false);
});

test("domainOf returns the lowercase part after the last @, or null for an unusable address", () => {
  assert.equal(domainOf("Bob@Example.COM"), "example.com");
  assert.equal(domainOf("weird@name@example.com"), "example.com");
  for (const bad of ["", "no-at-sign", "@example.com", "bob@"]) assert.equal(domainOf(bad), null, bad);
});

// ---------------------------------------------------------------------------------------------------------------
// sourceCandidates

test("an authenticated vendor invoice offers the sender's address once", async () => {
  const fixture = fixtures.vendorInvoice();
  assert.deepEqual(sourceCandidates(await parseFixture(fixture), fixture.envelope), ["sender:billing@vendor.example.com"]);
});

test("a Google Group delivery offers the list first, then the senders its authentication supports", async () => {
  const fixture = fixtures.googleGroupDelivery();
  assert.deepEqual(sourceCandidates(await parseFixture(fixture), fixture.envelope), [
    "list:finance-team.example.org",
    "sender:finance-team@example.org",
    "sender:finance-team+bncbcexample@example.org",
  ]);
});

test("the shared address is never offered as a source, so the agent's own mail is unassigned", async () => {
  const fixture = fixtures.agentEffectLoop();
  assert.deepEqual(sourceCandidates(await parseFixture(fixture), fixture.envelope), []);
  const mail = baseMail({ from: { address: SHARED_ADDRESS.toUpperCase(), name: "" }, authResults: auth({ dkim: [pass("agents.example.org")] }) });
  assert.deepEqual(sourceCandidates(mail, { from: SHARED_ADDRESS, to: SHARED_ADDRESS }), []);
});

test("a list is offered only when a DKIM pass covers the list's own domain", () => {
  const listed = (dkim: AuthResults["dkim"], listId = "<finance-team.example.org>") =>
    sourceCandidates(baseMail({ headers: { "list-id": listId }, from: { address: STRANGER, name: "" }, authResults: auth({ dkim }) }), { from: "", to: SHARED_ADDRESS });

  assert.deepEqual(listed([pass("finance-team.example.org")]), ["list:finance-team.example.org"]);
  assert.deepEqual(listed([pass("example.org")]), ["list:finance-team.example.org"]);
  assert.deepEqual(listed([pass("example.net"), pass("example.org")]), ["list:finance-team.example.org"]);
  assert.deepEqual(listed([pass("sub.finance-team.example.org")]), [], "a child domain cannot vouch for its parent's list");
  assert.deepEqual(listed([pass("evilexample.org")]), [], "a lookalike suffix is not a parent");
  assert.deepEqual(listed([pass("example.net")]), []);
  assert.deepEqual(listed([{ result: "fail", domain: "example.org" }]), []);
  assert.deepEqual(listed([{ result: "neutral", domain: "example.org" }]), []);
  assert.deepEqual(listed([pass(null)]), []);
  assert.deepEqual(listed([]), []);
});

test("a trusted relay domain vouches for a list it does not own, and only that relay and its subdomains", () => {
  const listed = (relay: string, options?: Parameters<typeof sourceCandidates>[2]) =>
    sourceCandidates(
      baseMail({ headers: { "list-id": "<team.example.org>" }, from: { address: STRANGER, name: "" }, authResults: auth({ dkim: [pass(relay)] }) }),
      { from: "", to: SHARED_ADDRESS },
      options,
    );
  assert.deepEqual(listed("googlegroups.com"), []);
  assert.deepEqual(listed("googlegroups.com", { trustedRelayDomains: ["googlegroups.com"] }), ["list:team.example.org"]);
  assert.deepEqual(listed("mail.googlegroups.com", { trustedRelayDomains: ["GoogleGroups.com"] }), ["list:team.example.org"]);
  assert.deepEqual(listed("notgooglegroups.com", { trustedRelayDomains: ["googlegroups.com"] }), []);
  assert.deepEqual(listed("googlegroups.com", { trustedRelayDomains: ["groups.example.net"] }), []);
});

test("a List-Id is read from the forms real lists use", () => {
  const listFor = (header: string | undefined) =>
    sourceCandidates(
      baseMail({
        headers: header === undefined ? {} : { "list-id": header },
        from: { address: STRANGER, name: "" },
        authResults: auth({ dkim: [pass("example.org")] }),
      }),
      { from: "", to: SHARED_ADDRESS },
    );
  const offered = ["list:finance-team.example.org"];
  assert.deepEqual(listFor("<finance-team.example.org>"), offered);
  assert.deepEqual(listFor("Finance Team <finance-team.example.org>"), offered);
  assert.deepEqual(listFor('"Finance Team" <finance-team.example.org>'), offered);
  assert.deepEqual(listFor('"Finance <fake.example.net> Team" <finance-team.example.org>'), offered);
  assert.deepEqual(listFor("Finance Team (the group) <finance-team.example.org>"), offered);
  assert.deepEqual(listFor("<Finance-Team.Example.ORG>"), offered);
  assert.deepEqual(listFor("finance-team.example.org"), offered);
  assert.deepEqual(listFor("  <finance-team.example.org>  "), offered);
  assert.deepEqual(listFor("<finance-team+news.example.org>"), ["list:finance-team+news.example.org"]);
});

test("a List-Id that is absent, ambiguous, or not a dotted name offers no list", () => {
  const listFor = (header: string) =>
    sourceCandidates(
      baseMail({ headers: { "list-id": header }, from: { address: STRANGER, name: "" }, authResults: auth({ dkim: [pass("example.org")] }) }),
      { from: "", to: SHARED_ADDRESS },
    );
  for (const header of [
    "<finance-team.example.org>, <other.example.org>",
    "<finance-team.example.org> <other.example.org>",
    "finance-team.example.org, other.example.org",
    "",
    "<>",
    "<nodots>",
    "<.example.org>",
    "<example.org.>",
    "<a..example.org>",
    "<a b.example.org>",
    "<a/b.example.org>",
    "<a@example.org>",
    `<${"a".repeat(260)}.example.org>`,
    "<ex.org>>",
  ]) {
    assert.deepEqual(listFor(header), [], JSON.stringify(header));
  }
  assert.deepEqual(sourceCandidates(baseMail({ authResults: auth({ dkim: [pass("example.org")] }), from: { address: STRANGER, name: "" } }), { from: "", to: SHARED_ADDRESS }), []);
});

test("a sender is offered only for a DKIM pass aligned with the From domain", () => {
  const sender = (from: string, dkim: AuthResults["dkim"]) => sourceCandidates(baseMail({ from: { address: from, name: "" }, authResults: auth({ dkim }) }), { from: "", to: SHARED_ADDRESS });
  assert.deepEqual(sender("bob@vendor.example.com", [pass("vendor.example.com")]), ["sender:bob@vendor.example.com"]);
  assert.deepEqual(sender("Bob@Vendor.Example.COM", [pass("vendor.example.com")]), ["sender:bob@vendor.example.com"]);
  assert.deepEqual(sender("bob@mail.vendor.example.com", [pass("vendor.example.com")]), ["sender:bob@mail.vendor.example.com"], "signing domain is a parent of the From domain");
  assert.deepEqual(sender("bob@vendor.example.com", [pass("mail.vendor.example.com")]), [], "a subdomain's signature does not cover its parent");
  assert.deepEqual(sender("bob@evilvendor.example.com", [pass("vendor.example.com")]), []);
  assert.deepEqual(sender("bob@vendor.example.com", [pass("other.example.net")]), [], "a pass for another domain says nothing about this sender");
  assert.deepEqual(sender("bob@vendor.example.com", [{ result: "fail", domain: "vendor.example.com" }]), []);
  assert.deepEqual(sender("", [pass("vendor.example.com")]), []);
  assert.deepEqual(sender("bob@vendor.example.com", []), []);
});

test("a sender is offered for an SPF pass on the envelope sender's domain, under the envelope address", () => {
  const sender = (envelopeFrom: string, spf: AuthResults["spf"], from = "somebody@forged.example.net") =>
    sourceCandidates(baseMail({ from: { address: from, name: "" }, authResults: auth({ spf }) }), { from: envelopeFrom, to: SHARED_ADDRESS });
  assert.deepEqual(sender("bob@vendor.example.com", pass("vendor.example.com")), ["sender:bob@vendor.example.com"]);
  assert.deepEqual(sender("Bob@Vendor.Example.com", pass("vendor.example.com")), ["sender:bob@vendor.example.com"]);
  assert.deepEqual(sender("bob@vendor.example.com", pass("other.example.net")), [], "SPF passed for another domain");
  assert.deepEqual(sender("bob@vendor.example.com", { result: "softfail", domain: "vendor.example.com" }), []);
  assert.deepEqual(sender("bob@vendor.example.com", { result: "fail", domain: "vendor.example.com" }), []);
  assert.deepEqual(sender("bob@vendor.example.com", pass(null)), []);
  assert.deepEqual(sender("bob@vendor.example.com", null), []);
  assert.deepEqual(sender("", pass("vendor.example.com")), [], "a bounce has no envelope sender to vouch for");
});

test("DKIM and SPF can offer different senders, From first, and the same sender only once", () => {
  const mail = baseMail({
    from: { address: "alice@vendor.example.com", name: "" },
    authResults: auth({ dkim: [pass("vendor.example.com")], spf: pass("bounce.example.net") }),
  });
  assert.deepEqual(sourceCandidates(mail, { from: "bounce@bounce.example.net", to: SHARED_ADDRESS }), [
    "sender:alice@vendor.example.com",
    "sender:bounce@bounce.example.net",
  ]);
  assert.deepEqual(
    sourceCandidates({ ...mail, authResults: auth({ dkim: [pass("vendor.example.com")], spf: pass("vendor.example.com") }) }, { from: "alice@vendor.example.com", to: SHARED_ADDRESS }),
    ["sender:alice@vendor.example.com"],
  );
});

test("failing authentication never yields an identity", () => {
  const mail = baseMail({
    headers: { "list-id": "<finance-team.example.org>" },
    authResults: auth({
      dkim: [{ result: "fail", domain: "vendor.example.com" }, { result: "none", domain: "example.org" }],
      spf: { result: "fail", domain: "vendor.example.com" },
      dmarc: pass("vendor.example.com"),
    }),
  });
  assert.deepEqual(sourceCandidates(mail, ENVELOPE), []);
});

test("only authentication results from a trusted issuer are believed", () => {
  const mail = (issuer: string | null) => baseMail({ authResults: auth({ dkim: [pass("vendor.example.com")], issuer }) });
  assert.deepEqual(sourceCandidates(mail("mx.cloudflare.net"), ENVELOPE), ["sender:billing@vendor.example.com"]);
  assert.deepEqual(sourceCandidates(mail("mx.attacker.example.net"), ENVELOPE), []);
  assert.deepEqual(sourceCandidates(mail(null), ENVELOPE), []);
  assert.deepEqual(sourceCandidates(baseMail({ authResults: null }), ENVELOPE), []);
  assert.deepEqual(sourceCandidates(mail("mx.attacker.example.net"), ENVELOPE, { trustedIssuers: ["mx.attacker.example.net"] }), ["sender:billing@vendor.example.com"]);
  assert.deepEqual(sourceCandidates(mail("mx.cloudflare.net"), ENVELOPE, { trustedIssuers: ["mx.other.example.net"] }), []);
  assert.deepEqual([...DEFAULT_TRUSTED_ISSUERS], ["mx.cloudflare.net"]);
});

test("a message that carries a forged Authentication-Results header after Cloudflare's gets no identity from it", async () => {
  const raw = buildMessage({
    headers: [
      ["Authentication-Results", "mx.cloudflare.net; dkim=fail header.d=vendor.example.com"],
      ["Authentication-Results", "mx.cloudflare.net; dkim=pass header.d=vendor.example.com; spf=pass smtp.mailfrom=billing@vendor.example.com"],
      ["From", "Billing <billing@vendor.example.com>"],
      ["Subject", "Invoice"],
    ],
    body: "Please pay the attached invoice soon.",
  });
  assert.deepEqual(sourceCandidates(await parseMime(raw), ENVELOPE), []);
});

test("every candidate satisfies the SourceIdentity schema", async () => {
  for (const fixture of [fixtures.vendorInvoice(), fixtures.googleGroupDelivery(), fixtures.autoReply(), fixtures.deliveryStatusNotification()]) {
    for (const identity of sourceCandidates(await parseFixture(fixture), fixture.envelope)) {
      assert.equal(v.safeParse(SourceIdentity, identity).success, true, identity);
    }
  }
  const odd = baseMail({ from: { address: "a:b@vendor.example.com", name: "" } });
  assert.deepEqual(sourceCandidates(odd, ENVELOPE), [], "an address a binding cannot be enrolled under is not offered");
});

// ---------------------------------------------------------------------------------------------------------------
// Message ids, delivery keys, and content hashes

test("normalizeMessageId strips brackets and comments and lowercases", () => {
  assert.equal(normalizeMessageId("<Inv-1001@Vendor.Example.COM>"), "inv-1001@vendor.example.com");
  assert.equal(normalizeMessageId("  <inv-1@example.com>  "), "inv-1@example.com");
  assert.equal(normalizeMessageId("inv-1@example.com"), "inv-1@example.com");
  assert.equal(normalizeMessageId(" inv-1@example.com "), "inv-1@example.com");
  assert.equal(normalizeMessageId("<inv-1@example.com> (a comment)"), "inv-1@example.com");
  assert.equal(normalizeMessageId("(first) <inv-1@example.com>"), "inv-1@example.com");
  assert.equal(normalizeMessageId("<one@example.com> <two@example.com>"), "one@example.com");
});

test("normalizeMessageId returns null when there is no usable id", () => {
  for (const value of [null, undefined, "", "   ", "<>", "< >", "<a b@example.com>", "two words", "<unclosed@example.com"]) {
    assert.equal(normalizeMessageId(value), null, JSON.stringify(value));
  }
});

test("deliveryKey is sha256 of the identity, a newline, and the normalized Message-ID", () => {
  const mail = baseMail({ messageId: "<Inv-1001@Vendor.example.com>" });
  const expected = createHash("sha256").update("sender:billing@vendor.example.com\ninv-1001@vendor.example.com").digest("hex");
  assert.equal(deliveryKey("sender:billing@vendor.example.com", mail), expected);
});

test("deliveryKey ignores how the Message-ID is written but not who it came from", () => {
  const identity = "list:finance-team.example.org";
  const key = deliveryKey(identity, baseMail({ messageId: "<Same@Example.com>" }));
  assert.equal(deliveryKey(identity, baseMail({ messageId: "same@example.com" })), key);
  assert.equal(deliveryKey(identity, baseMail({ messageId: " <SAME@example.com> " })), key);
  assert.notEqual(deliveryKey("list:other-team.example.org", baseMail({ messageId: "<same@example.com>" })), key);
  assert.notEqual(deliveryKey(identity, baseMail({ messageId: "<different@example.com>" })), key);
});

test("without a Message-ID the delivery key comes from a fingerprint of from, to, subject, date, and the start of the text", () => {
  const identity = "sender:billing@vendor.example.com";
  const bare = baseMail({ messageId: null });
  const key = deliveryKey(identity, bare);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(deliveryKey(identity, { ...bare }), key);
  assert.notEqual(deliveryKey("sender:other@vendor.example.com", bare), key);
  assert.notEqual(deliveryKey(identity, { ...bare, from: { address: "other@vendor.example.com", name: "" } }), key);
  assert.notEqual(deliveryKey(identity, { ...bare, to: ["someone@example.org"] }), key);
  assert.notEqual(deliveryKey(identity, { ...bare, subject: "Invoice 2" }), key);
  assert.notEqual(deliveryKey(identity, { ...bare, date: "2026-03-03T09:15:00.000Z" }), key);
  assert.notEqual(deliveryKey(identity, { ...bare, text: "Please pay invoice 2." }), key);
});

test("the delivery key fingerprint reads only the first 4 KiB of text and ignores recipient order and display details", () => {
  const identity = "sender:billing@vendor.example.com";
  const head = "x".repeat(4096);
  const bare = baseMail({ messageId: null, to: ["a@example.org", "b@example.org"], text: `${head}tail one` });
  const key = deliveryKey(identity, bare);
  assert.equal(deliveryKey(identity, { ...bare, text: `${head}a completely different tail` }), key);
  assert.notEqual(deliveryKey(identity, { ...bare, text: `${head.slice(1)}tail one` }), key);
  assert.equal(deliveryKey(identity, { ...bare, to: ["b@example.org", "a@example.org"] }), key);
  assert.equal(deliveryKey(identity, { ...bare, from: { address: bare.from.address, name: "Another Display Name" } }), key);
  const multibyte = baseMail({ messageId: null, text: "\u{20AC}".repeat(2000) });
  assert.equal(deliveryKey(identity, { ...multibyte, text: `${multibyte.text}more` }), deliveryKey(identity, multibyte));
});

test("a Message-ID can neither imitate a fingerprint key nor carry the newline that separates the two forms", () => {
  const identity = "sender:billing@vendor.example.com";
  const fingerprintKey = deliveryKey(identity, baseMail({ messageId: null }));
  assert.notEqual(deliveryKey(identity, baseMail({ messageId: `<${fingerprintKey}>` })), fingerprintKey);
  assert.equal(normalizeMessageId(`<\n${fingerprintKey}>`), null);
  assert.equal(normalizeMessageId(`<a\n\nb@example.com>`), null);
});

test("truncated and malformed messages are told apart by the digest of the original bytes", () => {
  const identity = "sender:billing@vendor.example.com";
  const truncated = (digest: string) => baseMail({ messageId: null, from: { address: "", name: "" }, to: [], subject: "", date: null, text: "", truncated: true, rawSha256: sha256Hex(digest), rawSize: 900_000 });
  assert.notEqual(deliveryKey(identity, truncated("one")), deliveryKey(identity, truncated("two")));
  assert.equal(deliveryKey(identity, truncated("one")), deliveryKey(identity, truncated("one")));
  assert.notEqual(contentHash(truncated("one")), contentHash(truncated("two")));
  assert.equal(contentHash(truncated("one")), contentHash(truncated("one")));
  const malformed = (digest: string) => baseMail({ messageId: null, from: { address: "", name: "" }, to: [], subject: "", date: null, text: "", malformed: true, rawSha256: sha256Hex(digest) });
  assert.notEqual(deliveryKey(identity, malformed("one")), deliveryKey(identity, malformed("two")));
  assert.notEqual(contentHash(malformed("one")), contentHash(malformed("two")));
});

test("contentHash ignores transport details so a redelivery hashes the same", () => {
  const mail = baseMail();
  const hash = contentHash(mail);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(contentHash({ ...mail, rawSha256: sha256Hex("another trace"), rawSize: 999 }), hash);
  assert.equal(contentHash({ ...mail, headers: { "delivered-to": "x@example.org", "return-path": "<a@example.org>" } }), hash);
  assert.equal(contentHash({ ...mail, authResults: null }), hash);
  assert.equal(contentHash({ ...mail, messageId: "<different@example.com>" }), hash);
  assert.equal(contentHash({ ...mail, from: { address: mail.from.address, name: "Other Name" } }), hash);
  assert.equal(contentHash({ ...mail, to: [...mail.to].reverse() }), hash);
});

test("contentHash changes when anything a person would call a different message changes", () => {
  const mail = baseMail({ to: ["a@example.org", "b@example.org"], cc: ["c@example.org"], attachments: [{ filename: "a.pdf", mimeType: "application/pdf", size: 10 }] });
  const hash = contentHash(mail);
  const changed: Partial<NormalizedMail>[] = [
    { from: { address: "other@vendor.example.com", name: "Billing" } },
    { to: ["a@example.org"] },
    { cc: [] },
    { subject: "Invoice 2" },
    { date: "2026-03-03T09:15:00.000Z" },
    { text: `${mail.text} Now for 1,000,000.` },
    { attachments: [{ filename: "a.pdf", mimeType: "application/pdf", size: 11 }] },
    { attachments: [] },
  ];
  for (const change of changed) assert.notEqual(contentHash({ ...mail, ...change }), hash, JSON.stringify(change));
});

test("a redelivery of a fixture through different relays keeps its delivery key and content hash, and another message does not", async () => {
  const fixture = fixtures.vendorInvoice();
  const identity = "sender:billing@vendor.example.com";
  const first = await parseFixture(fixture);
  const relayed = await parseMime(`Received: from relay2.example.net by mx.cloudflare.net; Mon, 02 Mar 2026 09:16:10 +0000\r\nX-Trace: retry-2\r\n${fixture.raw}`, { cfAuthenticationResults: fixture.authResults });
  assert.notEqual(relayed.rawSha256, first.rawSha256);
  assert.equal(deliveryKey(identity, relayed), deliveryKey(identity, first));
  assert.equal(contentHash(relayed), contentHash(first));

  const other = await parseFixture(fixtures.attachmentOnlyInvoice());
  assert.notEqual(deliveryKey(identity, other), deliveryKey(identity, first));
  assert.notEqual(contentHash(other), contentHash(first));
});

test("a reused Message-ID with different content keeps the delivery key and changes the hash", async () => {
  const identity = "sender:billing@vendor.example.com";
  const original = await parseFixture(fixtures.vendorInvoice());
  const reused = await parseMime(fixtures.vendorInvoice().raw.replace("EUR 1,250.00", "EUR 9,999.00"));
  assert.equal(deliveryKey(identity, reused), deliveryKey(identity, original));
  assert.notEqual(contentHash(reused), contentHash(original));
});

test("fixtures without a Message-ID still get distinct, stable delivery keys", async () => {
  const identity = "sender:billing@vendor.example.com";
  const fixture = fixtures.missingMessageId();
  const first = await parseFixture(fixture);
  const again = await parseMime(fixture.raw, { cfAuthenticationResults: fixture.authResults });
  assert.equal(first.messageId, null);
  assert.equal(deliveryKey(identity, first), deliveryKey(identity, again));
  assert.notEqual(deliveryKey(identity, first), deliveryKey(identity, await parseFixture(fixtures.vendorInvoice())));
});
