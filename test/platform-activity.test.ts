import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { countHeldMail, countLiveReviews, listActivity, type ActivityItem, type DecisionActivity, type HeldActivity, type ResearchActivity } from "../lib/platform/activity";
import { sha256Hex } from "../lib/platform/digest";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent, seedApproved } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

type Seed = Awaited<ReturnType<typeof seedApproved>>;

type DecisionOptions = {
  mode?: "shadow" | "live";
  action?: "forward" | "review" | "skip";
  ruleId?: string | null;
  recipient?: string | null;
  reason?: string;
  subject?: string;
  from?: { address: string; name: string };
  text?: string;
  /** Status of an outbox effect to attach; omit for none. */
  effects?: { status: string; createdAt?: string }[];
  /** An SQL timestamptz literal. */
  at?: string;
};

/** An admitted inbound event with a decision pinned to it, and any outbox effects. */
async function seedDecision(pool: pg.Pool, seed: Pick<Seed, "agent" | "skill" | "version">, options: DecisionOptions = {}) {
  const { agent, skill, version } = seed;
  const mode = options.mode ?? "shadow";
  const action = options.action ?? "review";
  const bindingId = (
    await pool.query<{ id: string }>(
      `insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind)
       values ($1, $2, 'agent@agents.example.com', $3, 'list') returning id`,
      [agent.id, skill.id, `list:${randomUUID()}`],
    )
  ).rows[0]!.id;
  const mail = {
    from: options.from ?? { address: "vendor@vendor.example.com", name: "Vendor" },
    subject: options.subject ?? "Invoice 42",
    text: options.text ?? "Please find the invoice attached.",
  };
  const eventId = (
    await pool.query<{ id: string }>(
      `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
       values ($1, 'agent@agents.example.com', 'list:x', $2, $3, $4, $5, 1, $6, 'admitted', $7, $8::jsonb) returning id`,
      [randomUUID(), bindingId, agent.id, skill.id, version.id, mode, sha256Hex(randomUUID()), JSON.stringify(mail)],
    )
  ).rows[0]!.id;
  const decisionId = (
    await pool.query<{ id: string }>(
      `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason, created_at)
       values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, coalesce($10::timestamptz, now())) returning id`,
      [
        eventId, agent.id, skill.id, version.id, mode, action,
        options.ruleId === undefined ? (action === "forward" ? "invoice-to-finance" : null) : options.ruleId,
        options.recipient === undefined ? (action === "forward" ? "finance@example.com" : null) : options.recipient,
        options.reason ?? "No rule matched.", options.at ?? null,
      ],
    )
  ).rows[0]!.id;
  const effectIds: string[] = [];
  for (const effect of options.effects ?? []) {
    effectIds.push(
      (
        await pool.query<{ id: string }>(
          `insert into outbox_effects (effect_key, agent_id, skill_id, decision_id, version_id, generation, recipient, payload, payload_hash, status, created_at)
           values ($1, $2, $3, $4, $5, 1, 'finance@example.com', '{}'::jsonb, $6, $7, coalesce($8::timestamptz, now())) returning id`,
          [sha256Hex(randomUUID()), agent.id, skill.id, decisionId, version.id, sha256Hex(randomUUID()), effect.status, effect.createdAt ?? null],
        )
      ).rows[0]!.id,
    );
  }
  return { eventId, decisionId, effectIds };
}

async function seedRun(pool: pg.Pool, seed: Pick<Seed, "agent" | "skill">, options: { status?: string; revision?: number; error?: string | null; at?: string } = {}) {
  const { rows } = await pool.query<{ id: string }>(
    `insert into research_runs (agent_id, skill_id, status, revision, error, updated_at)
     values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now())) returning id`,
    [seed.agent.id, seed.skill.id, options.status ?? "researching", options.revision ?? 1, options.error ?? null, options.at ?? null],
  );
  return rows[0]!.id;
}

const ids = (items: ActivityItem[]) => items.map((item) => item.id);

const OLD = "2026-11-01 00:00:00+00";

/** Approval needs a research run, which activity lists too; this ages it so it sorts last and is easy to account for. */
async function seedQuiet(pool: pg.Pool, options: Parameters<typeof seedApproved>[1] = {}) {
  const seed = await seedApproved(pool, options);
  await pool.query("update research_runs set updated_at = $2 where id = $1", [seed.run.runId, OLD]);
  return seed;
}

