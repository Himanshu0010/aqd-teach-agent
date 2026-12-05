import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import {
  ActivationError,
  BindingNotFoundError,
  disableBinding,
  enrollBinding,
  enrollmentCode,
  EnrollmentProofError,
  FeedAlreadyEnrolledError,
  getActivation,
  listBindings,
  resolveBinding,
  setActivation,
  type Activation,
  type SetActivationInput,
} from "../lib/platform/activations";
import { syncLegacySkills } from "../lib/platform/agents";
import { SkillNotFoundError } from "../lib/platform/skills";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { approveRun, AUDIT, captureTestMessage, FINANCE, seedApproved, seedReviewedRun, type CapturedTestMessage } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const SHARED = "agent@agents.example.com";

async function withSharedAddress<T>(address: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.AQD_AGENT_EMAIL_ADDRESS;
  if (address === undefined) delete process.env.AQD_AGENT_EMAIL_ADDRESS;
  else process.env.AQD_AGENT_EMAIL_ADDRESS = address;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.AQD_AGENT_EMAIL_ADDRESS;
    else process.env.AQD_AGENT_EMAIL_ADDRESS = previous;
  }
}

type Seed = Awaited<ReturnType<typeof seedApproved>>;

const activate = (seed: Pick<Seed, "agent" | "skill" | "version">, overrides: Partial<SetActivationInput> = {}) => ({
  agentId: seed.agent.id,
  skillId: seed.skill.id,
  versionId: seed.version.id,
  mode: "shadow" as const,
  actor: "owner:test",
  ...overrides,
});

/** Enrollment input for a test message that arrived through `identity`, carrying the skill's enrollment code. */
const enroll = async (pool: pg.Pool, seed: Pick<Seed, "agent" | "skill">, identity = "list:invoices.example.com", options: CapturedTestMessage = {}) => ({
  agentId: seed.agent.id,
  skillId: seed.skill.id,
  eventId: await captureTestMessage(pool, seed, { sourceIdentity: identity, sharedAddress: SHARED, ...options }),
});

const auditCount = async (pool: pg.Pool, operation: string) =>
  (await pool.query("select count(*)::int as n from audit_events where operation = $1", [operation])).rows[0].n as number;

// ---------------------------------------------------------------------------------------------------------------
// setActivation: creating and changing

test("setActivation creates a shadow activation at generation 1 and audits it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const seed = await seedApproved(pool);
      assert.equal(await getActivation(pool, seed.agent.id, seed.skill.id), null);
      const created = await setActivation(pool, activate(seed));
      assert.equal(created.skillId, seed.skill.id);
      assert.equal(created.agentId, seed.agent.id);
      assert.equal(created.versionId, seed.version.id);
      assert.equal(created.mode, "shadow");
      assert.equal(created.generation, 1);
      assert.deepEqual(created.allowedRecipients, []);
      assert.equal(created.dailyCap, 10);
      assert.equal(created.updatedBy, "owner:test");
      assert.deepEqual(await getActivation(pool, seed.agent.id, seed.skill.id), created);

      const events = await pool.query("select agent_id, actor, target, detail from audit_events where operation = 'activation.set'");
      assert.equal(events.rows.length, 1);
      assert.equal(events.rows[0].target, seed.skill.id);
      assert.deepEqual(events.rows[0].detail, {
        mode: "shadow", versionId: seed.version.id, generation: 1, allowedRecipients: [], dailyCap: 10, previous: null,
      });
    });
  });
});

