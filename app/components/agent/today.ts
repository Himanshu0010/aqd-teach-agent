// The pure helpers behind the "Today" card on the agent home: the words for the deterministic digest the owner reads there
// (`GET /api/agent/digest`). Pure: no React, no DOM, no fetch, so every function can be unit-tested (test/agent-ui-today.test.ts).
// Types come from lib/platform with `import type` only: those modules pull in server code.
//
// The card says what the agent did in the owner's local day so far, or in the last seven days, from the same facts a digest sent
// on WhatsApp or email is made of. In shadow mode it never reads as if the agent had acted: it says what it would have done.
import type { DecisionAction } from "@/lib/platform/contracts";
import type { DigestPeriod, DigestSkill, DigestView, WeeklyFacts } from "@/lib/platform/owner/digest";
// The one runtime import: a pure module with no imports of its own, so the card says what the digest says.
import { heldHeading } from "@/lib/platform/owner/held-heading";
import { activationChip, describeReason, plural, ruleName, type Chip } from "./format";

export const DIGEST_PERIODS: readonly { value: DigestPeriod; label: string }[] = [
  { value: "day", label: "Today" },
  { value: "week", label: "Last 7 days" },
];

/** The path the card reads. */
export const digestPath = (period: DigestPeriod): string => `/api/agent/digest?period=${period}`;

const LIVE_WORDS: Record<DecisionAction, string> = { forward: "forwarded", review: "flagged for review", skip: "skipped" };
const SHADOW_WORDS: Record<DecisionAction, string> = { forward: "would be forwarded", review: "would be flagged for review", skip: "would be skipped" };

function countsText(counts: Record<DecisionAction, number>, words: Record<DecisionAction, string>): string | null {
  const parts = (["forward", "review", "skip"] as const).filter((action) => counts[action] > 0).map((action) => `${counts[action]} ${words[action]}`);
  return parts.length === 0 ? null : parts.join(", ");
}

const hasActivity = (skill: DigestSkill): boolean => skill.total > 0 || skill.effects.sent + skill.effects.failed + skill.effects.unknown > 0;

/** The one sentence at the top of the card. */
export function digestHeadline(view: Pick<DigestView, "quiet" | "facts">): string {
  if (view.quiet) return "Nothing happened and nothing is waiting for you.";
  const skills = view.facts.skills;
  const decided = skills.reduce((sum, skill) => sum + skill.total, 0);
  const held = skills.reduce((sum, skill) => sum + skill.live.review, 0);
  const wouldHold = skills.reduce((sum, skill) => sum + skill.shadow.review, 0);
  const parts = [decided === 0 ? "No mail was decided" : `${plural(decided, "message")} decided`];
  if (held > 0) parts.push(`${held} held for you`);
  if (wouldHold > 0) parts.push(`${wouldHold} would have been held (shadow mode)`);
  const waiting = view.facts.waiting.length;
  return `${parts.join(", ")}.${waiting > 0 ? ` ${plural(waiting, "skill")} ${waiting === 1 ? "is" : "are"} waiting on you.` : ""}`;
}

/** One skill's part of the card: its name and state, what it did, and the messages it held for the owner. */
export type SkillDigest = {
  id: string;
  title: string;
  chip: Chip | null;
  lines: string[];
  /** The heading over `held`, worded for the mode ("Held for you", or "Would have been held for you" in shadow mode). */
  heldHeading: string;
  held: { key: string; text: string }[];
  /** Held messages the card does not name: all are in the Activity tab. */
  moreHeld: number;
};