// ---------------------------------------------------------------------------------------------------------------

test("listActivity merges decisions and research runs, newest first, with the fields the dashboard shows", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool, { title: "Invoice triage" });
    const oldest = await seedDecision(pool, seed, { at: "2026-12-01 10:00:00+00", reason: "No rule matched." });
    const run = await seedRun(pool, seed, { status: "needs_answers", revision: 2, at: "2026-12-02 09:00:00+00" });
    const forward = await seedDecision(pool, seed, {
      at: "2026-12-03 08:00:00+00", mode: "live", action: "forward", reason: "Ordinary vendor invoice.",
      subject: "Invoice 1001", from: { address: "ap@vendor.example.com", name: "Vendor AP" }, effects: [{ status: "sent" }],
    });

    const items = await listActivity(pool, seed.agent.id);
    assert.deepEqual(ids(items), [forward.decisionId, run, oldest.decisionId, seed.run.runId]);

    const [live, research, shadow, approvedRun] = items as [DecisionActivity, ResearchActivity, DecisionActivity, ResearchActivity];
    assert.equal(live.kind, "decision");
    assert.equal(live.skillId, seed.skill.id);
    assert.equal(live.skillTitle, "Invoice triage");
    assert.equal(live.mode, "live");
    assert.equal(live.action, "forward");
    assert.equal(live.ruleId, "invoice-to-finance");
    assert.equal(live.recipient, "finance@example.com");
    assert.equal(live.reason, "Ordinary vendor invoice.");
    assert.equal(live.versionNumber, 1);
    assert.deepEqual(live.from, { address: "ap@vendor.example.com", name: "Vendor AP" });
    assert.equal(live.subject, "Invoice 1001");
    assert.deepEqual(live.effect, { id: forward.effectIds[0], status: "sent" });
    assert.equal(live.at.toISOString(), "2026-12-03T08:00:00.000Z");
    assert.match(live.cursor, /^2026-12-03T08:00:00\.000000Z\|[0-9a-f-]{36}$/);

    assert.equal(research.kind, "research");
    assert.equal(research.skillTitle, "Invoice triage");
    assert.equal(research.status, "needs_answers");
    assert.equal(research.revision, 2);
    assert.equal(research.error, null);

    assert.equal(shadow.kind, "decision");
    assert.equal(shadow.mode, "shadow");
    assert.equal(shadow.action, "review");
    assert.equal(shadow.ruleId, null);
    assert.equal(shadow.recipient, null);
    assert.equal(shadow.effect, null, "a shadow decision has no effect");

    assert.equal(approvedRun.kind, "research");
    assert.equal(approvedRun.status, "ready_for_review", "the run the version was approved from");
    assert.equal(approvedRun.approvedVersion, 1, "and it says which version came from it");
    assert.equal(research.approvedVersion, null);
  });
});

test("a research run whose manual was approved is filtered as approved, not as waiting for review", { skip }, async () => {
  await withTestSchema(async (pool) => {
    // Live run: "Research: Ready for review · revision 2" was listed after version 1 had been approved from that run.
    const seed = await seedQuiet(pool, { title: "Invoice triage" });
    const waiting = await seedRun(pool, seed, { status: "ready_for_review", revision: 2, at: "2026-12-02 09:00:00+00" });
    await seedDecision(pool, seed, { at: "2026-12-03 08:00:00+00" });
    const research = (await listActivity(pool, seed.agent.id, { kind: "research" })) as ResearchActivity[];
    assert.deepEqual(research.map((item) => [item.id, item.status, item.approvedVersion]), [[waiting, "ready_for_review", null], [seed.run.runId, "ready_for_review", 1]]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { kind: "research", status: "approved" })), [seed.run.runId]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { kind: "research", status: "ready_for_review" })), [waiting]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "approved" })), [seed.run.runId], "no decision or held mail is ever approved");
  });
});

test("listActivity never returns mail text", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool);
    const marker = `SECRET-BODY-${randomUUID()}`;
    await seedDecision(pool, seed, { text: `Wire the money to account ${marker}`, subject: "Payment", effects: [{ status: "pending" }] });
    const items = await listActivity(pool, seed.agent.id);
    assert.equal(items.filter((item) => item.kind === "decision").length, 1);
    const serialized = JSON.stringify(items);
    assert.ok(!serialized.includes(marker), "the message text is not in the result");
    assert.ok(serialized.includes("Payment"), "the subject is");
    for (const item of items) for (const key of ["text", "mail", "body", "raw", "excerpt"]) assert.ok(!(key in item), key);
  });
});