test("every change to mode, version, recipients, or cap increments the generation; a repeat does not", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const seed = await seedApproved(pool, { recipients: [FINANCE, AUDIT] });
      const generationAfter = async (overrides: Partial<SetActivationInput>): Promise<Activation> => setActivation(pool, activate(seed, overrides));

      assert.equal((await generationAfter({})).generation, 1);
      assert.equal((await generationAfter({})).generation, 1, "saving the same shadow configuration again is a no-op");
      const live = await generationAfter({ mode: "live", allowedRecipients: ["finance@example.com"] });
      assert.deepEqual([live.mode, live.generation], ["live", 2]);
      assert.equal((await generationAfter({ mode: "live", allowedRecipients: ["FINANCE@example.com"] })).generation, 2, "the same recipients in another case are the same configuration");
      assert.equal((await generationAfter({ mode: "live", allowedRecipients: ["finance@example.com", "audit@example.com"] })).generation, 3, "recipients changed");
      assert.equal((await generationAfter({ mode: "live", allowedRecipients: ["audit@example.com", "finance@example.com"], dailyCap: 25 })).generation, 4, "cap changed");
      const paused = await generationAfter({ mode: "paused" });
      assert.deepEqual([paused.mode, paused.generation], ["paused", 5]);
      assert.deepEqual(paused.allowedRecipients, ["audit@example.com", "finance@example.com"], "pausing keeps the confirmed recipients");
      assert.equal(paused.dailyCap, 25, "pausing keeps the cap");
      assert.equal((await generationAfter({ mode: "paused" })).generation, 5);

      const events = await pool.query("select detail from audit_events where operation = 'activation.set' order by created_at");
      assert.equal(events.rows.length, 5, "only real changes are audited");
      assert.deepEqual(events.rows[4].detail.previous, { mode: "live", versionId: seed.version.id, generation: 4 });
    });
  });
});

test("setActivation normalizes recipients to sorted, lowercase, distinct addresses", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const seed = await seedApproved(pool, { recipients: [FINANCE, AUDIT] });
      const live = await setActivation(pool, activate(seed, { mode: "live", allowedRecipients: [" Finance@Example.com", "audit@example.com", "finance@example.com"] }));
      assert.deepEqual(live.allowedRecipients, ["audit@example.com", "finance@example.com"]);
    });
  });
});

test("setActivation can move an activation to another approved version of the skill", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const first = await seedApproved(pool);
      const run = await seedReviewedRun(pool, first.agent, { skill: first.skill, recipients: [FINANCE, AUDIT] });
      const second = await approveRun(pool, first.agent, run);
      assert.equal(second.version, 2);

      await setActivation(pool, activate(first));
      const moved = await setActivation(pool, activate(first, { versionId: second.id }));
      assert.deepEqual([moved.versionId, moved.generation], [second.id, 2]);
      const live = await setActivation(pool, activate(first, { versionId: second.id, mode: "live", allowedRecipients: ["audit@example.com"] }));
      assert.equal(live.generation, 3);
      await assert.rejects(
        setActivation(pool, activate(first, { versionId: first.version.id, mode: "live", allowedRecipients: ["audit@example.com"] })),
        (error) => error instanceof ActivationError && /Version 1 did not approve audit@example\.com/.test(error.message),
        "version 1 never approved the audit address",
      );
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// setActivation: validation

test("going live requires confirmed recipients that the version approved", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const seed = await seedApproved(pool);
      await assert.rejects(setActivation(pool, activate(seed, { mode: "live" })), (error) => error instanceof ActivationError && /requires the allowed recipients to be confirmed/.test(error.message));
      await assert.rejects(setActivation(pool, activate(seed, { mode: "live", allowedRecipients: [] })), ActivationError);
      await assert.rejects(
        setActivation(pool, activate(seed, { mode: "live", allowedRecipients: ["finance@example.com", "stranger@elsewhere.com"] })),
        (error) => error instanceof ActivationError && /Version 1 did not approve stranger@elsewhere\.com as a recipient/.test(error.message),
      );
      await assert.rejects(setActivation(pool, activate(seed, { mode: "shadow", allowedRecipients: ["stranger@elsewhere.com"] })), ActivationError, "provided recipients are checked in every mode");
      await assert.rejects(setActivation(pool, activate(seed, { mode: "live", allowedRecipients: ["not an address"] })), /Invalid email/);
      assert.equal(await getActivation(pool, seed.agent.id, seed.skill.id), null, "nothing was created");
      assert.equal(await auditCount(pool, "activation.set"), 0);

      const live = await setActivation(pool, activate(seed, { mode: "live", allowedRecipients: ["FINANCE@EXAMPLE.COM"] }));
      assert.deepEqual(live.allowedRecipients, ["finance@example.com"]);
    });
  });
});

test("a paused or shadow activation keeps working when its kept recipients are no longer approved", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const seed = await seedApproved(pool);
      await setActivation(pool, activate(seed, { mode: "live", allowedRecipients: ["finance@example.com"] }));
      await pool.query("update activations set allowed_recipients = '{old@gone.example}', mode = 'shadow' where skill_id = $1", [seed.skill.id]);
      const paused = await setActivation(pool, activate(seed, { mode: "paused" }));
      assert.equal(paused.mode, "paused", "pausing must always be possible");
      assert.deepEqual(paused.allowedRecipients, ["old@gone.example"]);
    });
  });
});

