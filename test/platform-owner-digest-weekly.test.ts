// The weekly view of the digest (lib/platform/owner/digest.ts, docs/platform/PERSONAL_LAYER.md, PR C): the rules that decided
// nothing, the senders of "no rule matched" mail, the suggestion line that links to the skill, and how long each shadow skill has
// been shadowing. All of it is counted by the database and worded by code, so the same facts always make the same text.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { setActivation } from "../lib/platform/activations";
import type { PersonalAgent } from "../lib/platform/agents";
import { sha256Hex } from "../lib/platform/digest";
import {
  buildDigestFacts,
  buildDigestView,
  DIGEST_LIMITS,
  digestPeriod,
  MAX_SUGGESTIONS,
  MIN_SUGGESTION_MESSAGES,
  renderDigest,
  shadowReadiness,
  skillLink,
  suggestionsFor,
  type DigestFacts,
  type DigestSkill,
  type WeeklyFacts,
} from "../lib/platform/owner/digest";
import { setProfileField } from "../lib/platform/owner/profile";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { approveRun, newAgent, seedApproved, seedReviewedRun } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const BODY = "BODY-MARKER: the wire details are in this message text and must never reach a digest";
const DAY_MS = 86_400_000;

type Seed = { agent: Pick<PersonalAgent, "id">; skill: { id: string }; version: { id: string } };

/** An admitted message and the decision made on it, `ago` before now. */
async function decide(
  pool: pg.Pool,
  seed: Seed,
  options: { action?: "forward" | "review" | "skip"; mode?: "shadow" | "live"; reason?: string; ruleId?: string | null; from?: string | null; ago?: string; count?: number } = {},
) {
  const mode = options.mode ?? "shadow";
  const action = options.action ?? "review";
  for (let i = 0; i < (options.count ?? 1); i++) {
    const binding = await pool.query<{ id: string }>(
      "insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind) values ($1, $2, 'agent@agents.example.com', $3, 'list') returning id",
      [seed.agent.id, seed.skill.id, `list:${randomUUID()}`],
    );
    const address = options.from === undefined ? "billing@vendor.test" : options.from;
    const mail = { subject: "Invoice 42", from: address === null ? {} : { address, name: "Someone" }, text: BODY };
    const event = await pool.query<{ id: string }>(
      `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
       values ($1, 'agent@agents.example.com', 'list:x', $2, $3, $4, $5, 1, $6, 'admitted', $7, $8::jsonb) returning id`,
      [randomUUID(), binding.rows[0]!.id, seed.agent.id, seed.skill.id, seed.version.id, mode, sha256Hex(randomUUID()), JSON.stringify(mail)],
    );
    const ruleId = options.ruleId === undefined ? (action === "forward" ? "invoice-to-finance" : action === "skip" ? "auto-reports" : null) : options.ruleId;
    await pool.query(
      `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason, created_at)
       values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, now() - $10::interval)`,
      [
        event.rows[0]!.id, seed.agent.id, seed.skill.id, seed.version.id, mode, action, ruleId, action === "forward" ? "finance@example.com" : null,
        options.reason ?? (action === "review" ? "no_rule" : `matched:${ruleId}`), options.ago ?? "1 hour",
      ],
    );
  }
}

/** An agent with one approved skill (the manual of the fixtures: bank-change, invoice-to-finance, auto-reports) running in `mode`. */
async function running(pool: pg.Pool, mode: "shadow" | "live" | "paused", options: { title?: string; startedDaysAgo?: number; agent?: PersonalAgent } = {}) {
  const seed = await seedApproved(pool, { title: options.title ?? "Invoice triage", ...(options.agent === undefined ? {} : { agent: options.agent }) });
  await setActivation(pool, {
    agentId: seed.agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode,
    allowedRecipients: mode === "live" ? ["finance@example.com"] : undefined, actor: `owner:${seed.agent.ownerId}`,
  });
  if (options.startedDaysAgo !== undefined) await backdate(pool, seed.skill.id, options.startedDaysAgo);
  return seed;
}

/** Moves the activation's audit events back in time, as if the skill had been started that long ago. */
const backdate = (pool: pg.Pool, skillId: string, days: number) =>
  pool.query("update audit_events set created_at = now() - $2 * interval '1 day' where target = $1 and operation = 'activation.set'", [skillId, days]);

const period = () => ({ from: new Date(Date.now() - 7 * DAY_MS), to: new Date(Date.now() + 60_000) });
const weeklyOf = async (pool: pg.Pool, agentId: string) => (await buildDigestFacts(pool, agentId, period(), { weekly: true })).weekly!;

// ---------------------------------------------------------------------------------------------------------------
// Rules that decided nothing