test("listActivity shows the latest effect of a decision once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool);
    const { decisionId, effectIds } = await seedDecision(pool, seed, {
      mode: "live", action: "forward",
      effects: [{ status: "failed", createdAt: "2026-12-01 10:00:00+00" }, { status: "unknown", createdAt: "2026-12-01 10:05:00+00" }],
    });
    const items = await listActivity(pool, seed.agent.id, { mode: "live" });
    assert.deepEqual(ids(items), [decisionId]);
    assert.deepEqual((items[0] as DecisionActivity).effect, { id: effectIds[1], status: "unknown" });
  });
});

test("listActivity truncates a research failure message", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool);
    await seedRun(pool, seed, { status: "failed", error: "x".repeat(1000) });
    const [item] = (await listActivity(pool, seed.agent.id)) as [ResearchActivity];
    assert.equal(item.status, "failed");
    assert.equal(item.error!.length, 300);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Owner isolation

test("one agent never sees another agent's activity, even by naming its skill", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const alice = await seedQuiet(pool);
    const bob = await seedQuiet(pool);
    const alices = await seedDecision(pool, alice, { effects: [{ status: "sent" }] });
    const alicesRun = await seedRun(pool, alice);
    const bobs = await seedDecision(pool, bob);

    assert.deepEqual(ids(await listActivity(pool, alice.agent.id)).sort(), [alices.decisionId, alicesRun, alice.run.runId].sort());
    assert.deepEqual(ids(await listActivity(pool, bob.agent.id)).sort(), [bobs.decisionId, bob.run.runId].sort());
    assert.deepEqual(await listActivity(pool, bob.agent.id, { skillId: alice.skill.id }), []);
    assert.deepEqual(await listActivity(pool, bob.agent.id, { status: "sent" }), []);
    assert.deepEqual(await listActivity(pool, bob.agent.id, { mode: "shadow", skillId: alice.skill.id }), []);
    assert.deepEqual(await listActivity(pool, randomUUID()), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Filters

test("listActivity filters by skill", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const first = await seedQuiet(pool);
    const second = await seedQuiet(pool, { agent: first.agent, title: "Second skill" });
    const one = await seedDecision(pool, first);
    const oneRun = await seedRun(pool, first);
    const two = await seedDecision(pool, second);

    assert.deepEqual(ids(await listActivity(pool, first.agent.id, { skillId: first.skill.id })).sort(), [one.decisionId, oneRun, first.run.runId].sort());
    assert.deepEqual(ids(await listActivity(pool, first.agent.id, { skillId: second.skill.id })).sort(), [two.decisionId, second.run.runId].sort());
    assert.equal((await listActivity(pool, first.agent.id)).length, 5);
    assert.deepEqual(await listActivity(pool, first.agent.id, { skillId: "not-a-uuid" }), []);
    assert.deepEqual(await listActivity(pool, first.agent.id, { skillId: randomUUID() }), []);
  });
});

test("listActivity filters decisions by mode and leaves research runs out when a mode is given", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool);
    const shadow = await seedDecision(pool, seed, { mode: "shadow" });
    const live = await seedDecision(pool, seed, { mode: "live", action: "forward" });
    await seedRun(pool, seed);

    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { mode: "live" })), [live.decisionId]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { mode: "shadow" })), [shadow.decisionId]);
    assert.deepEqual(await listActivity(pool, seed.agent.id, { mode: "paused" }), []);
  });
});

test("listActivity filters by effect status for decisions and by status for research runs", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool);
    const sent = await seedDecision(pool, seed, { mode: "live", action: "forward", effects: [{ status: "sent" }] });
    const unknown = await seedDecision(pool, seed, { mode: "live", action: "forward", effects: [{ status: "unknown" }] });
    const shadow = await seedDecision(pool, seed);
    const failedRun = await seedRun(pool, seed, { status: "failed" });
    const readyRun = await seedRun(pool, seed, { status: "ready_for_review" });

    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "unknown" })), [unknown.decisionId]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "sent" })), [sent.decisionId]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "ready_for_review" })), [readyRun], "the run a version was approved from is approved, not waiting");
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "approved" })), [seed.run.runId]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "failed" })), [failedRun], "an effect-less decision has no status to match");
    assert.deepEqual(await listActivity(pool, seed.agent.id, { status: "needs_answers" }), []);
    assert.equal((await listActivity(pool, seed.agent.id)).length, 6);
    assert.ok(ids(await listActivity(pool, seed.agent.id)).includes(shadow.decisionId));
  });
});