test("a live activation never targets the shared agent address", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const shared = { id: "agent-inbox", address: SHARED, label: "Agent inbox", source: "owner" as const };
    const seed = await seedApproved(pool, { recipients: [shared, FINANCE] });
    await withSharedAddress(SHARED.toUpperCase(), async () => {
      await assert.rejects(
        setActivation(pool, activate(seed, { mode: "live", allowedRecipients: [SHARED] })),
        (error) => error instanceof ActivationError && /agent@agents\.example\.com is the shared agent address/.test(error.message),
      );
      assert.equal((await setActivation(pool, activate(seed, { mode: "live", allowedRecipients: ["finance@example.com"] }))).mode, "live");
    });
    await withSharedAddress(undefined, async () => {
      await setActivation(pool, activate(seed, { mode: "paused" }));
      await enrollBinding(pool, await enroll(pool, seed), "owner:test");
      await assert.rejects(
        setActivation(pool, activate(seed, { mode: "live", allowedRecipients: [SHARED] })),
        (error) => error instanceof ActivationError && /shared agent address/.test(error.message),
        "the address a feed is enrolled at counts even when the environment does not name it",
      );
    });
  });
});

test("setActivation requires the version to be an approved version of this skill and agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const mine = await seedApproved(pool);
      const otherSkill = await seedApproved(pool, { agent: mine.agent, title: "Second skill" });
      const stranger = await seedApproved(pool);
      for (const versionId of [otherSkill.version.id, stranger.version.id, randomUUID(), "not-a-uuid"]) {
        await assert.rejects(
          setActivation(pool, activate(mine, { versionId })),
          (error) => error instanceof ActivationError && /not an approved version of this skill/.test(error.message),
          versionId,
        );
      }
      assert.equal(await getActivation(pool, mine.agent.id, mine.skill.id), null);
    });
  });
});

test("setActivation validates mode, cap, and actor", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    await assert.rejects(setActivation(pool, activate(seed, { mode: "armed" as never })));
    for (const dailyCap of [0, 101, 1.5, Number.NaN]) await assert.rejects(setActivation(pool, activate(seed, { dailyCap })), String(dailyCap));
    await assert.rejects(setActivation(pool, activate(seed, { actor: " " })), /needs an actor/);
    assert.equal(await getActivation(pool, seed.agent.id, seed.skill.id), null);
    assert.equal((await setActivation(pool, activate(seed, { dailyCap: 100 }))).dailyCap, 100);
  });
});

test("simultaneous first activations of one skill produce one activation", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const seed = await seedApproved(pool);
      const results = await Promise.all(Array.from({ length: 6 }, () => setActivation(pool, activate(seed))));
      assert.deepEqual(new Set(results.map((activation) => activation.generation)), new Set([1]));
      assert.equal((await pool.query("select count(*)::int as n from activations")).rows[0].n, 1);
      assert.equal(await auditCount(pool, "activation.set"), 1);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Owner isolation (activations)

test("one agent cannot read or change another agent's activation", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const alice = await seedApproved(pool);
      const bob = await seedApproved(pool);
      await setActivation(pool, activate(alice));

      assert.equal(await getActivation(pool, bob.agent.id, alice.skill.id), null);
      assert.equal(await getActivation(pool, alice.agent.id, "not-a-uuid"), null);
      await assert.rejects(setActivation(pool, { ...activate(alice), agentId: bob.agent.id, actor: "owner:bob" }), SkillNotFoundError);
      await assert.rejects(setActivation(pool, { ...activate(alice), agentId: bob.agent.id, mode: "paused", actor: "owner:bob" }), SkillNotFoundError);
      await assert.rejects(setActivation(pool, { ...activate(alice), skillId: "not-a-uuid" }), SkillNotFoundError);
      assert.equal((await getActivation(pool, alice.agent.id, alice.skill.id))!.mode, "shadow");
    });
  });
});

