// Tells a captured enrollment test message from mail that merely looks like one (docs/platform/ARCHITECTURE.md, "Enrolling
// a feed"). Ingress keeps the mail of an unassigned message only when it carries the enrollment code of a skill that
// exists, so nobody who can reach the shared address can make the platform store third-party mail by quoting the shape
// of a code. A real code is derived from ids only its owner is shown (`enrollmentCode`), so it cannot be guessed.
import type { Queryable } from "../db";

/** `aqd-enroll-` and 24 hex characters: the shape of `enrollmentCode` (activations.ts), whoever's it is. */
const CODE_SHAPE = /aqd-enroll-[0-9a-f]{24}/gi;

/**
 * Code-shaped substrings checked per message. A message carries one code, perhaps quoted a few times (repeats are
 * collapsed), so a bound this small costs nothing real and keeps one hostile message from fanning out into hundreds of
 * comparisons per skill.
 */
export const MAX_CODE_CANDIDATES = 8;

/** The distinct code-shaped substrings of `text`, lowercased, in order of appearance, at most MAX_CODE_CANDIDATES. */
export function enrollmentCodesIn(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(CODE_SHAPE)) {
    found.add(match[0].toLowerCase());
    if (found.size === MAX_CODE_CANDIDATES) break;
  }
  return [...found];
}

/**
 * Whether `text` carries the enrollment code of an existing email skill, of any agent. The database derives each skill's
 * code the way `enrollmentCode` does (`aqd-enroll-` plus the first 24 hex characters of
 * `sha256("aqd-enroll\n" + agent id + "\n" + skill id)`), so no code is stored and nothing is revealed by the answer
 * beyond a yes or no. Skills are few, and only mail that carries a code-shaped string reaches this query.
 */
export async function carriesEnrollmentCode(db: Queryable, text: string): Promise<boolean> {
  const candidates = enrollmentCodesIn(text);
  if (candidates.length === 0) return false;
  const { rowCount } = await db.query(
    `select 1 from skills
     where kind = 'email_triage'
       and 'aqd-enroll-' || left(encode(sha256(convert_to('aqd-enroll' || chr(10) || agent_id::text || chr(10) || id::text, 'UTF8')), 'hex'), 24) = any($1::text[])
     limit 1`,
    [candidates],
  );
  return rowCount === 1;
}