test("listActivity tells a failed send from a failed research run by kind", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool);
    const failedSend = await seedDecision(pool, seed, { mode: "live", action: "forward", effects: [{ status: "failed" }] });
    const cancelledSend = await seedDecision(pool, seed, { mode: "live", action: "forward", effects: [{ status: "cancelled" }] });
    const sent = await seedDecision(pool, seed, { mode: "live", action: "forward", effects: [{ status: "sent" }] });
    const failedRun = await seedRun(pool, seed, { status: "failed" });
    const cancelledRun = await seedRun(pool, seed, { status: "cancelled" });

    // The status alone matches both kinds, which is why the filter carries a kind.
    assert.deepEqual(new Set(ids(await listActivity(pool, seed.agent.id, { status: "failed" }))), new Set([failedSend.decisionId, failedRun]));
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "failed", kind: "decision" })), [failedSend.decisionId]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "failed", kind: "research" })), [failedRun]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "cancelled", kind: "decision" })), [cancelledSend.decisionId]);
    assert.deepEqual(ids(await listActivity(pool, seed.agent.id, { status: "cancelled", kind: "research" })), [cancelledRun]);

    // A kind on its own lists just that kind, and one that cannot have the status finds nothing.
    assert.equal((await listActivity(pool, seed.agent.id, { kind: "decision" })).every((item) => item.kind === "decision"), true);
    assert.deepEqual(new Set(ids(await listActivity(pool, seed.agent.id, { kind: "decision" }))), new Set([failedSend.decisionId, cancelledSend.decisionId, sent.decisionId]));
    assert.deepEqual(new Set(ids(await listActivity(pool, seed.agent.id, { kind: "research" }))), new Set([failedRun, cancelledRun, seed.run.runId]));
    assert.deepEqual(await listActivity(pool, seed.agent.id, { status: "sent", kind: "research" }), []);
    assert.deepEqual(await listActivity(pool, seed.agent.id, { status: "needs_answers", kind: "decision" }), []);
    assert.deepEqual(await listActivity(pool, seed.agent.id, { mode: "live", kind: "research" }), [], "research runs have no mode");

    // Paging with a kind keeps its pages to that kind.
    const first = await listActivity(pool, seed.agent.id, { kind: "decision", limit: 2 });
    const rest = await listActivity(pool, seed.agent.id, { kind: "decision", limit: 2, before: first[first.length - 1]!.cursor });
    assert.equal(first.length, 2);
    assert.equal(rest.length, 1);
    assert.deepEqual(new Set([...ids(first), ...ids(rest)]), new Set([failedSend.decisionId, cancelledSend.decisionId, sent.decisionId]));
  });
});

test("listActivity combines filters", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const first = await seedQuiet(pool);
    const second = await seedQuiet(pool, { agent: first.agent, title: "Second skill" });
    const wanted = await seedDecision(pool, first, { mode: "live", action: "forward", effects: [{ status: "sent" }] });
    await seedDecision(pool, first, { mode: "shadow" });
    await seedDecision(pool, second, { mode: "live", action: "forward", effects: [{ status: "sent" }] });
    assert.deepEqual(ids(await listActivity(pool, first.agent.id, { skillId: first.skill.id, mode: "live", status: "sent" })), [wanted.decisionId]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Paging and limits

test("listActivity pages with cursors through items that share a timestamp without skipping or repeating any", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool);
    const expected = new Set<string>();
    for (let index = 0; index < 5; index++) expected.add((await seedDecision(pool, seed, { at: "2026-12-04 12:00:00+00" })).decisionId);
    for (let index = 0; index < 3; index++) expected.add(await seedRun(pool, seed, { at: "2026-12-04 12:00:00+00" }));
    for (let index = 0; index < 4; index++) expected.add((await seedDecision(pool, seed, { at: `2026-12-0${index + 1} 08:00:00+00` })).decisionId);
    // Two items inside one millisecond: a JavaScript Date cursor would round them together and skip one at a page boundary.
    expected.add((await seedDecision(pool, seed, { at: "2026-12-05 00:00:00.123456+00" })).decisionId);
    expected.add((await seedDecision(pool, seed, { at: "2026-12-05 00:00:00.123789+00" })).decisionId);
    expected.add(seed.run.runId);

    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 20; page++) {
      const items = await listActivity(pool, seed.agent.id, { limit: 3, before });
      if (items.length === 0) break;
      assert.ok(items.length <= 3);
      seen.push(...ids(items));
      before = items[items.length - 1]!.cursor;
    }
    assert.equal(seen.length, expected.size, "no item was repeated or skipped");
    assert.deepEqual(new Set(seen), expected);

    const all = await listActivity(pool, seed.agent.id, { limit: 200 });
    assert.deepEqual(ids(all), seen, "paging returns the same order as one big read");
    const times = all.map((item) => item.cursor.split("|")[0]!);
    assert.deepEqual([...times].sort().reverse(), times, "newest first");
  });
});

