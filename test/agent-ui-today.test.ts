// The pure helpers behind the "Today" card (app/components/agent/today.ts): the words for the deterministic digest. No React, no
// DOM, no fetch. The card shows the same facts a digest sent on WhatsApp or email is made of, and in shadow mode it never reads as
// if the agent had acted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { DigestFacts, DigestSkill, DigestView, WeeklyFacts } from "../lib/platform/owner/digest";
import {
  activeSkillDigests,
  DIGEST_PERIODS,
  digestHeadline,
  digestPath,
  hasWeeklyItems,
  NO_WEEKLY_ITEMS,
  skillDigest,
  waitingItems,
  weeklyItems,
} from "../app/components/agent/today";

const skill = (overrides: Partial<DigestSkill> = {}): DigestSkill => ({
  id: randomUUID(), title: "Invoice triage", mode: "live", version: 2,
  live: { forward: 8, review: 3, skip: 1 }, shadow: { forward: 0, review: 0, skip: 0 }, total: 12, noRule: 2,
  effects: { sent: 8, failed: 0, unknown: 0 }, reviewCount: 3,
  review: [
    { at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live", subject: "New bank details", senderDomain: "vendor.test", reason: "no_rule" },
    { at: "2026-11-10T09:05:00.000Z", local: "Tue 13:05", mode: "live", subject: "Invoice 43", senderDomain: "vendor.test", reason: "live_check:recipient_not_allowed" },
  ],
  ...overrides,
});
const facts = (overrides: Partial<DigestFacts> = {}): DigestFacts => ({ zone: "Asia/Dubai", from: "2026-11-10T00:00:00.000Z", to: "2026-11-10T12:00:00.000Z", skills: [skill()], waiting: [], paused: [], ...overrides });
const view = (overrides: Partial<DigestFacts> = {}, quiet = false): DigestView => ({ period: "day", localDate: "Tue 10 Nov 2026", from: "2026-11-10T00:00:00.000Z", to: "2026-11-10T12:00:00.000Z", quiet, facts: facts(overrides) });
const idle = (overrides: Partial<DigestSkill> = {}) => skill({ live: { forward: 0, review: 0, skip: 0 }, total: 0, noRule: 0, effects: { sent: 0, failed: 0, unknown: 0 }, reviewCount: 0, review: [], ...overrides });

test("the card offers the day and the week, and reads the digest route for the one chosen", () => {
  assert.deepEqual(DIGEST_PERIODS.map((choice) => choice.value), ["day", "week"]);
  assert.deepEqual(DIGEST_PERIODS.map((choice) => choice.label), ["Today", "Last 7 days"]);
  assert.equal(digestPath("day"), "/api/agent/digest?period=day");
  assert.equal(digestPath("week"), "/api/agent/digest?period=week");
});

test("the headline says how much was decided and how much is held, and what waits on the owner", () => {
  assert.equal(digestHeadline(view({}, true)), "Nothing happened and nothing is waiting for you.");
  assert.equal(digestHeadline(view()), "12 messages decided, 3 held for you.");
  assert.equal(digestHeadline(view({ skills: [skill(), skill({ total: 1, live: { forward: 1, review: 0, skip: 0 }, reviewCount: 0 })] })), "13 messages decided, 3 held for you.");
  assert.equal(digestHeadline(view({ waiting: [{ id: "a", title: "A", state: "needs_answers" }] })), "12 messages decided, 3 held for you. 1 skill is waiting on you.");
  assert.equal(digestHeadline(view({ skills: [], waiting: [{ id: "a", title: "A", state: "needs_answers" }, { id: "b", title: "B", state: "ready_for_review" }] })), "No mail was decided. 2 skills are waiting on you.");
  assert.equal(digestHeadline(view({ skills: [idle()], waiting: [{ id: "a", title: "A", state: "needs_answers" }] })), "No mail was decided. 1 skill is waiting on you.");
});

test("in shadow mode the card says what would have been done and that nothing was sent, never that it was", () => {
  const shadow = skill({ mode: "shadow", live: { forward: 0, review: 0, skip: 0 }, shadow: { forward: 5, review: 2, skip: 1 }, total: 8, noRule: 0, effects: { sent: 0, failed: 0, unknown: 0 }, reviewCount: 2,
    review: [{ at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "shadow", subject: "Bank change", senderDomain: "vendor.test", reason: "no_rule" }] });
  const headline = digestHeadline(view({ skills: [shadow] }));
  assert.equal(headline, "8 messages decided, 2 would have been held (shadow mode).");
  assert.ok(!headline.includes("held for you"));
  const digest = skillDigest(shadow);
  assert.deepEqual(digest.lines, ["Shadow mode, nothing was sent: 5 would be forwarded, 2 would be flagged for review, 1 would be skipped."]);
  assert.equal(digest.heldHeading, "Would have been held for you (2)");
  assert.deepEqual(digest.held.map((item) => item.text), ['"Bank change" from vendor.test, Tue 14:05: No rule matched this message, so it was held for you. (shadow)']);
  assert.deepEqual(digest.chip, { label: "Shadow", tone: "info" });
  for (const line of digest.lines) assert.ok(!/\bLive\b|were forwarded/.test(line), line);
});

test("a period with live and shadow holds names the live ones as held for the owner, and the shadow ones apart, as the digest does", () => {
  const mixed = skill({
    live: { forward: 3, review: 1, skip: 0 }, shadow: { forward: 0, review: 4, skip: 0 }, total: 8, noRule: 0, reviewCount: 5,
    review: [{ at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live", subject: "Held for real", senderDomain: "vendor.test", reason: "no_rule" }],
  });
  const digest = skillDigest(mixed);
  assert.equal(digest.heldHeading, "Held for you (1), and shadow mode would have held 4 more");
  assert.equal(digest.moreHeld, 4, "the four more are still counted for the link to the dashboard");
  assert.ok(!digest.heldHeading.includes("(5)"));
});

test("a live skill reads as what it did: counts, forwards by outcome, what matched no rule, and the held messages with the reason in words", () => {
  const digest = skillDigest(skill({ effects: { sent: 7, failed: 1, unknown: 0 } }));
  assert.deepEqual(digest.lines, ["Live: 8 forwarded, 3 flagged for review, 1 skipped.", "Forwards: 7 sent, 1 failed, 0 outcome unknown.", "2 matched no rule."]);
  assert.equal(digest.heldHeading, "Held for you (3)");
  assert.deepEqual(digest.held.map((item) => item.text), [
    '"New bank details" from vendor.test, Tue 14:05: No rule matched this message, so it was held for you.',
    '"Invoice 43" from vendor.test, Tue 13:05: The destination is not on the allowed list for live mode, so it was held instead of sent.',
  ]);
  assert.equal(digest.moreHeld, 1, "three were held and two are named");
  assert.equal(new Set(digest.held.map((item) => item.key)).size, 2, "each held message has its own key");
  assert.deepEqual([digest.title, digest.chip], ["Invoice triage", { label: "Live", tone: "ok" }]);
  assert.deepEqual(skillDigest(skill({ mode: null })).chip, null, "a skill that was never started has no chip");
  assert.deepEqual(skillDigest(idle()).lines, ["No mail was decided."]);
});

test("the card explains a forward the safety screen held with the same words as the digest, never the code", () => {
  const digest = skillDigest(skill({
    review: [
      { at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live", subject: "Invoice INV-5003 from Paperco", senderDomain: "paperco.example", reason: "safety:instruction_to_agent" },
      { at: "2026-11-10T09:05:00.000Z", local: "Tue 13:05", mode: "shadow", subject: "Invoice INV-5002 from Paperco", senderDomain: "paperco.example", reason: "safety:payment_change" },
      { at: "2026-11-10T08:05:00.000Z", local: "Tue 12:05", mode: "live", subject: "March payroll", senderDomain: "payroll.example", reason: "safety:sensitive_topic" },
    ],
  }));
  assert.deepEqual(digest.held.map((item) => item.text), [
    '"Invoice INV-5003 from Paperco" from paperco.example, Tue 14:05: Held for you: it contains instructions aimed at the agent, not at you. The agent never follows them; read it before acting on it.',
    '"Invoice INV-5002 from Paperco" from paperco.example, Tue 13:05: Held for you: it announces a change of bank or payment details. Check it with the sender on a number you already know before anyone pays. (shadow)',
    // The brief's topics include ones the model inferred, which the owner approved but did not name.
    '"March payroll" from payroll.example, Tue 12:05: Held for you: it touches one of the sensitive topics in this skill’s brief.',
  ]);
});

test("only skills that did something are listed, and what waits on the owner names the skill to open", () => {
  const busy = skill({ title: "Busy" });
  const forwardsOnly = idle({ title: "Forwards only", effects: { sent: 0, failed: 1, unknown: 0 } });
  const still = idle({ title: "Still" });
  assert.deepEqual(activeSkillDigests(view({ skills: [busy, forwardsOnly, still] })).map((entry) => entry.title), ["Busy", "Forwards only"]);
  const waiting = waitingItems(view({ waiting: [{ id: "a", title: "Newsletter sweep", state: "needs_answers" }, { id: "b", title: "Contracts", state: "ready_for_review" }] }));
  assert.deepEqual(waiting, [
    { id: "a", title: "Newsletter sweep", text: "Newsletter sweep needs your answers." },
    { id: "b", title: "Contracts", text: "Contracts is ready for your review." },
  ]);
});

const weekly = (id: string): WeeklyFacts => ({
  skills: [
    { id, title: "Invoice triage", unusedRules: [{ id: "bank-change", action: "review" }, { id: "auto-reports", action: "skip" }], ruleCount: 5, noRuleDomains: [{ domain: "newvendor.test", count: 12 }, { domain: "other.test", count: 2 }] },
    { id: "other", title: "Quiet one", unusedRules: [], ruleCount: 3, noRuleDomains: [] },
  ],
  suggestions: [{ skillId: id, title: "Invoice triage", kind: "no_rule_domain", count: 12, domain: "newvendor.test", text: "12 messages from newvendor.test matched no rule. Revise the manual?" }],
  shadow: [{ skillId: id, title: "Invoice triage", version: 2, since: "2026-11-06T10:00:00.000Z", days: 4, decisions: 23, review: 5, reviewShare: 5 / 23 }],
});

test("the weekly view's suggestions name their skill, so the card can link to it, and every other line is words from counts", () => {
  const id = randomUUID();
  const items = weeklyItems(weekly(id));
  assert.deepEqual(items.suggestions, [{ skillId: id, title: "Invoice triage", text: "12 messages from newvendor.test matched no rule. Revise the manual?" }]);
  assert.deepEqual(items.shadow, [{ skillId: id, text: "Invoice triage: 4 days in shadow mode, 23 decisions, 22% flagged for review." }]);
  assert.deepEqual(items.noRule, [{ skillId: id, text: "Invoice triage: newvendor.test (12), other.test (2)" }], "a skill with no no-rule mail has no line");
  assert.deepEqual(items.unused, [{ skillId: id, text: "Invoice triage (2 of 5 rules): Bank change, Auto reports" }]);
  assert.equal(hasWeeklyItems(items), true);
  assert.equal(weeklyItems(undefined), NO_WEEKLY_ITEMS, "the day has none of it");
  assert.equal(hasWeeklyItems(NO_WEEKLY_ITEMS), false);
});

test("shadow progress is plain counts and never claims readiness; a long list of unused rules is cut to five", () => {
  const id = randomUUID();
  const base = weekly(id);
  const progress = (days: number, decisions: number, review: number) =>
    weeklyItems({ ...base, shadow: [{ ...base.shadow[0]!, days, decisions, review, reviewShare: decisions === 0 ? null : review / decisions }] }).shadow[0]!.text;
  assert.equal(progress(0, 0, 0), "Invoice triage: less than a day in shadow mode, no decisions yet.");
  assert.equal(progress(1, 1, 1), "Invoice triage: 1 day in shadow mode, 1 decision, 100% flagged for review.");
  for (const claim of ["ready", "go live", "should"]) assert.ok(!progress(30, 400, 0).toLowerCase().includes(claim), claim);
  const rules = Array.from({ length: 8 }, (_, i) => ({ id: `rule-${i}`, action: "review" as const }));
  const long = weeklyItems({ ...base, skills: [{ ...base.skills[0]!, unusedRules: rules, ruleCount: 12 }] }).unused[0]!.text;
  assert.equal(long, "Invoice triage (8 of 12 rules): Rule 0, Rule 1, Rule 2, Rule 3, Rule 4 and 3 more");
});
