// GET /api/agent/digest (PR C): the deterministic digest behind the dashboard's "Today" card, through the real route and real
// sessions. It is owner-scoped like every owner route, reads only the caller's own agent, never returns a mail body or a sender's
// address, and sends nothing.
import { send, testDatabaseUrl, withApi, withEnv, type Api, type Session } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import * as digestRoute from "../app/api/agent/digest/route";
import { setActivation } from "../lib/platform/activations";
import { sha256Hex } from "../lib/platform/digest";
import { digestPeriod, type DigestView } from "../lib/platform/owner/digest";
import { seedApproved } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const BODY = "BODY-MARKER: text of the message that must never be returned";
const DAY_MS = 86_400_000;

const getDigest = (api: Api, query = "", who: "alice" | "bob" | null = "alice") =>
  send(digestRoute.GET, who === null ? null : api[who], "GET", `/api/agent/digest${query === "" ? "" : `?${query}`}`);

/** An agent's skill, started in shadow `startedDaysAgo` days ago, and the decisions it made (`at` dates them). */
async function seedSkill(api: Api, session: Session, title: string, decisions: { at: Date; from?: string; subject?: string; reason?: string }[], startedDaysAgo = 30) {
  const agent = await api.agentOf(session);
  const seed = await seedApproved(api.pool, { agent, title });
  await setActivation(api.pool, { agentId: agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "shadow", actor: `owner:${agent.ownerId}` });
  await api.pool.query("update audit_events set created_at = now() - $2 * interval '1 day' where target = $1 and operation = 'activation.set'", [seed.skill.id, startedDaysAgo]);
  for (const decision of decisions) await decide(api.pool, { agentId: agent.id, skillId: seed.skill.id, versionId: seed.version.id }, decision);
  return seed;
}

async function decide(pool: pg.Pool, seed: { agentId: string; skillId: string; versionId: string }, options: { at: Date; from?: string; subject?: string; reason?: string }) {
  const binding = await pool.query<{ id: string }>(
    "insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind) values ($1, $2, 'agent@agents.example.com', $3, 'list') returning id",
    [seed.agentId, seed.skillId, `list:${randomUUID()}`],
  );
  const mail = { subject: options.subject ?? "Invoice 42", from: { address: options.from ?? "billing.person@vendor.test", name: "Vendor" }, text: BODY };
  const event = await pool.query<{ id: string }>(
    `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
     values ($1, 'agent@agents.example.com', 'list:x', $2, $3, $4, $5, 1, 'shadow', 'admitted', $6, $7::jsonb) returning id`,
    [randomUUID(), binding.rows[0]!.id, seed.agentId, seed.skillId, seed.versionId, sha256Hex(randomUUID()), JSON.stringify(mail)],
  );
  await pool.query(
    `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, reason, created_at)
     values ($1, $2, $3, $4, 1, 'shadow', 'review', $5, $6)`,
    [event.rows[0]!.id, seed.agentId, seed.skillId, seed.versionId, options.reason ?? "no_rule", options.at],
  );
}

/** A moment inside the owner's day so far, whatever time of day the test runs. */
const today = (): Date => {
  const range = digestPeriod("day", new Date(), "Asia/Dubai");
  return new Date(range.from.getTime() + (Date.now() - range.from.getTime()) / 2);
};
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY_MS);

