// Raw RFC 5322 mail -> NormalizedMail (docs/platform/ARCHITECTURE.md, "Contracts"): bounded, sanitized, and safe to hand to
// policy and to a model. Parsing never throws on bad mail and never fetches anything. Mail the parser cannot
// understand comes back with `malformed: true` so policy routes it to review.
import PostalMime, { addressParser } from "postal-mime";
import type { Address, Email, PostalMimeOptions } from "postal-mime";
import * as v from "valibot";
import { AuthResults, MailHeaderName, type NormalizedMail } from "../contracts";
import { sha256Hex } from "../digest";

// Bounds of the NormalizedMail contract (lib/platform/contracts.ts).
const MAX_SUBJECT = 500;
const MAX_TEXT = 20_000;
const MAX_ADDRESSES = 100;
const MAX_ADDRESS = 320;
const MAX_DISPLAY_NAME = 200;
const MAX_ATTACHMENTS = 50;
const MAX_FILENAME = 255;
const MAX_MIME_TYPE = 255;
const MAX_HEADER_VALUE = 2000;
const MAX_MESSAGE_ID = 998;
const MAX_DKIM_RESULTS = 8;
const MAX_AUTH_RESULTS = 8192;

/** Parser limits well under postal-mime's defaults, so a crafted message cannot cost much memory or time. */
const PARSER_LIMITS = {
  maxNestingDepth: 32,
  maxPartCount: 1000,
  maxHeadersSize: 512 * 1024,
  maxRfc822NestingDepth: 3,
  maxForwardedAddresses: 1000,
} satisfies PostalMimeOptions;

const ALLOWED_HEADERS: ReadonlySet<string> = new Set(MailHeaderName.options);
const encoder = new TextEncoder();

export type ParseMimeOptions = {
  /**
   * The `Authentication-Results` value Cloudflare reported with the delivery. When this is given, including as `null`
   * for "there was none", it is the only source of authentication results. When it is omitted (imports, tests), the
   * first `Authentication-Results` header in the message is used, since Cloudflare prepends its own.
   */
  cfAuthenticationResults?: string | null;
  /** The transport cut the message at its size cap. `raw` may then be empty. */
  truncated?: boolean;
  /** Digest and size of the full original message, when the caller already has them. Computed from `raw` otherwise. */
  rawSha256?: string;
  rawSize?: number;
};

/** Parses a raw message. The result always satisfies the `NormalizedMail` contract. */
export async function parseMime(raw: string | Uint8Array, opts: ParseMimeOptions = {}): Promise<NormalizedMail> {
  const bytes = typeof raw === "string" ? encoder.encode(raw) : raw;
  if (opts.rawSha256 !== undefined && !/^[0-9a-f]{64}$/.test(opts.rawSha256)) throw new TypeError("rawSha256 must be 64 lowercase hex characters.");
  if (opts.rawSize !== undefined && !(Number.isSafeInteger(opts.rawSize) && opts.rawSize >= 0)) throw new TypeError("rawSize must be a non-negative integer.");
  const envelope = {
    rawSha256: opts.rawSha256 ?? sha256Hex(bytes),
    rawSize: opts.rawSize ?? bytes.byteLength,
    truncated: opts.truncated ?? false,
  };
  const explicitAuth = opts.cfAuthenticationResults;

  let email: Email;
  try {
    email = await PostalMime.parse(bytes, PARSER_LIMITS);
  } catch {
    return { ...unreadableMail(envelope), authResults: authResultsFrom(explicitAuth ?? null) };
  }

  const sender = soleSender(email);
  const from = { address: cleanAddress(sender?.address), name: clip(cleanLine(sender?.name ?? ""), MAX_DISPLAY_NAME) };
  // Nothing to parse is only malformed when something was expected; a truncated delivery arrives with no raw at all.
  const malformed = bytes.byteLength === 0 ? !envelope.truncated : from.address === "" || hasDuplicatedSingleton(email);
  const authSource = explicitAuth !== undefined ? explicitAuth : firstHeaderValue(email, "authentication-results");
  const body = bodyText(email);

  return {
    messageId: messageId(email.messageId),
    from,
    to: addressList(email.to),
    cc: addressList(email.cc),
    replyTo: addressList(email.replyTo)[0] ?? null,
    subject: clip(cleanLine(email.subject ?? ""), MAX_SUBJECT),
    date: isoDate(email.date),
    text: body.text,
    attachments: email.attachments.slice(0, MAX_ATTACHMENTS).map((attachment) => ({
      filename: attachment.filename === null ? null : clip(cleanLine(attachment.filename), MAX_FILENAME) || null,
      mimeType: clip(cleanLine(attachment.mimeType).toLowerCase(), MAX_MIME_TYPE) || "application/octet-stream",
      size: byteSize(attachment.content),
    })),
    headers: allowlistedHeaders(email),
    authResults: authResultsFrom(authSource ?? null),
    ...envelope,
    // A body cut at MAX_TEXT counts as truncated: a review rule or a classifier looking for a phrase past the cut would
    // never see it, so the message must not be decided (or forwarded as if whole) on the part that was read.
    truncated: envelope.truncated || body.clipped,
    malformed,
  };
}

