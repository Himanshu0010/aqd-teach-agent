// What may never reach a log line, and how any value is made safe to print (docs/platform/ARCHITECTURE.md, "Logs and traces").
//
// The log sink runs every field through `redactForLog`, so a caller cannot leak by naming a field badly or by passing a whole
// object: content and secrets are dropped by the name of the property that holds them, at any depth and in any letter case, and
// every string that is left has its email addresses, phone numbers and URL credentials masked and is cut short. The rules are
// deliberately coarse (a count is kept, anything that could hold text under a content name is not), because a log line that
// lost a field is a nuisance and a log line that kept a mail body is an incident.
//
// Audit details (lib/platform/audit.ts) are owner-visible history with a narrower rule of their own; the mail-content key list
// they drop is defined here once, and the log rule includes it.

/** Property names that carry mail content anywhere in the platform (NormalizedMail.text, evidence excerpts, raw MIME). */
export const MAIL_CONTENT_KEYS: ReadonlySet<string> = new Set(["text", "body", "excerpt", "raw"]);

/**
 * Content: a property whose name ends with one of these words is dropped unless its value is a number, a boolean or null (a count
 * or a flag cannot carry text). So `ownerText`, `mail_body`, `systemPrompt` and `reminderNote` go, while `textLength`, `summaryId`
 * and `contentHash` (whose last word is not one of these) stay, and so does `pendingMemory: 3`.
 */
const CONTENT_WORDS: ReadonlySet<string> = new Set([
  ...MAIL_CONTENT_KEYS,
  "html", "snippet", "subject", "content", "contents", "mime", "header", "headers", "filename", "filenames",
  "prompt", "prompts", "completion", "completions", "input", "inputs", "output", "outputs", "result", "results",
  "note", "notes", "summary", "summaries", "memory", "memories", "message", "transcript", "narration",
  "request", "reply", "answer", "answers", "question", "questions", "goal", "instructions", "history", "draft",
]);

/**
 * Secrets: a property is dropped whatever its value when any word of its name is one of these. `tokens` is not `token`, so
 * `inputTokens` and `totalTokens` (counts) stay while `accessToken` and `session_token` go.
 */
const SECRET_WORDS: ReadonlySet<string> = new Set([
  "password", "passwd", "passphrase", "passcode", "secret", "secrets", "token", "cookie", "cookies", "authorization",
  "otp", "apikey", "credential", "credentials",
]);

/** Two words that name a secret wherever they stand in a name (`apiKey`, `X-Api-Key`, `private_key`). */
const SECRET_PAIRS: readonly (readonly [string, string])[] = [["api", "key"], ["private", "key"], ["access", "key"], ["secret", "key"]];

/**
 * A name ending in `code` is a verification or enrollment code (dropped whatever its value) unless the word before it says it is
 * an error or status code: `code`, `otpCode` and `enrollmentCode` go, `errorCode`, `statusCode` and `exitCode` stay. An Error's own
 * code is kept by `serializeError`, which is the way to log one.
 */
const CODE_QUALIFIERS: ReadonlySet<string> = new Set(["error", "status", "exit", "http", "response", "reason", "sql", "failure"]);

const MAX_STRING = 300;
/** Masking reads at most this much of a string, so one huge value cannot make a log call slow. */
const MAX_SCAN = 2000;
const MAX_KEY = 100;
const MAX_DEPTH = 6;
const MAX_ENTRIES = 50;
const MAX_NODES = 1000;
const MAX_ERROR_MESSAGE = 200;

/** The words of a property name: camelCase, snake_case, kebab-case and dotted names split, lowercased. */
export function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

/** Whether a name is a secret's: its value is dropped whatever it is. */
function isSecretName(words: readonly string[]): boolean {
  if (words.some((word) => SECRET_WORDS.has(word))) return true;
  for (let i = 0; i + 1 < words.length; i++) {
    if (SECRET_PAIRS.some(([first, second]) => words[i] === first && words[i + 1] === second)) return true;
  }
  const last = words[words.length - 1];
  return last === "code" && !(words.length > 1 && CODE_QUALIFIERS.has(words[words.length - 2]!));
}