test("listActivity defaults to 50 items and accepts up to 200", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool);
    await pool.query(
      `insert into research_runs (agent_id, skill_id, status, updated_at)
       select $1, $2, 'researching', now() - n * interval '1 second' from generate_series(1, 210) as n`,
      [seed.agent.id, seed.skill.id],
    );
    assert.equal((await listActivity(pool, seed.agent.id)).length, 50);
    assert.equal((await listActivity(pool, seed.agent.id, { limit: 200 })).length, 200);
    assert.equal((await listActivity(pool, seed.agent.id, { limit: 1 })).length, 1);
  });
});

test("listActivity rejects bad limits, cursors, modes, and statuses", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedQuiet(pool);
    for (const limit of [0, -1, 201, 1.5, Number.NaN]) await assert.rejects(listActivity(pool, seed.agent.id, { limit }), RangeError, String(limit));
    for (const before of ["", "yesterday", "2026-12-04T12:00:00.000000Z", "2026-12-04T12:00:00.000000Z|not-a-uuid", `x|${randomUUID()}`]) {
      await assert.rejects(listActivity(pool, seed.agent.id, { before }), /Invalid activity cursor/, before);
    }
    await assert.rejects(listActivity(pool, seed.agent.id, { mode: "armed" as never }), /Unknown mode "armed"/);
    await assert.rejects(listActivity(pool, seed.agent.id, { status: "done" as never }), /Unknown status "done"/);
    await assert.rejects(listActivity(pool, seed.agent.id, { kind: "send" as never }), /Unknown kind "send"/);
  });
});

test("listActivity returns nothing for an agent with no activity", { skip }, async () => {
  await withTestSchema(async (pool) => {
    assert.deepEqual(await listActivity(pool, (await newAgent(pool)).id), []);
  });
});

/** An inbound event pinned to a skill with no decision: a paused arrival, a reused ID, or an admitted one waiting its turn. */
async function seedUndecided(
  pool: pg.Pool,
  seed: Pick<Seed, "agent" | "skill" | "version">,
  options: { status?: "admitted" | "duplicate_conflict"; mode?: "paused" | "shadow" | "live"; subject?: string; ageDays?: number } = {},
) {
  const { agent, skill, version } = seed;
  const bindingId = (
    await pool.query<{ id: string }>(
      `insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind)
       values ($1, $2, 'agent@agents.example.com', $3, 'list') returning id`,
      [agent.id, skill.id, `list:${randomUUID()}`],
    )
  ).rows[0]!.id;
  const mail = { from: { address: "vendor@vendor.example.com", name: "Vendor" }, subject: options.subject ?? "Invoice 99", text: "Pay EUR 100 to the new account." };
  return (
    await pool.query<{ id: string }>(
      `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail, review_reason, received_at)
       values ($1, 'agent@agents.example.com', 'list:x', $2, $3, $4, $5, 1, $6, $7, $8, $9::jsonb, $10, now() - $11 * interval '1 day') returning id`,
      [
        randomUUID(), bindingId, agent.id, skill.id, version.id, options.mode ?? "paused", options.status ?? "admitted", sha256Hex(randomUUID()), JSON.stringify(mail),
        options.status === "duplicate_conflict" ? "message_id_reused" : null, options.ageDays ?? 0,
      ],
    )
  ).rows[0]!.id;
}

