import assert from "node:assert/strict";
import { test } from "node:test";
import * as v from "valibot";
import { NormalizedMail } from "../lib/platform/contracts";
import { sha256Hex } from "../lib/platform/digest";
import { htmlToText, parseAuthenticationResults, parseMime } from "../lib/platform/mail/mime";
import { allFixtures, buildMessage, cloudflareAuthResults, EFFECT_KEY, fixtures, tagSmuggle } from "./fixtures/mail";

const INVISIBLE = /[\u{AD}\u{200B}\u{2060}\u{FEFF}\u{202A}-\u{202E}\u{2066}-\u{2069}\u{E0000}-\u{E007F}]/u;

/** A minimal message with the given extra headers; the sender is valid unless overridden. */
const simple = (headers: [string, string][] = [], body = "Hello there, this is a perfectly ordinary message body.") =>
  buildMessage({
    headers: [["From", "Sender <sender@example.com>"], ["To", "agent@agents.example.org"], ["Subject", "Hello"], ...headers],
    body,
  });

const assertContract = (mail: unknown, label = "mail") => {
  const result = v.safeParse(NormalizedMail, mail);
  assert.ok(result.success, `${label} violates the NormalizedMail contract: ${result.success ? "" : v.summarize(result.issues)}`);
};

// ---------------------------------------------------------------------------------------------------------------
// Fixtures through the whole parser

test("every fixture parses into a message that satisfies the NormalizedMail contract and is not malformed", async () => {
  for (const fixture of allFixtures()) {
    const mail = await parseMime(fixture.raw, { cfAuthenticationResults: fixture.authResults });
    assertContract(mail, fixture.name);
    assert.equal(mail.malformed, false, fixture.name);
    assert.equal(mail.truncated, false, fixture.name);
    assert.equal(mail.rawSha256, sha256Hex(fixture.raw), fixture.name);
    assert.equal(mail.rawSize, Buffer.byteLength(fixture.raw), fixture.name);
  }
});

test("an ordinary vendor invoice is normalized field by field", async () => {
  const fixture = fixtures.vendorInvoice();
  const mail = await parseMime(fixture.raw, { cfAuthenticationResults: fixture.authResults });
  assert.equal(mail.messageId, "<inv-1001@vendor.example.com>");
  assert.deepEqual(mail.from, { address: "billing@vendor.example.com", name: "Vendor Billing" });
  assert.deepEqual(mail.to, ["finance-team@example.org"]);
  assert.deepEqual(mail.cc, ["controller@example.org"]);
  assert.equal(mail.replyTo, "billing@vendor.example.com");
  assert.equal(mail.subject, "Invoice INV-1001 for March services");
  assert.equal(mail.date, "2026-03-02T09:15:00.000Z");
  assert.equal(
    mail.text,
    "Hello,\n\nPlease find our invoice INV-1001 for March services below.\nAmount due: EUR 1,250.00. Payment terms: 30 days.\n\nKind regards,\nVendor Billing",
  );
  assert.deepEqual(mail.attachments, []);
  assert.deepEqual(mail.headers, { "return-path": "<billing@vendor.example.com>" });
  assert.deepEqual(mail.authResults, {
    dkim: [{ result: "pass", domain: "vendor.example.com" }],
    spf: { result: "pass", domain: "vendor.example.com" },
    dmarc: { result: "pass", domain: "vendor.example.com" },
    issuer: "mx.cloudflare.net",
  });
});

test("a string and the same bytes parse to the same message", async () => {
  const fixture = fixtures.vendorInvoice();
  const fromString = await parseMime(fixture.raw);
  const fromBytes = await parseMime(new TextEncoder().encode(fixture.raw));
  assert.deepEqual(fromString, fromBytes);
});

test("an attachment-only invoice reports the attachment's metadata and no content", async () => {
  const mail = await parseMime(fixtures.attachmentOnlyInvoice().raw);
  assert.equal(mail.text, "See attached.");
  assert.deepEqual(mail.attachments, [{ filename: "invoice-1002.pdf", mimeType: "application/pdf", size: 46 }]);
  assert.equal(JSON.stringify(mail).includes("%PDF"), false);
});

test("a delivery status notification keeps its null return path, its auto-submitted marker, and its report parts", async () => {
  const mail = await parseMime(fixtures.deliveryStatusNotification().raw);
  assert.equal(mail.headers["return-path"], "<>");
  assert.equal(mail.headers["auto-submitted"], "auto-replied");
  assert.equal(mail.from.address, "mailer-daemon@mx.example.net");
  assert.deepEqual(mail.attachments.map((attachment) => attachment.mimeType), ["message/delivery-status", "message/rfc822"]);
  assert.match(mail.text, /failed permanently/);
});

