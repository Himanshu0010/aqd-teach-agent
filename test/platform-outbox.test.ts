import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { setActivation } from "../lib/platform/activations";
import { setOutboundDisabled } from "../lib/platform/controls";
import { digestOf } from "../lib/platform/digest";
import { cancelJobs, failJob, leaseJobs, type Job } from "../lib/platform/jobs";
import { handleOutboxSend, OutboxEffectNotFoundError, OutboxStateError, reconcileStalledEffects, resolveUnknownEffect } from "../lib/platform/outbox";
import { FakeTransport } from "../lib/platform/transport/fake";
import type { MailMessage, MailTransport, SendOutcome } from "../lib/platform/transport/types";
import { newAgent, approveRun, seedReviewedRun, AUDIT, FINANCE } from "./helpers/platform-fixtures";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { auditFor, AGENT_ADDRESS, BODY, effectState, leaseSendJob, seedEffect, seedLiveSkill, SUBJECT, type LiveSeed } from "./platform-outbox-fixtures";

const skip = !testDatabaseUrl();

/** Runs fn with AQD_OUTBOUND_DISABLED set (or unset), then restores it. */
async function withOutboundEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.AQD_OUTBOUND_DISABLED;
  if (value === undefined) delete process.env.AQD_OUTBOUND_DISABLED;
  else process.env.AQD_OUTBOUND_DISABLED = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.AQD_OUTBOUND_DISABLED;
    else process.env.AQD_OUTBOUND_DISABLED = previous;
  }
}

/** A schema, a live skill with one pending effect, its leased job, and a fake transport. */
async function scenario(
  fn: (context: { pool: pg.Pool; seed: LiveSeed; effectId: string; job: Job; transport: FakeTransport }) => Promise<void>,
  options: { dailyCap?: number; both?: boolean; maxAttempts?: number } = {},
): Promise<void> {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool, options);
      const seeded = await seedEffect(pool, seed, { maxAttempts: options.maxAttempts });
      const job = await leaseSendJob(pool, seeded);
      await fn({ pool, seed, effectId: seeded.effectId, job, transport: new FakeTransport() });
    }));
}

const reasons = async (pool: pg.Pool, effectId: string) => (await auditFor(pool, effectId)).map((row) => `${row.operation}${row.detail.reason ? `:${row.detail.reason}` : ""}`);

// ---------------------------------------------------------------------------------------------------------------
// The happy path

test("authorize and send: one accepted send, the effect is sent, the attempt records the provider id, and the cap counts it", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "accept", providerMessageId: "<cf-123@agents.example.com>" });
    assert.equal(await handleOutboxSend(pool, job, { transport }), "done");

    assert.equal(transport.calls.length, 1);
    const { rows } = await pool.query<{ effect_key: string }>("select effect_key from outbox_effects where id = $1", [effectId]);
    assert.deepEqual(transport.calls[0]!.message, { effectKey: rows[0]!.effect_key, from: AGENT_ADDRESS, to: FINANCE.address, subject: SUBJECT, text: BODY });

    assert.deepEqual(await effectState(pool, effectId), {
      status: "sent",
      attempts: [{ attempt: 1, status: "accepted", provider_message_id: "<cf-123@agents.example.com>", finished: true }],
      counter: 1,
    });
    assert.deepEqual(await reasons(pool, effectId), ["outbox.authorized", "outbox.sent"]);
  });
});

test("the audit trail records every transition under the worker's name and never any mail content", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    await handleOutboxSend(pool, job, { transport });
    const rows = await auditFor(pool, effectId);
    assert.deepEqual(rows.map((row) => row.actor), ["outbox", "outbox"]);
    const serialized = JSON.stringify(rows);
    for (const content of [BODY, SUBJECT, "Please find", FINANCE.address, AGENT_ADDRESS]) assert.ok(!serialized.includes(content), `audit leaked ${content}`);
    const all = await pool.query("select agent_id from audit_events where target = $1", [effectId]);
    assert.ok(all.rows.every((row) => row.agent_id !== null), "outbox audit rows belong to the agent");
  });
});

test("running the job again after a send does nothing: the effect is no longer pending", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    await handleOutboxSend(pool, job, { transport });
    await handleOutboxSend(pool, job, { transport });
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 1);
    assert.equal((await effectState(pool, effectId)).status, "sent");
    assert.equal((await effectState(pool, effectId)).counter, 1);
  });
});

test("a transport that returns an accepted outcome without a message id still marks the effect sent", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "accept", providerMessageId: null });
    await handleOutboxSend(pool, job, { transport });
    assert.deepEqual((await effectState(pool, effectId)).attempts, [{ attempt: 1, status: "accepted", provider_message_id: null, finished: true }]);
  });
});

test("the payload may also carry the wire fields v and effectKey, and they must agree with the effect", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const plain = await seedEffect(pool, seed);
    const { rows } = await pool.query<{ effect_key: string }>("select effect_key from outbox_effects where id = $1", [plain.effectId]);
    const wire = { v: 1, effectKey: rows[0]!.effect_key, from: AGENT_ADDRESS, to: FINANCE.address, subject: SUBJECT, text: BODY };
    await pool.query("update outbox_effects set payload = $2::jsonb, payload_hash = $3 where id = $1", [plain.effectId, JSON.stringify(wire), digestOf(wire)]);
    const transport = new FakeTransport();
    await handleOutboxSend(pool, await leaseSendJob(pool, plain), { transport });
    assert.equal(transport.calls[0]!.message.effectKey, rows[0]!.effect_key, "the key sent is the effect's own");
    assert.equal((await effectState(pool, plain.effectId)).status, "sent");

    const forged = await seedEffect(pool, seed);
    const other = { ...wire, effectKey: digestOf("someone else's effect") };
    await pool.query("update outbox_effects set payload = $2::jsonb, payload_hash = $3 where id = $1", [forged.effectId, JSON.stringify(other), digestOf(other)]);
    await handleOutboxSend(pool, await leaseSendJob(pool, forged), { transport });
    assert.equal(transport.calls.length, 1);
    assert.equal((await effectState(pool, forged.effectId)).status, "failed");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Authorization: everything is checked again right before the send

test("pausing the skill between enqueue and send suppresses the effect: zero sends and no cap used", { skip }, async () => {
  await scenario(async ({ pool, seed, effectId, job, transport }) => {
    await setActivation(pool, { agentId: seed.agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "paused", actor: "owner:test" });
    assert.equal(await handleOutboxSend(pool, job, { transport }), "done");
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await effectState(pool, effectId), { status: "suppressed", attempts: [], counter: null });
    assert.deepEqual(await reasons(pool, effectId), ["outbox.suppressed:generation_changed"]);
  });
});