function unreadableMail(envelope: Pick<NormalizedMail, "rawSha256" | "rawSize" | "truncated">): NormalizedMail {
  return {
    messageId: null,
    from: { address: "", name: "" },
    to: [],
    cc: [],
    replyTo: null,
    subject: "",
    date: null,
    text: "",
    attachments: [],
    headers: {},
    authResults: null,
    ...envelope,
    malformed: true,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Sanitizing text

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// Characters that render as nothing or reorder text: zero-width and soft-hyphen characters, invisible operators (U+2061-U+2064)
// and other format characters no text needs, bidirectional overrides and isolates, and the Unicode tag block, which can smuggle
// invisible ASCII into text a model reads. The joiners (U+200C, U+200D) stay, since Persian and emoji need them; the safety screen
// (lib/platform/safety.ts) drops them, and every other default-ignorable character, before it reads words.
const INVISIBLE_CHARS = /[\u{AD}\u{200B}\u{2060}-\u{2064}\u{206A}-\u{206F}\u{17B4}\u{17B5}\u{FEFF}\u{202A}-\u{202E}\u{2066}-\u{2069}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E007F}]/gu;

/**
 * Multi-line text: LF newlines, no control or invisible characters, no trailing spaces, at most one blank line in a row.
 * Every step is linear in the length of the text, which an unauthenticated sender controls up to the transport cap.
 */
function cleanText(value: string): string {
  return value
    .replace(/\r\n|[\r\u{85}\u{2028}\u{2029}]/gu, "\n")
    .replace(CONTROL_CHARS, "")
    .replace(INVISIBLE_CHARS, "")
    .replace(/[\t\u{A0}\u{2007}\u{202F}]/gu, " ")
    .split("\n")
    .map(trimTrailingSpaces)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Removes trailing spaces from one line. A `/ +$/gm` replace does this too, but it re-scans a long run of spaces from
 * every position in it and takes quadratic time on a run that does not end the line.
 */
function trimTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line.charCodeAt(end - 1) === 0x20) end--;
  return end === line.length ? line : line.slice(0, end);
}

/** Single-line text such as a subject or a file name. */
function cleanLine(value: string): string {
  return cleanText(value).replace(/\s+/g, " ");
}

/** Cuts to `max` UTF-16 units without leaving half of a surrogate pair at the end. */
function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** The text policy and the model read, and whether it was cut at MAX_TEXT (so something past the cut was never read). */
function bodyText(email: Email): { text: string; clipped: boolean } {
  const plain = cleanText(email.text ?? "");
  const text = plain !== "" || email.html === undefined ? plain : cleanText(htmlToText(email.html));
  const clipped = text.length > MAX_TEXT;
  return { text: clipped ? clip(text, MAX_TEXT) : text, clipped };
}

// ---------------------------------------------------------------------------------------------------------------
// Fields

/**
 * The one mailbox of the From header. Undefined when there is none, and also when more than one From header or mailbox
 * leaves it open who the message is from: a signature covers one From header, not a second one placed above it, so such
 * a message has no sender anyone can vouch for. It is treated as having no usable From, which makes it malformed.
 * (postal-mime reports only the first mailbox of the first From header, so the header is read here.)
 */
function soleSender(email: Email): { address: string; name: string } | undefined {
  const headers = email.headers.filter((header) => header.key === "from");
  if (headers.length !== 1) return undefined;
  const senders = mailboxes(addressParser(headers[0]!.value));
  return senders.length === 1 ? senders[0] : undefined;
}

/**
 * Headers RFC 5322 allows at most once. A DKIM signature selects a header from the bottom up, so a second copy placed
 * above the signed one is not covered by it: whoever holds one genuine signed message can prepend a `Subject`, `Date`,
 * `To` or `Message-ID` of their choosing and the signature still verifies. A message with two of any of them has headers
 * nobody vouches for, so it is malformed (policy reviews it and source identity does not attribute it by its headers).
 */