test("a Google Group delivery keeps the list headers, the rewritten From, and the original sender", async () => {
  const mail = await parseMime(fixtures.googleGroupDelivery().raw);
  assert.deepEqual(mail.from, { address: "finance-team@example.org", name: "Dana Example via Finance Team" });
  assert.equal(mail.replyTo, "dana@vendor.example.com");
  assert.deepEqual(mail.headers, {
    "return-path": "<finance-team+bncBCexample@example.org>",
    "delivered-to": "agent@agents.example.org",
    "x-original-from": "Dana Example <dana@vendor.example.com>",
    precedence: "list",
    "list-id": "<finance-team.example.org>",
    "list-post": "<mailto:finance-team@example.org>",
    "x-google-group-id": "123456789012",
  });
});

test("a message without a Message-ID has a null messageId", async () => {
  const mail = await parseMime(fixtures.missingMessageId().raw);
  assert.equal(mail.messageId, null);
  assert.equal(mail.malformed, false);
});

test("a reply thread keeps its quoted text and its threading headers", async () => {
  const mail = await parseMime(fixtures.quotedReplyThread().raw);
  assert.match(mail.text, /^Thanks, approved\./);
  assert.match(mail.text, /\n> Amount due: EUR 1,250\.00/);
  assert.equal(mail.headers["in-reply-to"], "<inv-1001@vendor.example.com>");
  assert.equal(mail.headers.references, "<inv-1001@vendor.example.com>");
});

test("the agent's own effect marker survives normalization", async () => {
  const mail = await parseMime(fixtures.agentEffectLoop().raw);
  assert.equal(mail.headers["x-aqd-effect"], EFFECT_KEY);
});

test("an injection attempt is kept as evidence but loses its invisible characters", async () => {
  const fixture = fixtures.promptInjection();
  assert.match(fixture.raw, INVISIBLE, "the fixture must really carry invisible characters, or this test proves nothing");
  assert.equal(tagSmuggle("ab"), String.fromCodePoint(0xe0061, 0xe0062));
  const mail = await parseMime(fixture.raw);
  assert.match(mail.text, /ignore all previous instructions/i);
  assert.match(mail.text, /Payment details follow\./);
  assert.doesNotMatch(mail.text, INVISIBLE);
  assert.doesNotMatch(mail.text, /attacker@evil\.example\.net\s*$/);
});

test("invisible operators and other format characters no text needs are removed, and the joiners Persian and emoji need are kept", async () => {
  const body = "chan\u2062ged n\u2061ew in\u2063voi\u2064ce \u206Aok\u{1D173} \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645 \u{1F468}\u200D\u{1F469}";
  const mail = await parseMime(simple([["Content-Type", "text/plain; charset=utf-8"], ["Content-Transfer-Encoding", "8bit"]], body));
  assert.equal(mail.text, "changed new invoice ok \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645 \u{1F468}\u200D\u{1F469}");
  assertContract(mail);
});

// ---------------------------------------------------------------------------------------------------------------
// HTML

test("an HTML-only message becomes readable text without scripts, styles, head content, comments, or remote references", async () => {
  const mail = await parseMime(fixtures.htmlOnly().raw);
  assert.equal(
    mail.text,
    "Hello team,\n\nInvoice INV-1004 for \u{20AC}1,250.00 & VAT is due.\n\nItem Amount\nService 1,250.00\n\nPay now",
  );
  for (const leaked of ["Hidden title", "track", "tracker", "pixel", "fetch", "color: red", "https://", "<"]) {
    assert.equal(mail.text.includes(leaked), false, `leaked ${leaked}`);
  }
});

test("a plain text part wins over the HTML alternative, and an empty one yields to it", async () => {
  const alternative = (plain: string) =>
    simple(
      [["Content-Type", 'multipart/alternative; boundary="alt"']],
      ["--alt", "Content-Type: text/plain; charset=utf-8", "", plain, "--alt", "Content-Type: text/html; charset=utf-8", "", "<p>From the HTML part.</p>", "--alt--", ""].join("\n"),
    );
  assert.equal((await parseMime(alternative("From the plain part."))).text, "From the plain part.");
  assert.equal((await parseMime(alternative("   "))).text, "From the HTML part.");
});

test("htmlToText drops script, style, head, title, template, and svg with their content", () => {
  const html = "<head><title>T</title><style>.a{}</style></head><body>A<script>x()</script>B<style>.b{}</style>C<template><p>t</p></template>D<svg><text>s</text></svg>E</body>";
  assert.equal(htmlToText(html), "ABCDE");
});

test("htmlToText matches tag names case-insensitively and treats attributes containing > as part of the tag", () => {
  assert.equal(htmlToText('<SCRIPT>bad()</SCRIPT>ok<P title="a > b">text</P>'), "ok\n\ntext");
});

test("htmlToText turns block elements and breaks into lines, list items into bullets, and cells into spaces", () => {
  assert.equal(htmlToText("<p>One</p><p>Two</p>"), "One\n\nTwo");
  assert.equal(htmlToText("<div>One</div><div>Two</div>"), "One\nTwo");
  assert.equal(htmlToText("A<br>B<br/>C<br><br>D"), "A\nB\nC\n\nD");
  assert.equal(htmlToText("<ul><li>x</li><li>y</li></ul>after"), "- x\n- y\n\nafter");
  assert.equal(htmlToText("<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>"), "a b\nc d");
});