test("a pause that is later lifted does not revive a suppressed effect", { skip }, async () => {
  await scenario(async ({ pool, seed, effectId, job, transport }) => {
    await setActivation(pool, { agentId: seed.agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "paused", actor: "owner:test" });
    await handleOutboxSend(pool, job, { transport });
    await setActivation(pool, { agentId: seed.agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "live", allowedRecipients: [FINANCE.address], actor: "owner:test" });
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 0);
    assert.equal((await effectState(pool, effectId)).status, "suppressed");
  });
});

test("a changed recipient list, cap, or version bumps the generation and suppresses the queued effect", { skip }, async () => {
  await scenario(async ({ pool, seed, effectId, job, transport }) => {
    await setActivation(pool, { agentId: seed.agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "live", allowedRecipients: [FINANCE.address], dailyCap: 5, actor: "owner:test" });
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await reasons(pool, effectId), ["outbox.suppressed:generation_changed"]);
  }, { both: true });
});

test("the activation is checked field by field, even when the generation did not move", { skip }, async () => {
  const cases: { name: string; change: string; params?: unknown[]; reason: string }[] = [
    { name: "mode no longer live", change: "update activations set mode = 'paused' where skill_id = $1", reason: "not_live" },
    { name: "mode shadow", change: "update activations set mode = 'shadow' where skill_id = $1", reason: "not_live" },
    { name: "recipient removed", change: "update activations set allowed_recipients = array['audit@example.com'] where skill_id = $1", reason: "recipient_not_allowed" },
  ];
  for (const { name, change, reason } of cases) {
    await scenario(async ({ pool, seed, effectId, job, transport }) => {
      await pool.query(change, [seed.skill.id]);
      await handleOutboxSend(pool, job, { transport });
      assert.equal(transport.calls.length, 0, name);
      assert.deepEqual(await reasons(pool, effectId), [`outbox.suppressed:${reason}`], name);
    }, { both: true });
  }
});

test("an effect pinned to another version than the live one is suppressed", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    // A second approved version of the same skill; the activation is moved to it without going through setActivation.
    const run = await seedReviewedRun(pool, seed.agent, { skill: seed.skill, revision: 2 });
    const second = await approveRun(pool, seed.agent, run);
    const seeded = await seedEffect(pool, seed);
    await pool.query("update activations set version_id = $2 where skill_id = $1", [seed.skill.id, second.id]);
    const transport = new FakeTransport();
    await handleOutboxSend(pool, await leaseSendJob(pool, seeded), { transport });
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await reasons(pool, seeded.effectId), ["outbox.suppressed:version_changed"]);
  });
});

test("an effect whose skill has no activation row is suppressed", { skip }, async () => {
  await scenario(async ({ pool, seed, effectId, job, transport }) => {
    await pool.query("delete from activations where skill_id = $1", [seed.skill.id]);
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await reasons(pool, effectId), ["outbox.suppressed:no_activation"]);
  });
});

test("the global stop in the database suppresses the effect, and lifting it later does not revive it", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    await setOutboundDisabled(pool, true, "operator:ana");
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await effectState(pool, effectId), { status: "suppressed", attempts: [], counter: null });
    assert.deepEqual(await reasons(pool, effectId), ["outbox.suppressed:global_stop"]);
    await setOutboundDisabled(pool, false, "operator:ana");
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 0);
    assert.equal((await effectState(pool, effectId)).status, "suppressed");
  });
});

test("the environment stop AQD_OUTBOUND_DISABLED suppresses the effect too", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const seeded = await seedEffect(pool, seed);
    const job = await leaseSendJob(pool, seeded);
    const transport = new FakeTransport();
    await withOutboundEnv("1", () => handleOutboxSend(pool, job, { transport }));
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await reasons(pool, seeded.effectId), ["outbox.suppressed:global_stop"]);
  });
});

test("an invalid AQD_OUTBOUND_DISABLED fails closed: the handler throws, nothing is sent, and the effect stays pending", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    await assert.rejects(withOutboundEnv("maybe", () => handleOutboxSend(pool, job, { transport })), /AQD_OUTBOUND_DISABLED/);
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await effectState(pool, effectId), { status: "pending", attempts: [], counter: null });
  });
});

test("a stop turned on while a send is in flight lets that send finish", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "delay", ms: 120 });
    const sending = handleOutboxSend(pool, job, { transport });
    // Let the authorization commit and the send start, then turn the stop on mid-send.
    while (transport.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await setOutboundDisabled(pool, true, "operator:ana");
    await sending;
    assert.equal((await effectState(pool, effectId)).status, "sent", "a send already in flight completes");
    assert.equal(transport.calls.length, 1);
  });
});

test("a stop that is mid-commit holds back authorization, which then sees the stop", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    // An operator's transaction has turned the stop on but not committed. Authorization must wait for it, not read the
    // old value and slip a send through just before the stop lands.
    const operator = await pool.connect();
    try {
      await operator.query("BEGIN");
      await operator.query("select value from platform_controls where key = 'outbound_disabled' for update");
      await operator.query("update platform_controls set value = 'true'::jsonb where key = 'outbound_disabled'");

      let settled = false;
      const sending = handleOutboxSend(pool, job, { transport }).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(settled, false, "authorization is waiting on the stop");
      assert.equal(transport.calls.length, 0);

      await operator.query("COMMIT");
      await sending;
    } finally {
      operator.release();
    }
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await reasons(pool, effectId), ["outbox.suppressed:global_stop"]);
  });
});

test("an activation change that is mid-commit holds back authorization, which then sees the change", { skip }, async () => {
  await scenario(async ({ pool, seed, effectId, job, transport }) => {
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("select 1 from activations where skill_id = $1 for update", [seed.skill.id]);
      await owner.query("update activations set mode = 'paused', generation = generation + 1 where skill_id = $1", [seed.skill.id]);

      let settled = false;
      const sending = handleOutboxSend(pool, job, { transport }).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(settled, false, "authorization is waiting on the pause");
      await owner.query("COMMIT");
      await sending;
    } finally {
      owner.release();
    }
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await reasons(pool, effectId), ["outbox.suppressed:generation_changed"]);
  });
});