export function skillDigest(skill: DigestSkill): SkillDigest {
  const lines: string[] = [];
  const live = countsText(skill.live, LIVE_WORDS);
  const shadow = countsText(skill.shadow, SHADOW_WORDS);
  if (live) lines.push(`Live: ${live}.`);
  if (shadow) lines.push(`Shadow mode, nothing was sent: ${shadow}.`);
  if (skill.total === 0) lines.push("No mail was decided.");
  const { sent, failed, unknown } = skill.effects;
  if (sent + failed + unknown > 0) lines.push(`Forwards: ${sent} sent, ${failed} failed, ${unknown} outcome unknown.`);
  if (skill.noRule > 0) lines.push(`${skill.noRule} matched no rule.`);
  return {
    id: skill.id,
    title: skill.title,
    chip: activationChip(skill.mode === null ? null : { mode: skill.mode }),
    lines,
    heldHeading: heldHeading({ live: skill.live.review, shadow: skill.shadow.review }),
    held: skill.review.map((item, index) => ({
      key: `${item.at}:${index}`,
      text: `"${item.subject}" from ${item.senderDomain}, ${item.local}: ${describeReason(item.reason)}${item.mode === "live" ? "" : " (shadow)"}`,
    })),
    moreHeld: Math.max(0, skill.reviewCount - skill.review.length),
  };
}

/** The skills that did something in the period, as the card lists them. */
export function activeSkillDigests(view: Pick<DigestView, "facts">): SkillDigest[] {
  return view.facts.skills.filter(hasActivity).map(skillDigest);
}

const WAITING_WORDS = { needs_answers: "needs your answers", ready_for_review: "is ready for your review" } as const;

/** Skills waiting on the owner, each with the sentence and the skill to open. */
export function waitingItems(view: Pick<DigestView, "facts">): { id: string; title: string; text: string }[] {
  return view.facts.waiting.map((skill) => ({ id: skill.id, title: skill.title, text: `${skill.title} ${WAITING_WORDS[skill.state]}.` }));
}

/** What the weekly view adds, as lines the card shows under their headings. Empty for the day, which has none of it. */
export type WeeklyItems = {
  suggestions: { skillId: string; title: string; text: string }[];
  shadow: { skillId: string; text: string }[];
  noRule: { skillId: string; text: string }[];
  unused: { skillId: string; text: string }[];
};

export const NO_WEEKLY_ITEMS: WeeklyItems = { suggestions: [], shadow: [], noRule: [], unused: [] };

const MAX_RULE_NAMES = 5;

export function weeklyItems(weekly: WeeklyFacts | undefined): WeeklyItems {
  if (weekly === undefined) return NO_WEEKLY_ITEMS;
  return {
    suggestions: weekly.suggestions.map((suggestion) => ({ skillId: suggestion.skillId, title: suggestion.title, text: suggestion.text })),
    shadow: weekly.shadow.map((skill) => {
      const time = skill.days === 0 ? "less than a day" : plural(skill.days, "day");
      const decided = skill.reviewShare === null ? "no decisions yet" : `${plural(skill.decisions, "decision")}, ${Math.round(skill.reviewShare * 100)}% flagged for review`;
      return { skillId: skill.skillId, text: `${skill.title}: ${time} in shadow mode, ${decided}.` };
    }),
    noRule: weekly.skills
      .filter((skill) => skill.noRuleDomains.length > 0)
      .map((skill) => ({ skillId: skill.id, text: `${skill.title}: ${skill.noRuleDomains.map((entry) => `${entry.domain} (${entry.count})`).join(", ")}` })),
    unused: weekly.skills
      .filter((skill) => skill.unusedRules.length > 0)
      .map((skill) => {
        const shown = skill.unusedRules.slice(0, MAX_RULE_NAMES).map((rule) => ruleName(rule.id));
        const more = skill.unusedRules.length - shown.length;
        return { skillId: skill.id, text: `${skill.title} (${skill.unusedRules.length} of ${plural(skill.ruleCount, "rule")}): ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}` };
      }),
  };
}

/** Whether the weekly additions have anything to show. */
export const hasWeeklyItems = (items: WeeklyItems): boolean => items.suggestions.length + items.shadow.length + items.noRule.length + items.unused.length > 0;