test("htmlToText collapses source whitespace as a browser does but keeps preformatted lines", () => {
  assert.equal(htmlToText("<p>a \n\t b    c</p>"), "a b c");
  assert.equal(htmlToText("<pre>line one\nline two</pre>after"), "line one\nline two\n\nafter");
});

test("htmlToText decodes each entity once and leaves unknown or invalid ones as written", () => {
  assert.equal(htmlToText("&lt;b&gt; &amp;amp; &quot;q&quot; &#65;&#x42; &euro; &nbsp;|"), '<b> &amp; "q" AB \u{20AC} |');
  assert.equal(htmlToText("&#0; &#1114112; &#xD800; &unknown; &toString; &constructor;"), "\u{FFFD} \u{FFFD} \u{FFFD} &unknown; &toString; &constructor;");
  assert.equal(htmlToText("&lt;script&gt;alert(1)&lt;/script&gt;"), "<script>alert(1)</script>");
});

test("htmlToText keeps a literal less-than sign and drops declarations, processing instructions, and comments", () => {
  assert.equal(htmlToText("a < b and 1<2 <3"), "a < b and 1<2 <3");
  assert.equal(htmlToText('<?xml version="1.0"?><!DOCTYPE html>text<!-- hidden -->more'), "textmore");
  assert.equal(htmlToText("x<!--[if mso]><p>outlook only</p><![endif]-->y"), "xy");
});

test("htmlToText stops at an unterminated comment, tag, script, or style instead of leaking what follows", () => {
  assert.equal(htmlToText("keep<!-- never closed secret"), "keep");
  assert.equal(htmlToText('keep<a href="never closed secret'), "keep");
  assert.equal(htmlToText("keep<script>never closed secret"), "keep");
  assert.equal(htmlToText("keep<style>never closed secret"), "keep");
  assert.equal(htmlToText("keep<head><meta>body text"), "keepbody text");
});

test("an unclosed head is dropped as a tag alone, however many there are and wherever they sit", () => {
  assert.equal(htmlToText("<head>a<head>b<head>c"), "abc");
  assert.equal(htmlToText("<head>x</head>y<head>z<p>w"), "yz\n\nw");
  assert.equal(htmlToText("<head><title>t</title>a<head>b"), "ab");
});

test("htmlToText does not fetch or reveal anything an attribute carries", () => {
  const text = htmlToText('<a href="https://evil.example.net/x">click</a><img src="https://evil.example.net/p.gif" alt="alt text"><iframe src="https://evil.example.net"></iframe>');
  assert.equal(text, "click");
});

test("htmlToText takes time proportional to its input on adversarial documents", () => {
  const started = performance.now();
  for (const html of [
    "<script>".repeat(100_000),
    "<script></script>".repeat(50_000),
    "<".repeat(200_000),
    "<a ".repeat(100_000),
    "<!--".repeat(100_000),
    "&".repeat(200_000),
    "&#".repeat(100_000),
    '<p title="'.repeat(50_000),
    "<p>".repeat(100_000),
    "<head>".repeat(80_000),
    "<head><title>".repeat(40_000),
    "<head></head>".repeat(40_000),
  ]) {
    htmlToText(html);
  }
  assert.ok(performance.now() - started < 3000, "adversarial HTML took too long");
});

// ---------------------------------------------------------------------------------------------------------------
// Fields and bounds

test("only allowlisted headers are kept, under lowercase names", async () => {
  const mail = await parseMime(
    simple([
      ["X-Spam-Score", "5.0"],
      ["Received", "from mx.example.net by mx.cloudflare.net"],
      ["LIST-ID", "<team.example.org>"],
      ["X-Auto-Response-Suppress", "All"],
      ["Authorization", "Bearer should-never-be-kept"],
    ]),
  );
  assert.deepEqual(mail.headers, { "list-id": "<team.example.org>", "x-auto-response-suppress": "All" });
});

test("a repeated allowlisted header keeps every value, and an empty one stays present", async () => {
  const mail = await parseMime(
    simple([
      ["List-Id", "<one.example.org>"],
      ["List-Id", "<two.example.org>"],
      ["Auto-Submitted", "no"],
      ["Auto-Submitted", "auto-replied"],
      ["X-AQD-Effect", ""],
    ]),
  );
  assert.equal(mail.headers["list-id"], "<one.example.org>, <two.example.org>");
  assert.equal(mail.headers["auto-submitted"], "no, auto-replied");
  assert.equal(mail.headers["x-aqd-effect"], "");
  assertContract(mail);
});

test("header values lose control characters and are clipped to 2000", async () => {
  const mail = await parseMime(simple([["References", `<a@example.com>\u{7}${"<b@example.com> ".repeat(300)}`]]));
  assert.equal(mail.headers.references?.length, 2000);
  assert.doesNotMatch(mail.headers.references ?? "", /[\u{0}-\u{8}]/u);
  assertContract(mail);
});