/** Whether a name holds content: its value is dropped unless it cannot carry text. */
function isContentName(words: readonly string[]): boolean {
  const last = words[words.length - 1]!;
  if (CONTENT_WORDS.has(last)) return true;
  // `fileName`, `attachmentFileName`: an attachment's name is mail content.
  return (last === "name" || last === "names") && words[words.length - 2] === "file";
}

const cannotCarryText = (value: unknown) => value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint";

/** Whether the property `key` holding `value` is dropped from a log line (the rules above). */
export function isRedactedEntry(key: string, value: unknown): boolean {
  const words = keyWords(key);
  if (words.length === 0) return false;
  if (isSecretName(words)) return true;
  return isContentName(words) && !cannotCarryText(value);
}

// ---------------------------------------------------------------------------------------------------------------
// Strings

const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/?#@]{1,256}@/gi;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_QUERY = /([?&;](?:access_token|token|key|api_key|apikey|secret|password|code|sig|signature)=)[^&;\s#]+/gi;
// Lenient on purpose (no top-level domain needed), so an address cut by a length limit is still masked.
const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{0,63}@([A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8})/g;
// `+` and 7 to 15 digits, with up to two separators between digits (`+1 (202) 555-0100`).
const PHONE = /\+\d(?:[\s().-]{0,2}\d){6,14}/g;

/** `+91…3321`: the first two digits (the country code, or most of it) and the last four. */
function maskPhone(match: string): string {
  const digits = match.replace(/\D/g, "");
  return `+${digits.slice(0, 2)}…${digits.slice(-4)}`;
}

/**
 * Masks what identifies a person or opens an account inside free text: email addresses (`h…@aqd.law`, the domain kept), phone
 * numbers in international form (`+91…3321`), the user and password of a URL, a Bearer or Basic credential, and secret query
 * parameters. Reads at most 2000 characters of `text`.
 */
export function maskContacts(text: string): string {
  let out = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN) : text;
  if (out.includes("://")) out = out.replace(URL_CREDENTIALS, "$1…@");
  if (/bearer|basic/i.test(out)) out = out.replace(AUTH_SCHEME, "$1 …");
  if (out.includes("=")) out = out.replace(SECRET_QUERY, "$1…");
  if (out.includes("@")) out = out.replace(EMAIL, "$1…@$2");
  if (out.includes("+")) out = out.replace(PHONE, maskPhone);
  return out;
}

/**
 * A phone number as a log line may name it, whatever form it came in (`+919876543321`, `919876543321`, a WhatsApp JID
 * `919876543321@s.whatsapp.net`): the first two digits and the last four, `+91…3321`. The sink only recognises numbers written
 * with a leading `+`, so code that holds a phone in any other form masks it with this before logging it. A value with fewer than
 * seven digits is not a phone number anyone could be found by, and becomes `…`.
 */
export function maskPhoneNumber(value: unknown): string {
  if (typeof value !== "string") return "…";
  const digits = value.split("@")[0]!.replace(/\D/g, "");
  return digits.length < 7 ? "…" : `+${digits.slice(0, 2)}…${digits.slice(-4)}`;
}

/** A length as a coarse bucket (`0`, `1-20`, `21-100`, `101-500`, `501-2000`, `2000+`): enough to tell a one-word reply from an essay, never enough to fingerprint one. */
export function lengthBucket(length: number): string {
  if (!Number.isFinite(length) || length <= 0) return "0";
  if (length <= 20) return "1-20";
  if (length <= 100) return "21-100";
  if (length <= 500) return "101-500";
  if (length <= 2000) return "501-2000";
  return "2000+";
}

