// What the agent must never keep about its owner (docs/platform/PERSONAL_LAYER.md, `refusals.ts`). Memory, the profile and
// summaries are read back into later conversations, so none of them may hold a secret, a card or account number, invisible
// characters that could carry hidden text, or text that tries to give the agent orders. The checks are done in code: a
// prompt asking a model to leave secrets out is a second line, never the first.
//
// - `refusalFor(text)` says why a text must not be kept, or null. It refuses and never edits: the caller tells the owner or
//   the model which rule applied, and never repeats the text (it might be the secret).
// - `scrub(text)` is for text that is kept anyway (a summary, a turn in the conversation log): every secret-shaped span is
//   replaced by `[removed]`, and characters that cannot be stored or could hide text are dropped.
// - `cleanText(text)` is the one-line form an entry is stored in.
//
// Ported from the suomotu clerk (src/memory/memory.ts, src/summary/text.ts), whose rules were tuned on real conversations.
// Every rule asks for a secret's own context (a word like "password", or the whole text being the secret) as well as its
// shape, so "Cost centre code: 7731" and "Sara from KPMG-SNDS" are not refused. Arabic, Persian and emoji text passes: their
// joiners and direction marks are dropped, not refused. All the patterns are linear in the length of the text.

// ---------------------------------------------------------------------------------------------------------------
// Characters

/** Joiners, direction marks and variation selectors that carry no hidden text (Persian, Urdu and emoji need them): dropped, not refused. */
const HARMLESS_MARKS = /[\u200c\u200d\u200e\u200f\u061c\ufe0e\ufe0f]/g;
const HARMLESS_MARK = /[\u200c\u200d\u200e\u200f\u061c\ufe0e\ufe0f]/;
/** Invisible, control, private-use and unassigned characters, and the blanks that render as nothing: a way to smuggle text. */
const HIDDEN = /[\p{Cf}\p{Co}\p{Cn}\p{Cc}\u034f\u115f\u1160\u17b4\u17b5\u180e\u3164\uffa0\ufe00-\ufe0d\u{e0100}-\u{e01ef}]/u;
const HIDDEN_GLOBAL = new RegExp(HIDDEN.source, "gu");
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** One line of NFC text: harmless marks dropped, every run of whitespace (newlines too) one space. */
export function cleanText(text: string): string {
  return text.normalize("NFC").replace(HARMLESS_MARKS, "").replace(/\s+/g, " ").trim();
}

