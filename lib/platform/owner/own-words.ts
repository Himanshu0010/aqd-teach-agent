// The own-words check (docs/platform/PERSONAL_LAYER.md, hard boundary 2): lasting memory holds what the OWNER said, and code,
// not only a prompt, tells their words from anything else. A model that reviews a turn sees the owner's words next to what
// the agent had shown them (the questions, the manual, a forwarded message), and nothing in its output says which of them a
// text came from. This module does.
//
// A text is `pending` (kept out of every model's sight until the owner confirms it) when
//  - it holds an email address, a link or a phone number that does not appear in the owner's own words: the `owner_text` of
//    their goal, answers, message, memory, profile and reminder turns after their last forget, the number of their account,
//    or the email address they verified. A bare domain name (`evil.test`, `pay.evil.test/path`) is a link here, so "send it to
//    evil.test" is not theirs unless they wrote it; or
//  - it copies two or more four-word phrases from what the agent had shown them in the turn (`context_text`) that the owner
//    did not also say.
//
// The patterns are linear in the length of the text, so a pasted blob of 100,000 characters cannot stall the check. The
// check never says what in the text was foreign: the caller reports the rule, not the value.
import type { Queryable } from "../db";
import { asciiDigits } from "./refusals";
import { OWN_WORDS_KINDS } from "./turns";

export type OwnWordsVerdict = "ok" | "pending";

// ---------------------------------------------------------------------------------------------------------------
// Addresses, links, numbers

/**
 * An email address. The lookbehind lets a match start only where a run of local-part characters starts: without it every
 * position inside a long run with no blank in it (a pasted blob of 100,000 characters) is tried in turn, each one reading the
 * rest of the run, which is quadratic and stalls the process for minutes.
 */
const LOCAL_CHAR = "[^\\s@<>\"'(),;:[\\]]";
const EMAIL = new RegExp(`(?<!${LOCAL_CHAR})${LOCAL_CHAR}+@[^\\s@<>"'(),;[\\]]+\\.\\p{L}{2,}`, "giu");
/**
 * A link: anything with a scheme (`https://`, but also `ftp://`, `sftp://`, `ssh://` and `hxxp://`, which a detector that only knows
 * http would let through), a protocol-relative one (`//pay.evil.test/x`: it needs a dot in its host, so `// a comment` is not one), or
 * `www.`. Linear: a scheme can only begin where a run of scheme characters begins (the lookbehind), so a blob of letters, dots and
 * plusses is read once and not from every position, and `//` is only read at the start of a run of slashes.
 */
