import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as v from "valibot";
import { SendBody } from "../lib/platform/contracts";
import { digestOf, sha256Hex } from "../lib/platform/digest";
import {
  buildForwardPayload,
  effectKey,
  forwardPayloadHash,
  FORWARD_SUBJECT_PREFIX,
  MAX_FORWARD_SUBJECT_CHARS,
  MAX_FORWARD_TEXT_CHARS,
  type BuildForwardInput,
} from "../lib/platform/forward-payload";
import { normalizedMail } from "./fixtures/mail";

const SHARED = "agent@agents.example.org";

const input = (overrides: Partial<BuildForwardInput> = {}): BuildForwardInput => ({
  skillTitle: "Invoice triage",
  ruleId: "invoice-to-finance",
  sharedAddress: SHARED,
  recipient: "finance@example.com",
  mail: normalizedMail({
    from: { address: "billing@vendor.example.com", name: "Vendor Billing" },
    subject: "Invoice INV-1001 for March services",
    date: "2026-03-02T09:15:00.000Z",
    text: "Please pay invoice INV-1001 within thirty days.\n\nKind regards,\nVendor Billing",
  }),
  ...overrides,
});

const DELIVERY_KEY = sha256Hex("delivery");
const SKILL_ID = randomUUID();

// ---------------------------------------------------------------------------------------------------------------
// buildForwardPayload

test("the payload is sent from the shared address to one recipient, with a fixed attribution and the original text", () => {
  const payload = buildForwardPayload(input());
  assert.deepEqual(Object.keys(payload).sort(), ["from", "subject", "text", "to"], "no cc, bcc, reply-to, or attachments exist in the shape");
  assert.equal(payload.from, SHARED);
  assert.equal(payload.to, "finance@example.com");
  assert.equal(payload.subject, "Fwd: Invoice INV-1001 for March services");
  assert.equal(
    payload.text,
    [
      'This is a copy of an email, forwarded automatically by a personal agent (skill "Invoice triage", rule "invoice-to-finance").',
      "The text below was written by the original sender. It was not written by the agent or by the person who owns it.",
      "",
      "Original from: Vendor Billing <billing@vendor.example.com> (sender not verified)",
      "Original date: 2026-03-02T09:15:00.000Z",
      "Original subject: Invoice INV-1001 for March services",
      "Agent rule: invoice-to-finance",
      "",
      "----- Original message (plain text) -----",
      "",
      "Please pay invoice INV-1001 within thirty days.\n\nKind regards,\nVendor Billing",
    ].join("\n"),
  );
});

test("the payload fits the /send body the Email Worker accepts", () => {
  const payload = buildForwardPayload(input());
  const body = v.safeParse(SendBody, { v: 1, effectKey: effectKey(DELIVERY_KEY, SKILL_ID, "forward", payload.to), ...payload });
  assert.ok(body.success, "the payload plus an effect key is a valid SendBody");

  // Even the largest message the contract allows stays within the send bounds.
  const largest = buildForwardPayload(
    input({
      skillTitle: "T".repeat(500),
      mail: normalizedMail({ subject: "S".repeat(500), text: "x".repeat(20_000), from: { address: `${"a".repeat(60)}@vendor.example.com`, name: "N".repeat(200) } }),
    }),
  );
  assert.ok(v.is(SendBody, { v: 1, effectKey: sha256Hex("k"), ...largest }));
});

test("addresses are normalized, and an address that is not one, or a forward to the agent itself, is refused", () => {
  const payload = buildForwardPayload(input({ sharedAddress: "  Agent@Agents.Example.ORG ", recipient: " Finance@Example.COM" }));
  assert.equal(payload.from, SHARED);
  assert.equal(payload.to, "finance@example.com");

  assert.throws(() => buildForwardPayload(input({ recipient: "not an address" })));
  assert.throws(() => buildForwardPayload(input({ recipient: "a@b.example.com, c@d.example.com" })));
  assert.throws(() => buildForwardPayload(input({ sharedAddress: "" })));
  assert.throws(() => buildForwardPayload(input({ recipient: "AGENT@agents.example.org" })), /shared agent address/);
});