const SINGLETON_HEADERS: ReadonlySet<string> = new Set([
  "from", "sender", "reply-to", "to", "cc", "bcc", "date", "message-id", "subject", "in-reply-to", "references",
]);

function hasDuplicatedSingleton(email: Email): boolean {
  const seen = new Set<string>();
  for (const header of email.headers) {
    if (!SINGLETON_HEADERS.has(header.key)) continue;
    if (seen.has(header.key)) return true;
    seen.add(header.key);
  }
  return false;
}

/** Flattens groups such as `Team: a@example.com, b@example.com;` into their members. */
function mailboxes(input: Address | Address[] | undefined): { address: string; name: string }[] {
  const entries = input === undefined ? [] : Array.isArray(input) ? input : [input];
  return entries.flatMap((entry) => (entry.group === undefined ? [entry] : entry.group));
}

// local@domain with a dotted domain: mail from a bare host name is not mail this platform can attribute.
const ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:".]+(?:\.[^\s@<>()[\]\\,;:".]+)+$/;

/** A lowercased address, or an empty string when the value is not a plausible one. */
function cleanAddress(value: string | undefined): string {
  const address = cleanLine(value ?? "").toLowerCase();
  return address.length <= MAX_ADDRESS && ADDRESS.test(address) ? address : "";
}

/** Distinct valid addresses in message order, capped. */
function addressList(input: Address | Address[] | undefined): string[] {
  const addresses = new Set<string>();
  for (const mailbox of mailboxes(input)) {
    const address = cleanAddress(mailbox.address);
    if (address !== "") addresses.add(address);
    if (addresses.size >= MAX_ADDRESSES) break;
  }
  return [...addresses];
}

/** An id longer than a header line may be (RFC 5322 caps lines at 998) is treated as absent; delivery then falls back to a content fingerprint. */
function messageId(value: string | undefined): string | null {
  const id = cleanLine(value ?? "");
  return id === "" || id.length > MAX_MESSAGE_ID ? null : id;
}