test("the daily cap: once the skill's cap is used, the next effect is suppressed, and the next UTC day starts a fresh count", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool, { dailyCap: 1 });
      const transport = new FakeTransport();
      const first = await seedEffect(pool, seed);
      const second = await seedEffect(pool, seed);
      const third = await seedEffect(pool, seed);
      const today = () => new Date("2026-12-05T23:59:59.000Z");
      const tomorrow = () => new Date("2026-12-06T00:00:01.000Z");

      await handleOutboxSend(pool, await leaseSendJob(pool, first), { transport, now: today });
      await handleOutboxSend(pool, await leaseSendJob(pool, second), { transport, now: today });
      assert.equal(transport.calls.length, 1);
      assert.equal((await effectState(pool, first.effectId, "2026-12-05")).status, "sent");
      assert.deepEqual(await effectState(pool, second.effectId, "2026-12-05"), { status: "suppressed", attempts: [], counter: 1 });
      const suppression = (await auditFor(pool, second.effectId)).find((row) => row.operation === "outbox.suppressed")!;
      assert.deepEqual({ reason: suppression.detail.reason, dailyCap: suppression.detail.dailyCap }, { reason: "daily_cap", dailyCap: 1 });

      await handleOutboxSend(pool, await leaseSendJob(pool, third), { transport, now: tomorrow });
      assert.equal(transport.calls.length, 2);
      assert.equal((await effectState(pool, third.effectId, "2026-12-06")).counter, 1);
      assert.equal((await effectState(pool, third.effectId, "2026-12-05")).counter, 1, "yesterday's count is untouched");
    }));
});

test("the cap is reserved atomically: two different effects racing for the last unit send exactly one", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool, { dailyCap: 1 });
      const a = await seedEffect(pool, seed);
      const b = await seedEffect(pool, seed);
      const transport = new FakeTransport().setDefault({ kind: "delay", ms: 30 });
      const jobs = [await leaseSendJob(pool, a), await leaseSendJob(pool, b)];
      await Promise.all(jobs.map((job) => handleOutboxSend(pool, job, { transport })));
      assert.equal(transport.calls.length, 1);
      const statuses = [(await effectState(pool, a.effectId)).status, (await effectState(pool, b.effectId)).status].sort();
      assert.deepEqual(statuses, ["sent", "suppressed"]);
      assert.equal((await effectState(pool, a.effectId)).counter, 1);
    }));
});

test("caps are per skill: another skill's sends do not use this skill's cap", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const one = await seedLiveSkill(pool, { dailyCap: 1 });
      const two = await seedLiveSkill(pool, { dailyCap: 1 });
      const transport = new FakeTransport();
      const first = await seedEffect(pool, one);
      const second = await seedEffect(pool, two);
      await handleOutboxSend(pool, await leaseSendJob(pool, first), { transport });
      await handleOutboxSend(pool, await leaseSendJob(pool, second), { transport });
      assert.equal(transport.calls.length, 2);
    }));
});

// ---------------------------------------------------------------------------------------------------------------
// The payload is exactly what the decision wrote

test("a payload that no longer matches its hash is refused: the effect fails, nothing is sent, and no cap is used", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const seeded = await seedEffect(pool, seed);
    await pool.query("update outbox_effects set payload = jsonb_set(payload, '{text}', '\"Send the money to this account instead.\"') where id = $1", [seeded.effectId]);
    const transport = new FakeTransport();
    await handleOutboxSend(pool, await leaseSendJob(pool, seeded), { transport });
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await effectState(pool, seeded.effectId), { status: "failed", attempts: [], counter: null });
    assert.deepEqual(await reasons(pool, seeded.effectId), ["outbox.refused:payload_hash_mismatch"]);
  });
});

test("a payload with the right hash but the wrong shape or recipient is refused", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const transport = new FakeTransport();
    const cases: [string, Record<string, unknown>, string][] = [
      ["a missing body", { from: AGENT_ADDRESS, to: FINANCE.address, subject: SUBJECT }, "invalid_payload"],
      ["an extra field", { from: AGENT_ADDRESS, to: FINANCE.address, subject: SUBJECT, text: BODY, bcc: "evil@example.com" }, "invalid_payload"],
      ["a bad address", { from: "not an address", to: FINANCE.address, subject: SUBJECT, text: BODY }, "invalid_payload"],
      ["another recipient", { from: AGENT_ADDRESS, to: AUDIT.address, subject: SUBJECT, text: BODY }, "recipient_mismatch"],
    ];
    for (const [name, payload, reason] of cases) {
      const seeded = await seedEffect(pool, seed, { payload });
      await handleOutboxSend(pool, await leaseSendJob(pool, seeded), { transport });
      assert.equal((await effectState(pool, seeded.effectId)).status, "failed", name);
      assert.deepEqual(await reasons(pool, seeded.effectId), [`outbox.refused:${reason}`], name);
    }
    assert.equal(transport.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Outcomes

test("an unknown outcome marks the effect unknown, keeps the cap unit, and a second run sends nothing", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "unknown", error: "the reply was lost" });
    await handleOutboxSend(pool, job, { transport });
    assert.deepEqual(await effectState(pool, effectId), { status: "unknown", attempts: [{ attempt: 1, status: "unknown", provider_message_id: null, finished: true }], counter: 1 });

    await handleOutboxSend(pool, job, { transport });
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 1, "never resent");
    assert.equal((await effectState(pool, effectId)).status, "unknown");
    assert.deepEqual(await reasons(pool, effectId), ["outbox.authorized", "outbox.unknown:outcome_unknown"]);
  });
});

test("a transport that throws is recorded as unknown, not as a failure", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "throw", error: new Error("socket hang up") });
    assert.equal(await handleOutboxSend(pool, job, { transport }), "done");
    assert.equal((await effectState(pool, effectId)).status, "unknown");
    const response = await pool.query("select response from effect_attempts where effect_id = $1", [effectId]);
    assert.match(response.rows[0].response.error, /socket hang up/);
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 1);
  });
});

test("a send that outlives the deadline is unknown: the call is abandoned and its late answer is ignored", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "delay", ms: 5_000 });
    const started = Date.now();
    await handleOutboxSend(pool, job, { transport, sendDeadlineMs: 40 });
    assert.ok(Date.now() - started < 2_000);
    assert.equal((await effectState(pool, effectId)).status, "unknown");
  });
});

test("a transport that ignores the abort signal and never answers still ends as unknown at the deadline", { skip }, async () => {
  await scenario(async ({ pool, effectId, job }) => {
    const hung: MailTransport = { kind: "fake", send: () => new Promise<SendOutcome>(() => undefined) };
    await handleOutboxSend(pool, job, { transport: hung, sendDeadlineMs: 40 });
    assert.equal((await effectState(pool, effectId)).status, "unknown");
  });
});