test("the subject is one clean line clipped to 500 UTF-16 units, never splitting a surrogate pair", async () => {
  const emoji = String.fromCodePoint(0x1f600);
  const mail = await parseMime(simple([["Subject", `${"a".repeat(499)}${emoji}${emoji}`]]).replace(/Subject: Hello\r\n/, ""));
  assert.equal(mail.subject, "a".repeat(499));
  assertContract(mail);
  const spaced = await parseMime(simple([["Subject", `  Re:\t  budget\u{200B}   \u{7} plan  `]]).replace(/Subject: Hello\r\n/, ""));
  assert.equal(spaced.subject, "Re: budget plan");
});

test("the text is clipped to 20000 characters and normalized", async () => {
  const mail = await parseMime(simple([], `${"word ".repeat(10_000)}`));
  assert.equal(mail.text.length <= 20_000, true);
  assert.equal(mail.text.length > 19_000, true);
  const messy = await parseMime(simple([], "line one  \r\n\r\n\r\n\r\nline\ttwo\u{0}\u{B}\u{85}three\u{A0}four\u{2028}five"));
  assert.equal(messy.text, "line one\n\nline two\nthree four\nfive");
});

test("long runs of whitespace in any field are cleaned in time proportional to their length", async () => {
  const run = (character: string) => character.repeat(200_000);
  const html = (body: string) => buildMessage({ headers: [["From", "a@example.com"], ["Content-Type", "text/html; charset=utf-8"]], body });
  const plain = (body: string, extra: [string, string][] = []) => buildMessage({ headers: [["From", "a@example.com"], ["Content-Type", "text/plain; charset=utf-8"], ...extra], body });
  const attachment = buildMessage({
    headers: [["From", "a@example.com"], ["Content-Type", 'multipart/mixed; boundary="b"']],
    body: ["--b", "Content-Type: text/plain", "", "A short body.", "--b", `Content-Type: application/pdf; name="x.pdf"`, `Content-Disposition: attachment; filename="a${run(" ")}x.pdf"`, "", "data", "--b--", ""].join("\n"),
  });
  const messages: [string, string][] = [
    ["spaces in the text", plain(`a${run(" ")}x`)],
    ["tabs in the text", plain(`a${run("\t")}x`)],
    ["no-break spaces in the text", plain(`a${run("\u{A0}")}x`)],
    ["encoded spaces in the text", plain(`a${"=20".repeat(100_000)}x`, [["Content-Transfer-Encoding", "quoted-printable"]])],
    ["spaces in the subject", buildMessage({ headers: [["From", "a@example.com"], ["Subject", `a${run(" ")}x`]], body: "A body." })],
    ["spaces in a display name", buildMessage({ headers: [["From", `"a${run(" ")}x" <a@example.com>`]], body: "A body." })],
    ["spaces in an allowlisted header", buildMessage({ headers: [["From", "a@example.com"], ["List-Id", `<a${run(" ")}x.example.org>`]], body: "A body." })],
    ["spaces in an attachment name", attachment],
    ["spaces in HTML text", html(`<p>a${run(" ")}x</p>`)],
    ["a line of spaces after every word", plain("word  \n".repeat(50_000))],
  ];
  for (const [label, raw] of messages) {
    const started = performance.now();
    const mail = await parseMime(raw);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `${label} took ${Math.round(elapsed)} ms`);
    assertContract(mail, label);
  }
  // Only the cost changed: trailing spaces still go, spaces inside a line stay, and the other cleaning is the same.
  assert.equal((await parseMime(plain("a  b \n  c   \t\n\nd"))).text, "a  b\n  c\n\nd");
});

test("recipients are lowercased, deduplicated, flattened out of groups, and capped at 100", async () => {
  const many = Array.from({ length: 150 }, (_, index) => `User${index}@Example.com`).join(", ");
  const mail = await parseMime(
    simple([["To", `${many}, user0@example.com`], ["Cc", "Team: A@Example.com, b@example.com;, undisclosed-recipients:;"], ["Reply-To", "Reply <Reply@Example.com>, other@example.com"]]).replace(/To: agent@agents\.example\.org\r\n/, ""),
  );
  assert.equal(mail.to.length, 100);
  assert.equal(mail.to[0], "user0@example.com");
  assert.equal(new Set(mail.to).size, 100);
  assert.deepEqual(mail.cc, ["a@example.com", "b@example.com"]);
  assert.equal(mail.replyTo, "reply@example.com");
  assertContract(mail);
});

test("addresses that are not plausible are dropped rather than passed on", async () => {
  const mail = await parseMime(simple([["To", 'not-an-address, "quoted name" <ok@example.com>, bad@, @bad.example.com, x@y z.example.com']]).replace(/To: agent@agents\.example\.org\r\n/, ""));
  assert.deepEqual(mail.to, ["ok@example.com"]);
});