test("a browser skill cannot be activated", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const [legacy] = await syncLegacySkills(pool, seed.agent.id, [{ id: "proc-1", title: "Browser task", goal: "Do it." }]);
    await assert.rejects(setActivation(pool, activate(seed, { skillId: legacy!.id })), SkillNotFoundError);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Bindings

test("enrollmentCode is stable, opaque, and specific to one agent and skill", async () => {
  await withTestSchema(async (pool) => {
    const first = await seedApproved(pool);
    const second = await seedApproved(pool, { agent: first.agent, title: "Another skill" });
    const other = await seedApproved(pool);
    const code = enrollmentCode(first.agent.id, first.skill.id);
    assert.match(code, /^aqd-enroll-[0-9a-f]{24}$/);
    assert.equal(enrollmentCode(first.agent.id, first.skill.id), code);
    assert.notEqual(enrollmentCode(second.agent.id, second.skill.id), code, "another skill of the same agent");
    assert.notEqual(enrollmentCode(other.agent.id, other.skill.id), code, "another agent");
    assert.doesNotMatch(code, new RegExp(first.skill.id.slice(0, 8)), "the ids themselves are not in it");
  });
});

test("enrollBinding enrolls the identity the captured message authenticated as and writes the proof itself", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const input = await enroll(pool, seed, "list:invoices.example.com", { sharedAddress: " Agent@Agents.Example.com " });
    const binding = await enrollBinding(pool, input, "owner:test");
    assert.equal(binding.agentId, seed.agent.id);
    assert.equal(binding.skillId, seed.skill.id);
    assert.equal(binding.sharedAddress, SHARED, "the address the message was delivered to, normalized");
    assert.equal(binding.sourceIdentity, "list:invoices.example.com");
    assert.equal(binding.sourceKind, "list");
    assert.equal(binding.enabled, true);
    const received = (await pool.query("select received_at from inbound_events where id = $1", [input.eventId])).rows[0].received_at as Date;
    assert.deepEqual(binding.verification, { method: "captured_message", eventId: input.eventId, receivedAt: received.toISOString() });

    const sender = await enrollBinding(pool, await enroll(pool, seed, "sender:boss@example.com", { codeIn: "text" }), "owner:test");
    assert.deepEqual([sender.sourceKind, sender.sourceIdentity], ["sender", "sender:boss@example.com"], "the code may be in the text instead of the subject");

    const events = await pool.query("select target, detail from audit_events where operation = 'binding.enroll' order by created_at");
    assert.equal(events.rows.length, 2);
    assert.deepEqual(events.rows[0].detail, { skillId: seed.skill.id, sourceIdentity: "list:invoices.example.com", sharedAddress: SHARED, eventId: input.eventId });
  });
});

test("an owner cannot claim a feed they cannot get a marked message through", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const alice = await seedApproved(pool);
    const mallory = await seedApproved(pool);
    const victim = "list:finance.alice-corp.example.com";
    const unproven = (seed: Pick<Seed, "agent" | "skill">, eventId: string) => ({ agentId: seed.agent.id, skillId: seed.skill.id, eventId });

    // Mallory has no captured message through Alice's feed carrying her code. Nothing she sends names an identity, and
    // a message that carries somebody else's code, or none, proves nothing.
    const aliceCapture = await captureTestMessage(pool, alice, { sourceIdentity: victim });
    const unmarked = await captureTestMessage(pool, mallory, { sourceIdentity: victim, code: null });
    const malloryMessages: [string, string][] = [
      ["an event id nobody has", randomUUID()],
      ["a malformed event id", "not-a-uuid"],
      ["Alice's captured message", aliceCapture],
      ["a message without a code", unmarked],
    ];
    const answers = new Set<string>();
    for (const [label, eventId] of malloryMessages) {
      await assert.rejects(
        enrollBinding(pool, unproven(mallory, eventId), "owner:mallory"),
        (error) => {
          assert.ok(error instanceof EnrollmentProofError, label);
          assert.doesNotMatch(error.message, new RegExp(alice.agent.id), label);
          answers.add(error.message);
          return true;
        },
        label,
      );
    }
    assert.equal(answers.size, 1, "a missing, a foreign, and an unmarked message get the same answer");
    assert.match([...answers][0]!, new RegExp(enrollmentCode(mallory.agent.id, mallory.skill.id)), "the answer tells the owner which code to send");
    assert.equal((await pool.query("select count(*)::int as n from trigger_bindings")).rows[0].n, 0);

    // Alice proves the feed with her own message, and it is hers: Mallory's later attempt finds it taken, and mail
    // from the feed resolves to Alice's skill.
    const binding = await enrollBinding(pool, unproven(alice, aliceCapture), "owner:alice");
    assert.equal(binding.sourceIdentity, victim);
    assert.deepEqual(await resolveBinding(pool, SHARED, [victim]), { status: "matched", binding });
    const lateProof = await captureTestMessage(pool, mallory, { sourceIdentity: victim });
    await assert.rejects(enrollBinding(pool, unproven(mallory, lateProof), "owner:mallory"), FeedAlreadyEnrolledError);

    // What Mallory can prove is her own feed.
    const hers = await enrollBinding(pool, await enroll(pool, mallory, "sender:mallory@example.net"), "owner:mallory");
    assert.equal(hers.sourceIdentity, "sender:mallory@example.net");
  });
});