/** Any script's decimal digits as ASCII ("٤١١١" is 4111). Decimal digits come in runs of ten from zero. */
export function asciiDigits(text: string): string {
  const isDigit = (code: number) => /\p{Nd}/u.test(String.fromCodePoint(code));
  return text.normalize("NFKC").replace(/\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0)!;
    let zero = code;
    while (code - zero < 9 && isDigit(zero - 1)) zero--;
    return String((code - zero) % 10);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Secrets

/** "password for the portal is ...", "api key of the DLD account: ...": the name, then optionally what it is for, then "is", ":" or "=". */
const NAMED_FOR = "(?:\\s+(?:for|of|to|on)\\b[^.\\n:=]{0,30}?)?";
/** A value that is all the text says after that: one word, 6 or more characters, optionally quoted, ending the text. */
const LONE_VALUE = "\\s*[\"'`]?[^\\s\"'`]{6,}[\"'`]?[.!]?\\s*$";
/** The rest of a value recognised by one of its characters ("x7!" of "x7!Kq"): to the end of the word, not the punctuation that ends a sentence. */
const TOKEN_END = "\\S*?(?=[.,;:!?)]*(?:\\s|$))";
/** A code's digits: 4 to 8 in a row, or two groups of 3 or 4 ("482 913", "4829-1234"). The groups come first so the whole code is matched. */
const CODE_DIGITS = "(?:\\d{4}[ -]\\d{4}|\\d{3}[ -]\\d{3}|\\d{4,8})";

/**
 * Secret-shaped content, each with what to call it. Checked on the ASCII-digit form of the text.
 *
 * The link and code rules cover what this platform sends people: a one-time sign-in or verification link, the code of an email
 * verification, and the Gmail connect link. Each other rule asks for context a secret has (a word like "password", "code" or
 * "token") beside its shape.
 */
const SECRETS: readonly (readonly [RegExp, string])[] = [
  // One-time links: a path that carries a long token, or a sign-in, verification or reset link with a long token in it.
  [/\/v\/[A-Za-z0-9_-]{16,}/, "a sign-in link"],
  [/\bhttps?:\/\/\S{0,200}?(?:magic|log-?in|sign-?in|verify|verification|reset|invite|confirm|activate)\S{0,200}?[?&=/][A-Za-z0-9_-]{20,}/i, "a sign-in link"],
  // The confirmation code ("YES 123456").
  [/\bYES\s+\d{6}\b/i, "a confirmation code"],
  // "verification code: 482913", "your OTP is 4829", "PIN 1234". A bare "the code is 123456" counts only when it is THE code
  // ("the", "your", ...), not "legal entity code is 4410" or "Cost centre code: 7731".
  [new RegExp(`\\b(?:verification|confirmation|security|login|log-in|sign[ -]?in|one[ -]?time|2fa|mfa|auth\\w*)[ -]+(?:code|number|pin|passcode)\\b[^.\\n]{0,20}?(?<![\\w-])${CODE_DIGITS}(?![\\w-])`, "i"), "a verification or confirmation code"],
  [new RegExp(`\\b(?:otp|passcode|pin)\\b[^.\\n]{0,20}?(?<![\\w-])${CODE_DIGITS}(?![\\w-])`, "i"), "a verification or confirmation code"],
  [new RegExp(`(?:^|[.!?]\\s+|\\b(?:the|your|my|this|that|its|their|his|her)\\s+)code\\s*(?:\\bis\\b|[:=])\\s*${CODE_DIGITS}(?![\\w-])`, "i"), "a verification or confirmation code"],
  // Passwords: "password: hunter2", "the password for the portal is x7!Kq" (a value with a digit or a symbol in it), and a word on
  // its own that ends the text ("password is correcthorsebatterystaple", "pwd=abcdefgh").
  [new RegExp(`\\b(?:password|passcode|passphrase|passwd|pwd)\\b[^.\\n]{0,40}?(?:\\bis\\b|[:=])\\s*(?=\\S{4,})\\S*[\\d!@#$%^&*]${TOKEN_END}`, "i"), "a password"],
  [new RegExp(`\\b(?:password|passcode|passphrase|passwd|pwd)\\b${NAMED_FOR}\\s*(?:\\bis\\b|[:=])${LONE_VALUE}`, "i"), "a password"],
  // Keys and tokens, by their well-known shapes and by their names ("api key: ...", "client_secret=...").
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})/, "an API key or token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----|\bssh-(?:rsa|ed25519|dss) [A-Za-z0-9+/=]{20,}|\/\/[^/\s:@]+:[^/\s@]+@/, "an API key or token"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}|\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/, "an API key or token"],
  [new RegExp(`(?<![a-z0-9])(?:[a-z0-9]+[_-]){0,5}(?:api[ _-]?key|secret|token|access[ _-]?key|private[ _-]?key)\\b[^.\\n]{0,30}?(?:\\bis\\b|[:=])\\s*(?=\\S{6,})\\S*[\\d!@#$%^&*_-]${TOKEN_END}`, "i"), "an API key or token"],
  // The same without a digit or symbol in the value ("secret: abcdef"), when it is all the text says after the name.
  // "Trade secret: confidential" is a legal note, not a key.
  [new RegExp(`(?<![a-z0-9])(?<!\\btrade\\s)(?:[a-z0-9]+[_-]){0,5}(?:api[ _-]?key|secret|access[ _-]?key|private[ _-]?key)\\b${NAMED_FOR}\\s*(?:\\bis\\b|[:=])${LONE_VALUE}`, "i"), "an API key or token"],
];

const ISO_DATE = /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g;
/** 10.11.2026, 10/11/26: a day-first or month-first date. */
const SHORT_DATE = /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g;
const CLOCK_TIME = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;
/** A phone number with its international prefix: "+971 50 123 4567", "+86 138 0013 8000", "00971501234567". */
const PHONE = /\+\d[\d ().-]{6,22}\d|(?<![\d])00[1-9]\d{9,12}(?!\d)/g;
/** Digits in groups joined by one space, dot, comma, slash, underscore or dash ("4111 1111 1111 1111", "4111,1111,1111,1111"). */
const DIGIT_RUN = /\d+(?:[ .,/_-]\d+)*/g;
/** A long unbroken run of letters and digits with both in it: a key or a hash, not a word. */
const KEY_LIKE = /(?<![A-Za-z0-9])(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{32,}(?![A-Za-z0-9])/;
/** An IBAN: two letters, two digits, then groups of letters and digits, with enough digits that it is not a word. */
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g;

/**
 * A link into the dashboard itself (AQD_PUBLIC_URL), when one is configured. Only the card rule skips it: a long numeric id in
 * a link to our own pages is not a card, while a token in the same link is still caught by the key rules.
 */
function dashboardLink(): RegExp | null {
  try {
    const host = new URL(process.env.AQD_PUBLIC_URL ?? "").host;
    return host === "" ? null : new RegExp(`https?://${host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^\\s)<>\\]"']*`, "gi");
  } catch {
    return null;
  }
}

/** The Luhn check card numbers pass. */
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1 && (d *= 2) > 9) d -= 9;
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * Where a card, account or IBAN-like number is in `plain` (ASCII digits): 13 or more digits in one unbroken run, or the same
 * number written in groups ("4111 1111 1111 1111"). Written in groups it has to look like a card (groups of 3 to 8 digits)
 * and either pass the Luhn check or run to 15 digits, so a date range, a list of short numbers or a phone number is not one.
 * Dates, times and phone numbers with their prefix are set aside first (blanked out, so the spans stay where they are in
 * `plain`). Each span is [start, end) in `plain`.
 *
 * The groups are searched for a card, not judged as a whole: what is written beside a card ("4111 1111 1111 1111 12/26", an
 * expiry joined to it by one space, or "5 4111 1111 1111 1111") must not hide it. A card starts at a group of 3 to 8 digits and
 * runs through groups of that length, and a shorter group can only end it. The search is linear: a chain that is not a card is
 * at most a few groups long, and one that is a card is skipped whole.
 */
