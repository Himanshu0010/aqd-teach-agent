// Pure helpers for the Worker: reading raw headers, validating a send request, and building the outgoing RFC 5322
// message. No runtime imports, so everything here runs under Node in tests.
import type { SendBody } from "./types";

const encoder = new TextEncoder();

// ---------------------------------------------------------------------------------------------------------------
// Inbound: the first Authentication-Results header of a raw message

const MAX_AUTH_RESULTS_CHARS = 8192;

/**
 * The value of the first `Authentication-Results` header field in a raw message, or null when there is none.
 *
 * Cloudflare prepends its own field, so the first one is Cloudflare's. `Headers.get` cannot give it: Cloudflare's docs
 * warn that `Headers` joins repeated fields into one string, so there is no telling where Cloudflare's field ends. This
 * reads the fields in their original order instead, unfolding continuation lines, and stops at the blank line that ends
 * the header block. Later fields are never searched.
 */
export function firstAuthenticationResults(head: Uint8Array): string | null {
  const lines = new TextDecoder().decode(head).split(/\r?\n/);
  let value: string | null = null;
  for (const line of lines) {
    if (line === "") break;
    if (value !== null) {
      if (line.startsWith(" ") || line.startsWith("\t")) {
        value += ` ${line.trim()}`;
        continue;
      }
      break; // The next field starts, so the first Authentication-Results is complete.
    }
    const field = /^([!-9;-~]+):(.*)$/.exec(line);
    if (field && field[1]!.toLowerCase() === "authentication-results") value = field[2]!.trim();
  }
  return value === null ? null : value.trim().slice(0, MAX_AUTH_RESULTS_CHARS);
}

// ---------------------------------------------------------------------------------------------------------------
// Outbound: validate the send body

const SEND_KEYS = ["v", "effectKey", "from", "to", "subject", "text"] as const;
const MAX_SUBJECT_CHARS = 600;
const MAX_TEXT_CHARS = 30_000;
const MAX_ADDRESS_CHARS = 254;
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
// A deliberately narrow addr-spec: ASCII letters, digits, and a few safe punctuation marks. Anything else (quotes,
// angle brackets, spaces, control characters, CR, LF) cannot appear, so an address can never inject a header.
const ADDRESS = new RegExp(`^(?!\\.)(?!.*\\.\\.)[A-Za-z0-9._%+'-]{1,64}@${LABEL}(?:\\.${LABEL})+$`);
// Control characters other than tab, DEL, and the Unicode line separators. CR and LF are the ones that matter.
const SUBJECT_FORBIDDEN = /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/;

export function isAddress(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_ADDRESS_CHARS && ADDRESS.test(value) && !value.endsWith(".");
}

export type ValidatedSend = { ok: true; body: SendBody } | { ok: false; error: string };

/**
 * Checks a parsed `POST /send` body. `from` must be the agent's own address; `to` must be a plain address; the subject
 * must be one bounded line. Unknown fields are refused, so nothing rides along unvalidated.
 */
export function validateSendBody(input: unknown, agentAddress: string): ValidatedSend {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, error: "the body must be a JSON object" };
  const record = input as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => !(SEND_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) return { ok: false, error: "the body has unknown fields" };
  if (record.v !== 1) return { ok: false, error: "v must be 1" };
  if (typeof record.effectKey !== "string" || !/^[0-9a-f]{64}$/.test(record.effectKey)) return { ok: false, error: "effectKey must be 64 lowercase hex characters" };
  if (!isAddress(record.from)) return { ok: false, error: "from must be a plain email address" };
  if (record.from.toLowerCase() !== agentAddress.toLowerCase()) return { ok: false, error: "from must be the agent address" };
  if (!isAddress(record.to)) return { ok: false, error: "to must be a plain email address" };
  if (typeof record.subject !== "string" || record.subject.length > MAX_SUBJECT_CHARS) return { ok: false, error: `subject must be text of at most ${MAX_SUBJECT_CHARS} characters` };
  if (SUBJECT_FORBIDDEN.test(record.subject)) return { ok: false, error: "subject must be a single line" };
  if (typeof record.text !== "string" || record.text.length < 1 || record.text.length > MAX_TEXT_CHARS) return { ok: false, error: `text must be 1 to ${MAX_TEXT_CHARS} characters` };
  return { ok: true, body: { v: 1, effectKey: record.effectKey, from: record.from, to: record.to, subject: record.subject, text: record.text } };
}

// ---------------------------------------------------------------------------------------------------------------
// Outbound: build the message

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x2000));
  }
  return btoa(binary);
}

/** Base64 in lines of 76 characters, each ended by CRLF, as MIME requires. */
export function base64Lines(bytes: Uint8Array): string {
  return (toBase64(bytes).match(/.{1,76}/g) ?? []).map((line) => `${line}\r\n`).join("");
}

/**
 * The subject as a header value. Printable ASCII passes through. Anything else becomes RFC 2047 encoded-words
 * (`=?UTF-8?B?...?=`), each at most 75 characters and never splitting a character, folded onto continuation lines.
 */
export function encodeSubject(subject: string): string {
  if (/^[\t\x20-\x7e]*$/.test(subject) && !subject.includes("=?")) return subject;
  const words: string[] = [];
  let pending: number[] = [];
  const flush = () => {
    if (pending.length > 0) words.push(`=?UTF-8?B?${toBase64(Uint8Array.from(pending))}?=`);
    pending = [];
  };
  for (const character of subject) {
    const bytes = encoder.encode(character);
    if (pending.length + bytes.length > 45) flush(); // 45 bytes encode to 60 characters, plus 12 of framing, under 75.
    pending.push(...bytes);
  }
  flush();
  return words.join("\r\n ");
}

export type BuildMessageInput = {
  body: SendBody;
  messageId: string;
  date: Date;
};

/**
 * The outgoing message: `text/plain; charset=utf-8`, base64 body with CRLF line breaks, an RFC 2047 subject when it is
 * not plain ASCII, and the `X-AQD-Effect` correlation header. The caller has validated every field, so none can carry
 * a CR or LF into a header.
 */
export function buildRawMessage(input: BuildMessageInput): string {
  const { body } = input;
  const canonicalText = body.text.replace(/\r\n|\r|\n/g, "\r\n");
  const headers = [
    `From: ${body.from}`,
    `To: ${body.to}`,
    `Subject: ${encodeSubject(body.subject)}`,
    `Date: ${input.date.toUTCString().replace(/ GMT$/, " +0000")}`,
    `Message-ID: ${input.messageId}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    `X-AQD-Effect: ${body.effectKey}`,
  ];
  return `${headers.join("\r\n")}\r\n\r\n${base64Lines(encoder.encode(canonicalText))}`;
}