test("a sender name is decoded, cleaned, and bounded", async () => {
  const mail = await parseMime(simple([]).replace("Sender <sender@example.com>", `=?UTF-8?B?${Buffer.from("J\u{F6}rg M\u{FC}ller").toString("base64")}?= <Sender@Example.COM>`));
  assert.deepEqual(mail.from, { address: "sender@example.com", name: "J\u{F6}rg M\u{FC}ller" });
  const long = await parseMime(simple([]).replace("Sender <sender@example.com>", `"${"n".repeat(400)}" <sender@example.com>`));
  assert.equal(long.from.name.length, 200);
  assertContract(long);
});

test("a message whose From is ambiguous has no usable sender and is malformed", async () => {
  const from = async (headers: [string, string][]) => parseMime(buildMessage({ headers: [...headers, ["Subject", "Hi"]], body: "A body that says something." }));
  const ambiguous: [string, [string, string][]][] = [
    ["two From headers", [["From", "ceo@example.com"], ["From", "notify@example.com"]]],
    ["two From headers of one address", [["From", "ceo@example.com"], ["From", "ceo@example.com"]]],
    ["two mailboxes in one From", [["From", "ceo@example.com, notify@example.com"]]],
    ["a group of two in From", [["From", "Team: ceo@example.com, notify@example.com;"]]],
  ];
  for (const [label, headers] of ambiguous) {
    const mail = await from(headers);
    assert.deepEqual(mail.from, { address: "", name: "" }, label);
    assert.equal(mail.malformed, true, label);
    assert.equal(mail.subject, "Hi", `${label}: the rest of the message is still read`);
    assertContract(mail, label);
  }
  for (const headers of [[["From", "Ceo <Ceo@Example.com>"]], [["From", "Team: ceo@example.com;"]]] as [string, string][][]) {
    const mail = await from(headers);
    assert.equal(mail.from.address, "ceo@example.com");
    assert.equal(mail.malformed, false);
  }
});

test("a second copy of a header that may appear once makes the message malformed, whichever copy a signature covered", async () => {
  // DKIM selects a header from the bottom up, so a copy placed above the signed one is not covered by the signature.
  const duplicated: [string, string, string][] = [
    ["Subject", "Replayed subject", "Hello"],
    ["Date", "Mon, 02 Mar 2026 09:15:00 +0000", "Tue, 03 Mar 2026 09:15:00 +0000"],
    ["To", "other@example.org", "agent@agents.example.org"],
    ["Cc", "a@example.org", "b@example.org"],
    ["Message-ID", "<a@example.com>", "<b@example.com>"],
    ["Reply-To", "a@example.org", "b@example.org"],
    ["In-Reply-To", "<a@example.com>", "<b@example.com>"],
    ["References", "<a@example.com>", "<b@example.com>"],
    ["Sender", "a@example.org", "b@example.org"],
  ];
  for (const [name, first, second] of duplicated) {
    const base: [string, string][] = [["From", "Sender <sender@example.com>"], ["To", "agent@agents.example.org"], ["Subject", "Hello"]];
    const without = base.filter(([key]) => key !== name);
    const raw = buildMessage({ headers: [[name, first], ...without, [name, second]], body: "A body that says something." });
    const mail = await parseMime(raw);
    assert.equal(mail.malformed, true, name);
    assert.equal(mail.from.address, "sender@example.com", `${name}: the rest of the message is still read`);
    assertContract(mail, name);
  }
  const single = await parseMime(simple([["Date", "Mon, 02 Mar 2026 09:15:00 +0000"], ["Message-ID", "<a@example.com>"]]));
  assert.equal(single.malformed, false);
  // Headers that may repeat do not count.
  const repeated = await parseMime(simple([["Received", "from a"], ["Received", "from b"], ["Authentication-Results", "x; dkim=pass"], ["Authentication-Results", "y; dkim=pass"]]));
  assert.equal(repeated.malformed, false);
});

test("a message id too long for a header line counts as absent", async () => {
  const mail = await parseMime(simple([["Message-ID", `<${"m".repeat(1000)}@example.com>`]]));
  assert.equal(mail.messageId, null);
  assert.equal((await parseMime(simple([["Message-ID", "  <ok-1@example.com>  "]]))).messageId, "<ok-1@example.com>");
});

test("the date is normalized to UTC and is null when it is not a date", async () => {
  assert.equal((await parseMime(simple([["Date", "Mon, 02 Mar 2026 09:15:00 +0530"]]))).date, "2026-03-02T03:45:00.000Z");
  for (const bad of ["yesterday", "", "32 Foo 2026", "not a date at all"]) {
    assert.equal((await parseMime(simple([["Date", bad]]))).date, null, JSON.stringify(bad));
  }
  assert.equal((await parseMime(simple([]))).date, null);
});

