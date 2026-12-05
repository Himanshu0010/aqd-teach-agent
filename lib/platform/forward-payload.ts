// The one outgoing message the platform can build: a plain-text forward of an admitted email to an approved recipient
// (docs/platform/ARCHITECTURE.md, "Policy semantics" and "Email ingress protocol"). The server fixes everything
// that is sent: the sender is the shared agent address, there is exactly one recipient, there is no CC, BCC, or
// reply-all, no attachment is carried, and the text is a fixed template that says who wrote the original. Nothing the
// original sender wrote can add a header line, an address, or a different attribution.
import * as v from "valibot";
import { EmailAddress, isUuid, Sha256Hex, type DecisionAction, type NormalizedMail } from "./contracts";
import { digestOf, sha256Hex } from "./digest";
import { senderIsVerified } from "./mail/source";

/** The part of the subject taken from the original message. `Fwd: ` comes on top, well under the `/send` subject bound. */
export const MAX_FORWARD_SUBJECT_CHARS = 300;
/** The part of the body taken from the original message. */
export const MAX_FORWARD_TEXT_CHARS = 20_000;
export const FORWARD_SUBJECT_PREFIX = "Fwd: ";

const MAX_TITLE_CHARS = 120;
const MAX_NAME_CHARS = 200;
const MAX_ADDRESS_CHARS = 320;
const MAX_ATTRIBUTION_SUBJECT_CHARS = 500;
const TRUNCATION_NOTICE = "[The original text was shortened.]";

/** Everything the transport needs besides the effect key; the `/send` body is `{ v: 1, effectKey, ...payload }`. */
export type ForwardPayload = {
  from: string;
  to: string;
  subject: string;
  text: string;
};

export type BuildForwardInput = {
  /** The skill's title, shown so the recipient knows which agent skill sent this. */
  skillTitle: string;
  /** The rule that decided to forward. */
  ruleId: string;
  /** The shared agent address, which is the only address mail is sent from. */
  sharedAddress: string;
  recipient: string;
  mail: NormalizedMail;
};

/**
 * Builds the forward. Throws when an address is not an email address or when the sender and the recipient are the
 * same, since a forward to the agent's own address would loop. The text starts with a fixed attribution block (original
 * author, date, subject, and the rule that forwarded it), then the original plain text, cut at 20 000 characters.
 */
export function buildForwardPayload(input: BuildForwardInput): ForwardPayload {
  const from = v.parse(EmailAddress, input.sharedAddress);
  const to = v.parse(EmailAddress, input.recipient);
  if (from === to) throw new Error("A forward cannot be addressed to the shared agent address.");
  const { mail } = input;

  const subject = oneLine(mail.subject, MAX_FORWARD_SUBJECT_CHARS) || "(no subject)";
  const author = originalAuthor(mail);
  const lines = [
    `This is a copy of an email, forwarded automatically by a personal agent (skill "${oneLine(input.skillTitle, MAX_TITLE_CHARS)}", rule "${oneLine(input.ruleId, 64)}").`,
    "The text below was written by the original sender. It was not written by the agent or by the person who owns it.",
    "",
    // A From that no check vouched for (mail that came through a list, say) is only what its poster wrote.
    `Original from: ${author}${senderIsVerified(mail) ? "" : " (sender not verified)"}`,
    `Original date: ${mail.date ?? "unknown"}`,
    `Original subject: ${oneLine(mail.subject, MAX_ATTRIBUTION_SUBJECT_CHARS) || "(no subject)"}`,
    `Agent rule: ${oneLine(input.ruleId, 64)}`,
  ];
  if (mail.attachments.length > 0) {
    lines.push(`Attachments: ${mail.attachments.length} attachment(s) on the original were not forwarded.`);
  }
  lines.push("", "----- Original message (plain text) -----", "", originalText(mail.text));

  return { from, to, subject: `${FORWARD_SUBJECT_PREFIX}${subject}`, text: lines.join("\n") };
}

/** The digest of the exact payload that will be sent, recorded with the effect so a later send can prove nothing changed. */
export function forwardPayloadHash(payload: ForwardPayload): string {
  return digestOf(payload);
}

/**
 * The idempotency key of one effect: `sha256` over the trigger's delivery key, the skill, the action, and the
 * recipient. The same message under the same skill forwarded to the same recipient is the same effect, so it can be sent
 * at most once however many times it is decided or retried. Every part is checked, so no two different tuples can
 * produce the same input string.
 */
export function effectKey(deliveryKey: string, skillId: string, action: DecisionAction, recipient: string): string {
  if (!v.is(Sha256Hex, deliveryKey)) throw new TypeError("An effect key needs the delivery key as 64 lowercase hex characters.");
  if (!isUuid(skillId)) throw new TypeError("An effect key needs the skill id.");
  const address = v.parse(EmailAddress, recipient);
  return sha256Hex(["aqd-effect", deliveryKey, skillId, action, address].join("\n"));
}

// ---------------------------------------------------------------------------------------------------------------

/** `Name <address>`, or just the address, on one line. A message without a usable sender says so. */
function originalAuthor(mail: NormalizedMail): string {
  const address = oneLine(mail.from.address, MAX_ADDRESS_CHARS);
  const name = oneLine(mail.from.name, MAX_NAME_CHARS);
  if (address === "") return name === "" ? "unknown sender" : `${name} (no address)`;
  return name === "" ? address : `${name} <${address}>`;
}

/** Control characters, line breaks, and runs of whitespace become one space, so a value cannot start a new line. */
function oneLine(value: string, max: number): string {
  const collapsed = value
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clip(collapsed, max);
}

/** The first `max` UTF-16 units, without leaving half of a surrogate pair at the end. */
function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const end = isHighSurrogate(value.charCodeAt(max - 1)) ? max - 1 : max;
  return value.slice(0, end);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function originalText(text: string): string {
  const body = text.trim();
  if (body === "") return "(The original message has no text.)";
  return body.length <= MAX_FORWARD_TEXT_CHARS ? body : `${clip(body, MAX_FORWARD_TEXT_CHARS)}\n\n${TRUNCATION_NOTICE}`;
}