test("the rules of the running version that decided no message in the period are named, and a rule that only lost a tie still counts as having decided", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "live", { startedDaysAgo: 30 });
    await decide(pool, seed, { action: "forward", mode: "live", count: 3 });
    await decide(pool, seed, { action: "skip", mode: "live" });
    await decide(pool, seed, { action: "review", mode: "live", count: 2 });
    let weekly = await weeklyOf(pool, seed.agent.id);
    assert.equal(weekly.skills.length, 1);
    assert.deepEqual(weekly.skills[0]!.unusedRules, [{ id: "bank-change", action: "review" }], "invoice-to-finance and auto-reports decided; bank-change did not");
    assert.equal(weekly.skills[0]!.ruleCount, 3);

    // A tie between two rules names both: bank-change matched, so it is not unused.
    await decide(pool, seed, { action: "review", mode: "live", reason: "conflict:bank-change,auto-reports", ruleId: null });
    weekly = await weeklyOf(pool, seed.agent.id);
    assert.deepEqual(weekly.skills.filter((skill) => skill.unusedRules.length > 0), [], "every rule decided or was in a tie");
  });
});

test("unused rules are measured only when the skill ran this version in this mode for the whole period and decided something in it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    // Started two days ago: a week's worth of "unused" would be a claim about days the skill did not exist.
    const young = await running(pool, "shadow", { startedDaysAgo: 2, title: "Young" });
    await decide(pool, young, { action: "forward", count: 2 });
    assert.deepEqual((await weeklyOf(pool, young.agent.id)).skills, [], "not for the whole period");

    // Ran for a month and decided nothing this week: a quiet week is not a list of every rule.
    const quiet = await running(pool, "live", { startedDaysAgo: 30, title: "Quiet" });
    await decide(pool, quiet, { action: "forward", mode: "live", ago: "20 days" });
    assert.deepEqual((await weeklyOf(pool, quiet.agent.id)).skills, []);

    // Paused: nothing is running, so no rule is "unused".
    const paused = await running(pool, "paused", { startedDaysAgo: 30, title: "Paused" });
    await decide(pool, paused, { action: "forward", mode: "live" });
    assert.deepEqual((await weeklyOf(pool, paused.agent.id)).skills.flatMap((skill) => skill.unusedRules), []);

    // Decisions made under an older version say nothing about this one's rules.
    const seed = await running(pool, "live", { startedDaysAgo: 30, title: "Two versions" });
    await decide(pool, seed, { action: "forward", mode: "live", count: 2 });
    const second = await approveRun(pool, seed.agent as PersonalAgent, await seedReviewedRun(pool, seed.agent as PersonalAgent, { skill: seed.skill as never, revision: 2 }));
    await setActivation(pool, { agentId: seed.agent.id, skillId: seed.skill.id, versionId: second.id, mode: "live", allowedRecipients: ["finance@example.com"], actor: "owner:x" });
    await backdate(pool, seed.skill.id, 30);
    await decide(pool, { ...seed, version: second }, { action: "skip", mode: "live", count: 2 });
    const weekly = await weeklyOf(pool, seed.agent.id);
    assert.deepEqual(weekly.skills[0]!.unusedRules.map((rule) => rule.id), ["bank-change", "invoice-to-finance"], "only version 2's own decisions count");

    // The version changed a day ago: the stretch under version 2 is too young to measure.
    await pool.query("update audit_events set created_at = now() - interval '1 day' where target = $1 and operation = 'activation.set' and detail ->> 'versionId' = $2", [seed.skill.id, second.id]);
    assert.deepEqual((await weeklyOf(pool, seed.agent.id)).skills.flatMap((skill) => skill.unusedRules), []);
  });
});