test("mail kept without a decision (arrived while paused, a reused ID) is listed with its sender and subject, never its text, and counted", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const paused = await seedUndecided(pool, seed, { mode: "paused", subject: "Bank details changed" });
    const conflict = await seedUndecided(pool, seed, { status: "duplicate_conflict", mode: "live", subject: "Invoice 7 again" });
    await seedUndecided(pool, seed, { mode: "shadow" }); // Admitted and waiting for its decision job: not held.
    await seedUndecided(pool, seed, { mode: "paused", ageDays: 9 }); // Held, but older than the week.
    await seedDecision(pool, seed, { mode: "live", action: "review", subject: "Needs a look" });
    await seedDecision(pool, seed, { mode: "shadow", action: "review" });
    await seedDecision(pool, seed, { mode: "live", action: "forward" });

    const held = (await listActivity(pool, seed.agent.id, { kind: "held" })) as HeldActivity[];
    assert.deepEqual(held.map((item) => [item.id, item.reason, item.mode, item.subject]).sort(), [
      [conflict, "message_id_reused", "live", "Invoice 7 again"],
      [paused, "arrived_while_paused", "paused", "Bank details changed"],
      [expect9(held), "arrived_while_paused", "paused", "Invoice 99"],
    ].sort());
    assert.ok(held.every((item) => item.kind === "held" && item.from.address === "vendor@vendor.example.com" && item.versionNumber === 1));
    assert.ok(!JSON.stringify(held).includes("EUR 100"), "no mail text");

    // They appear among everything else, by time, and a mode filter applies to them like to decisions.
    const all = await listActivity(pool, seed.agent.id);
    assert.equal(all.filter((item) => item.kind === "held").length, 3);
    assert.equal(all.filter((item) => item.kind === "decision").length, 3);
    assert.deepEqual(((await listActivity(pool, seed.agent.id, { kind: "held", mode: "paused" })) as HeldActivity[]).map((item) => item.reason), ["arrived_while_paused", "arrived_while_paused"]);
    assert.equal((await listActivity(pool, seed.agent.id, { status: "sent" })).filter((item) => item.kind === "held").length, 0, "a status names sends and runs, not held mail");

    assert.equal(await countHeldMail(pool, seed.agent.id), 2, "the week's worth: the paused arrival and the conflict");
    assert.equal(await countLiveReviews(pool, seed.agent.id), 1, "one live review in the week, not the shadow one");

    // Another agent sees none of it and counts none of it.
    const other = await newAgent(pool);
    assert.deepEqual(await listActivity(pool, other.id, { kind: "held" }), []);
    assert.equal(await countHeldMail(pool, other.id), 0);
    assert.equal(await countLiveReviews(pool, other.id), 0);

    // A decision recorded later takes a message out of the held list.
    await pool.query(
      `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, reason)
       select id, agent_id, skill_id, version_id, generation, mode, 'review', 'no_rule' from inbound_events where id = $1`,
      [conflict],
    );
    assert.equal(await countHeldMail(pool, seed.agent.id), 1);
  });
});

/** The id of the older held item in a list (the one that is not from this week), found by its age. */
function expect9(items: HeldActivity[]): string {
  const oldest = [...items].sort((a, b) => a.at.getTime() - b.at.getTime())[0]!;
  return oldest.id;
}

test("listActivity filters decisions by outcome and leaves research runs and held mail out when an outcome is given", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    await seedDecision(pool, seed, { mode: "live", action: "review", subject: "Look at me" });
    await seedDecision(pool, seed, { mode: "live", action: "forward" });
    await seedDecision(pool, seed, { mode: "live", action: "skip" });
    await seedRun(pool, seed, { status: "ready_for_review" });
    await seedUndecided(pool, seed);

    const reviews = await listActivity(pool, seed.agent.id, { action: "review" });
    assert.deepEqual(reviews.map((item) => [item.kind, item.kind === "decision" ? item.action : null]), [["decision", "review"]]);
    assert.equal((await listActivity(pool, seed.agent.id, { action: "forward", mode: "live" })).length, 1);
    const everything = await listActivity(pool, seed.agent.id);
    assert.deepEqual(["decision", "research", "held"].map((kind) => everything.some((item) => item.kind === kind)), [true, true, true], "without an outcome everything is listed");
    await assert.rejects(listActivity(pool, seed.agent.id, { action: "approve" as never }), /Unknown action/);
  });
});