/** postal-mime reports a parsed date as an ISO string and passes anything else through as the raw header value. */
function isoDate(value: string | undefined): string | null {
  if (value === undefined || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function byteSize(content: ArrayBuffer | Uint8Array | string): number {
  return typeof content === "string" ? encoder.encode(content).byteLength : content.byteLength;
}

/**
 * Allowlisted headers only. A header that appears more than once keeps every value, joined with ", ": for loop and
 * auto-mail markers any occurrence counts, and for `list-id` more than one value is ambiguous, which source identity
 * refuses to trust.
 */
function allowlistedHeaders(email: Email): NormalizedMail["headers"] {
  const values = new Map<string, string[]>();
  for (const header of email.headers) {
    if (!ALLOWED_HEADERS.has(header.key)) continue;
    const list = values.get(header.key) ?? [];
    list.push(cleanLine(header.value));
    values.set(header.key, list);
  }
  const headers: Record<string, string> = {};
  for (const [name, list] of values) headers[name] = clip(list.join(", "), MAX_HEADER_VALUE);
  return headers;
}

function firstHeaderValue(email: Email, name: string): string | null {
  return email.headers.find((header) => header.key === name)?.value ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// HTML to text

// Elements whose content is not text a reader sees.
const DROPPED_ELEMENTS: ReadonlySet<string> = new Set(["script", "style", "title", "head", "template", "svg"]);
// Block boundaries. Adjacent boundaries merge into the larger one, so `</p><p>` is one blank line and `</td></tr><tr>` one
// line break. `br` is not a boundary: every `<br>` is a line break of its own.
const LINE_ELEMENTS: ReadonlySet<string> = new Set([
  "hr", "div", "section", "article", "header", "footer", "main", "aside", "nav", "address", "figure", "figcaption",
  "caption", "tr", "li", "dl", "dt", "dd", "center", "thead", "tbody", "tfoot", "form", "fieldset",
]);
const PARAGRAPH_ELEMENTS: ReadonlySet<string> = new Set([
  "p", "table", "ul", "ol", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6",
]);
const CELL_ELEMENTS: ReadonlySet<string> = new Set(["td", "th"]);

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  copy: "\u{A9}", reg: "\u{AE}", trade: "\u{2122}", deg: "\u{B0}", plusmn: "\u{B1}", middot: "\u{B7}", bull: "\u{2022}",
  hellip: "\u{2026}", ndash: "\u{2013}", mdash: "\u{2014}", lsquo: "\u{2018}", rsquo: "\u{2019}", sbquo: "\u{201A}", ldquo: "\u{201C}",
  rdquo: "\u{201D}", laquo: "\u{AB}", raquo: "\u{BB}", times: "\u{D7}", divide: "\u{F7}", sect: "\u{A7}", para: "\u{B6}",
  euro: "\u{20AC}", pound: "\u{A3}", yen: "\u{A5}", cent: "\u{A2}", frac12: "\u{BD}", frac14: "\u{BC}", frac34: "\u{BE}",
  agrave: "\u{E0}", aacute: "\u{E1}", acirc: "\u{E2}", atilde: "\u{E3}", auml: "\u{E4}", aring: "\u{E5}", ccedil: "\u{E7}",
  egrave: "\u{E8}", eacute: "\u{E9}", ecirc: "\u{EA}", euml: "\u{EB}", igrave: "\u{EC}", iacute: "\u{ED}", icirc: "\u{EE}",
  iuml: "\u{EF}", ntilde: "\u{F1}", ograve: "\u{F2}", oacute: "\u{F3}", ocirc: "\u{F4}", otilde: "\u{F5}", ouml: "\u{F6}",
  ugrave: "\u{F9}", uacute: "\u{FA}", ucirc: "\u{FB}", uuml: "\u{FC}", szlig: "\u{DF}",
  Auml: "\u{C4}", Ouml: "\u{D6}", Uuml: "\u{DC}", Eacute: "\u{C9}",
};

/**
 * Converts HTML to plain text without interpreting it: tags are removed, `script`, `style`, `head` and the like are
 * dropped with their content, block elements become line breaks, entities are decoded once, and whitespace collapses as
 * a browser would. Nothing is fetched and no attribute (link target, image source) reaches the text. Linear in the length
 * of the document: every search for a closing tag starts where the last one ended, and a closing tag that is known to be
 * missing is not searched for again.
 */
export function htmlToText(html: string): string {
  // Lowercase ASCII only, so that indexes stay aligned with `html` (toLowerCase can change a string's length).
  const lower = html.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
  const out: string[] = [];
  const tag = /<(\/?)([a-z][a-z0-9:-]*)/y;
  // Dropped elements whose closing tag does not occur in the rest of the document, so searching for it again is pointless.
  const unclosed = new Set<string>();
  // Newlines owed before the next visible text: 1 after a line boundary, 2 after a paragraph boundary.
  let owed = 0;
  let inPre = false;
  let position = 0;

  const write = (text: string) => {
    if (/\S/.test(text)) {
      if (owed > 0 && out.length > 0) out.push("\n".repeat(owed));
      owed = 0;
    }
    out.push(text);
  };
  const boundary = (newlines: number) => {
    owed = Math.max(owed, newlines);
  };

  while (position < html.length) {
    const open = html.indexOf("<", position);
    if (open === -1) {
      write(textChunk(html.slice(position), inPre));
      break;
    }
    if (open > position) write(textChunk(html.slice(position, open), inPre));

    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close === -1) break;
      position = close + 3;
      continue;
    }
    tag.lastIndex = open;
    const match = tag.exec(lower);
    if (match === null) {
      if (html.startsWith("<!", open) || html.startsWith("<?", open)) {
        const end = tagEnd(html, open + 2);
        if (end === -1) break;
        position = end + 1;
      } else {
        write("<"); // A literal less-than sign, as in "a < b".
        position = open + 1;
      }
      continue;
    }

    const closing = match[1] === "/";
    const name = match[2];
    const end = tagEnd(html, open + match[0].length);
    if (end === -1) break;
    position = end + 1;

    if (!closing && DROPPED_ELEMENTS.has(name)) {
      const close = unclosed.has(name) ? -1 : lower.indexOf(`</${name}`, position);
      if (close !== -1) {
        const closeEnd = tagEnd(html, close + name.length + 2);
        if (closeEnd === -1) break;
        position = closeEnd + 1;
      } else if (name === "head") {
        unclosed.add(name); // An unclosed head ends where the body starts, as it does in a browser; the tag alone is dropped.
      } else {
        break; // An unclosed script or style swallows the rest of the document, as it does in a browser.
      }
    } else if (name === "br") {
      out.push("\n");
    } else if (PARAGRAPH_ELEMENTS.has(name)) {
      if (name === "pre") inPre = !closing;
      boundary(2);
    } else if (LINE_ELEMENTS.has(name)) {
      boundary(1);
      if (name === "li" && !closing) write("- ");
    } else if (CELL_ELEMENTS.has(name)) {
      out.push(" ");
    }
  }

  return out.join("").replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").trim();
}