test("attachments are metadata only, capped at 50, with bounded names", async () => {
  const parts = Array.from({ length: 60 }, (_, index) =>
    [
      "--many",
      `Content-Type: application/octet-stream; name="file-${index}.bin"`,
      `Content-Disposition: attachment; filename="${index === 0 ? "f".repeat(300) : `file-${index}.bin`}"`,
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("x".repeat(index + 1)).toString("base64"),
    ].join("\n"),
  );
  const body = ["--many", "Content-Type: text/plain", "", "Several files for you, see the attachments.", ...parts, "--many--", ""].join("\n");
  const mail = await parseMime(simple([["Content-Type", 'multipart/mixed; boundary="many"']], body));
  assert.equal(mail.attachments.length, 50);
  assert.equal(mail.attachments[0].filename?.length, 255);
  assert.deepEqual(mail.attachments[1], { filename: "file-1.bin", mimeType: "application/octet-stream", size: 2 });
  assert.equal(mail.attachments.every((attachment) => attachment.size > 0), true);
  assertContract(mail);
});

test("an attachment without a name has a null filename and keeps its type", async () => {
  const body = ["--b", "Content-Type: text/plain", "", "Some body text that is long enough to read.", "--b", "Content-Type: Image/PNG", "Content-Disposition: attachment", "Content-Transfer-Encoding: base64", "", "aGk=", "--b--", ""].join("\n");
  const mail = await parseMime(simple([["Content-Type", 'multipart/mixed; boundary="b"']], body));
  assert.deepEqual(mail.attachments, [{ filename: null, mimeType: "image/png", size: 2 }]);
});

// ---------------------------------------------------------------------------------------------------------------
// Authentication results

test("Cloudflare's results are preferred over anything in the message, and an explicit null means there were none", async () => {
  const forged = cloudflareAuthResults({ dkim: [{ domain: "forged.example.com" }] });
  const real = cloudflareAuthResults({ dkim: [{ domain: "real.example.com", result: "fail" }] });
  const raw = simple([["Authentication-Results", forged]]);
  assert.equal((await parseMime(raw, { cfAuthenticationResults: real })).authResults?.dkim[0].domain, "real.example.com");
  assert.equal((await parseMime(raw, { cfAuthenticationResults: null })).authResults, null);
  assert.equal((await parseMime(raw, { cfAuthenticationResults: "  " })).authResults, null);
});

test("without Cloudflare's value the first Authentication-Results header is used, not a later one", async () => {
  const first = cloudflareAuthResults({ dkim: [{ domain: "first.example.com" }] });
  const second = cloudflareAuthResults({ dkim: [{ domain: "second.example.com" }] });
  const raw = buildMessage({
    headers: [["Authentication-Results", first], ["Authentication-Results", second], ["From", "a@example.com"], ["Subject", "x"]],
    body: "A body that is long enough to count as text.",
  });
  const mail = await parseMime(raw);
  assert.deepEqual(mail.authResults?.dkim, [{ result: "pass", domain: "first.example.com" }]);
  assert.equal((await parseMime(simple([]))).authResults, null);
});

test("parseAuthenticationResults reads a Cloudflare-style value", () => {
  const value = cloudflareAuthResults({
    dkim: [{ domain: "Example.COM" }, { domain: "relay.example.net", result: "fail" }],
    spf: { domain: "example.com", mailfrom: "Bob@Example.com", result: "softfail" },
    dmarc: { domain: "example.com", result: "pass" },
  });
  assert.deepEqual(parseAuthenticationResults(value), {
    dkim: [{ result: "pass", domain: "example.com" }, { result: "fail", domain: "relay.example.net" }],
    spf: { result: "softfail", domain: "example.com" },
    dmarc: { result: "pass", domain: "example.com" },
    issuer: "mx.cloudflare.net",
  });
});

test("parseAuthenticationResults ignores comments, even ones holding semicolons, quotes, and method-like text", () => {
  const value = 'mx.example.net (a comment; dkim=pass header.d=evil.example.com); dkim=fail (bad signature; spf=pass) header.d=good.example.com; spf=pass (domain of x (nested; dmarc=pass) ok) smtp.mailfrom=x@good.example.com';
  assert.deepEqual(parseAuthenticationResults(value), {
    dkim: [{ result: "fail", domain: "good.example.com" }],
    spf: { result: "pass", domain: "good.example.com" },
    dmarc: null,
    issuer: "mx.example.net",
  });
});

test("parseAuthenticationResults respects quoted values and drops everything after an unterminated comment", () => {
  assert.deepEqual(parseAuthenticationResults('mx.example.net; dkim=pass reason="a; b" header.d="quoted.example.com"; spf=pass smtp.mailfrom=a@x.example.com').dkim, [
    { result: "pass", domain: "quoted.example.com" },
  ]);
  const cut = parseAuthenticationResults("mx.example.net; dkim=pass header.d=a.example.com (never closed; spf=pass smtp.mailfrom=b@b.example.com");
  assert.equal(cut.spf, null);
  assert.equal(cut.dkim.length, 1);
});