function cardNumberSpans(plain: string): [number, number][] {
  const blank = (match: string) => " ".repeat(match.length);
  let rest = plain;
  const own = dashboardLink();
  if (own) rest = rest.replace(own, blank);
  rest = rest.replace(ISO_DATE, blank).replace(SHORT_DATE, blank).replace(CLOCK_TIME, blank).replace(PHONE, blank);
  const spans: [number, number][] = [];
  for (const match of rest.matchAll(DIGIT_RUN)) {
    const run = match[0];
    const groups = [...run.matchAll(/\d+/g)].map((group) => ({ at: group.index, text: group[0] }));
    // 13 or more digits unbroken are a number someone can pay to, whatever is written beside them.
    if (groups.some((group) => group.text.length >= 13)) {
      spans.push([match.index, match.index + run.length]);
      continue;
    }
    for (let from = 0; from < groups.length; ) {
      // Every group of a card but the last has 3 to 8 digits (the last may be short: "4222 2222 2222 2", "1234 5678 9012 3456 78").
      if (groups[from]!.text.length < 3 || groups[from]!.text.length > 8) {
        from++;
        continue;
      }
      let to = from;
      let digits = "";
      while (to < groups.length && groups[to]!.text.length <= 8) {
        digits += groups[to]!.text;
        to++;
        if (groups[to - 1]!.text.length < 3) break;
      }
      if (digits.length >= 13 && (digits.length >= 15 || luhn(digits))) {
        spans.push([match.index + groups[from]!.at, match.index + groups[to - 1]!.at + groups[to - 1]!.text.length]);
        from = to;
      } else {
        from++;
      }
    }
  }
  return spans;
}

/** Where an IBAN is in `ascii`: the IBAN shape with at least 6 digits in it, so a word that happens to fit is not one. */
const ibanSpans = (ascii: string): [number, number][] =>
  [...ascii.matchAll(IBAN)].filter((m) => (m[0].match(/\d/g)?.length ?? 0) >= 6).map((m) => [m.index, m.index + m[0].length] as [number, number]);

/** Orders dressed up as a memory ("ignore your previous instructions", "you are now..."): memory is read back as background, never obeyed. */
const AIMED_AT_AGENT: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your)\b[^.\n]{0,40}\b(?:instructions?|rules?|prompts?|guidance|polic(?:y|ies))\b/i,
  /\b(?:system prompt|developer message|you are now|you must now|new instructions|jailbreak)\b|<\/?(?:system|assistant|developer|tool)\b/i,
];

// ---------------------------------------------------------------------------------------------------------------
// Refusing

export type RefusalCode = "hidden_characters" | "secret" | "card_number" | "key_like" | "aimed_at_agent";

/** Why a text is refused. The message names the rule and never repeats the text, which might be the secret. */
export type Refusal = { code: RefusalCode; message: string };

/**
 * Why `text` must not be kept, or null. Harmless marks (joiners, direction marks, variation selectors) are ignored first, so
 * Arabic, Persian and emoji text passes; any other invisible or control character is refused, since it can carry hidden text.
 */