/** Index of the `>` that ends a tag, skipping quoted attribute values, or -1 when the tag never ends. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let index = from; index < html.length; index++) {
    const char = html[index];
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return index;
    }
  }
  return -1;
}

function textChunk(chunk: string, preformatted: boolean): string {
  return decodeEntities(preformatted ? chunk : chunk.replace(/[ \t\r\n\f]+/g, " "));
}

/** Decodes each entity once, so `&amp;lt;` becomes `&lt;` and not `<`. Unknown or invalid entities stay as written. */
function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,8}));/g, (entity, decimal?: string, hex?: string, name?: string) => {
    if (name !== undefined) return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : entity;
    const codePoint = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? "", 16);
    const surrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
    return codePoint === 0 || codePoint > 0x10ffff || surrogate ? "\u{FFFD}" : String.fromCodePoint(codePoint);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Authentication-Results (RFC 8601)

const AuthMethod = AuthResults.entries.spf.wrapped;

function authResultsFrom(value: string | null): AuthResults | null {
  return value === null || value.trim() === "" ? null : parseAuthenticationResults(value);
}

/**
 * Parses an `Authentication-Results` value such as
 * `mx.cloudflare.net; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=a@example.com; dmarc=pass header.from=example.com`.
 * Comments are dropped, quoted strings are respected, and only the first spf and dmarc results and the first 8 dkim
 * results are kept. Verdicts and domains that do not fit the contract are skipped or reported as a null domain. Text that
 * is not an Authentication-Results value yields no results rather than an error.
 */
export function parseAuthenticationResults(value: string): AuthResults {
  const clauses = splitClauses(value.slice(0, MAX_AUTH_RESULTS));
  const hasId = clauses.length > 0 && /^[^\s=]+(?:\s+\d+)?$/.test(clauses[0].trim());
  const issuer = hasId ? parseIssuer(clauses[0]) : null;

  const dkim: AuthResults["dkim"] = [];
  let spf: AuthResults["spf"] = null;
  let dmarc: AuthResults["dmarc"] = null;

  for (const clause of clauses.slice(hasId ? 1 : 0)) {
    const [head, ...rest] = tokens(clause);
    const method = /^([a-z0-9-]+)=([a-z]{1,16})$/i.exec(head ?? "");
    if (method === null) continue;
    const properties = new Map(rest.flatMap((token) => {
      const separator = token.indexOf("=");
      return separator <= 0 ? [] : [[token.slice(0, separator).toLowerCase(), unquote(token.slice(separator + 1))] as const];
    }));

    const verdict = method[2].toLowerCase();
    switch (method[1].toLowerCase()) {
      case "dkim": {
        const identity = properties.get("header.d") ?? properties.get("header.i");
        if (dkim.length < MAX_DKIM_RESULTS) dkim.push(methodResult(verdict, identity));
        break;
      }
      case "spf":
        spf ??= methodResult(verdict, properties.get("smtp.mailfrom") ?? properties.get("smtp.helo"));
        break;
      case "dmarc":
        dmarc ??= methodResult(verdict, properties.get("header.from"));
        break;
    }
  }
  return { dkim, spf, dmarc, issuer };
}

/** Splits on `;` outside quoted strings and drops comments, which may themselves contain `;`. */
function splitClauses(value: string): string[] {
  const clauses: string[] = [];
  let current = "";
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quoted) {
      current += char;
      if (char === "\\") current += value[++index] ?? "";
      else if (char === '"') quoted = false;
    } else if (depth > 0) {
      if (char === "\\") index++;
      else if (char === "(") depth++;
      else if (char === ")") depth--;
    } else if (char === '"') {
      quoted = true;
      current += char;
    } else if (char === "(") {
      depth = 1;
      current += " ";
    } else if (char === ";") {
      clauses.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  clauses.push(current);
  return clauses;
}

function tokens(clause: string): string[] {
  return clause.match(/(?:[^\s"]|"(?:[^"\\]|\\.)*"?)+/g) ?? [];
}

function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value;
}

function parseIssuer(clause: string): string | null {
  const id = (clause.trim().split(/\s+/)[0] ?? "").toLowerCase();
  return id.length <= 255 && /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(id) ? id : null;
}

/** `identity` is a domain or an address (`header.i`, `smtp.mailfrom`); the domain is what follows the last `@`. */
function methodResult(result: string, identity: string | undefined): { result: string; domain: string | null } {
  const domain = (identity?.slice(identity.lastIndexOf("@") + 1) ?? "").replace(/[<>]/g, "").replace(/\.$/, "").toLowerCase();
  const parsed = v.safeParse(AuthMethod, { result, domain: domain === "" ? null : domain });
  return parsed.success ? parsed.output : { result, domain: null };
}