test("the digest is for the signed-in owner only, never cached, and says nothing when the platform is not configured", { skip }, async () => {
  await withApi(async (api) => {
    assert.equal((await getDigest(api, "", null)).status, 401);
    const reply = await getDigest(api);
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    const view = reply.body as DigestView;
    assert.deepEqual([view.period, view.quiet, view.facts.skills, view.facts.waiting, view.facts.paused], ["day", true, [], [], []], "an agent with nothing to report: quiet");
    assert.equal(view.facts.weekly, undefined);
    assert.deepEqual([view.facts.zone, Number.isNaN(Date.parse(view.from)), Date.parse(view.facts.to) >= Date.parse(view.from)], ["Asia/Dubai", false, true]);
    assert.equal((await api.pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 1, "provisioned on first use, for the caller alone");

    await withEnv({ AQD_PLATFORM_DATABASE_URL: undefined }, async () => {
      const off = await getDigest(api);
      assert.equal(off.status, 503);
      assert.equal(off.body.code, "platform_not_configured");
    });
  });
});

test("the day is the owner's local day so far, and the week adds the weekly view: the same agent's data, two periods", { skip }, async () => {
  await withApi(async (api) => {
    const seed = await seedSkill(api, api.alice, "Invoice triage", [
      ...Array.from({ length: 6 }, () => ({ at: today(), from: "orders@newvendor.test" })),
      ...Array.from({ length: 3 }, () => ({ at: daysAgo(3), from: "orders@oldvendor.test" })),
      { at: daysAgo(9), from: "orders@ancient.test" },
    ]);

    const day = (await getDigest(api)).body as DigestView;
    const explicit = (await getDigest(api, "period=day")).body as DigestView;
    assert.deepEqual([explicit.period, explicit.facts.skills[0]!.total], ["day", 6], "day is the default");
    assert.equal(day.quiet, false);
    assert.deepEqual(day.facts.skills.map((skill) => [skill.id, skill.title, skill.mode, skill.total, skill.noRule]), [[seed.skill.id, "Invoice triage", "shadow", 6, 6]]);
    assert.equal(day.facts.weekly, undefined, "the day has no weekly view");

    const week = (await getDigest(api, "period=week")).body as DigestView;
    assert.equal(week.period, "week");
    assert.equal(week.facts.skills[0]!.total, 9, "the last seven days: the one from nine days ago is not in it");
    assert.ok(Math.abs(Date.parse(week.facts.to) - Date.parse(week.facts.from) - 7 * DAY_MS) < 1000);
    assert.deepEqual(week.facts.weekly!.skills[0]!.noRuleDomains, [{ domain: "newvendor.test", count: 6 }, { domain: "oldvendor.test", count: 3 }]);
    assert.deepEqual(week.facts.weekly!.suggestions.map((suggestion) => [suggestion.skillId, suggestion.text]), [[seed.skill.id, "6 messages from newvendor.test matched no rule. Revise the manual?"]], "the suggestion carries the skill to open");
    assert.equal(week.facts.weekly!.shadow[0]!.skillId, seed.skill.id);
    assert.equal(week.facts.weekly!.shadow[0]!.decisions, 10, "shadow readiness counts every decision since the skill began shadowing, not only this week's");
    assert.equal(week.facts.weekly!.shadow[0]!.days, 30);
  });
});

test("another owner's digest is theirs alone: nothing of one agent's decisions, skills or senders reaches the other", { skip }, async () => {
  await withApi(async (api) => {
    await seedSkill(api, api.alice, "Alice invoices", [{ at: today(), from: "orders@alice-vendor.test", subject: "ALICE-SUBJECT" }, ...Array.from({ length: 5 }, () => ({ at: daysAgo(2), from: "orders@alice-vendor.test" }))]);
    await seedSkill(api, api.bob, "Bob contracts", [{ at: today(), from: "x@bob-vendor.test", subject: "BOB-SUBJECT" }]);

    for (const query of ["", "period=week"]) {
      const alice = await getDigest(api, query, "alice");
      const bob = await getDigest(api, query, "bob");
      assert.deepEqual((alice.body as DigestView).facts.skills.map((skill) => skill.title), ["Alice invoices"], query);
      assert.deepEqual((bob.body as DigestView).facts.skills.map((skill) => skill.title), ["Bob contracts"], query);
      for (const theirs of ["BOB", "bob-vendor", "Bob contracts"]) assert.ok(!alice.text.includes(theirs), `${query}: alice sees ${theirs}`);
      for (const theirs of ["ALICE", "alice-vendor", "Alice invoices"]) assert.ok(!bob.text.includes(theirs), `${query}: bob sees ${theirs}`);
    }
    // There is no way to ask for someone else's: the agent comes from the session, and any other parameter is refused.
    const agent = await api.agentOf(api.alice);
    for (const query of [`agentId=${agent.id}`, `owner=${api.alice.user.id}`, "period=day&agent=x"]) {
      const reply = await getDigest(api, query, "bob");
      assert.equal(reply.status, 400, query);
      assert.equal(reply.body.code, "invalid_request");
    }
  });
});

test("a period that is not day or week is refused, empty parameters are ignored, and nothing is changed by reading", { skip }, async () => {
  await withApi(async (api) => {
    await seedSkill(api, api.alice, "Invoice triage", [{ at: today() }]);
    for (const query of ["period=month", "period=DAY", "period=week;drop", "period=day&period=week&x=1", "limit=5"]) {
      const reply = await getDigest(api, query);
      assert.equal(reply.status, 400, query);
      assert.equal(reply.body.code, "invalid_request", query);
    }
    assert.equal((await getDigest(api, "period=")).status, 200, "an empty parameter is none");
    const before = (await api.pool.query("select (select count(*) from decisions)::int as decisions, (select count(*) from jobs)::int as jobs, (select count(*) from owner_notices)::int as notices, (select count(*) from owner_turns)::int as turns")).rows[0];
    await getDigest(api);
    await getDigest(api, "period=week");
    assert.deepEqual((await api.pool.query("select (select count(*) from decisions)::int as decisions, (select count(*) from jobs)::int as jobs, (select count(*) from owner_notices)::int as notices, (select count(*) from owner_turns)::int as turns")).rows[0], before, "reading the digest queues, sends and records nothing");
  });
});

test("the response holds no mail body and no sender address: a held message is its subject, the sender's domain and the reason", { skip }, async () => {
  await withApi(async (api) => {
    await seedSkill(api, api.alice, "Invoice triage", [{ at: today(), from: "secret.person@vendor.test", subject: "Pay at https://evil.test/pay now" }]);
    for (const query of ["", "period=week"]) {
      const reply = await getDigest(api, query);
      assert.equal(reply.status, 200, reply.text);
      for (const leaked of ["BODY-MARKER", "secret.person", "evil.test"]) assert.ok(!reply.text.includes(leaked), `${query}: ${leaked}`);
      const held = (reply.body as DigestView).facts.skills[0]!.review[0]!;
      assert.deepEqual([held.senderDomain, held.reason, held.subject], ["vendor.test", "no_rule", "Pay at [link] now"]);
    }
  });
});

test("the day follows the owner's own time zone", { skip }, async () => {
  await withApi(async (api) => {
    const agent = await api.agentOf(api.alice);
    await api.pool.query("insert into owner_profile_fields (agent_id, key, value, source) values ($1, 'timezone', 'Pacific/Kiritimati', 'dashboard')", [agent.id]);
    const view = (await getDigest(api)).body as DigestView;
    assert.equal(view.facts.zone, "Pacific/Kiritimati");
    const range = digestPeriod("day", new Date(), "Pacific/Kiritimati");
    assert.equal(Date.parse(view.from), range.from.getTime(), "the day started at midnight in the owner's zone (+14:00)");
  });
});