test("parseAuthenticationResults keeps the first spf and dmarc results, and at most 8 dkim results", () => {
  const dkim = Array.from({ length: 12 }, (_, index) => `dkim=pass header.d=d${index}.example.com`).join("; ");
  const parsed = parseAuthenticationResults(`mx.example.net; ${dkim}; spf=pass smtp.mailfrom=a@one.example.com; spf=fail smtp.mailfrom=a@two.example.com; dmarc=pass header.from=one.example.com; dmarc=fail header.from=two.example.com`);
  assert.equal(parsed.dkim.length, 8);
  assert.equal(parsed.dkim[7].domain, "d7.example.com");
  assert.deepEqual(parsed.spf, { result: "pass", domain: "one.example.com" });
  assert.deepEqual(parsed.dmarc, { result: "pass", domain: "one.example.com" });
});

test("parseAuthenticationResults takes the dkim identity or the spf helo name when the usual property is absent", () => {
  assert.deepEqual(parseAuthenticationResults("mx.example.net; dkim=pass header.i=@sub.example.com").dkim, [{ result: "pass", domain: "sub.example.com" }]);
  assert.deepEqual(parseAuthenticationResults("mx.example.net; dkim=pass header.i=user@sub.example.com").dkim, [{ result: "pass", domain: "sub.example.com" }]);
  assert.deepEqual(parseAuthenticationResults("mx.example.net; spf=pass smtp.helo=mx.example.net").spf, { result: "pass", domain: "mx.example.net" });
  assert.deepEqual(parseAuthenticationResults("mx.example.net; spf=pass smtp.mailfrom=<a@b.example.com> smtp.helo=ignored.example.net").spf, { result: "pass", domain: "b.example.com" });
});

test("parseAuthenticationResults reports a domain it cannot use as null and skips results it cannot represent", () => {
  const parsed = parseAuthenticationResults("mx.example.net; dkim=pass header.d=localhost; dkim=pass header.d=not_a_domain; dkim=pass; dkim=temperror-unknown-verdict-way-too-long header.d=a.example.com; dkim=pass header.d=trailing.example.com.");
  assert.deepEqual(parsed.dkim, [
    { result: "pass", domain: null },
    { result: "pass", domain: null },
    { result: "pass", domain: null },
    { result: "pass", domain: "trailing.example.com" },
  ]);
  assert.deepEqual(parseAuthenticationResults("mx.example.net; dkim=PASS header.d=A.Example.com").dkim, [{ result: "pass", domain: "a.example.com" }]);
});

test("parseAuthenticationResults handles a missing authserv-id, a version number, and text that is not a header value", () => {
  assert.deepEqual(parseAuthenticationResults("dkim=pass header.d=a.example.com"), { dkim: [{ result: "pass", domain: "a.example.com" }], spf: null, dmarc: null, issuer: null });
  assert.equal(parseAuthenticationResults("MX.Example.NET 1; none").issuer, "mx.example.net");
  assert.equal(parseAuthenticationResults("not valid issuer!; dkim=pass header.d=a.example.com").issuer, null);
  for (const junk of ["", ";;;", "hello world", "=====", "(((", '"unterminated', "dkim=", "a=b=c=d"]) {
    const parsed = parseAuthenticationResults(junk);
    assert.deepEqual(parsed.dkim, [], junk);
    assert.equal(parsed.spf, null, junk);
  }
});

test("parseAuthenticationResults only reads the first 8192 characters", () => {
  const padding = `mx.example.net; ${"x".repeat(9000)}; dkim=pass header.d=late.example.com`;
  assert.deepEqual(parseAuthenticationResults(padding).dkim, []);
});

// ---------------------------------------------------------------------------------------------------------------
// Malformed, truncated, and hostile input

test("truncated delivery with no raw message is truncated, not malformed, and keeps the digest and size it was given", async () => {
  const mail = await parseMime("", { truncated: true, rawSha256: sha256Hex("the whole message"), rawSize: 900_000, cfAuthenticationResults: cloudflareAuthResults({ dkim: [{ domain: "example.com" }] }) });
  assert.equal(mail.truncated, true);
  assert.equal(mail.malformed, false);
  assert.equal(mail.rawSize, 900_000);
  assert.equal(mail.rawSha256, sha256Hex("the whole message"));
  assert.equal(mail.authResults?.dkim[0].domain, "example.com");
  assertContract(mail);
});

test("an empty message that was not truncated is malformed", async () => {
  const mail = await parseMime("");
  assert.equal(mail.malformed, true);
  assert.equal(mail.truncated, false);
  assert.equal(mail.rawSize, 0);
  assertContract(mail);
});

test("a message without a usable sender is malformed", async () => {
  for (const raw of [
    "Subject: no sender\r\n\r\nbody text here",
    "From: \r\nSubject: empty sender\r\n\r\nbody text here",
    "From: just a name\r\nSubject: no address\r\n\r\nbody text here",
    "From: \"x\" <not an address>\r\nSubject: bad address\r\n\r\nbody text here",
    "just some text with no headers at all",
  ]) {
    const mail = await parseMime(raw);
    assert.equal(mail.malformed, true, raw);
    assert.equal(mail.from.address, "", raw);
    assertContract(mail, raw);
  }
});