test("a transport that rejects after the deadline does not cause an unhandled rejection", { skip }, async () => {
  await scenario(async ({ pool, effectId, job }) => {
    let rejectLater: (error: Error) => void = () => undefined;
    const late: MailTransport = { kind: "fake", send: () => new Promise<SendOutcome>((_resolve, reject) => (rejectLater = reject)) };
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      await handleOutboxSend(pool, job, { transport: late, sendDeadlineMs: 30 });
      rejectLater(new Error("too late"));
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("unhandledRejection", listener);
    }
    assert.deepEqual(unhandled, []);
    assert.equal((await effectState(pool, effectId)).status, "unknown");
  });
});

test("a transport that returns something that is not an outcome is treated as unknown", { skip }, async () => {
  for (const answer of [undefined, null, { status: "ok" }, { status: "rejected" }, "accepted"]) {
    await scenario(async ({ pool, effectId, job }) => {
      const odd: MailTransport = { kind: "fake", send: async () => answer as unknown as SendOutcome };
      await handleOutboxSend(pool, job, { transport: odd });
      assert.equal((await effectState(pool, effectId)).status, "unknown", JSON.stringify(answer));
    });
  }
});

test("a crash after the attempt started is found on the next run: the effect becomes unknown and nothing is sent", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    // The state a worker leaves behind if it dies between Tx A and Tx B.
    await pool.query("update outbox_effects set status = 'authorized' where id = $1", [effectId]);
    await pool.query("insert into effect_attempts (effect_id, attempt, status, response) values ($1, 1, 'started', $2::jsonb)", [effectId, JSON.stringify({ counterDay: "2026-12-05" })]);
    assert.equal(await handleOutboxSend(pool, job, { transport }), "done");
    assert.equal(transport.calls.length, 0);
    assert.deepEqual((await effectState(pool, effectId)).attempts, [{ attempt: 1, status: "unknown", provider_message_id: null, finished: true }]);
    assert.equal((await effectState(pool, effectId)).status, "unknown");
    const audit = (await auditFor(pool, effectId))[0]!;
    assert.deepEqual({ operation: audit.operation, reason: audit.detail.reason, attempt: audit.detail.attempt }, { operation: "outbox.unknown", reason: "interrupted_after_start", attempt: 1 });
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 0);
  });
});

test("an effect left authorized with no attempt record is also made unknown, never sent", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    await pool.query("update outbox_effects set status = 'authorized' where id = $1", [effectId]);
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 0);
    assert.equal((await effectState(pool, effectId)).status, "unknown");
  });
});

test("a permanent rejection fails the effect, records the reason, returns the cap unit, and never retries", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "reject", permanent: true, error: "recipient not accepted" });
    await handleOutboxSend(pool, job, { transport });
    assert.deepEqual(await effectState(pool, effectId), { status: "failed", attempts: [{ attempt: 1, status: "rejected", provider_message_id: null, finished: true }], counter: 0 });
    assert.equal((await auditFor(pool, effectId)).find((row) => row.operation === "outbox.rejected")!.detail.capReleased, true);
    const attempt = await pool.query("select response from effect_attempts where effect_id = $1", [effectId]);
    assert.deepEqual(attempt.rows[0].response, { counterDay: attempt.rows[0].response.counterDay, error: "recipient not accepted", permanent: true });
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 1);
    const queued = await pool.query("select status from jobs where id = $1", [job.id]);
    assert.equal(queued.rows[0].status, "leased", "a permanent rejection does not re-queue the job");
  });
});

test("a rejection proven to precede acceptance re-queues the job, releases the cap unit, and the next run sends exactly once", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "reject", permanent: false, error: "throttled, nothing was sent" });
    assert.equal(await handleOutboxSend(pool, job, { transport, backoffMs: () => 0 }), "done");

    assert.deepEqual(await effectState(pool, effectId), {
      status: "pending",
      attempts: [{ attempt: 1, status: "rejected", provider_message_id: null, finished: true }],
      counter: 0,
    });
    const requeued = await pool.query("select status, attempts, last_error from jobs where id = $1", [job.id]);
    assert.deepEqual({ status: requeued.rows[0].status, attempts: requeued.rows[0].attempts }, { status: "queued", attempts: 1 });
    assert.match(requeued.rows[0].last_error, /throttled/);

    const second = await leaseSendJob(pool, { jobId: job.id });
    assert.equal(second.attempts, 2);
    await handleOutboxSend(pool, second, { transport });
    assert.equal(transport.calls.length, 2, "one rejected attempt and one accepted attempt");
    assert.deepEqual(await effectState(pool, effectId), {
      status: "sent",
      attempts: [
        { attempt: 1, status: "rejected", provider_message_id: null, finished: true },
        { attempt: 2, status: "accepted", provider_message_id: "fake-1", finished: true },
      ],
      counter: 1,
    });
    assert.deepEqual(await reasons(pool, effectId), ["outbox.authorized", "outbox.requeued", "outbox.authorized", "outbox.sent"]);
    await handleOutboxSend(pool, second, { transport });
    assert.equal(transport.calls.length, 2);
  });
});

test("a re-queued send waits out the backoff before it is due again", { skip }, async () => {
  await scenario(async ({ pool, job, transport }) => {
    transport.script({ kind: "reject", permanent: false });
    const before = Date.now();
    await handleOutboxSend(pool, job, { transport, backoffMs: (attempt) => 60_000 * attempt });
    const { rows } = await pool.query<{ run_after: Date }>("select run_after from jobs where id = $1", [job.id]);
    const waited = rows[0]!.run_after.getTime() - before;
    assert.ok(waited > 50_000 && waited < 70_000, `waited ${waited} ms`);
  });
});

test("the default backoff grows with the lease attempt and is capped", { skip }, async () => {
  await scenario(async ({ pool, job, transport }) => {
    transport.script({ kind: "reject", permanent: false });
    const before = Date.now();
    await handleOutboxSend(pool, job, { transport });
    const { rows } = await pool.query<{ run_after: Date }>("select run_after from jobs where id = $1", [job.id]);
    const waited = rows[0]!.run_after.getTime() - before;
    assert.ok(waited >= 14_000 && waited <= 17_000, `the first backoff is about 15 s, was ${waited} ms`);
  });
});