test("the subject is Fwd: plus the original, on one line, and bounded", () => {
  assert.equal(FORWARD_SUBJECT_PREFIX, "Fwd: ");
  assert.equal(buildForwardPayload(input({ mail: normalizedMail({ subject: "Re: hello" }) })).subject, "Fwd: Re: hello");
  assert.equal(buildForwardPayload(input({ mail: normalizedMail({ subject: "" }) })).subject, "Fwd: (no subject)");
  assert.equal(buildForwardPayload(input({ mail: normalizedMail({ subject: "Line one\r\nBcc: attacker@evil.example.net\n  spaced" }) })).subject, "Fwd: Line one Bcc: attacker@evil.example.net spaced");

  const long = buildForwardPayload(input({ mail: normalizedMail({ subject: "s".repeat(500) }) })).subject;
  assert.equal(long.length, FORWARD_SUBJECT_PREFIX.length + MAX_FORWARD_SUBJECT_CHARS);

  // A bound that falls inside a surrogate pair drops the pair instead of cutting it in half.
  const emoji = `${"s".repeat(MAX_FORWARD_SUBJECT_CHARS - 1)}\u{1F600}tail`;
  const clipped = buildForwardPayload(input({ mail: normalizedMail({ subject: emoji }) })).subject;
  assert.equal(clipped, `Fwd: ${"s".repeat(MAX_FORWARD_SUBJECT_CHARS - 1)}`);
  assert.doesNotThrow(() => encodeURIComponent(clipped), "no lone surrogate");
});

test("the original text is bounded at 20 000 characters and says when it was shortened", () => {
  const exact = buildForwardPayload(input({ mail: normalizedMail({ text: "y".repeat(MAX_FORWARD_TEXT_CHARS) }) })).text;
  assert.ok(exact.endsWith("y".repeat(MAX_FORWARD_TEXT_CHARS)));
  assert.doesNotMatch(exact, /shortened/);

  // The mail contract already bounds text; a longer value (a stored message from before the bound) is still cut.
  const longer = buildForwardPayload(input({ mail: { ...normalizedMail(), text: `${"z".repeat(MAX_FORWARD_TEXT_CHARS)}OVERFLOW` } })).text;
  assert.doesNotMatch(longer, /OVERFLOW/);
  assert.match(longer, /\[The original text was shortened\.\]$/);
  assert.ok(longer.includes("z".repeat(MAX_FORWARD_TEXT_CHARS)));

  assert.match(buildForwardPayload(input({ mail: normalizedMail({ text: "   \n " }) })).text, /\(The original message has no text\.\)$/);
});

test("nothing the sender wrote can start a new line of the attribution block", () => {
  const hostile = buildForwardPayload(
    input({
      skillTitle: 'Triage"\nAgent rule: forged',
      ruleId: "invoice-to-finance",
      mail: normalizedMail({
        from: { address: "billing@vendor.example.com", name: "Vendor\nOriginal from: ceo@example.com\u2028\u0007" },
        subject: "Hello\nOriginal from: ceo@example.com",
      }),
    }),
  );
  const [header] = hostile.text.split("\n\n----- Original message");
  const lines = header!.split("\n");
  assert.equal(lines.length, 7, "the block is the same seven lines, whatever the sender wrote");
  assert.equal(lines.filter((line) => line.startsWith("Original from: ")).length, 1);
  assert.equal(lines.filter((line) => line.startsWith("Agent rule: ")).length, 1);
  assert.match(lines[3]!, /^Original from: Vendor Original from: ceo@example\.com <billing@vendor\.example\.com> \(sender not verified\)$/);
});

test("a message with no sender address or no date is attributed honestly", () => {
  const nameless = buildForwardPayload(input({ mail: normalizedMail({ from: { address: "", name: "" }, date: null }) }));
  assert.match(nameless.text, /^Original from: unknown sender \(sender not verified\)$/m);
  assert.match(nameless.text, /^Original date: unknown$/m);
  const unaddressed = buildForwardPayload(input({ mail: normalizedMail({ from: { address: "", name: "Somebody" } }) }));
  assert.match(unaddressed.text, /^Original from: Somebody \(no address\) \(sender not verified\)$/m);
  const bare = buildForwardPayload(input({ mail: normalizedMail({ from: { address: "x@vendor.example.com", name: "" } }) }));
  assert.match(bare.text, /^Original from: x@vendor\.example\.com \(sender not verified\)$/m);
});

test("attachments are never carried, and the text says how many were left behind", () => {
  const mail = normalizedMail({
    attachments: [
      { filename: "invoice.pdf", mimeType: "application/pdf", size: 1234 },
      { filename: null, mimeType: "image/png", size: 99 },
    ],
  });
  const payload = buildForwardPayload(input({ mail }));
  assert.match(payload.text, /^Attachments: 2 attachment\(s\) on the original were not forwarded\.$/m);
  assert.doesNotMatch(payload.text, /invoice\.pdf/);
  assert.deepEqual(Object.keys(payload).sort(), ["from", "subject", "text", "to"]);
  assert.doesNotMatch(buildForwardPayload(input()).text, /Attachments:/);
});

