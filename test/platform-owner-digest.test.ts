// The deterministic digest (lib/platform/owner/digest.ts): the facts per skill, what is waiting on the owner, and the plain text
// for WhatsApp and email. No model reads anything here, and no mail body or link from mail ever reaches the text.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { setActivation } from "../lib/platform/activations";
import type { PersonalAgent } from "../lib/platform/agents";
import { sha256Hex } from "../lib/platform/digest";
import {
  buildDigestFacts,
  DIGEST_LIMITS,
  plainSubject,
  renderDigest,
  senderDomain,
  type DigestFacts,
  type DigestSkill,
} from "../lib/platform/owner/digest";
import { heldHeading } from "../lib/platform/owner/held-heading";
import { setProfileField } from "../lib/platform/owner/profile";
import { transitionAuthoring } from "../lib/platform/skills";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent, seedApproved } from "./helpers/platform-fixtures";
import { seedEffect, seedLiveSkill } from "./platform-outbox-fixtures";

const skip = !testDatabaseUrl();
const BODY = "BODY-MARKER: the wire details are in this message text and must never reach a digest";

type Seed = { agent: Pick<PersonalAgent, "id">; skill: { id: string }; version: { id: string } };

/** An admitted message and the decision made on it. The message carries a body and a sender address the digest must not repeat. */
async function decide(
  pool: pg.Pool,
  seed: Seed,
  options: { action?: "forward" | "review" | "skip"; mode?: "shadow" | "live"; reason?: string; subject?: string; from?: string; ago?: string } = {},
) {
  const mode = options.mode ?? "shadow";
  const action = options.action ?? "review";
  const binding = await pool.query<{ id: string }>(
    "insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind) values ($1, $2, 'agent@agents.example.com', $3, 'list') returning id",
    [seed.agent.id, seed.skill.id, `list:${randomUUID()}`],
  );
  const mail = { subject: options.subject ?? "Invoice 42", from: { address: options.from ?? "billing@vendor.test", name: "Vendor Billing" }, text: BODY };
  const event = await pool.query<{ id: string }>(
    `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
     values ($1, 'agent@agents.example.com', 'list:x', $2, $3, $4, $5, 1, $6, 'admitted', $7, $8::jsonb) returning id`,
    [randomUUID(), binding.rows[0]!.id, seed.agent.id, seed.skill.id, seed.version.id, mode, sha256Hex(randomUUID()), JSON.stringify(mail)],
  );
  await pool.query(
    `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason, created_at)
     values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, now() - $10::interval)`,
    [
      event.rows[0]!.id, seed.agent.id, seed.skill.id, seed.version.id, mode, action,
      action === "forward" ? "invoice-to-finance" : null, action === "forward" ? "finance@example.com" : null,
      options.reason ?? (action === "review" ? "no_rule" : "matched:invoice-to-finance"), options.ago ?? "0 seconds",
    ],
  );
}

/** An agent with one approved skill running in `mode`. */
async function running(pool: pg.Pool, mode: "shadow" | "live" | "paused", title = "Invoice triage") {
  const seed = await seedApproved(pool, { title });
  await setActivation(pool, {
    agentId: seed.agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode,
    allowedRecipients: mode === "live" ? ["finance@example.com"] : undefined, actor: `owner:${seed.agent.ownerId}`,
  });
  return seed;
}

const DAY = { from: new Date(Date.now() - 24 * 3_600_000), to: new Date(Date.now() + 60_000) };

// ---------------------------------------------------------------------------------------------------------------
// The pieces