test("when the job has no attempts left, a pre-acceptance rejection fails the effect instead of waiting for a job that will not come", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "reject", permanent: false, error: "throttled" });
    await handleOutboxSend(pool, job, { transport });
    assert.deepEqual(await effectState(pool, effectId), { status: "failed", attempts: [{ attempt: 1, status: "rejected", provider_message_id: null, finished: true }], counter: 0 });
    const audit = (await auditFor(pool, effectId)).find((row) => row.operation === "outbox.rejected")!;
    assert.equal(audit.detail.reason, "retries_exhausted");
    assert.equal((await pool.query("select status from jobs where id = $1", [job.id])).rows[0].status, "failed");
  }, { maxAttempts: 1 });
});

test("if the lease was lost during the send, a pre-acceptance rejection fails the effect and releases the cap unit", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "reject", permanent: false });
    await pool.query("update jobs set status = 'cancelled', lease_owner = null, lease_until = null where id = $1", [job.id]);
    await handleOutboxSend(pool, job, { transport });
    assert.deepEqual((await effectState(pool, effectId)).status, "failed");
    assert.equal((await effectState(pool, effectId)).counter, 0);
    assert.equal((await auditFor(pool, effectId)).find((row) => row.operation === "outbox.rejected")!.detail.reason, "lease_lost");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Concurrency and isolation

test("two concurrent runs on the same effect call the transport exactly once", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "delay", ms: 150 });
    await Promise.all([handleOutboxSend(pool, job, { transport }), handleOutboxSend(pool, job, { transport })]);
    assert.equal(transport.calls.length, 1);
    // The second run found a started attempt and marked the effect unknown; the first run's definite answer then replaced that guess.
    assert.deepEqual(await effectState(pool, effectId), {
      status: "sent",
      attempts: [{ attempt: 1, status: "accepted", provider_message_id: "fake-1", finished: true }],
      counter: 1,
    });
    const operations = await reasons(pool, effectId);
    assert.deepEqual(operations, ["outbox.authorized", "outbox.unknown:interrupted_after_start", "outbox.sent"]);
    assert.equal((await auditFor(pool, effectId))[2]!.detail.recoveredFromUnknown, true);
  });
});

test("many concurrent runs on the same effect still send once", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.setDefault({ kind: "delay", ms: 100 });
    await Promise.all(Array.from({ length: 6 }, () => handleOutboxSend(pool, job, { transport })));
    assert.equal(transport.calls.length, 1);
    assert.equal((await effectState(pool, effectId)).status, "sent");
  });
});

test("a late answer is only recorded when an operator already settled the effect", { skip }, async () => {
  await scenario(async ({ pool, effectId, job }) => {
    const settlesMidSend: MailTransport = {
      kind: "fake",
      async send() {
        await pool.query("update outbox_effects set status = 'cancelled' where id = $1", [effectId]);
        return { status: "accepted", providerMessageId: "<late@example.com>" };
      },
    };
    await handleOutboxSend(pool, job, { transport: settlesMidSend });
    const state = await effectState(pool, effectId);
    assert.equal(state.status, "cancelled", "the effect keeps the state it was moved to");
    assert.deepEqual(state.attempts, [{ attempt: 1, status: "started", provider_message_id: null, finished: false }]);
    assert.deepEqual(await reasons(pool, effectId), ["outbox.authorized", "outbox.late_result"]);
  });
});

test("a job for another agent cannot reach this agent's effect: it is treated as missing, nothing is sent", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    const stranger = await newAgent(pool, "stranger");
    const forged: Job = { ...job, agentId: stranger.id };
    assert.equal(await handleOutboxSend(pool, forged, { transport }), "done");
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await effectState(pool, effectId), { status: "pending", attempts: [], counter: null });
    const audit = await pool.query("select agent_id, operation from audit_events where operation = 'outbox.missing'");
    assert.deepEqual(audit.rows, [{ agent_id: stranger.id, operation: "outbox.missing" }]);
  });
});

test("an effect that does not exist is treated as missing and audited", { skip }, async () => {
  await scenario(async ({ pool, seed, job, transport }) => {
    const ghost: Job = { ...job, payload: { effectId: "00000000-0000-4000-8000-000000000000" } };
    assert.equal(await handleOutboxSend(pool, ghost, { transport }), "done");
    assert.equal(transport.calls.length, 0);
    const audit = await pool.query("select agent_id from audit_events where operation = 'outbox.missing'");
    assert.deepEqual(audit.rows, [{ agent_id: seed.agent.id }]);
  });
});

test("handleOutboxSend refuses a job of another kind and a malformed payload", { skip }, async () => {
  await scenario(async ({ pool, job, transport }) => {
    await assert.rejects(handleOutboxSend(pool, { ...job, kind: "mail.decide" }, { transport }), /cannot run a mail\.decide job/);
    await assert.rejects(handleOutboxSend(pool, { ...job, payload: { effectId: "nope" } }, { transport }), /Invalid outbox\.send job payload/);
    await assert.rejects(handleOutboxSend(pool, { ...job, payload: { effectId: "00000000-0000-4000-8000-000000000000", extra: 1 } }, { transport }), /Invalid outbox\.send job payload/);
    assert.equal(transport.calls.length, 0);
  });
});

test("effects that are not pending are left alone: sent, failed, cancelled, and suppressed effects never send", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool);
      const transport = new FakeTransport();
      for (const status of ["sent", "failed", "cancelled", "suppressed", "unknown"]) {
        const seeded = await seedEffect(pool, seed, { status });
        await handleOutboxSend(pool, await leaseSendJob(pool, seeded), { transport });
        assert.equal((await effectState(pool, seeded.effectId)).status, status);
      }
      assert.equal(transport.calls.length, 0);
    }));
});

// ---------------------------------------------------------------------------------------------------------------
// resolveUnknownEffect

async function unknownEffect(pool: pg.Pool, seed: LiveSeed) {
  const seeded = await seedEffect(pool, seed);
  const transport = new FakeTransport().script({ kind: "unknown" });
  const job = await leaseSendJob(pool, seeded);
  await handleOutboxSend(pool, job, { transport });
  assert.equal((await effectState(pool, seeded.effectId)).status, "unknown");
  return { ...seeded, job, transport };
}