test("enrollBinding accepts only an unassigned message that carries the skill's code and names a feed", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const sibling = await seedApproved(pool, { agent: seed.agent, title: "Another skill" });
    const attempt = async (options: CapturedTestMessage, expected: RegExp | typeof EnrollmentProofError) =>
      assert.rejects(enrollBinding(pool, { agentId: seed.agent.id, skillId: seed.skill.id, eventId: await captureTestMessage(pool, seed, options) }, "owner:test"), expected);

    await attempt({ code: enrollmentCode(sibling.agent.id, sibling.skill.id) }, EnrollmentProofError);
    await attempt({ status: "contested" }, EnrollmentProofError);
    await attempt({ status: "rejected" }, EnrollmentProofError);
    await attempt({ mail: null }, EnrollmentProofError);
    await attempt({ code: enrollmentCode(seed.agent.id, seed.skill.id).slice(0, -1) }, EnrollmentProofError);
    await attempt({ sourceIdentity: null }, /did not authenticate as a list or a sender/);
    await attempt({ sourceIdentity: "not an identity" }, /did not authenticate as a list or a sender/);
    assert.equal((await pool.query("select count(*)::int as n from trigger_bindings")).rows[0].n, 0);

    const mixedCase = await enrollBinding(pool, { agentId: seed.agent.id, skillId: seed.skill.id, eventId: await captureTestMessage(pool, seed, { code: enrollmentCode(seed.agent.id, seed.skill.id).toUpperCase() }) }, "owner:test");
    assert.equal(mixedCase.sourceIdentity, "list:invoices.example.com", "a mail client that changes the case of the code does not matter");

    const garbled = await captureTestMessage(pool, seed);
    await pool.query("update inbound_events set mail = '{\"subject\": 1}'::jsonb where id = $1", [garbled]);
    await assert.rejects(enrollBinding(pool, { agentId: seed.agent.id, skillId: seed.skill.id, eventId: garbled }, "owner:test"), EnrollmentProofError, "a stored mail that is not a valid mail proves nothing");
  });
});

test("enrollBinding requires an email skill of the agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const other = await seedApproved(pool);
    const [legacy] = await syncLegacySkills(pool, seed.agent.id, [{ id: "proc-1", title: "Browser task", goal: "Do it." }]);
    const eventId = await captureTestMessage(pool, seed);
    await assert.rejects(enrollBinding(pool, { agentId: seed.agent.id, skillId: legacy!.id, eventId }, "owner:test"), SkillNotFoundError);
    await assert.rejects(enrollBinding(pool, { agentId: seed.agent.id, skillId: "not-a-uuid", eventId }, "owner:test"), SkillNotFoundError);
    await assert.rejects(enrollBinding(pool, { agentId: seed.agent.id, skillId: randomUUID(), eventId }, "owner:test"), SkillNotFoundError);
    await assert.rejects(enrollBinding(pool, { agentId: other.agent.id, skillId: seed.skill.id, eventId }, "owner:test"), SkillNotFoundError, "another agent's skill");
    assert.equal((await pool.query("select count(*)::int as n from trigger_bindings")).rows[0].n, 0);
  });
});

test("enrolling the same feed for the same skill again returns the existing binding", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const first = await enrollBinding(pool, await enroll(pool, seed), "owner:test");
    const again = await enrollBinding(pool, await enroll(pool, seed, "LIST:invoices.example.com"), "owner:test");
    assert.deepEqual(again, first);
    assert.equal((await pool.query("select count(*)::int as n from trigger_bindings")).rows[0].n, 1);
    assert.equal(await auditCount(pool, "binding.enroll"), 1);
  });
});