test("a subject is one line cut to 80 characters, with links, secrets and hidden characters taken out", () => {
  assert.equal(plainSubject("Invoice 42 is overdue"), "Invoice 42 is overdue");
  assert.equal(plainSubject("  Invoice \n 42\t overdue "), "Invoice 42 overdue");
  const cut = plainSubject("x".repeat(200));
  assert.equal(Array.from(cut).length, 80);
  assert.ok(cut.endsWith("…"));
  assert.equal(plainSubject("y".repeat(79) + "z"), "y".repeat(79) + "z", "exactly 80 is whole");
  assert.equal(plainSubject(""), "(no subject)");
  assert.equal(plainSubject(null), "(no subject)");
  assert.equal(plainSubject(undefined), "(no subject)");
  assert.equal(plainSubject("😀".repeat(100)).length > 0, true);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(plainSubject("😀".repeat(100))), "a cut never splits an emoji");
  for (const subject of [
    "Pay now at https://evil.test/pay?id=1 today",
    "See www.evil.test for details",
    "Go to evil.test/login now",
    "Open evil.test",
    "Follow http://192.168.0.1/x",
    "Visit sub.domain.evil.co.uk/path",
  ]) {
    const plain = plainSubject(subject);
    assert.ok(!/evil|192\.168/.test(plain), `${subject} -> ${plain}`);
    assert.ok(plain.includes("[link]"), plain);
  }
  assert.ok(!plainSubject("Your code is 482913, verification code: 482913").includes("482913"), "a secret in a subject is removed");
  assert.equal(plainSubject("a\u0000b‮c"), "abc");
  assert.equal(plainSubject("Invoice no. 42 e.g. March"), "Invoice no. 42 e.g. March", "ordinary punctuation is not a link");
  assert.equal(plainSubject("أرسل الفواتير"), "أرسل الفواتير");
});

test("a sender is a domain and nothing else", () => {
  assert.equal(senderDomain("Billing@Vendor.TEST"), "vendor.test");
  assert.equal(senderDomain("a@b@sub.vendor.test"), "sub.vendor.test");
  for (const bad of ["no-at-sign", "", null, undefined, "x@", "x@@", "x@bad domain.test", "x@evil.test/path", "x@<script>", "x@-bad.test", `x@${"a".repeat(120)}.test`]) {
    assert.equal(senderDomain(bad as never), "unknown sender", String(bad));
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The facts

test("the facts per skill: decisions by action and mode, the no-rule count, and the held messages with subject, domain, local time and reason", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow");
    await setProfileField(pool, { agentId: seed.agent.id, key: "timezone", value: "Asia/Dubai", source: "dashboard" });
    await decide(pool, seed, { action: "forward", mode: "shadow" });
    await decide(pool, seed, { action: "skip", mode: "shadow", reason: "matched:auto-reports" });
    await decide(pool, seed, { action: "review", mode: "shadow", subject: "New bank details from Vendor", from: "Accounts@Vendor.TEST", ago: "2 hours" });
    await decide(pool, seed, { action: "review", mode: "live", reason: "live_check:recipient_not_allowed", subject: "Invoice 43", ago: "1 hour" });
    await decide(pool, seed, { action: "forward", mode: "live" });
    await decide(pool, seed, { action: "review", mode: "shadow", reason: "conflict:a,b", ago: "3 hours" });

    const facts = await buildDigestFacts(pool, seed.agent.id, DAY);
    assert.equal(facts.zone, "Asia/Dubai");
    assert.equal(facts.skills.length, 1);
    const skill = facts.skills[0]!;
    assert.deepEqual([skill.title, skill.mode, skill.version], ["Invoice triage", "shadow", 1]);
    assert.deepEqual(skill.live, { forward: 1, review: 1, skip: 0 });
    assert.deepEqual(skill.shadow, { forward: 1, review: 2, skip: 1 });
    assert.equal(skill.total, 6);
    assert.equal(skill.noRule, 1, "the reason the default row of the manual records");
    assert.equal(skill.reviewCount, 3);
    assert.deepEqual(skill.effects, { sent: 0, failed: 0, unknown: 0 });
    assert.equal(skill.review.length, 3);
    assert.deepEqual(skill.review.map((item) => [item.subject, item.mode, item.reason]), [
      ["Invoice 43", "live", "live_check:recipient_not_allowed"],
      ["New bank details from Vendor", "shadow", "no_rule"],
      ["Invoice 42", "shadow", "conflict:a,b"],
    ], "newest first, each with the reason it recorded");
    const bank = skill.review[1]!;
    assert.equal(bank.senderDomain, "vendor.test", "the domain, never the address");
    assert.match(bank.local, /^[A-Z][a-z]{2} \d{2}:\d{2}$/, "the owner's local time");
    assert.deepEqual(facts.waiting, []);
    assert.deepEqual(facts.paused, []);
    assert.ok(!JSON.stringify(facts).includes("BODY-MARKER") && !JSON.stringify(facts).includes("accounts@") && !JSON.stringify(facts).toLowerCase().includes("accounts@vendor"), "no body and no sender address");
  });
});