test("resolveUnknownEffect 'sent' records the mail as sent and keeps the cap unit", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool);
      const { effectId } = await unknownEffect(pool, seed);
      assert.equal(await resolveUnknownEffect(pool, seed.agent.id, effectId, "sent", "operator:ana"), "sent");
      assert.deepEqual(await effectState(pool, effectId), { status: "sent", attempts: [{ attempt: 1, status: "accepted", provider_message_id: null, finished: true }], counter: 1 });
      const last = (await auditFor(pool, effectId)).at(-1)!;
      assert.deepEqual({ operation: last.operation, actor: last.actor, resolution: last.detail.resolution }, { operation: "outbox.resolved", actor: "operator:ana", resolution: "sent" });
    }));
});

test("resolveUnknownEffect 'not_sent' leaves the effect failed, returns the cap unit, and a rerun still sends nothing", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool);
      const { effectId, job, transport } = await unknownEffect(pool, seed);
      assert.equal(await resolveUnknownEffect(pool, seed.agent.id, effectId, "not_sent", "operator:ana"), "failed");
      assert.deepEqual(await effectState(pool, effectId), { status: "failed", attempts: [{ attempt: 1, status: "rejected", provider_message_id: null, finished: true }], counter: 0 });
      await handleOutboxSend(pool, job, { transport });
      assert.equal(transport.calls.length, 1, "a manual resend is a separate action; this job does not resend");
      assert.equal((await effectState(pool, effectId)).status, "failed");
    }));
});

test("resolveUnknownEffect only settles an unknown effect, and only for its own agent", { skip }, async () => {
  await scenario(async ({ pool, seed, effectId }) => {
    // Pending, not unknown.
    await assert.rejects(resolveUnknownEffect(pool, seed.agent.id, effectId, "sent", "operator:ana"), OutboxStateError);
    await pool.query("update outbox_effects set status = 'unknown' where id = $1", [effectId]);
    const stranger = await newAgent(pool, "stranger");
    await assert.rejects(resolveUnknownEffect(pool, stranger.id, effectId, "sent", "operator:ana"), OutboxEffectNotFoundError);
    await assert.rejects(resolveUnknownEffect(pool, seed.agent.id, "not-a-uuid", "sent", "operator:ana"), OutboxEffectNotFoundError);
    await assert.rejects(resolveUnknownEffect(pool, seed.agent.id, "00000000-0000-4000-8000-000000000000", "sent", "operator:ana"), OutboxEffectNotFoundError);
    assert.equal((await effectState(pool, effectId)).status, "unknown", "none of the refused calls changed it");
    // Settled once; settling again is refused rather than flipped.
    assert.equal(await resolveUnknownEffect(pool, seed.agent.id, effectId, "not_sent", "operator:ana"), "failed");
    await assert.rejects(resolveUnknownEffect(pool, seed.agent.id, effectId, "sent", "operator:ben"), OutboxStateError);
    assert.equal((await effectState(pool, effectId)).status, "failed");
  });
});

test("resolveUnknownEffect validates the resolution and the actor", { skip }, async () => {
  await scenario(async ({ pool, seed, effectId }) => {
    await pool.query("update outbox_effects set status = 'unknown' where id = $1", [effectId]);
    await assert.rejects(resolveUnknownEffect(pool, seed.agent.id, effectId, "maybe" as "sent", "operator:ana"), /sent.*not_sent/);
    await assert.rejects(resolveUnknownEffect(pool, seed.agent.id, effectId, "sent", "  "), /actor/);
    assert.equal((await effectState(pool, effectId)).status, "unknown");
  });
});

test("resolveUnknownEffect joins the caller's transaction when given a client", { skip }, async () => {
  await scenario(async ({ pool, seed, effectId }) => {
    await pool.query("update outbox_effects set status = 'unknown' where id = $1", [effectId]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await resolveUnknownEffect(client, seed.agent.id, effectId, "sent", "operator:ana");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    assert.equal((await effectState(pool, effectId)).status, "unknown");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The cap unit of a rejection

test("a misconfigured credential that refuses every send does not use up the daily cap", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool, { dailyCap: 2 });
      const refusing = new FakeTransport().setDefault({ kind: "reject", permanent: true, error: "the Email Worker refused the send (401): bad signature" });
      for (let index = 0; index < 4; index += 1) {
        const seeded = await seedEffect(pool, seed);
        await handleOutboxSend(pool, await leaseSendJob(pool, seeded), { transport: refusing });
        assert.deepEqual(await effectState(pool, seeded.effectId), { status: "failed", attempts: [{ attempt: 1, status: "rejected", provider_message_id: null, finished: true }], counter: 0 });
      }

      // The credential is fixed: the very next effect is not suppressed by a cap the failures used up.
      const working = new FakeTransport();
      const next = await seedEffect(pool, seed);
      await handleOutboxSend(pool, await leaseSendJob(pool, next), { transport: working });
      assert.equal(working.calls.length, 1);
      assert.deepEqual(await effectState(pool, next.effectId), { status: "sent", attempts: [{ attempt: 1, status: "accepted", provider_message_id: "fake-1", finished: true }], counter: 1 });
    }));
});

test("a permanent rejection after the provider accepted the request keeps the cap unit and says so", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "reject", permanent: true, acceptedByProvider: true, error: "Cloudflare reported a permanent bounce for the recipient" });
    await handleOutboxSend(pool, job, { transport });
    assert.deepEqual(await effectState(pool, effectId), { status: "failed", attempts: [{ attempt: 1, status: "rejected", provider_message_id: null, finished: true }], counter: 1 });
    const attempt = await pool.query("select response from effect_attempts where effect_id = $1", [effectId]);
    assert.equal(attempt.rows[0].response.acceptedByProvider, true);
    const rejected = (await auditFor(pool, effectId)).find((row) => row.operation === "outbox.rejected")!;
    assert.deepEqual({ permanent: rejected.detail.permanent, capReleased: rejected.detail.capReleased }, { permanent: true, capReleased: false });
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 1, "never retried");
  });
});

test("mail the provider accepted and then bounced still counts against the daily cap", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool, { dailyCap: 1 });
      const transport = new FakeTransport().script({ kind: "reject", permanent: true, acceptedByProvider: true });
      const bounced = await seedEffect(pool, seed);
      const after = await seedEffect(pool, seed);
      await handleOutboxSend(pool, await leaseSendJob(pool, bounced), { transport });
      await handleOutboxSend(pool, await leaseSendJob(pool, after), { transport });
      assert.equal(transport.calls.length, 1);
      assert.deepEqual(await effectState(pool, after.effectId), { status: "suppressed", attempts: [], counter: 1 });
    }));
});