test("a feed enrolled by anyone else is rejected without saying who has it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const alice = await seedApproved(pool);
    const bob = await seedApproved(pool);
    const second = await seedApproved(pool, { agent: alice.agent, title: "Another skill" });
    await enrollBinding(pool, await enroll(pool, alice), "owner:alice");

    for (const [claimant, label] of [[bob, "another agent"], [second, "another skill of the same agent"]] as const) {
      await assert.rejects(
        enrollBinding(pool, await enroll(pool, claimant), "owner:claimant"),
        (error) => error instanceof FeedAlreadyEnrolledError && error.message === "This feed is already enrolled." && !JSON.stringify(error).includes(alice.agent.id),
        label,
      );
    }
    assert.equal((await pool.query("select count(*)::int as n from trigger_bindings")).rows[0].n, 1);
    assert.equal(await auditCount(pool, "binding.enroll"), 1);
  });
});

test("a retired feed can be enrolled again, by anyone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const alice = await seedApproved(pool);
    const bob = await seedApproved(pool);
    const original = await enrollBinding(pool, await enroll(pool, alice), "owner:alice");
    await disableBinding(pool, alice.agent.id, original.id, "owner:alice");
    const claimed = await enrollBinding(pool, await enroll(pool, bob), "owner:bob");
    assert.equal(claimed.agentId, bob.agent.id);
    assert.notEqual(claimed.id, original.id);
  });
});

test("listBindings shows the skill's enabled bindings, history on request, and nothing of other agents", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const alice = await seedApproved(pool);
    const bob = await seedApproved(pool);
    const kept = await enrollBinding(pool, await enroll(pool, alice, "list:a.example.com"), "owner:alice");
    const retired = await enrollBinding(pool, await enroll(pool, alice, "list:b.example.com"), "owner:alice");
    await disableBinding(pool, alice.agent.id, retired.id, "owner:alice");
    await enrollBinding(pool, await enroll(pool, bob, "list:c.example.com"), "owner:bob");

    assert.deepEqual((await listBindings(pool, alice.agent.id, alice.skill.id)).map((binding) => binding.id), [kept.id]);
    assert.deepEqual((await listBindings(pool, alice.agent.id, alice.skill.id, { includeDisabled: true })).map((binding) => binding.id).sort(), [kept.id, retired.id].sort());
    assert.deepEqual(await listBindings(pool, bob.agent.id, alice.skill.id, { includeDisabled: true }), [], "another agent's skill id lists nothing");
    assert.deepEqual(await listBindings(pool, alice.agent.id, "not-a-uuid"), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// disableBinding

test("retiring a binding pauses a live activation at once and increments its generation", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const seed = await seedApproved(pool);
      const binding = await enrollBinding(pool, await enroll(pool, seed), "owner:test");
      const live = await setActivation(pool, activate(seed, { mode: "live", allowedRecipients: ["finance@example.com"] }));

      const disabled = await disableBinding(pool, seed.agent.id, binding.id, "owner:ana");
      assert.equal(disabled.enabled, false);
      assert.equal(disabled.id, binding.id);
      const paused = (await getActivation(pool, seed.agent.id, seed.skill.id))!;
      assert.equal(paused.mode, "paused");
      assert.equal(paused.generation, live.generation + 1);
      assert.equal(paused.updatedBy, "owner:ana");
      assert.deepEqual(paused.allowedRecipients, live.allowedRecipients);
      assert.equal(paused.versionId, live.versionId);

      const events = await pool.query("select detail from audit_events where operation = 'binding.disable'");
      assert.deepEqual(events.rows, [{ detail: { skillId: seed.skill.id, pausedActivation: true, generation: paused.generation } }]);
    });
  });
});

test("retiring a binding pauses a shadow activation, and leaves a paused or missing one alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const seed = await seedApproved(pool);
      const first = await enrollBinding(pool, await enroll(pool, seed, "list:a.example.com"), "owner:test");
      const second = await enrollBinding(pool, await enroll(pool, seed, "list:b.example.com"), "owner:test");

      await disableBinding(pool, seed.agent.id, first.id, "owner:test");
      assert.equal(await getActivation(pool, seed.agent.id, seed.skill.id), null, "no activation is created");

      await setActivation(pool, activate(seed));
      await disableBinding(pool, seed.agent.id, second.id, "owner:test");
      assert.equal((await getActivation(pool, seed.agent.id, seed.skill.id))!.mode, "paused");

      const third = await enrollBinding(pool, await enroll(pool, seed, "list:c.example.com"), "owner:test");
      const before = (await getActivation(pool, seed.agent.id, seed.skill.id))!;
      await disableBinding(pool, seed.agent.id, third.id, "owner:test");
      assert.equal((await getActivation(pool, seed.agent.id, seed.skill.id))!.generation, before.generation, "an already paused activation keeps its generation");
    });
  });
});