test("a skill with no audit trail falls back to the activation's own last change", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow");
    await decide(pool, seed, { action: "forward", count: 2 });
    await pool.query("delete from audit_events where target = $1", [seed.skill.id]);
    await pool.query("update activations set updated_at = now() - interval '10 days' where skill_id = $1", [seed.skill.id]);
    const weekly = await weeklyOf(pool, seed.agent.id);
    assert.equal(weekly.skills.length, 1, "measured: it has been running since the activation changed, ten days ago");
    assert.deepEqual(weekly.skills[0]!.unusedRules.map((rule) => rule.id), ["bank-change", "auto-reports"]);
    assert.equal(weekly.shadow[0]!.days, 10);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Where "no rule matched" mail comes from, and the suggestion line

test("the top three sender domains of mail that matched no rule are counted, most first, and only no-rule mail, in any mode, for this agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow", { startedDaysAgo: 30 });
    await decide(pool, seed, { from: "billing@newvendor.test", count: 6 });
    await decide(pool, seed, { from: "Sales@NewVendor.TEST", count: 2, mode: "live" });
    await decide(pool, seed, { from: "a@beta.test", count: 3 });
    await decide(pool, seed, { from: "a@alpha.test", count: 3 });
    await decide(pool, seed, { from: "a@gamma.test", count: 1 });
    await decide(pool, seed, { from: "who@bad domain", count: 2 });
    await decide(pool, seed, { from: null, count: 1 });
    await decide(pool, seed, { from: "ordinary@vendor.test", action: "forward", count: 4 });
    await decide(pool, seed, { from: "held@vendor.test", reason: "attachment_only", count: 4 });
    await decide(pool, seed, { from: "old@oldvendor.test", count: 9, ago: "9 days" });
    const other = await running(pool, "shadow", { title: "Theirs" });
    await decide(pool, other, { from: "x@newvendor.test", count: 20 });

    const weekly = await weeklyOf(pool, seed.agent.id);
    assert.deepEqual(weekly.skills[0]!.noRuleDomains, [
      { domain: "newvendor.test", count: 8 },
      { domain: "alpha.test", count: 3 },
      { domain: "beta.test", count: 3 },
    ], "case is folded, ties break by name, and only three are named");
    assert.ok(!JSON.stringify(weekly).includes("who@bad") && !JSON.stringify(weekly).includes("billing@"), "never an address");
    assert.deepEqual((await weeklyOf(pool, other.agent.id)).skills[0]!.noRuleDomains, [{ domain: "newvendor.test", count: 20 }]);
  });
});

test("an address that is not a host name is counted as an unknown sender, and never makes a suggestion about a domain", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow", { startedDaysAgo: 30 });
    await decide(pool, seed, { from: "x@<script>", count: 4 });
    await decide(pool, seed, { from: null, count: 3 });
    await decide(pool, seed, { from: "x@-bad.test", count: 1 });
    const weekly = await weeklyOf(pool, seed.agent.id);
    assert.deepEqual(weekly.skills[0]!.noRuleDomains, [{ domain: "unknown sender", count: 8 }]);
    assert.deepEqual(weekly.suggestions.map((suggestion) => [suggestion.kind, suggestion.count, suggestion.domain]), [["no_rule", 8, null]], "the plain count, not a domain called 'unknown sender'");
  });
});

test("the suggestion line is deterministic: the sender with the most no-rule mail when it is enough, else the plain count, and a link to the skill", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "live", { startedDaysAgo: 30 });
    await decide(pool, seed, { from: "orders@newvendor.test", count: 12, mode: "live" });
    await decide(pool, seed, { from: "orders@oldvendor.test", count: 2, mode: "live" });
    const weekly = await weeklyOf(pool, seed.agent.id);
    assert.deepEqual(weekly.suggestions, [
      { skillId: seed.skill.id, title: "Invoice triage", kind: "no_rule_domain", count: 12, domain: "newvendor.test", text: "12 messages from newvendor.test matched no rule. Revise the manual?" },
    ]);
    // The same rows give the same facts and the same text, every time.
    const again = await weeklyOf(pool, seed.agent.id);
    assert.deepEqual(again, weekly);
    const facts = await buildDigestFacts(pool, seed.agent.id, period(), { weekly: true });
    const options = { channel: "whatsapp" as const, localDate: "Tue 10 Nov 2026", dashboardUrl: "https://agent.acme.test/" };
    const text = renderDigest(facts, options).body;
    assert.equal(renderDigest(await buildDigestFacts(pool, seed.agent.id, period(), { weekly: true }), options).body, text, "the text is the same too");
    assert.ok(text.includes(`Suggestions:\n- Invoice triage: 12 messages from newvendor.test matched no rule. Revise the manual?\n  https://agent.acme.test/?email=${seed.skill.id}`), text);

    // Few messages are noise, not a suggestion.
    const small = await running(pool, "live", { startedDaysAgo: 30, title: "Small" });
    await decide(pool, small, { from: "a@newvendor.test", count: MIN_SUGGESTION_MESSAGES - 1, mode: "live" });
    assert.deepEqual((await weeklyOf(pool, small.agent.id)).suggestions, []);
    await decide(pool, small, { from: "a@newvendor.test", count: 1, mode: "live" });
    assert.equal((await weeklyOf(pool, small.agent.id)).suggestions.length, 1);
  });
});