/** A string as a log line may carry it: masked, then cut to 300 characters (marked with a trailing `…`). */
export function safeString(text: string): string {
  const masked = maskContacts(text);
  return masked.length > MAX_STRING ? `${masked.slice(0, MAX_STRING)}…` : masked;
}

// ---------------------------------------------------------------------------------------------------------------
// Errors

const SAFE_NAME = /^[A-Za-z0-9_.$-]{1,60}$/;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,40}$/;
/**
 * A quoted name a message may keep: a SQL identifier in snake_case or a dotted name (`trace_id`, `jobs_kind_ref_id_key`,
 * `public.jobs`), at most 63 characters, with an `_` or a `.` and a letter in every part. A single word (`hunter2`), a number
 * (`483920`) or anything with other characters is not kept: a one-word password or a six-digit code looks exactly like a short name.
 */
const IDENTIFIER = /^(?=.{1,63}$)[a-z_]*[a-z][a-z0-9_]*(?:[._][a-z0-9_]*[a-z][a-z0-9_]*)+$/;
const QUOTES = /["'`‘’“”]/g;

export type SerializedError = { name: string; code?: string | number; message?: string };

/**
 * A message with what it quotes taken out. A message that quotes exactly one thing keeps it when it is a SQL identifier
 * (`column "trace_id" does not exist`). Anything else, from the first quote character to the last, becomes `"…"`: quotes cannot be
 * paired reliably (a value that itself contains a quote would leave its middle outside every pair), so everything between the
 * outermost ones is treated as quoted.
 */
function scrubQuoted(message: string): string {
  const marks = [...message.matchAll(QUOTES)];
  if (marks.length < 2) return message;
  const first = marks[0]!.index;
  const last = marks[marks.length - 1]!.index;
  if (marks.length === 2 && marks[0]![0] === marks[1]![0] && IDENTIFIER.test(message.slice(first + 1, last))) return message;
  return `${message.slice(0, first)}"…"${message.slice(last + 1)}`;
}

/**
 * An error as a log line may carry it: its class name, its code when that looks like a code (a SQLSTATE, `ECONNRESET`, a
 * `GmailConnectionError` code), and its message only when, masked and with what it quotes taken out (see scrubQuoted), it is one
 * line of at most 200 characters. A message can quote the value that failed (a database error quotes the input, a validation error
 * the string it refused, JSON.parse the text it could not read), which can be mail; a long or multi-line message is left out entirely.
 * The hot paths log `errorFields` (class and code only) instead; this is the floor for an Error that reaches the sink some other way.
 */
export function serializeError(error: unknown): SerializedError {
  const source = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof source.name === "string" && SAFE_NAME.test(source.name) ? source.name : "Error";
  const out: SerializedError = { name };
  if ((typeof source.code === "string" && SAFE_CODE.test(source.code)) || (typeof source.code === "number" && Number.isFinite(source.code))) out.code = source.code;
  if (typeof source.message === "string" && source.message !== "") {
    const message = scrubQuoted(maskContacts(source.message.slice(0, MAX_SCAN)));
    if (message.length <= MAX_ERROR_MESSAGE && !/[\r\n]/.test(message)) out.message = message;
  }
  return out;
}

function isError(value: object): boolean {
  return value instanceof Error || Object.prototype.toString.call(value) === "[object Error]";
}

// ---------------------------------------------------------------------------------------------------------------
// Values

type Walk = { nodes: number; ancestors: Set<object> };

/**
 * A copy of `value` that is safe to print as JSON: properties dropped by `isRedactedEntry` at every depth, strings masked and cut,
 * errors as `{ name, code, message }`, Dates as ISO strings, BigInts as strings, buffers and typed arrays as `{ bytes }`, cycles as
 * `"[circular]"`; at most 6 levels, 50 entries per object or array, 1000 values in all. Never throws.
 */
export function redactForLog(value: unknown): unknown {
  return sanitize(value, 0, { nodes: MAX_NODES, ancestors: new Set() });
}

/** Copies the redacted entries of `fields` onto `target`, skipping `reserved` names (used by the log sink). */
export function assignRedacted(target: Record<string, unknown>, fields: unknown, reserved: ReadonlySet<string>, walk?: Walk): void {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) return;
  const state = walk ?? { nodes: MAX_NODES, ancestors: new Set<object>() };
  let keys: string[];
  try {
    keys = Object.keys(fields);
  } catch {
    return;
  }
  for (const key of keys) {
    if (reserved.has(key)) continue;
    let value: unknown;
    try {
      value = (fields as Record<string, unknown>)[key];
    } catch {
      continue;
    }
    if (value === undefined || isRedactedEntry(key, value)) continue;
    const safe = sanitize(value, 1, state);
    if (safe !== undefined) target[safeKey(key)] = safe;
  }
}