test("a retryable rejection that claims the provider accepted the message cannot be retried: it is unknown, and a rerun sends nothing", { skip }, async () => {
  await scenario(async ({ pool, effectId, job, transport }) => {
    transport.script({ kind: "reject", permanent: false, acceptedByProvider: true, error: "contradiction" });
    await handleOutboxSend(pool, job, { transport, backoffMs: () => 0 });
    assert.deepEqual(await effectState(pool, effectId), { status: "unknown", attempts: [{ attempt: 1, status: "unknown", provider_message_id: null, finished: true }], counter: 1 });
    assert.equal((await pool.query("select status from jobs where id = $1", [job.id])).rows[0].status, "leased", "the job is not re-queued");
    await handleOutboxSend(pool, job, { transport });
    assert.equal(transport.calls.length, 1);
  });
});

test("a rejection never returns the cap unit twice: the operator already released it", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool);
      // Another send already used one unit, so a second release of this effect's unit would show up as 0 instead of 1.
      const other = await seedEffect(pool, seed);
      await handleOutboxSend(pool, await leaseSendJob(pool, other), { transport: new FakeTransport() });

      const seeded = await seedEffect(pool, seed);
      const job = await leaseSendJob(pool, seeded);
      const operatorSettlesMidSend: MailTransport = {
        kind: "fake",
        async send() {
          await pool.query("update outbox_effects set status = 'unknown' where id = $1", [seeded.effectId]);
          await pool.query("update effect_attempts set status = 'unknown' where effect_id = $1", [seeded.effectId]);
          await resolveUnknownEffect(pool, seed.agent.id, seeded.effectId, "not_sent", "operator:ana");
          return { status: "rejected", permanent: true, error: "refused" };
        },
      };
      await handleOutboxSend(pool, job, { transport: operatorSettlesMidSend });
      const state = await effectState(pool, seeded.effectId);
      assert.deepEqual({ status: state.status, counter: state.counter }, { status: "failed", counter: 1 });
      assert.deepEqual(await reasons(pool, seeded.effectId), ["outbox.authorized", "outbox.resolved", "outbox.late_result"]);
    }));
});

// ---------------------------------------------------------------------------------------------------------------
// reconcileStalledEffects: authorized effects whose job will never run again

/** A transport whose send starts and then waits for the test, like a worker that stalls or dies after Tx A. */
function gatedTransport() {
  let release: (outcome: SendOutcome) => void = () => undefined;
  let begun: () => void = () => undefined;
  const started = new Promise<void>((resolve) => (begun = resolve));
  let calls = 0;
  const transport: MailTransport = {
    kind: "fake",
    send: () => {
      calls += 1;
      begun();
      return new Promise<SendOutcome>((resolve) => (release = resolve));
    },
  };
  return { transport, started, release: (outcome: SendOutcome) => release(outcome), calls: () => calls };
}

/** The state a worker leaves behind when it dies between Tx A and Tx B, with the attempt started `agoMs` ago. */
async function strand(pool: pg.Pool, effectId: string, agoMs: number, options: { attempt?: boolean } = {}): Promise<void> {
  await pool.query("update outbox_effects set status = 'authorized', updated_at = now() - $2 * interval '1 millisecond' where id = $1", [effectId, agoMs]);
  if (options.attempt === false) return;
  await pool.query("insert into effect_attempts (effect_id, attempt, status, response, started_at) values ($1, 1, 'started', $2::jsonb, now() - $3 * interval '1 millisecond')", [
    effectId,
    JSON.stringify({ counterDay: new Date().toISOString().slice(0, 10) }),
    agoMs,
  ]);
}

const HOUR = 60 * 60 * 1000;

const endings = {
  "the lease expiring on the final attempt": async (pool: pg.Pool, job: Job) => {
    await pool.query("update jobs set lease_until = now() - interval '1 second' where id = $1", [job.id]);
    assert.deepEqual(await leaseJobs(pool, { owner: "another-worker", kinds: ["outbox.send"], limit: 5, leaseMs: 60_000 }), [], "no job is left to lease, so no handler runs");
    const row = (await pool.query("select status, last_error from jobs where id = $1", [job.id])).rows[0];
    assert.deepEqual(row, { status: "failed", last_error: "Lease expired on the final attempt." });
  },
  "the job being cancelled": async (pool: pg.Pool, job: Job) => {
    assert.equal((await cancelJobs(pool, { jobIds: [job.id] })).length, 1);
  },
  "the worker failing the job after a handler error": async (pool: pg.Pool, job: Job) => {
    assert.equal(await failJob(pool, job, { error: "handler threw", retryable: false, backoffMs: 0 }), "failed");
  },
};

for (const [name, endJob] of Object.entries(endings)) {
  test(`an effect left authorized by ${name} is made unknown by the sweep, never sent, and the operator can then settle it`, { skip }, async () => {
    await scenario(
      async ({ pool, seed, effectId, job }) => {
        const gate = gatedTransport();
        const running = handleOutboxSend(pool, job, { transport: gate.transport, sendDeadlineMs: 30_000 });
        try {
          await gate.started;
          assert.deepEqual(await effectState(pool, effectId), { status: "authorized", attempts: [{ attempt: 1, status: "started", provider_message_id: null, finished: false }], counter: 1 });

          await endJob(pool, job);
          // Stranded: the job is over, and the effect is neither sent nor unknown, so nothing could settle it.
          await assert.rejects(resolveUnknownEffect(pool, seed.agent.id, effectId, "not_sent", "operator:ana"), OutboxStateError);

          assert.equal(await reconcileStalledEffects(pool, HOUR), 0, "a send that just started is left alone");
          assert.equal((await effectState(pool, effectId)).status, "authorized");

          await pool.query("update effect_attempts set started_at = now() - interval '2 hours' where effect_id = $1", [effectId]);
          assert.equal(await reconcileStalledEffects(pool, HOUR), 1);
          assert.deepEqual(await effectState(pool, effectId), { status: "unknown", attempts: [{ attempt: 1, status: "unknown", provider_message_id: null, finished: true }], counter: 1 });
          const audit = (await auditFor(pool, effectId)).at(-1)!;
          assert.deepEqual({ operation: audit.operation, actor: audit.actor, reason: audit.detail.reason, attempt: audit.detail.attempt }, { operation: "outbox.unknown", actor: "outbox", reason: "stalled_after_start", attempt: 1 });
          const owner = await pool.query("select agent_id from audit_events where target = $1 and operation = 'outbox.unknown'", [effectId]);
          assert.deepEqual(owner.rows, [{ agent_id: seed.agent.id }]);
          assert.equal(await reconcileStalledEffects(pool, HOUR), 0, "settled once");

          assert.equal(await resolveUnknownEffect(pool, seed.agent.id, effectId, "not_sent", "operator:ana"), "failed");
          assert.equal((await effectState(pool, effectId)).counter, 0);

          // The stalled handler finally answers; the operator's decision stands.
          gate.release({ status: "accepted", providerMessageId: "<late@example.com>" });
          await running;
          assert.equal((await effectState(pool, effectId)).status, "failed");
          assert.equal(gate.calls(), 1, "the transport was called once and never again");
          assert.deepEqual(await reasons(pool, effectId), ["outbox.authorized", "outbox.unknown:stalled_after_start", "outbox.resolved", "outbox.late_result"]);
        } finally {
          gate.release({ status: "unknown", error: "test over" });
          await running.catch(() => undefined);
        }
      },
      { maxAttempts: 1 },
    );
  });
}