test("when no one sender stands out the suggestion is the plain count, and each skill has at most one suggestion", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow", { startedDaysAgo: 30 });
    for (const domain of ["a.test", "b.test", "c.test", "d.test"]) await decide(pool, seed, { from: `x@${domain}`, count: 2 });
    const weekly = await weeklyOf(pool, seed.agent.id);
    assert.deepEqual(weekly.suggestions.map((suggestion) => suggestion.text), ["8 messages matched no rule. Revise the manual?"]);
    assert.equal(weekly.skills[0]!.noRuleDomains.length, 3, "three domains are named of the four");
  });
});

test("suggestions are the ones about the most messages first, at most three", () => {
  const skills = ["A", "B", "C", "D", "E"].map((title, i) => ({ id: randomUUID(), title, noRule: 5 + i }));
  const weekly = skills.map((skill) => ({ id: skill.id, title: skill.title, unusedRules: [], ruleCount: 0, noRuleDomains: [{ domain: `${skill.title.toLowerCase()}.test`, count: skill.noRule }] }));
  const suggestions = suggestionsFor(skills, weekly);
  assert.equal(suggestions.length, MAX_SUGGESTIONS);
  assert.deepEqual(suggestions.map((suggestion) => suggestion.title), ["E", "D", "C"]);
  assert.deepEqual(suggestionsFor(skills.map((skill) => ({ ...skill, noRule: 1 })), []), [], "below the threshold");
  const same = skills.map((skill) => ({ ...skill, noRule: 7 }));
  assert.deepEqual(suggestionsFor(same, []).map((suggestion) => suggestion.title), ["A", "B", "C"], "equal counts keep the skills' order");
  assert.equal(suggestionsFor([{ id: "x", title: "One", noRule: 1 }], [{ id: "x", title: "One", unusedRules: [], ruleCount: 0, noRuleDomains: [{ domain: "a.test", count: 1 }] }]).length, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// Shadow readiness

test("a shadow skill's readiness facts: the days in shadow, its decisions, and the share held for review", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow", { startedDaysAgo: 4, title: "Invoice triage" });
    await decide(pool, seed, { action: "forward", count: 5, ago: "3 days" });
    await decide(pool, seed, { action: "skip", count: 3, ago: "2 days" });
    await decide(pool, seed, { action: "review", count: 2, ago: "1 day" });
    await decide(pool, seed, { action: "review", count: 4, ago: "5 days" });
    await decide(pool, seed, { action: "forward", mode: "live", count: 3 });
    const readiness = await shadowReadiness(pool, seed.agent.id, new Date());
    assert.equal(readiness.length, 1);
    const [skill] = readiness;
    assert.deepEqual([skill!.skillId, skill!.title, skill!.version, skill!.days, skill!.decisions, skill!.review, skill!.reviewShare], [seed.skill.id, "Invoice triage", 1, 4, 10, 2, 0.2], "ten decisions since it began, before that and live ones left out");
    assert.ok(Math.abs(Date.parse(skill!.since) - (Date.now() - 4 * DAY_MS)) < 60_000);
    const weekly = await weeklyOf(pool, seed.agent.id);
    assert.deepEqual(weekly.shadow, readiness.map((entry) => ({ ...entry, days: weekly.shadow[0]!.days })), "the weekly view carries the same facts");
  });
});

test("only skills in shadow mode now, this agent's, with no decisions yet shown as such", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const shadow = await running(pool, "shadow", { agent, title: "Shadowing" });
    await running(pool, "live", { agent, title: "Live one" });
    await running(pool, "paused", { agent, title: "Paused one" });
    const stranger = await running(pool, "shadow", { title: "Stranger" });
    await decide(pool, stranger, { count: 3 });
    const readiness = await shadowReadiness(pool, agent.id, new Date());
    assert.deepEqual(readiness.map((entry) => [entry.skillId, entry.decisions, entry.reviewShare, entry.days]), [[shadow.skill.id, 0, null, 0]]);
  });
});