test("only the five newest held messages are named, though all are counted", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "live");
    for (let i = 0; i < 8; i++) await decide(pool, seed, { action: "review", mode: "live", subject: `Held ${i}`, ago: `${8 - i} minutes` });
    const skill = (await buildDigestFacts(pool, seed.agent.id, DAY)).skills[0]!;
    assert.equal(skill.reviewCount, 8);
    assert.deepEqual(skill.review.map((item) => item.subject), ["Held 7", "Held 6", "Held 5", "Held 4", "Held 3"], "newest first");
  });
});

test("forwards in live mode are counted by what happened to them: sent, failed, unknown", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    for (const status of ["sent", "sent", "sent", "failed", "unknown", "pending", "suppressed"]) await seedEffect(pool, seed, { status });
    const skill = (await buildDigestFacts(pool, seed.agent.id, DAY)).skills[0]!;
    assert.deepEqual(skill.effects, { sent: 3, failed: 1, unknown: 1 });
    assert.equal(skill.mode, "live");
    assert.deepEqual(skill.live, { forward: 7, review: 0, skip: 0 });
  });
});

test("the period is half open: a decision at its start counts, one at its end does not, and neither do those outside", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "shadow");
    await decide(pool, seed, { ago: "30 hours" });
    await decide(pool, seed, { ago: "10 minutes" });
    const from = new Date(Date.now() - 3_600_000);
    const facts = await buildDigestFacts(pool, seed.agent.id, { from, to: new Date(Date.now() + 3_600_000) });
    assert.equal(facts.skills[0]!.total, 1);
    const later = await buildDigestFacts(pool, seed.agent.id, { from: new Date(Date.now() + 60_000), to: new Date(Date.now() + 3_600_000) });
    assert.equal(later.skills[0]!.total, 0);
    assert.equal(facts.from, from.toISOString());
  });
});

test("skills waiting on the owner and paused skills are agent-wide facts", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "paused", "Paused skill");
    const waiting = await seedApproved(pool, { agent: seed.agent as PersonalAgent, title: "Needs answers skill" });
    await transitionAuthoring(pool, seed.agent.id, waiting.skill.id, "researching");
    await transitionAuthoring(pool, seed.agent.id, waiting.skill.id, "needs_answers");
    const reviewing = await seedApproved(pool, { agent: seed.agent as PersonalAgent, title: "Review skill" });
    await transitionAuthoring(pool, seed.agent.id, reviewing.skill.id, "researching");
    await transitionAuthoring(pool, seed.agent.id, reviewing.skill.id, "ready_for_review");
    const facts = await buildDigestFacts(pool, seed.agent.id, DAY);
    assert.deepEqual(facts.waiting.map((skill) => [skill.title, skill.state]).sort(), [["Needs answers skill", "needs_answers"], ["Review skill", "ready_for_review"]]);
    assert.deepEqual(facts.paused.map((skill) => skill.title), ["Paused skill"]);
  });
});

test("a skill that never started and decided nothing is not in the facts, and an agent with nothing has empty facts", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool, { title: "Never started" });
    const facts = await buildDigestFacts(pool, seed.agent.id, DAY);
    assert.deepEqual(facts.skills, []);
    const nobody = await newAgent(pool);
    assert.deepEqual(await buildDigestFacts(pool, nobody.id, DAY), { zone: "Asia/Dubai", from: DAY.from.toISOString(), to: DAY.to.toISOString(), skills: [], waiting: [], paused: [] });
  });
});