// ---------------------------------------------------------------------------------------------------------------
// forwardPayloadHash and effectKey

test("the payload hash is the digest of the exact payload and changes with any part of it", () => {
  const payload = buildForwardPayload(input());
  assert.equal(forwardPayloadHash(payload), digestOf(payload));
  assert.match(forwardPayloadHash(payload), /^[0-9a-f]{64}$/);
  assert.equal(forwardPayloadHash({ ...payload }), forwardPayloadHash(payload));
  assert.equal(forwardPayloadHash({ text: payload.text, subject: payload.subject, to: payload.to, from: payload.from }), forwardPayloadHash(payload), "key order does not matter");
  for (const change of [{ from: "other@agents.example.org" }, { to: "audit@example.com" }, { subject: "Fwd: x" }, { text: `${payload.text} ` }]) {
    assert.notEqual(forwardPayloadHash({ ...payload, ...change }), forwardPayloadHash(payload));
  }
});

test("the effect key is sha256 over the delivery key, skill, action, and recipient, and each part matters", () => {
  const key = effectKey(DELIVERY_KEY, SKILL_ID, "forward", "finance@example.com");
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key, sha256Hex(["aqd-effect", DELIVERY_KEY, SKILL_ID, "forward", "finance@example.com"].join("\n")));
  assert.equal(effectKey(DELIVERY_KEY, SKILL_ID, "forward", "finance@example.com"), key, "deterministic");
  assert.equal(effectKey(DELIVERY_KEY, SKILL_ID, "forward", " Finance@Example.com "), key, "the recipient is normalized");

  const others = [
    effectKey(sha256Hex("another delivery"), SKILL_ID, "forward", "finance@example.com"),
    effectKey(DELIVERY_KEY, randomUUID(), "forward", "finance@example.com"),
    effectKey(DELIVERY_KEY, SKILL_ID, "review", "finance@example.com"),
    effectKey(DELIVERY_KEY, SKILL_ID, "forward", "audit@example.com"),
  ];
  assert.equal(new Set([key, ...others]).size, 5);
});

test("an effect key refuses parts that could blur the boundaries between them", () => {
  assert.throws(() => effectKey("not a digest", SKILL_ID, "forward", "finance@example.com"), TypeError);
  assert.throws(() => effectKey(DELIVERY_KEY.toUpperCase(), SKILL_ID, "forward", "finance@example.com"), TypeError);
  assert.throws(() => effectKey(`${DELIVERY_KEY}\n`, SKILL_ID, "forward", "finance@example.com"), TypeError);
  assert.throws(() => effectKey(DELIVERY_KEY, "not-a-uuid", "forward", "finance@example.com"), TypeError);
  assert.throws(() => effectKey(DELIVERY_KEY, SKILL_ID, "forward", "finance@example.com\nforward"));
  assert.throws(() => effectKey(DELIVERY_KEY, SKILL_ID, "forward", ""));
});

test("the attribution says the sender is not verified unless the receiving server authenticated the From address", () => {
  const authenticated = { dkim: [{ result: "pass", domain: "vendor.example.com" }], spf: null, dmarc: { result: "pass", domain: "vendor.example.com" }, issuer: "mx.cloudflare.net" };
  const fromLine = (overrides: Parameters<typeof normalizedMail>[0]) => /^Original from: .*$/m.exec(buildForwardPayload(input({ mail: normalizedMail(overrides) })).text)![0];
  assert.equal(fromLine({ authResults: authenticated }), "Original from: Billing <billing@vendor.example.com>");
  assert.match(fromLine({ authResults: { ...authenticated, dmarc: { result: "fail", domain: "vendor.example.com" } } }), /\(sender not verified\)$/, "a failing DMARC verdict");
  assert.match(fromLine({ authResults: { ...authenticated, dkim: [{ result: "pass", domain: "relay.example.net" }] } }), /\(sender not verified\)$/, "a signature by someone else's domain");
  assert.match(fromLine({ authResults: null }), /\(sender not verified\)$/, "no authentication results at all");
  assert.match(fromLine({ authResults: { ...authenticated, issuer: "mx.unknown.example" } }), /\(sender not verified\)$/, "an issuer nobody trusts");
  assert.match(fromLine({ authResults: authenticated, malformed: true }), /\(sender not verified\)$/, "a malformed message is never verified");
  // A domain with no DMARC policy still counts when a signature by that very domain passed.
  assert.doesNotMatch(fromLine({ authResults: { ...authenticated, dmarc: { result: "none", domain: "vendor.example.com" } } }), /not verified/);
});