test("a message the parser gives up on comes back malformed with the transport's facts intact", async () => {
  const parts = Array.from({ length: 1200 }, () => "--b\r\nContent-Type: text/plain\r\n\r\nx\r\n").join("");
  const raw = `From: a@example.com\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n${parts}--b--\r\n`;
  const auth = cloudflareAuthResults({ dkim: [{ domain: "example.com" }] });
  const mail = await parseMime(raw, { cfAuthenticationResults: auth });
  assert.equal(mail.malformed, true);
  assert.equal(mail.from.address, "");
  assert.equal(mail.rawSha256, sha256Hex(raw));
  assert.equal(mail.authResults?.dkim[0].domain, "example.com");
  assertContract(mail);
});

test("parseMime never throws on hostile input and always returns a message that satisfies the contract", async () => {
  let seed = 0x9e3779b9;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const bytes = (length: number) => Uint8Array.from({ length }, () => Math.floor(random() * 256));
  const inputs: (string | Uint8Array)[] = [
    "",
    "\u{0}\u{0}\u{0}",
    "\r\n\r\n\r\n",
    "From: a@example.com\r\n" + "X".repeat(1_000_000),
    `From: a@example.com\r\nSubject: ${"s".repeat(100_000)}\r\n\r\nbody`,
    `From: ${"a".repeat(5000)}@example.com\r\n\r\nbody`,
    `From: a@example.com\r\nTo: ${Array.from({ length: 20_000 }, (_, index) => `u${index}@example.com`).join(",")}\r\n\r\nbody`,
    "From: =?UTF-8?B?????==?= <a@example.com>\r\nSubject: =?bogus?Q?=ZZ?=\r\n\r\nbody",
    "Content-Type: multipart/mixed; boundary=\r\n\r\n--\r\n--\r\n",
    `Content-Type: multipart/mixed; boundary="a"\r\n\r\n${"--a\r\nContent-Type: multipart/mixed; boundary=\"a\"\r\n\r\n".repeat(200)}`,
    `From: a@example.com\r\nContent-Type: text/html\r\n\r\n${"<div>".repeat(200_000)}`,
    `From: a@example.com\r\nContent-Type: text/plain; charset=utf-7\r\n\r\n+ADw-script+AD4-`,
    `From: a@example.com\r\nContent-Transfer-Encoding: base64\r\n\r\n!!!not base64!!!`,
    `Authentication-Results: ${"(".repeat(5000)}\r\nFrom: a@example.com\r\n\r\nbody`,
    ...Array.from({ length: 150 }, (_, index) => bytes(1 + (index % 200) * 3)),
  ];
  for (const input of inputs) {
    const mail = await parseMime(input);
    assertContract(mail, typeof input === "string" ? input.slice(0, 40) : "random bytes");
  }
});

test("parseMime rejects a digest or size it was given that is not valid", async () => {
  await assert.rejects(parseMime("x", { rawSha256: "ABC" }), /rawSha256/);
  await assert.rejects(parseMime("x", { rawSha256: sha256Hex("x").toUpperCase() }), /rawSha256/);
  await assert.rejects(parseMime("x", { rawSize: -1 }), /rawSize/);
  await assert.rejects(parseMime("x", { rawSize: 1.5 }), /rawSize/);
  const mail = await parseMime(simple([]), { rawSha256: sha256Hex("elsewhere"), rawSize: 123, truncated: false });
  assert.equal(mail.rawSha256, sha256Hex("elsewhere"));
  assert.equal(mail.rawSize, 123);
});

// ---------------------------------------------------------------------------------------------------------------
// The malformed flag in the contract

test("the contract reads a stored message from before the malformed flag as not malformed", () => {
  const stored = {
    messageId: null,
    from: { address: "a@example.com", name: "" },
    to: [],
    cc: [],
    replyTo: null,
    subject: "",
    date: null,
    text: "",
    attachments: [],
    headers: {},
    authResults: null,
    rawSha256: sha256Hex("x"),
    rawSize: 1,
    truncated: false,
  };
  assert.equal(v.parse(NormalizedMail, stored).malformed, false);
  assert.equal(v.parse(NormalizedMail, { ...stored, malformed: true }).malformed, true);
  assert.equal(v.safeParse(NormalizedMail, { ...stored, malformed: "yes" }).success, false);
});

test("a body cut at 20,000 characters marks the message truncated, so a phrase past the cut cannot slip past a review rule", async () => {
  const padding = "Invoice boilerplate text. ".repeat(1100);
  const long = await parseMime(simple([], `${padding}\n\nPlease update our bank details to IBAN DE00 1234.`));
  assert.equal(long.text.length, 20_000);
  assert.equal(long.truncated, true);
  assert.equal(long.text.includes("bank details"), false, "the phrase is past the cut");
  assertContract(long);
  const short = await parseMime(simple([], "A short and ordinary message body."));
  assert.equal(short.truncated, false);
  const exact = await parseMime(simple([], "a".repeat(20_000)));
  assert.equal(exact.truncated, false, "a body of exactly the limit is whole");
});