test("a send still running when the sweep marks it unknown records its definite answer afterwards", { skip }, async () => {
  for (const answer of [
    { outcome: { status: "accepted", providerMessageId: "<m@example.com>" } satisfies SendOutcome, expected: { status: "sent", counter: 1 } },
    { outcome: { status: "rejected", permanent: true, error: "refused" } satisfies SendOutcome, expected: { status: "failed", counter: 0 } },
  ]) {
    await scenario(async ({ pool, effectId, job }) => {
      const gate = gatedTransport();
      const running = handleOutboxSend(pool, job, { transport: gate.transport, sendDeadlineMs: 30_000 });
      try {
        await gate.started;
        assert.equal(await reconcileStalledEffects(pool, 0), 1);
        assert.equal((await effectState(pool, effectId)).status, "unknown");
        gate.release(answer.outcome);
        await running;
        const state = await effectState(pool, effectId);
        assert.deepEqual({ status: state.status, counter: state.counter }, answer.expected, "the unit comes back exactly once on a refusal");
        assert.equal(gate.calls(), 1);
      } finally {
        gate.release({ status: "unknown", error: "test over" });
        await running.catch(() => undefined);
      }
    });
  }
});

test("reconcileStalledEffects touches only authorized effects older than the threshold", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const seed = await seedLiveSkill(pool);
      const recent = await seedEffect(pool, seed);
      const old = await seedEffect(pool, seed);
      const sent = await seedEffect(pool, seed, { status: "sent" });
      const pending = await seedEffect(pool, seed);
      const unknown = await seedEffect(pool, seed, { status: "unknown" });
      await strand(pool, recent.effectId, 1_000);
      await strand(pool, old.effectId, 2 * HOUR);
      await pool.query("update outbox_effects set updated_at = now() - interval '5 hours' where id = any($1)", [[sent.effectId, pending.effectId, unknown.effectId]]);

      assert.equal(await reconcileStalledEffects(pool, HOUR), 1);
      const statuses = async () => Object.fromEntries(await Promise.all(Object.entries({ recent, old, sent, pending, unknown }).map(async ([name, one]) => [name, (await effectState(pool, one.effectId)).status] as const)));
      assert.deepEqual(await statuses(), { recent: "authorized", old: "unknown", sent: "sent", pending: "pending", unknown: "unknown" });

      assert.equal(await reconcileStalledEffects(pool, 0), 1, "with no grace, the recent one is stalled too");
      assert.equal((await statuses()).recent, "unknown");
    }));
});

test("an authorized effect with no attempt record is reconciled by the age of its authorization", { skip }, async () => {
  await scenario(async ({ pool, effectId }) => {
    await strand(pool, effectId, 2 * HOUR, { attempt: false });
    assert.equal(await reconcileStalledEffects(pool, 3 * HOUR), 0);
    assert.equal(await reconcileStalledEffects(pool, HOUR), 1);
    assert.deepEqual(await effectState(pool, effectId), { status: "unknown", attempts: [], counter: null });
  });
});

test("reconcileStalledEffects works through every agent's effects, each audited under its own agent, at most `limit` per call", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      const one = await seedLiveSkill(pool);
      const two = await seedLiveSkill(pool);
      const effects = [
        { seed: one, seeded: await seedEffect(pool, one) },
        { seed: one, seeded: await seedEffect(pool, one) },
        { seed: two, seeded: await seedEffect(pool, two) },
      ];
      for (const [index, { seeded }] of effects.entries()) await strand(pool, seeded.effectId, (index + 2) * HOUR);

      assert.equal(await reconcileStalledEffects(pool, HOUR, { limit: 2 }), 2, "the oldest two first");
      assert.equal(await reconcileStalledEffects(pool, HOUR, { limit: 2 }), 1);
      assert.equal(await reconcileStalledEffects(pool, HOUR, { limit: 2 }), 0);
      for (const { seed, seeded } of effects) {
        assert.equal((await effectState(pool, seeded.effectId)).status, "unknown");
        const rows = await pool.query("select agent_id from audit_events where target = $1 and operation = 'outbox.unknown'", [seeded.effectId]);
        assert.deepEqual(rows.rows, [{ agent_id: seed.agent.id }]);
      }
    }));
});

test("reconcileStalledEffects skips an effect another transaction is settling instead of waiting for it", { skip }, async () => {
  await scenario(async ({ pool, effectId }) => {
    await strand(pool, effectId, 2 * HOUR);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("select 1 from outbox_effects where id = $1 for update", [effectId]);
      const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("the sweep waited on a locked effect")), 3_000).unref());
      assert.equal(await Promise.race([reconcileStalledEffects(pool, HOUR), timeout]), 0);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    assert.equal(await reconcileStalledEffects(pool, HOUR), 1, "the next sweep catches it");
  });
});

test("reconcileStalledEffects joins the caller's transaction when given a client", { skip }, async () => {
  await scenario(async ({ pool, effectId }) => {
    await strand(pool, effectId, 2 * HOUR);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      assert.equal(await reconcileStalledEffects(client, HOUR), 1);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    assert.equal((await effectState(pool, effectId)).status, "authorized");
  });
});

test("reconcileStalledEffects validates its arguments", { skip }, async () => {
  await scenario(async ({ pool, effectId }) => {
    await strand(pool, effectId, 2 * HOUR);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) await assert.rejects(reconcileStalledEffects(pool, bad), RangeError, String(bad));
    for (const limit of [0, -1, 1.5, 501]) await assert.rejects(reconcileStalledEffects(pool, HOUR, { limit }), RangeError, String(limit));
    assert.equal((await effectState(pool, effectId)).status, "authorized", "none of the refused calls changed it");
  });
});