const LINK = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s<>"')\]]+|(?<![\p{L}\p{N}_:/.-])\/\/(?=[^\s<>"')\]/]*\.)[^\s<>"')\]]+|\bwww\.[^\s<>"')\]]+/giu;
/** The scheme of a link, at its start. */
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//;
/** The scheme of a link anywhere in a text (the owner's own words), found only where a scheme begins, so a long run of letters and dots is read once. */
const SCHEME_ANYWHERE = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//g;
/**
 * A bare domain name with no scheme: labels of letters, digits and hyphens (at most 63 characters each) joined by dots, an alphabetic
 * last label of 2 to 24 letters (or a punycode one, `xn--p1ai`), and an optional path; or an IPv4 address. `evil.test`,
 * `pay.evil.test/path`, `10.0.0.5/x`; not `3.5`, `10.30am` or `e.g.` (the last label is letters, and at least two), nor `1.2.3` (not
 * four numbers). It must start where a run of name characters starts (not after a letter, a digit, an `@`, a `.`, a `/` or a `-`) and
 * must not run on into more of a name or an address, so the labels of an address (`john.smith@acme.test`) and the tail of a longer
 * name are not read as a domain. Linear: a label is bounded (a run of letters cannot be re-read from every position), and a match can
 * only begin at the start of a run, so a pasted blob of dots, hyphens or letters is passed over once.
 */
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const BARE_DOMAIN = new RegExp(
  `(?<![\\p{L}\\p{N}_@./-])(?:${OCTET}(?:\\.${OCTET}){3}(?![\\p{L}\\p{N}@_-]|\\.\\p{N})|(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,61}[\\p{L}\\p{N}])?\\.)+(?:\\p{L}{2,24}|xn--[a-z0-9-]{1,59})(?![\\p{L}\\p{N}@_-]))(?:\\/[^\\s<>"')\\]]*)?`,
  "giu",
);
const ISO_DATE = /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g;
const SHORT_DATE = /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g;
const CLOCK_TIME = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;
/**
 * Digits joined by single spaces, dots, dashes or brackets, optionally after a plus: a number someone can ring. A slash or a comma joins
 * digit groups only with a digit on both sides (`050/123/4567`, `050,123,4567`), so a list ("1, 2, 3") is not read as one number.
 */
const NUMBER_RUN = /\+?\d(?:(?:[\d ().-]|(?<=\d)[/,](?=\d)){5,}\d)/g;

/**
 * The full stops and at-signs of other scripts (the ideographic and fullwidth full stop, `pay@evil。test`), written as the ASCII ones, one
 * character for one, so a position in the result is a position in the text. A detector that only knew the ASCII dot would let
 * `evil。test` through, which a reader takes for `evil.test`.
 */
const fold = (text: string): string => text.replace(/[。．｡﹒]/g, ".").replace(/[＠﹫]/g, "@");
/** The fewest digits a phone number has here: shorter runs are references and years. */
const PHONE_DIGITS_MIN = 8;
const PHONE_DIGITS_MAX = 15;

/** `text` without the sentence punctuation at its end. A loop, not `/[.,;:!?)]+$/`, which is quadratic on a long run of punctuation that is followed by a letter. */
const trimEnd = (text: string): string => {
  let end = text.length;
  while (end > 0 && ".,;:!?)".includes(text[end - 1]!)) end--;
  return text.slice(0, end);
};
/** A link as it is compared: lower case, no scheme (or leading `//`), no "www.", no trailing slash or punctuation. */
const linkKey = (link: string): string => trimEnd(link.toLowerCase()).replace(SCHEME, "").replace(/^\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");

/**
 * The email addresses and links in a text (addresses in lower case, links normalised). With `bareDomains`, a domain name written with
 * no scheme (`evil.test/pay`) is a link too: for the texts that are judged (a memory entry, a profile value, a reminder note), where
 * "send it to evil.test" must not pass as the owner's words. Not for a summary, which is prose: file names and abbreviations would be
 * taken out of it.
 */
export function handlesIn(raw: string, options: { bareDomains?: boolean } = {}): { emails: string[]; links: string[] } {
  const text = fold(raw);
  const links = [...text.matchAll(LINK)].map((match) => linkKey(match[0])).filter(Boolean);
  if (options.bareDomains === true) {
    // What is an address or a link is set aside first, so that nothing is counted twice and the labels of an address are not a domain.
    for (const match of text.replace(EMAIL, " ").replace(LINK, " ").matchAll(BARE_DOMAIN)) {
      const link = linkKey(match[0]);
      if (link !== "") links.push(link);
    }
  }
  return { emails: [...text.matchAll(EMAIL)].map((match) => trimEnd(match[0].toLowerCase())), links };
}

/** The phone numbers in a text, as digits only. Dates, clock times, addresses and links are set aside first. */
export function phonesIn(text: string): string[] {
  // A "#" in place of each, not spaces: a run of digits must not carry on across what was taken out ("10.11.2026-20.11.2026" is two dates).
  const apart = () => "#";
  const rest = asciiDigits(fold(text)).replace(EMAIL, apart).replace(LINK, apart).replace(SHORT_DATE, apart).replace(ISO_DATE, apart).replace(CLOCK_TIME, apart);
  return [...rest.matchAll(NUMBER_RUN)].map((match) => match[0].replace(/\D/g, "")).filter((digits) => digits.length >= PHONE_DIGITS_MIN && digits.length <= PHONE_DIGITS_MAX);
}

/** The same number written another way ("050 123 4567" for "+971 50 123 4567": the trunk 0 and the country code differ) counts when their last 8 digits are the same. */
const samePhone = (a: string, b: string): boolean => a === b || a.slice(-PHONE_DIGITS_MIN) === b.slice(-PHONE_DIGITS_MIN);

// ---------------------------------------------------------------------------------------------------------------
// Four-word phrases

const wordsOf = (text: string): string[] =>
  text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/** Every run of four words in a text. Two texts that share two of them were copied from one another, not worded alike. */
export function phrasesOf(text: string): Set<string> {
  const words = wordsOf(text);
  const phrases = new Set<string>();
  for (let i = 0; i + 4 <= words.length; i++) phrases.add(words.slice(i, i + 4).join(" "));
  return phrases;
}

/** Copied phrases that make a text "not in their words". */
const COPIED_PHRASES = 2;
/** How many of the owner's earlier turns are read for their own words (the newest first). */
const EARLIER_TURNS = 400;
/** How much of their earlier words is read in all. What is left out is not a reference, so the check says pending more often, never less. */
const EARLIER_CHARS = 500_000;

// ---------------------------------------------------------------------------------------------------------------
// The reference and the judgement

/** What a text is compared with. */
export type OwnWordsReference = {
  /** The owner's own words (this turn and earlier), lower case. */
  ownLower: string;
  /** The same with the scheme and "www." taken out of every link, to find a link written without them. */
  ownLinks: string;
  /** The phone numbers (digits) in their own words and of their account. */
  phones: string[];
  /** Every email address in their own words and the one they verified (lower case). */
  emails: Set<string>;
  /** Every link (normalised) in their own words. */
  links: Set<string>;
  /** The four-word phrases of their own words. */
  said: Set<string>;
  /** The four-word phrases of what the agent had shown them in the turn. */
  read: Set<string>;
  /** Their own words as one run of single-spaced words with a space at each end, to find a run of words in whole. */
  saidRun: string;
  /** The same for what the agent had shown them in the turn. */
  readRun: string;
};

/** Builds the reference from the owner's words, what they were shown, and the handles that are theirs without their saying so. */
export function buildReference(input: { ownWords: readonly string[]; shown?: string; phones?: readonly string[]; emails?: readonly string[] }): OwnWordsReference {
  const own = fold(input.ownWords.join("\n"));
  const mine = handlesIn(own);
  return {
    ownLower: own.toLowerCase(),
    // The scheme (or a leading `//`) and "www." of every link they wrote, so that a link written without them is found in whole.
    ownLinks: own.toLowerCase().replace(SCHEME_ANYWHERE, "").replace(/(?<![\p{L}\p{N}_:/.-])\/\/(?=[^\s<>"')\]/]*\.)/gu, "").replace(/www\./g, ""),
    phones: [...phonesIn(own), ...(input.phones ?? []).flatMap((phone) => phonesIn(phone))],
    emails: new Set([...mine.emails, ...(input.emails ?? []).map((email) => email.toLowerCase())]),
    links: new Set(mine.links),
    said: phrasesOf(own),
    read: phrasesOf(input.shown ?? ""),
    saidRun: wordRun(own),
    readRun: wordRun(input.shown ?? ""),
  };
}

/** The words of a text as one run, " a b c ", so that `includes(" b c ")` finds those words and never part of a word. */
const wordRun = (text: string): string => ` ${wordsOf(text).join(" ")} `;

/**
 * Whether the words of `text` are in what the agent showed the owner and nowhere in what the owner said: something the agent
 * put in front of them, not something they told it. A short value (a name, a team, a language) is not four words long, so the
 * copied-phrases check cannot see it come from the page.
 */
function onlyShown(reference: OwnWordsReference, text: string): boolean {
  const words = wordsOf(text);
  if (words.length === 0) return false;
  const run = ` ${words.join(" ")} `;
  return reference.readRun.includes(run) && !reference.saidRun.includes(run);
}

/** A character that can be part of an address or a host name. */
const HANDLE_CHAR = /[\p{L}\p{N}_@+-]/u;

/**
 * Whether `handle` is written in `text` as a whole: not as the tail or the head of a longer address or host name. "smith@gmail.com"
 * is inside "john.smith@gmail.com" and is another mailbox, and "evil.test" is inside "notevil.test" and is another site, so a
 * plain substring test would call a handle the owner never wrote theirs. The text before it must not run on into it, and the
 * text after it must not carry on as more of the name (a full stop that ends a sentence does not).
 */
function writtenWhole(text: string, handle: string): boolean {
  for (let at = text.indexOf(handle); at !== -1; at = text.indexOf(handle, at + 1)) {
    const before = text[at - 1];
    const after = text[at + handle.length];
    if (before !== undefined && (HANDLE_CHAR.test(before) || before === ".")) continue;
    if (after !== undefined && (HANDLE_CHAR.test(after) || (after === "." && HANDLE_CHAR.test(text[at + handle.length + 1] ?? "")))) continue;
    return true;
  }
  return false;
}

/**
 * Whether a text holds a handle or copied wording that is not the owner's own, judged against a reference. With `shownOnly`, a
 * text that is nothing but words the agent showed them (and they never said) is not theirs either.
 */
export function judgeText(reference: OwnWordsReference, text: string, options: { shownOnly?: string } = {}): OwnWordsVerdict {
  const found = handlesIn(text, { bareDomains: true });
  const numbers = phonesIn(text);
  const foreign =
    found.emails.some((email) => !reference.emails.has(email) && !writtenWhole(reference.ownLower, email)) ||
    found.links.some((link) => !reference.links.has(link) && !writtenWhole(reference.ownLinks, link)) ||
    numbers.some((number) => !reference.phones.some((phone) => samePhone(phone, number)));
  if (foreign) return "pending";
  const wanted = phrasesOf(text);
  if (wanted.size >= COPIED_PHRASES) {
    let copied = 0;
    for (const phrase of wanted) if (!reference.said.has(phrase) && reference.read.has(phrase) && ++copied >= COPIED_PHRASES) return "pending";
  }
  if (options.shownOnly !== undefined && onlyShown(reference, options.shownOnly)) return "pending";
  return "ok";
}

/** What stands where a handle that is not the owner's was taken out. The same word `scrub` uses for a secret. */
const FOREIGN_HANDLE_REMOVED = "[removed]";

/**
 * A copy of `text` with every decimal digit of any script written as an ASCII digit and the same length, so a span found in the
 * copy is the span of `text`. (`asciiDigits` normalises as well, which changes lengths: its output cannot be cut back out of the
 * original.) A digit outside the basic plane is two UTF-16 units and becomes its ASCII digit and a space, which a number run
 * allows between its digits.
 */
function sameLengthAscii(text: string): string {
  let out = "";
  for (let at = 0; at < text.length; ) {
    const character = String.fromCodePoint(text.codePointAt(at)!);
    out += /\p{Nd}/u.test(character) ? (asciiDigits(character).slice(0, 1) || "#").padEnd(character.length, " ") : character;
    at += character.length;
  }
  return out;
}

/** `view` with each match of `pattern` overwritten by `#`, keeping every position: what was taken out must not join the digits around it. */
const blank = (view: string, pattern: RegExp): string => view.replace(pattern, (match) => "#".repeat(match.length));

/**
 * `text` with every email address, link and phone number that is not the owner's own taken out (`[removed]`), judged against a
 * reference by the rules of `judgeText`: an address or link written whole in their own words, or the number of their account, is
 * theirs; anything else is not, and nothing says where it came from. For text a model wrote that is kept and shown to a model
 * again (a summary): it cannot be refused whole, since the next request would carry the same words, so the handle goes and the
 * rest stays. A text with none is returned as it is. Linear in the length of the text.
 */
export function removeForeignHandles(reference: OwnWordsReference, text: string, options: { bareDomains?: boolean } = {}): string {
  const spans: [number, number][] = [];
  // Read through a view with the full stops of other scripts written as ".", character for character, so a span is a span of `text` too.
  const view = fold(text);
  for (const match of view.matchAll(EMAIL)) {
    const email = trimEnd(match[0].toLowerCase());
    if (!reference.emails.has(email) && !writtenWhole(reference.ownLower, email)) spans.push([match.index, match.index + match[0].length]);
  }
  for (const match of view.matchAll(LINK)) {
    const link = linkKey(match[0]);
    // The sentence punctuation after a link is not part of it, and stays (as it does after a bare domain below).
    if (link !== "" && !reference.links.has(link) && !writtenWhole(reference.ownLinks, link)) spans.push([match.index, match.index + trimEnd(match[0]).length]);
  }
  if (options.bareDomains === true) {
    // An address or a link is blanked out in place (positions are kept), so its labels are not read as a domain of their own.
    for (const match of [EMAIL, LINK].reduce(blank, view).matchAll(BARE_DOMAIN)) {
      const link = linkKey(match[0]);
      // The sentence punctuation after a path is not part of the domain, and stays.
      if (link !== "" && !reference.links.has(link) && !writtenWhole(reference.ownLinks, link)) spans.push([match.index, match.index + trimEnd(match[0]).length]);
    }
  }
  // The same order as `phonesIn`: what is not a number (an address, a link, a date, a time) is set aside first.
  const rest = [EMAIL, LINK, SHORT_DATE, ISO_DATE, CLOCK_TIME].reduce(blank, sameLengthAscii(view));
  for (const match of rest.matchAll(NUMBER_RUN)) {
    const digits = match[0].replace(/\D/g, "");
    if (digits.length >= PHONE_DIGITS_MIN && digits.length <= PHONE_DIGITS_MAX && !reference.phones.some((phone) => samePhone(phone, digits))) {
      const end = match.index + match[0].length;
      // A last digit outside the basic plane is a digit and a space in the copy: the run ends after its first unit, and the span must take both.
      const splits = /[\ud800-\udbff]/.test(text[end - 1] ?? "") && /[\udc00-\udfff]/.test(text[end] ?? "");
      spans.push([match.index, splits ? end + 1 : end]);
    }
  }
  if (spans.length === 0) return text;

  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // One marker for spans that overlap or touch.
  const merged: [number, number][] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  let out = "";
  let cursor = 0;
  for (const [from, to] of merged) {
    out += text.slice(cursor, from) + FOREIGN_HANDLE_REMOVED;
    cursor = to;
  }
  return out + text.slice(cursor);
}

/**
 * `text` with every email address, link, bare domain name and phone number taken out (`[removed]`): for words that look like the
 * owner's and are not, such as the label of a choice they picked, which the synthesis model wrote and which can echo what the mail
 * evidence held. Nothing in it counts as written by them, so none of it can later pass as their words. The rest of the text is kept.
 */
export function withoutHandles(text: string): string {
  return removeForeignHandles(buildReference({ ownWords: [] }), text, { bareDomains: true });
}

/** True when a text has anything that needs comparing, so a plain sentence never costs a database read. Wording is only compared when there is a turn to compare it with. */
function needsReference(text: string, withTurn: boolean, shownOnly: string | undefined): boolean {
  if (withTurn && (shownOnly !== undefined || phrasesOf(text).size >= COPIED_PHRASES)) return true;
  const found = handlesIn(text, { bareDomains: true });
  return found.emails.length > 0 || found.links.length > 0 || phonesIn(text).length > 0;
}

// ---------------------------------------------------------------------------------------------------------------
// From the database

export type OwnWordsOptions = {
  /**
   * The turn whose words are the reference: its own words count as the owner's, and its `context_text` (what the agent had
   * shown them) is what copied wording is looked for in. Without it only handles are checked.
   */
  turnId?: string;
  /** The phone number of the owner's account (their sign-in number): it is theirs without their saying so in a turn. */
  phone?: string;
  /**
   * Words of the owner's that are in hand and are not in the log: the WhatsApp message a reminder was worded from when its turn could not
   * be recorded. They count as the owner's own words, like the `owner_text` of a turn, so the check still runs against what they said.
   */
  ownWords?: readonly string[];
  /**
   * With `turnId`: a text, usually the value itself, that must also not be only words the agent showed the owner in that turn
   * (its `context_text`) and that they never said. For a value that is used directly, such as a profile value, where "pending"
   * is not an option and one that only the page held is not the owner's.
   */
  shownOnly?: string;
};

type TurnRow = { owner_text: string };

/** Reads the owner's words, scoped to the agent and to after their last forget. */
async function loadReference(db: Queryable, agentId: string, options: OwnWordsOptions): Promise<OwnWordsReference> {
  const agent = await db.query<{ forgot_at: Date | null }>("select forgot_at from personal_agents where id = $1", [agentId]);
  const forgotAt = agent.rows[0]?.forgot_at ?? null;
  const kinds = [...OWN_WORDS_KINDS];

  let shown = "";
  const ownWords: string[] = [...(options.ownWords ?? [])];
  if (options.turnId !== undefined && /^[0-9a-f-]{36}$/i.test(options.turnId)) {
    const turn = await db.query<{ owner_text: string; context_text: string | null; kind: string; after_forget: boolean }>(
      "select owner_text, context_text, kind, ($3::timestamptz is null or created_at > $3) as after_forget from owner_turns where id = $1 and agent_id = $2",
      [options.turnId, agentId, forgotAt],
    );
    const row = turn.rows[0];
    if (row?.after_forget) {
      shown = row.context_text ?? "";
      if (kinds.includes(row.kind as (typeof kinds)[number])) ownWords.push(row.owner_text);
    }
  }

  // Newest first, and no more than EARLIER_CHARS of it: the check can run inside a write's transaction, so what it reads is bounded.
  const earlier = await db.query<TurnRow>(
    `select owner_text from owner_turns
     where agent_id = $1 and kind = any($2::text[]) and ($3::timestamptz is null or created_at > $3)
     order by created_at desc, id desc limit $4`,
    [agentId, kinds, forgotAt, EARLIER_TURNS],
  );
  let room = EARLIER_CHARS;
  for (const row of earlier.rows) {
    ownWords.push(row.owner_text.slice(0, room));
    room -= row.owner_text.length;
    if (room <= 0) break;
  }

  const settings = await db.query<{ notify_email: string }>("select notify_email from owner_settings where agent_id = $1 and notify_email is not null and notify_email_verified_at is not null", [agentId]);
  return buildReference({
    ownWords,
    shown,
    phones: options.phone === undefined ? [] : [options.phone],
    emails: settings.rows.map((row) => row.notify_email),
  });
}

/**
 * A function that says, for each text the agent wants to keep, whether it is the owner's own words (`ok`) or holds something
 * that is not (`pending`). The owner's turns are read at most once, when the first text that needs them is checked, so a batch
 * of operations costs one read. Always scoped to `agentId`.
 */
export function ownWordsChecker(db: Queryable, agentId: string, options: OwnWordsOptions = {}): (text: string) => Promise<OwnWordsVerdict> {
  let reference: Promise<OwnWordsReference> | undefined;
  return async (text) => {
    if (!needsReference(text, options.turnId !== undefined, options.shownOnly)) return "ok";
    reference ??= loadReference(db, agentId, options);
    return judgeText(await reference, text, options.shownOnly === undefined ? {} : { shownOnly: options.shownOnly });
  };
}

/** `ok` when `text` is in the owner's own words, `pending` when it carries an address, link or number they never wrote, or wording copied from what they were shown. */
export async function ownWordsCheck(db: Queryable, agentId: string, text: string, options: OwnWordsOptions = {}): Promise<OwnWordsVerdict> {
  return ownWordsChecker(db, agentId, options)(text);
}