/** A walk shared by several `assignRedacted` calls, so one log line has one budget. */
export function newWalk(): Walk {
  return { nodes: MAX_NODES, ancestors: new Set() };
}

function safeKey(key: string): string {
  const masked = maskContacts(key);
  return masked.length > MAX_KEY ? masked.slice(0, MAX_KEY) : masked;
}

function sanitize(value: unknown, depth: number, walk: Walk): unknown {
  if (walk.nodes-- <= 0) return "[truncated]";
  switch (typeof value) {
    case "string":
      return safeString(value);
    case "number":
      return Number.isFinite(value) ? value : String(value);
    case "boolean":
      return value;
    case "bigint":
      return value.toString();
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
  }
  if (value === null) return null;
  const object = value as object;
  try {
    if (object instanceof Date) return Number.isNaN(object.getTime()) ? null : object.toISOString();
    if (isError(object)) return serializeError(object);
    if (object instanceof ArrayBuffer) return { bytes: object.byteLength };
    if (ArrayBuffer.isView(object)) return { bytes: object.byteLength };
    if (typeof URL !== "undefined" && object instanceof URL) return safeString(`${object.origin}${object.pathname}`);
    if (walk.ancestors.has(object)) return "[circular]";
    if (depth >= MAX_DEPTH) return "[depth]";
    walk.ancestors.add(object);
    try {
      return sanitizeContainer(object, depth, walk);
    } finally {
      walk.ancestors.delete(object);
    }
  } catch {
    return "[unreadable]";
  }
}

function sanitizeContainer(object: object, depth: number, walk: Walk): unknown {
  if (Array.isArray(object) || object instanceof Set) {
    const items = Array.isArray(object) ? object : [...object];
    const out = items.slice(0, MAX_ENTRIES).map((item) => {
      const safe = sanitize(item, depth + 1, walk);
      return safe === undefined ? null : safe;
    });
    if (items.length > MAX_ENTRIES) out.push(`[+${items.length - MAX_ENTRIES} more]`);
    return out;
  }
  let entries: [string, unknown][];
  if (object instanceof Map) entries = [...object.entries()].map(([key, item]) => [String(key), item]);
  else if (typeof Headers !== "undefined" && object instanceof Headers) entries = [...object.entries()];
  else {
    const toJSON = (object as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return sanitize(toJSON.call(object), depth + 1, walk);
    entries = Object.keys(object).map((key) => [key, readProperty(object, key)]);
  }
  const out: Record<string, unknown> = {};
  let kept = 0;
  for (const [key, item] of entries) {
    if (item === undefined || isRedactedEntry(key, item)) continue;
    if (kept === MAX_ENTRIES) {
      out["[more]"] = entries.length - MAX_ENTRIES;
      break;
    }
    const safe = sanitize(item, depth + 1, walk);
    if (safe === undefined) continue;
    out[safeKey(key)] = safe;
    kept++;
  }
  return out;
}

function readProperty(object: object, key: string): unknown {
  try {
    return (object as Record<string, unknown>)[key];
  } catch {
    return "[unreadable]";
  }
}