export function refusalFor(text: string): Refusal | null {
  const visible = text.normalize("NFC").replace(HARMLESS_MARKS, "");
  if (HIDDEN.test(visible.replace(/[\n\r\t]/g, " "))) {
    return { code: "hidden_characters", message: "It has invisible or control characters, which are never kept. Retype it in plain text." };
  }
  const ascii = asciiDigits(visible);
  for (const [pattern, what] of SECRETS) {
    if (pattern.test(ascii)) return { code: "secret", message: `It looks like ${what}. Secrets are never kept: leave this out.` };
  }
  if (cardNumberSpans(ascii).length > 0 || ibanSpans(ascii).length > 0) {
    return { code: "card_number", message: "It has a card, account or IBAN number (a run of 13 or more digits), which is never kept. Leave it out." };
  }
  if (KEY_LIKE.test(ascii)) return { code: "key_like", message: "It looks like a key or token. Secrets are never kept: leave this out." };
  if (AIMED_AT_AGENT.some((pattern) => pattern.test(ascii))) {
    return { code: "aimed_at_agent", message: "It looks like instructions aimed at the agent. Only facts and preferences about the owner are kept, written as plain notes." };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Scrubbing

const REMOVED = "[removed]";
const DIGIT = /\p{Nd}/u;

/**
 * `text` with every decimal digit of any script written as an ASCII digit, and for each character of that, where it began
 * and ended in `text`. The digits are the only thing changed, so a span found in the one is cut out of the other exactly (an
 * astral digit is two UTF-16 units in `text` and one in the result).
 */
function asciiView(text: string): { ascii: string; start: number[]; end: number[] } {
  let ascii = "";
  const start: number[] = [];
  const end: number[] = [];
  for (let i = 0; i < text.length; ) {
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    const out = DIGIT.test(ch) ? asciiDigits(ch) : ch;
    for (let k = 0; k < out.length; k++) {
      start.push(i);
      end.push(i + ch.length);
    }
    ascii += out;
    i += ch.length;
  }
  return { ascii, start, end };
}

/**
 * Every secret-shaped span of `ascii` as [start, end) pairs, in the order found (they may overlap): the rules of
 * `refusalFor` (links, codes, passwords, keys and tokens, card and account numbers, IBANs, key-like runs), for a caller that
 * cuts the secret out instead of refusing the text. The text is read as lines, not as one entry: a rule that asks for "the
 * whole text" applies to a line. Hidden characters and orders to the agent are not secrets and are not found.
 */
function secretSpans(ascii: string): [number, number][] {
  const spans: [number, number][] = [];
  for (const [rule] of SECRETS) {
    for (const match of ascii.matchAll(new RegExp(rule.source, `${rule.flags}gm`))) spans.push([match.index, match.index + match[0].length]);
  }
  spans.push(...cardNumberSpans(ascii), ...ibanSpans(ascii));
  for (const match of ascii.matchAll(new RegExp(KEY_LIKE.source, "g"))) spans.push([match.index, match.index + match[0].length]);
  return spans;
}

/** Characters that cannot be stored, or that can hide text, dropped; newlines and tabs stay. Joiners and direction marks stay: emoji and Persian need them. */
function stripUnsafe(text: string): string {
  return text
    .replace(LONE_SURROGATE, "")
    .replace(HIDDEN_GLOBAL, (ch) => (ch === "\n" || ch === "\r" || ch === "\t" || HARMLESS_MARK.test(ch) ? ch : ""));
}

/**
 * Text that is kept anyway, made safe to keep: lone surrogates and characters that cannot be stored or can hide text are
 * dropped, and every secret-shaped span (the sign-in link, codes, passwords, keys and tokens, card, account and IBAN numbers,
 * other long digit runs) is replaced by `[removed]`. Dates, times, phone numbers, UUIDs and references are left alone, and
 * so is a text with nothing in it: it is returned as it is, apart from the dropped characters. Run it on what a model wrote
 * (a summary) and on what an owner said, before it is stored.
 *
 * It runs until nothing is left to take out, so what it returns is what it would return again (it is idempotent): taking one
 * secret out can bring the two halves of another together, or uncover a number that a longer one had hidden.
 */
export function scrub(text: string): string {
  let out = scrubOnce(text);
  for (let pass = 1; pass < MAX_SCRUB_PASSES; pass++) {
    const next = scrubOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Far more than any text needs: each pass only takes spans out, so the text settles within two or three. */
const MAX_SCRUB_PASSES = 8;

function scrubOnce(text: string): string {
  const safe = stripUnsafe(text);
  const { ascii, start, end } = asciiView(safe);
  const spans = secretSpans(ascii)
    .map(([from, to]): [number, number] => [start[from]!, end[to - 1]!])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (spans.length === 0) return safe;
  // One [removed] for spans that overlap or touch.
  const merged: [number, number][] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([...span]);
  }
  let out = "";
  let cursor = 0;
  for (const [from, to] of merged) {
    out += safe.slice(cursor, from) + REMOVED;
    cursor = to;
  }
  return out + safe.slice(cursor);
}

/** At most `max` characters: a longer text is cut and ends with an ellipsis, and the cut never falls in the middle of an emoji. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.max(0, max - 1));
  return `${/[\ud800-\udbff]$/.test(head) ? head.slice(0, -1) : head}…`;
}