test("a new version in shadow starts the count again, and a changed setting does not", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow", { startedDaysAgo: 6 });
    await decide(pool, seed, { count: 4, ago: "5 days" });
    // The owner changes the daily limit: the same mode and version, so the stretch goes on.
    await setActivation(pool, { agentId: seed.agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "shadow", dailyCap: 25, actor: "owner:x" });
    let [entry] = await shadowReadiness(pool, seed.agent.id, new Date());
    assert.deepEqual([entry!.days, entry!.decisions], [6, 4], "a setting is not a new start");

    // Paused and started again, then a new version: each begins a new stretch.
    await setActivation(pool, { agentId: seed.agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "paused", actor: "owner:x" });
    await setActivation(pool, { agentId: seed.agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "shadow", actor: "owner:x" });
    [entry] = await shadowReadiness(pool, seed.agent.id, new Date());
    assert.deepEqual([entry!.days, entry!.decisions], [0, 0], "a restart is a new start");

    await decide(pool, seed, { count: 2, ago: "1 minute" });
    const second = await approveRun(pool, seed.agent as PersonalAgent, await seedReviewedRun(pool, seed.agent as PersonalAgent, { skill: seed.skill as never, revision: 2 }));
    await setActivation(pool, { agentId: seed.agent.id, skillId: seed.skill.id, versionId: second.id, mode: "shadow", actor: "owner:x" });
    [entry] = await shadowReadiness(pool, seed.agent.id, new Date());
    assert.deepEqual([entry!.version, entry!.decisions], [2, 0], "version 2 has decided nothing yet: version 1's decisions are not its own");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Facts: shape and scope

test("without the weekly option the facts are exactly the daily ones, and with it they gain the weekly view only", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const nobody = await newAgent(pool);
    const range = period();
    assert.deepEqual(await buildDigestFacts(pool, nobody.id, range), { zone: "Asia/Dubai", from: range.from.toISOString(), to: range.to.toISOString(), skills: [], waiting: [], paused: [] });
    assert.deepEqual(await buildDigestFacts(pool, nobody.id, range, { weekly: false }), await buildDigestFacts(pool, nobody.id, range));
    const weekly = await buildDigestFacts(pool, nobody.id, range, { weekly: true });
    assert.deepEqual(weekly, { zone: "Asia/Dubai", from: range.from.toISOString(), to: range.to.toISOString(), skills: [], waiting: [], paused: [], weekly: { skills: [], suggestions: [], shadow: [] } });
    // The daily part of facts built with and without the option is the same.
    const seed = await running(pool, "shadow", { startedDaysAgo: 30 });
    await decide(pool, seed, { from: "a@newvendor.test", count: 6 });
    const { weekly: extra, ...rest } = await buildDigestFacts(pool, seed.agent.id, range, { weekly: true });
    assert.deepEqual(rest, await buildDigestFacts(pool, seed.agent.id, range));
    assert.ok(extra !== undefined);
  });
});

test("another agent's decisions, rules, domains and skills never appear in the weekly view", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await running(pool, "shadow", { startedDaysAgo: 30, title: "Mine" });
    const theirs = await running(pool, "shadow", { startedDaysAgo: 30, title: "THEIRS-SECRET-TITLE" });
    await decide(pool, mine, { from: "a@mine.test", count: 6 });
    await decide(pool, theirs, { from: "a@theirs-secret.test", count: 30 });
    const weekly = await weeklyOf(pool, mine.agent.id);
    const shown = JSON.stringify(weekly);
    assert.ok(!shown.includes("THEIRS") && !shown.includes("theirs-secret"), shown);
    assert.deepEqual(weekly.suggestions.map((suggestion) => suggestion.title), ["Mine"]);
    assert.deepEqual(weekly.shadow.map((entry) => entry.title), ["Mine"]);
  });
});