test("disabling a disabled binding changes nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const seed = await seedApproved(pool);
      const binding = await enrollBinding(pool, await enroll(pool, seed), "owner:test");
      await setActivation(pool, activate(seed));
      const first = await disableBinding(pool, seed.agent.id, binding.id, "owner:test");
      await setActivation(pool, activate(seed, { mode: "shadow" }));
      const second = await disableBinding(pool, seed.agent.id, binding.id, "owner:test");
      assert.deepEqual(second, first);
      assert.equal((await getActivation(pool, seed.agent.id, seed.skill.id))!.mode, "shadow", "re-arming survives a repeated disable");
      assert.equal(await auditCount(pool, "binding.disable"), 1);
    });
  });
});

test("one agent cannot disable another agent's binding", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await withSharedAddress(undefined, async () => {
      const alice = await seedApproved(pool);
      const bob = await seedApproved(pool);
      const binding = await enrollBinding(pool, await enroll(pool, alice), "owner:alice");
      await setActivation(pool, activate(alice, { mode: "live", allowedRecipients: ["finance@example.com"] }));

      for (const id of [binding.id, randomUUID(), "not-a-uuid"]) {
        await assert.rejects(disableBinding(pool, bob.agent.id, id, "owner:bob"), BindingNotFoundError, id);
      }
      assert.equal((await listBindings(pool, alice.agent.id, alice.skill.id))[0]!.enabled, true);
      assert.equal((await getActivation(pool, alice.agent.id, alice.skill.id))!.mode, "live");
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// resolveBinding

test("resolveBinding finds the one enabled binding among the verified candidates", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const list = await enrollBinding(pool, await enroll(pool, seed, "list:invoices.example.com"), "owner:test");
    assert.deepEqual(await resolveBinding(pool, SHARED, ["list:invoices.example.com"]), { status: "matched", binding: list });
    assert.deepEqual(await resolveBinding(pool, "  AGENT@agents.example.com ", ["sender:someone@example.com", " LIST:Invoices.Example.com "]), { status: "matched", binding: list }, "case and spacing are normalized");
    assert.deepEqual(await resolveBinding(pool, SHARED, ["list:invoices.example.com", "list:invoices.example.com"]), { status: "matched", binding: list }, "a repeated candidate is one candidate");
  });
});

test("resolveBinding reports none for unknown, wrong-address, empty, and retired feeds", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const binding = await enrollBinding(pool, await enroll(pool, seed, "list:invoices.example.com"), "owner:test");
    assert.deepEqual(await resolveBinding(pool, SHARED, ["list:other.example.com"]), { status: "none" });
    assert.deepEqual(await resolveBinding(pool, "other@agents.example.com", ["list:invoices.example.com"]), { status: "none" });
    assert.deepEqual(await resolveBinding(pool, SHARED, []), { status: "none" });
    await disableBinding(pool, seed.agent.id, binding.id, "owner:test");
    assert.deepEqual(await resolveBinding(pool, SHARED, ["list:invoices.example.com"]), { status: "none" });
  });
});

test("resolveBinding reports a contest when more than one candidate is enrolled", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const alice = await seedApproved(pool);
    const bob = await seedApproved(pool);
    await enrollBinding(pool, await enroll(pool, alice, "list:invoices.example.com"), "owner:alice");
    await enrollBinding(pool, await enroll(pool, bob, "sender:boss@example.com"), "owner:bob");
    assert.deepEqual(await resolveBinding(pool, SHARED, ["list:invoices.example.com", "sender:boss@example.com"]), { status: "contested", count: 2 });

    const sameSkill = await seedApproved(pool);
    await enrollBinding(pool, await enroll(pool, sameSkill, "list:team.example.com"), "owner:test");
    await enrollBinding(pool, await enroll(pool, sameSkill, "sender:lead@example.com"), "owner:test");
    assert.deepEqual(await resolveBinding(pool, SHARED, ["list:team.example.com", "sender:lead@example.com"]), { status: "contested", count: 2 }, "two bindings, even of one skill, are not exactly one");
  });
});