test("another agent's decisions, effects and skills never appear in the facts", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await running(pool, "live", "My skill");
    const theirs = await seedLiveSkill(pool);
    await decide(pool, mine, { action: "review", mode: "live", subject: "Mine" });
    await decide(pool, theirs, { action: "review", mode: "live", subject: "THEIRS-SECRET" });
    await seedEffect(pool, theirs, { status: "sent" });
    const facts = await buildDigestFacts(pool, mine.agent.id, DAY);
    assert.deepEqual(facts.skills.map((skill) => skill.title), ["My skill"]);
    assert.equal(facts.skills[0]!.total, 1);
    assert.deepEqual(facts.skills[0]!.effects, { sent: 0, failed: 0, unknown: 0 });
    assert.ok(!JSON.stringify(facts).includes("THEIRS-SECRET"));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The text

const skillFacts = (overrides: Partial<DigestSkill> = {}): DigestSkill => ({
  id: randomUUID(),
  title: "Invoice triage",
  mode: "live",
  version: 2,
  live: { forward: 8, review: 3, skip: 1 },
  shadow: { forward: 0, review: 0, skip: 0 },
  total: 12,
  noRule: 2,
  effects: { sent: 8, failed: 0, unknown: 0 },
  reviewCount: 3,
  review: [
    { at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live", subject: "New bank details", senderDomain: "vendor.test", reason: "no_rule" },
    { at: "2026-11-10T09:05:00.000Z", local: "Tue 13:05", mode: "live", subject: "Invoice 43", senderDomain: "vendor.test", reason: "live_check:recipient_not_allowed" },
    { at: "2026-11-10T08:05:00.000Z", local: "Tue 12:05", mode: "live", subject: "Odd one", senderDomain: "other.test", reason: "conflict:a,b" },
  ],
  ...overrides,
});
const factsOf = (overrides: Partial<DigestFacts> = {}): DigestFacts => ({ zone: "Asia/Dubai", from: "2026-11-10T00:00:00.000Z", to: "2026-11-11T00:00:00.000Z", skills: [skillFacts()], waiting: [], paused: [], ...overrides });
const options = { channel: "whatsapp" as const, localDate: "Tue 10 Nov 2026", dashboardUrl: "https://agent.acme.test/" };

test("a digest says what each skill did in words that match its mode, what is held for the owner, and why", () => {
  const { body, subject, quiet } = renderDigest(factsOf(), options);
  assert.equal(quiet, false);
  assert.equal(subject, "Your agent's update for Tue 10 Nov 2026");
  assert.equal(
    body,
    [
      "Tue 10 Nov 2026",
      [
        "Invoice triage (live, version 2)",
        "Live: 8 forwarded, 3 flagged for review, 1 skipped.",
        "Forwards: 8 sent, 0 failed, 0 outcome unknown.",
        "2 matched no rule.",
        "Held for you (3):",
        '- "New bank details" from vendor.test, Tue 14:05: No rule matched this message, so it was held for you.',
        '- "Invoice 43" from vendor.test, Tue 13:05: The destination is not on the allowed list for live mode, so it was held instead of sent.',
        '- "Odd one" from other.test, Tue 12:05: Rules with the same priority disagree (A, B), so it was held for you.',
      ].join("\n"),
      "Open your dashboard: https://agent.acme.test/",
    ].join("\n\n"),
  );
});

test("a forward the safety screen held reads in words in the digest, live and shadow, never as its code", () => {
  const held = skillFacts({
    live: { forward: 2, review: 2, skip: 0 }, shadow: { forward: 0, review: 2, skip: 0 }, total: 6, noRule: 0, effects: { sent: 2, failed: 0, unknown: 0 }, reviewCount: 4,
    review: [
      { at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live", subject: "Invoice INV-5003 from Paperco", senderDomain: "paperco.example", reason: "safety:instruction_to_agent" },
      { at: "2026-11-10T09:05:00.000Z", local: "Tue 13:05", mode: "live", subject: "Invoice INV-5002 from Paperco", senderDomain: "paperco.example", reason: "safety:payment_change" },
      { at: "2026-11-10T08:05:00.000Z", local: "Tue 12:05", mode: "shadow", subject: "Your portal login", senderDomain: "portal.example", reason: "safety:credentials" },
      { at: "2026-11-10T07:05:00.000Z", local: "Tue 11:05", mode: "shadow", subject: "March payroll", senderDomain: "payroll.example", reason: "safety:sensitive_topic" },
    ],
  });
  const { body } = renderDigest(factsOf({ skills: [held] }), options);
  for (const line of [
    '- "Invoice INV-5003 from Paperco" from paperco.example, Tue 14:05: Held for you: it contains instructions aimed at the agent, not at you. The agent never follows them; read it before acting on it.',
    '- "Invoice INV-5002 from Paperco" from paperco.example, Tue 13:05: Held for you: it announces a change of bank or payment details. Check it with the sender on a number you already know before anyone pays.',
    '- "Your portal login" from portal.example, Tue 12:05: Held for you: it asks for a password, a one-time code or login details, or contains one. (shadow)',
    '- "March payroll" from payroll.example, Tue 11:05: Held for you: it touches one of the sensitive topics you named for this skill. (shadow)',
  ]) {
    assert.ok(body.split("\n").includes(line), `${line}\n---\n${body}`);
  }
  assert.doesNotMatch(body, /safety:|payment_change|instruction_to_agent|sensitive_topic/);
});

test("a shadow skill never reads as if it had acted: it says what it would have done and that nothing was sent", () => {
  const shadow = skillFacts({
    mode: "shadow", live: { forward: 0, review: 0, skip: 0 }, shadow: { forward: 5, review: 2, skip: 1 }, total: 8, noRule: 0, effects: { sent: 0, failed: 0, unknown: 0 }, reviewCount: 2,
    review: [{ at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "shadow", subject: "Bank change", senderDomain: "vendor.test", reason: "no_rule" }],
  });
  const { body } = renderDigest(factsOf({ skills: [shadow] }), { ...options, dashboardUrl: undefined });
  assert.ok(body.includes("Invoice triage (shadow mode, version 2)"));
  assert.ok(body.includes("Shadow mode, nothing was sent: 5 would be forwarded, 2 would be flagged for review, 1 would be skipped."));
  assert.ok(body.includes("Would have been held for you (2):"));
  assert.ok(body.includes("(shadow)"));
  for (const wrong of ["Live:", "Forwards:", "were forwarded", "Held for you"]) assert.ok(!body.includes(wrong), wrong);
  assert.ok(!body.includes("Open your dashboard") && !body.includes("http"), "no link when none was given");
});

test("a period with live and shadow holds says how many are held for the owner and how many shadow mode would have held, never the sum as held", () => {
  // The skill went live on Tuesday: four messages it would have held while in shadow, and one it held for real.
  const mixed = skillFacts({
    mode: "live", live: { forward: 3, review: 1, skip: 0 }, shadow: { forward: 0, review: 4, skip: 0 }, total: 8, noRule: 0, effects: { sent: 3, failed: 0, unknown: 0 }, reviewCount: 5,
    review: [
      { at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live", subject: "Held for real", senderDomain: "vendor.test", reason: "no_rule" },
      ...[1, 2, 3, 4].map((n) => ({ at: `2026-11-09T10:0${n}:00.000Z`, local: "Mon 14:0" + n, mode: "shadow" as const, subject: `Shadow ${n}`, senderDomain: "vendor.test", reason: "no_rule" })),
    ],
  });
  const { body } = renderDigest(factsOf({ skills: [mixed] }), options);
  assert.ok(body.includes("Held for you (1), and shadow mode would have held 4 more:"), body);
  assert.ok(!body.includes("Held for you (5)") && !body.includes("(5):"), "five messages are not waiting for the owner");
  assert.equal(body.split("\n").filter((line) => line.endsWith("(shadow)")).length, 4, "the four that were never held are tagged");
  // The pure cases keep their words.
  assert.equal(heldHeading({ live: 3, shadow: 0 }), "Held for you (3)");
  assert.equal(heldHeading({ live: 0, shadow: 2 }), "Would have been held for you (2)");
});

test("a digest is quiet when nothing happened and nothing waits on the owner, and not when either is so", () => {
  const nothing = factsOf({ skills: [skillFacts({ live: { forward: 0, review: 0, skip: 0 }, total: 0, noRule: 0, effects: { sent: 0, failed: 0, unknown: 0 }, reviewCount: 0, review: [] })] });
  const quiet = renderDigest(nothing, options);
  assert.equal(quiet.quiet, true);
  assert.ok(quiet.body.includes("Nothing happened and nothing is waiting for you."));
  assert.ok(!quiet.body.includes("Invoice triage"), "a skill with nothing to report is not listed");
  assert.equal(renderDigest(factsOf({ skills: [] }), options).quiet, true);
  // Paused skills alone are a state, not news.
  assert.equal(renderDigest({ ...nothing, paused: [{ id: randomUUID(), title: "Old skill" }] }, options).quiet, true);
  // Something waiting on the owner is.
  const waiting = renderDigest({ ...nothing, waiting: [{ id: randomUUID(), title: "Newsletter sweep", state: "needs_answers" }, { id: randomUUID(), title: "Contracts", state: "ready_for_review" }] }, options);
  assert.equal(waiting.quiet, false);
  assert.ok(waiting.body.includes("Waiting on you:\n- Newsletter sweep needs your answers.\n- Contracts is ready for your review."));
  // Activity is.
  assert.equal(renderDigest(factsOf(), options).quiet, false);
  assert.equal(renderDigest(factsOf({ skills: [skillFacts({ live: { forward: 0, review: 0, skip: 0 }, total: 0, noRule: 0, reviewCount: 0, review: [], effects: { sent: 0, failed: 1, unknown: 0 } })] }), options).quiet, false, "a forward that failed is activity");
  const withPaused = renderDigest(factsOf({ paused: [{ id: randomUUID(), title: "Old skill" }] }), options);
  assert.ok(withPaused.body.includes("Paused:\n- Old skill"));
});

test("the text is plain: no markup, no mail body, no link but the dashboard's, and only an https dashboard link", () => {
  const facts = factsOf({ skills: [skillFacts({ review: [{ at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live", subject: plainSubject("Pay at https://evil.test/pay <b>now</b> *urgent*"), senderDomain: "vendor.test", reason: "no_rule" }], reviewCount: 1 })] });
  for (const channel of ["whatsapp", "email"] as const) {
    const { body } = renderDigest(facts, { ...options, channel });
    assert.ok(!body.includes("evil.test") && !body.includes("BODY-MARKER"));
    assert.deepEqual([...body.matchAll(/https?:\/\/\S+/g)].map((match) => match[0]), ["https://agent.acme.test/"]);
    assert.ok(!/^#|^\s*[-*] \*\*|\*\*|__|`/m.test(body), "no markdown");
  }
  for (const bad of ["http://agent.acme.test/", "javascript:alert(1)", "https://user:pass@agent.acme.test/", "ftp://agent.acme.test/", "not a url", ""]) {
    assert.ok(!renderDigest(factsOf(), { ...options, dashboardUrl: bad }).body.includes("Open your dashboard"), bad);
  }
});

test("a digest fits its channel: 1,500 characters for WhatsApp and 4,000 for email, dropping detail before it cuts a sentence", () => {
  assert.deepEqual({ ...DIGEST_LIMITS }, { whatsapp: 1500, email: 4000 });
  const item = (i: number) => ({ at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live" as const, subject: `Subject ${i} ${"s".repeat(60)}`, senderDomain: "a-long-sender-domain.example.test", reason: "live_check:recipient_not_allowed" });
  const big = (i: number) => skillFacts({ title: `Skill ${i} ${"t".repeat(70)}`, review: [0, 1, 2, 3, 4].map(item), reviewCount: 9 });
  const many = factsOf({ skills: Array.from({ length: 30 }, (_, i) => big(i)), waiting: [{ id: randomUUID(), title: "Waiting skill", state: "needs_answers" }], paused: [{ id: randomUUID(), title: "Paused skill" }] });
  for (const channel of ["whatsapp", "email"] as const) {
    const { body } = renderDigest(many, { ...options, channel });
    assert.ok(body.length <= DIGEST_LIMITS[channel], `${channel}: ${body.length}`);
    assert.ok(body.includes("Open your dashboard: https://agent.acme.test/"), `${channel} keeps its link`);
    assert.ok(body.includes("Waiting on you:"), `${channel} keeps what waits on the owner`);
  }
  // One skill with everything: the held messages are the first thing to go on WhatsApp, and email has room for them.
  const one = factsOf({ skills: [big(0), big(1)] });
  const whatsapp = renderDigest(one, options).body;
  const email = renderDigest(one, { ...options, channel: "email" }).body;
  assert.ok(whatsapp.length <= 1500 && email.length <= 4000);
  assert.ok(email.length >= whatsapp.length);
  assert.ok(email.includes("Subject 0"), "email names the held messages");
  // Nothing is ever cut mid-link: the last line of a trimmed digest is a whole sentence or the link.
  const worst = renderDigest(factsOf({ skills: Array.from({ length: 400 }, (_, i) => big(i)) }), options).body;
  assert.ok(worst.length <= 1500);
});

test("the lists of waiting and paused skills name at most eight each and count the rest, and the dashboard link is the last line however long they are", () => {
  const named = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => ({ id: randomUUID(), title: `${prefix} ${i} ${"t".repeat(70)}` }));
  const waitingOf = (count: number) => named(count, "Waiting").map((skill) => ({ ...skill, state: "ready_for_review" as const }));
  const link = "Open your dashboard: https://agent.acme.test/";

  // Email has room for both lists in full: eight each, and "and 22 more" for the rest of thirty.
  const email = renderDigest(factsOf({ skills: [], waiting: waitingOf(30), paused: named(30, "Paused") }), { ...options, channel: "email" }).body;
  assert.ok(email.length <= DIGEST_LIMITS.email);
  assert.equal([...email.matchAll(/^- Waiting \d+ /gm)].length, 8, "eight waiting skills are named");
  assert.equal([...email.matchAll(/^- Paused \d+ /gm)].length, 8, "and eight paused");
  assert.equal([...email.matchAll(/^- and 22 more in your dashboard\.$/gm)].length, 2, "the rest of each list is counted");
  assert.ok(email.endsWith(link));
  // Exactly eight is not "and 0 more", and nine is "and 1 more".
  assert.ok(!renderDigest(factsOf({ skills: [], waiting: waitingOf(8), paused: named(8, "Paused") }), { ...options, channel: "email" }).body.includes(" more in your dashboard"));
  assert.ok(renderDigest(factsOf({ skills: [], waiting: waitingOf(9) }), { ...options, channel: "email" }).body.includes("- and 1 more in your dashboard."));

  // On WhatsApp the two lists together are over the limit: what is cut is the text before the link, never the link.
  for (const waiting of [8, 30]) {
    const { body } = renderDigest(factsOf({ skills: [], waiting: waitingOf(waiting), paused: named(30, "Paused") }), options);
    assert.ok(body.length <= DIGEST_LIMITS.whatsapp, String(body.length));
    assert.ok(body.endsWith(link), `with ${waiting} waiting the link is the last line`);
    assert.ok(body.includes("Waiting on you:"));
  }
  // Skills with a lot to say, as well as the lists: still the link.
  const crowded = renderDigest(factsOf({ skills: Array.from({ length: 30 }, (_, i) => skillFacts({ title: `Skill ${i} ${"t".repeat(70)}` })), waiting: waitingOf(30), paused: named(30, "Paused") }), options).body;
  assert.ok(crowded.length <= DIGEST_LIMITS.whatsapp && crowded.endsWith(link));
  // A digest with no link to keep is cut like any other text.
  const bare = renderDigest(factsOf({ skills: [], waiting: waitingOf(30), paused: named(30, "Paused") }), { channel: "whatsapp", localDate: "Tue 10 Nov 2026" }).body;
  assert.ok(bare.length <= DIGEST_LIMITS.whatsapp && !bare.includes("http"));
});

test("when nothing but a cut is left, the cut never falls in the middle of an emoji, and the link after it stays", () => {
  // Eight skills waiting and eight paused with long titles: no detail is left to drop, so the text itself is cut. Whatever the alignment, the
  // cut must not leave half of an emoji (a lone surrogate, a broken character on the owner's phone).
  for (let pad = 0; pad < 4; pad++) {
    const waiting = Array.from({ length: 8 }, (_, i) => ({ id: randomUUID(), title: `${"x".repeat(pad)}${i % 10}${"\u{1F600}".repeat(60)}`, state: "needs_answers" as const }));
    const paused = Array.from({ length: 8 }, (_, i) => ({ id: randomUUID(), title: `${"y".repeat(pad)}${i % 10}${"\u{1F600}".repeat(60)}` }));
    for (const channel of ["whatsapp", "email"] as const) {
      const { body } = renderDigest(factsOf({ skills: [], waiting, paused }), { ...options, channel });
      assert.ok(body.length <= DIGEST_LIMITS[channel], `${channel} ${pad}: ${body.length}`);
      assert.ok(body.isWellFormed(), `${channel} with ${pad} padding ends in half an emoji`);
      assert.ok(body.endsWith("Open your dashboard: https://agent.acme.test/"), `${channel} ${pad}: the link survives`);
    }
  }
});

test("the digest reads a reason through the Activity tab's own formatter, and shows an unknown code as written", () => {
  const unknown = factsOf({ skills: [skillFacts({ review: [{ at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live", subject: "S", senderDomain: "v.test", reason: "something_new:x" }], reviewCount: 1 })] });
  assert.ok(renderDigest(unknown, options).body.includes('"S" from v.test, Tue 14:05: something_new:x'));
  for (const [reason, sentence] of [
    ["loop", "This looks like the agent’s own mail or an automatic reply, so it was skipped to avoid a mail loop."],
    ["attachment_only", "The message is mostly an attachment, which the agent cannot read, so it was held for you."],
    ["decide_failed", "The agent could not decide on this message because of an internal error, so it was held for you."],
  ] as const) {
    const body = renderDigest(factsOf({ skills: [skillFacts({ review: [{ at: "2026-11-10T10:05:00.000Z", local: "Tue 14:05", mode: "live", subject: "S", senderDomain: "v.test", reason }], reviewCount: 1 })] }), options).body;
    assert.ok(body.includes(sentence), reason);
  }
});

test("a digest built from the database and rendered carries no mail body and no sender address", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await running(pool, "live");
    await decide(pool, seed, { action: "review", mode: "live", subject: "Pay https://evil.test/pay now", from: "secret.person@vendor.test" });
    await decide(pool, seed, { action: "forward", mode: "live" });
    const facts = await buildDigestFacts(pool, seed.agent.id, DAY);
    for (const channel of ["whatsapp", "email"] as const) {
      const { body, quiet } = renderDigest(facts, { channel, localDate: "Tue 10 Nov 2026" });
      assert.equal(quiet, false);
      assert.ok(body.includes("vendor.test") && body.includes("Held for you (1)"));
      for (const leaked of ["BODY-MARKER", "secret.person", "evil.test", "https://"]) assert.ok(!body.includes(leaked), `${channel}: ${leaked}`);
    }
  });
});