test("the weekly facts and the rendered text carry no mail body, no sender address and no link taken from mail", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow", { startedDaysAgo: 30 });
    await decide(pool, seed, { from: "secret.person@newvendor.test", count: 7 });
    const facts = await buildDigestFacts(pool, seed.agent.id, period(), { weekly: true });
    for (const channel of ["whatsapp", "email"] as const) {
      const { body } = renderDigest(facts, { channel, localDate: "Tue 10 Nov 2026", dashboardUrl: "https://agent.acme.test/" });
      assert.ok(body.includes("newvendor.test"));
      for (const leaked of ["BODY-MARKER", "secret.person"]) assert.ok(!body.includes(leaked), `${channel}: ${leaked}`);
      assert.deepEqual([...body.matchAll(/https?:\/\/\S+/g)].map((match) => new URL(match[0]).origin), ["https://agent.acme.test", "https://agent.acme.test"], "only the dashboard's own links");
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The text

const skillFacts = (overrides: Partial<DigestSkill> = {}): DigestSkill => ({
  id: randomUUID(), title: "Invoice triage", mode: "shadow", version: 2,
  live: { forward: 0, review: 0, skip: 0 }, shadow: { forward: 8, review: 3, skip: 1 }, total: 12, noRule: 6,
  effects: { sent: 0, failed: 0, unknown: 0 }, reviewCount: 0, review: [], ...overrides,
});
const weeklyFacts = (skill: DigestSkill, overrides: Partial<WeeklyFacts> = {}): WeeklyFacts => ({
  skills: [{ id: skill.id, title: skill.title, unusedRules: [{ id: "bank-change", action: "review" }, { id: "auto-reports", action: "skip" }], ruleCount: 5, noRuleDomains: [{ domain: "newvendor.test", count: 6 }] }],
  suggestions: [{ skillId: skill.id, title: skill.title, kind: "no_rule_domain", count: 6, domain: "newvendor.test", text: "6 messages from newvendor.test matched no rule. Revise the manual?" }],
  shadow: [{ skillId: skill.id, title: skill.title, version: 2, since: "2026-11-06T10:00:00.000Z", days: 4, decisions: 23, review: 5, reviewShare: 5 / 23 }],
  ...overrides,
});
const factsOf = (skill: DigestSkill, weekly: WeeklyFacts | undefined, overrides: Partial<DigestFacts> = {}): DigestFacts => ({
  zone: "Asia/Dubai", from: "2026-11-03T10:00:00.000Z", to: "2026-11-10T10:00:00.000Z", skills: [skill], waiting: [], paused: [], ...(weekly === undefined ? {} : { weekly }), ...overrides,
});
const options = { channel: "whatsapp" as const, localDate: "Tue 10 Nov 2026", dashboardUrl: "https://agent.acme.test/" };

test("the weekly digest says what to look at, in words: suggestions, shadow progress, where no-rule mail comes from, and the rules that decided nothing", () => {
  const skill = skillFacts();
  const { body, quiet } = renderDigest(factsOf(skill, weeklyFacts(skill)), options);
  assert.equal(quiet, false);
  assert.equal(
    body,
    [
      "Tue 10 Nov 2026",
      [
        "Invoice triage (shadow mode, version 2)",
        "Shadow mode, nothing was sent: 8 would be forwarded, 3 would be flagged for review, 1 would be skipped.",
        "6 matched no rule.",
      ].join("\n"),
      ["Suggestions:", "- Invoice triage: 6 messages from newvendor.test matched no rule. Revise the manual?", `  https://agent.acme.test/?email=${skill.id}`].join("\n"),
      ["In shadow mode so far (nothing is sent):", "- Invoice triage: 4 days, 23 decisions, 22% flagged for review."].join("\n"),
      ["Mail that matched no rule:", "- Invoice triage: newvendor.test (6)"].join("\n"),
      ["Rules that decided no message in 7 days:", "- Invoice triage (2 of 5 rules): Bank change, Auto reports"].join("\n"),
      "Open your dashboard: https://agent.acme.test/",
    ].join("\n\n"),
  );
});

test("without the weekly view the text is the daily digest, byte for byte, and a quiet week stays quiet", () => {
  const skill = skillFacts();
  const daily = renderDigest(factsOf(skill, undefined), options);
  const weekly = renderDigest(factsOf(skill, weeklyFacts(skill)), options);
  assert.ok(weekly.body.startsWith(daily.body.replace(/\n\nOpen your dashboard: .*$/, "")));
  for (const heading of ["Suggestions:", "In shadow mode so far", "Mail that matched no rule:", "Rules that decided no message"]) assert.ok(!daily.body.includes(heading), heading);
  // Nothing happened and nothing waits: the weekly view has no news either, and says nothing more than a quiet daily digest.
  const nothing = skillFacts({ total: 0, noRule: 0, shadow: { forward: 0, review: 0, skip: 0 } });
  const quietDaily = renderDigest(factsOf(nothing, undefined), options);
  const quietWeekly = renderDigest(factsOf(nothing, weeklyFacts(nothing)), options);
  assert.equal(quietWeekly.quiet, true);
  assert.equal(quietWeekly.body, quietDaily.body);
});

test("shadow progress reads as counts: less than a day, one day, no decisions yet, and never a claim that it is ready", () => {
  const skill = skillFacts();
  const shadow = (days: number, decisions: number, review: number) => ({ skillId: skill.id, title: skill.title, version: 2, since: "2026-11-06T10:00:00.000Z", days, decisions, review, reviewShare: decisions === 0 ? null : review / decisions });
  const text = (entries: ReturnType<typeof shadow>[]) => renderDigest(factsOf(skill, weeklyFacts(skill, { shadow: entries, suggestions: [] })), options).body;
  assert.ok(text([shadow(0, 0, 0)]).includes("- Invoice triage: less than a day, no decisions yet."));
  assert.ok(text([shadow(1, 1, 1)]).includes("- Invoice triage: 1 day, 1 decision, 100% flagged for review."));
  assert.ok(text([shadow(30, 400, 0)]).includes("30 days, 400 decisions, 0% flagged for review."));
  for (const claim of ["ready", "go live", "should"]) assert.ok(!text([shadow(30, 400, 0)]).toLowerCase().includes(claim), claim);
});

test("a long list of unused rules is cut to five names", () => {
  const skill = skillFacts();
  const rules = Array.from({ length: 8 }, (_, i) => ({ id: `rule-${i}`, action: "review" as const }));
  const weekly = weeklyFacts(skill, { skills: [{ id: skill.id, title: skill.title, unusedRules: rules, ruleCount: 12, noRuleDomains: [] }], suggestions: [], shadow: [] });
  const { body } = renderDigest(factsOf(skill, weekly), options);
  assert.ok(body.includes("- Invoice triage (8 of 12 rules): Rule 0, Rule 1, Rule 2, Rule 3, Rule 4 and 3 more"), body);
});

test("a link to a skill is the dashboard's own page and a skill id, and nothing else", () => {
  const id = randomUUID();
  assert.equal(skillLink("https://agent.acme.test/", id), `https://agent.acme.test/?email=${id}`);
  assert.equal(skillLink("https://agent.acme.test/app?x=1#frag", id), `https://agent.acme.test/app?email=${id}`, "a query or fragment of the base is dropped");
  assert.equal(skillLink(null, id), null);
  for (const bad of ["not-a-uuid", "", `${id}&evil=1`, "../etc", "x".repeat(50)]) assert.equal(skillLink("https://agent.acme.test/", bad), null, bad);
  const skill = skillFacts({ id });
  for (const dashboardUrl of ["http://agent.acme.test/", "javascript:alert(1)", "https://user:pw@agent.acme.test/", ""]) {
    const { body } = renderDigest(factsOf(skill, weeklyFacts(skill)), { ...options, dashboardUrl });
    assert.ok(!body.includes("http") && !body.includes("?email="), `${dashboardUrl}: no link without a safe dashboard URL`);
    assert.ok(body.includes("Revise the manual?"), "the suggestion is still said");
  }
});

test("a weekly digest fits its channel, dropping held messages first, then the weekly detail down to the suggestions, then skills", () => {
  const skills = Array.from({ length: 12 }, (_, i) => skillFacts({
    title: `Skill ${i} ${"t".repeat(40)}`,
    live: { forward: 1, review: 2, skip: 0 }, reviewCount: 6,
    review: [0, 1, 2, 3, 4].map((n) => ({ at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "shadow" as const, subject: `Subject ${n} ${"s".repeat(60)}`, senderDomain: "a-long-sender-domain.example.test", reason: "no_rule" })),
  }));
  const weekly: WeeklyFacts = {
    skills: skills.map((skill) => ({ id: skill.id, title: skill.title, unusedRules: Array.from({ length: 6 }, (_, n) => ({ id: `some-long-rule-name-${n}`, action: "review" as const })), ruleCount: 9, noRuleDomains: [{ domain: "a-long-sender-domain.example.test", count: 40 }, { domain: "b.example.test", count: 3 }] })),
    suggestions: skills.slice(0, 3).map((skill) => ({ skillId: skill.id, title: skill.title, kind: "no_rule_domain" as const, count: 40, domain: "a-long-sender-domain.example.test", text: "40 messages from a-long-sender-domain.example.test matched no rule. Revise the manual?" })),
    shadow: skills.map((skill) => ({ skillId: skill.id, title: skill.title, version: 1, since: "2026-11-01T00:00:00.000Z", days: 9, decisions: 80, review: 8, reviewShare: 0.1 })),
  };
  const facts: DigestFacts = { zone: "Asia/Dubai", from: "2026-11-03T10:00:00.000Z", to: "2026-11-10T10:00:00.000Z", skills, waiting: [{ id: randomUUID(), title: "Waiting skill", state: "needs_answers" }], paused: [{ id: randomUUID(), title: "Paused skill" }], weekly };
  for (const channel of ["whatsapp", "email"] as const) {
    const { body } = renderDigest(facts, { ...options, channel });
    assert.ok(body.length <= DIGEST_LIMITS[channel], `${channel}: ${body.length}`);
    assert.ok(body.isWellFormed());
    assert.ok(body.includes("Open your dashboard: https://agent.acme.test/") && body.includes("Waiting on you:"), `${channel} keeps its link and what waits`);
  }
  // One skill with a lot to say: WhatsApp gives up the held messages before the weekly detail, then the detail before the suggestion.
  const one = skills[0]!;
  const alone = (extra: Partial<WeeklyFacts> = {}): DigestFacts => ({ ...facts, skills: [one], waiting: [], paused: [], weekly: { ...weekly, skills: [weekly.skills[0]!], suggestions: [weekly.suggestions[0]!], shadow: [weekly.shadow[0]!], ...extra } });
  const email = renderDigest(alone(), { ...options, channel: "email" }).body;
  assert.ok(email.includes("Subject 0") && email.includes("Rules that decided no message") && email.includes("Suggestions:"), "email has room for all of it");
  const crowded = alone({ suggestions: weekly.suggestions, skills: weekly.skills, shadow: weekly.shadow });
  const wa = renderDigest(crowded, options).body;
  assert.ok(wa.length <= 1500);
  assert.ok(wa.includes("Suggestions:"), "the suggestions are the last of the weekly view to go");
});

test("the text is cut only when nothing else is left, and never in the middle of an emoji", () => {
  const skill = skillFacts();
  const waiting = Array.from({ length: 80 }, (_, i) => ({ id: randomUUID(), title: `${i % 10}😀😀😀`, state: "needs_answers" as const }));
  for (const channel of ["whatsapp", "email"] as const) {
    const { body } = renderDigest(factsOf(skill, weeklyFacts(skill), { waiting }), { ...options, channel });
    assert.ok(body.length <= DIGEST_LIMITS[channel] && body.isWellFormed(), channel);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The period and the view behind the Today card

test("the day starts at local midnight in the owner's zone, and the week is the seven days before now", () => {
  const dubai = digestPeriod("day", new Date("2026-11-10T20:30:00.000Z"), "Asia/Dubai");
  assert.equal(dubai.from.toISOString(), "2026-11-10T20:00:00.000Z", "00:30 on the 11th in Dubai: the day began half an hour ago");
  assert.equal(dubai.to.toISOString(), "2026-11-10T20:30:00.000Z");
  assert.equal(digestPeriod("day", new Date("2026-11-10T12:00:00.000Z"), "Asia/Dubai").from.toISOString(), "2026-11-09T20:00:00.000Z");
  // The clocks change: the day is 25 or 23 hours long, and still begins at midnight.
  assert.equal(digestPeriod("day", new Date("2026-10-25T12:00:00.000Z"), "Europe/London").from.toISOString(), "2026-10-24T23:00:00.000Z", "BST midnight, the day the clocks go back");
  assert.equal(digestPeriod("day", new Date("2026-03-29T12:00:00.000Z"), "Europe/London").from.toISOString(), "2026-03-29T00:00:00.000Z", "GMT midnight, the day they go forward");
  assert.equal(digestPeriod("day", new Date("2026-11-10T04:59:00.000Z"), "America/New_York").from.toISOString(), "2026-11-09T05:00:00.000Z");
  const week = digestPeriod("week", new Date("2026-11-10T12:00:00.000Z"), "Asia/Dubai");
  assert.deepEqual([week.from.toISOString(), week.to.toISOString()], ["2026-11-03T12:00:00.000Z", "2026-11-10T12:00:00.000Z"]);
});

test("the view is the day so far by default in the owner's zone, the week with the weekly additions, and says whether there is news", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow", { startedDaysAgo: 30 });
    await setProfileField(pool, { agentId: seed.agent.id, key: "timezone", value: "Asia/Dubai", source: "dashboard" });
    const now = new Date();
    // Six decisions halfway through the owner's day so far, whatever time of day this runs (a fixed "a minute ago" would fall on
    // yesterday just after midnight in Dubai), and two three days ago (this week, not today).
    const halfway = `${Math.max(1, Math.floor((now.getTime() - digestPeriod("day", now, "Asia/Dubai").from.getTime()) / 2000))} seconds`;
    await decide(pool, seed, { from: "a@newvendor.test", count: 6, ago: halfway });
    await decide(pool, seed, { from: "a@oldvendor.test", count: 2, ago: "3 days" });

    const day = await buildDigestView(pool, seed.agent.id, "day", now);
    assert.equal(day.period, "day");
    assert.equal(day.quiet, false);
    assert.equal(day.facts.skills[0]!.total, 6, "the day so far");
    assert.equal(day.facts.weekly, undefined, "the day has no weekly view");
    assert.equal(day.facts.to, now.toISOString());
    assert.equal(Date.parse(day.from), Date.parse(day.facts.from));
    assert.ok(now.getTime() - Date.parse(day.from) <= 25 * 3_600_000 && Date.parse(day.from) <= now.getTime());
    assert.match(day.localDate, /^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2} \d{4}$/);

    const week = await buildDigestView(pool, seed.agent.id, "week", now);
    assert.equal(week.facts.skills[0]!.total, 8);
    assert.ok(week.facts.weekly !== undefined);
    assert.deepEqual(week.facts.weekly!.suggestions.map((suggestion) => suggestion.skillId), [seed.skill.id]);

    const nobody = await buildDigestView(pool, (await newAgent(pool)).id, "day", now);
    assert.deepEqual([nobody.quiet, nobody.facts.skills, nobody.facts.waiting], [true, [], []]);
  });
});
