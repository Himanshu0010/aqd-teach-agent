import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { setActivation } from "../lib/platform/activations";
import type { Classification } from "../lib/platform/contracts";
import { handleMailDecide, type DecideDeps, type DecideJob } from "../lib/platform/decide";
import { digestOf } from "../lib/platform/digest";
import { buildForwardPayload, effectKey } from "../lib/platform/forward-payload";
import { enqueueJob } from "../lib/platform/jobs";
import type { ClassifyInput, StageResult } from "../lib/platform/stage-io";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import {
  AGENT_ADDRESS,
  approveRun,
  AUDIT,
  countRows,
  decideJobFor,
  deliver,
  deterministicManualFixture,
  failJobInserts,
  FINANCE,
  headerBlock,
  newAgent,
  seedClassifyAttempt,
  seedFeed,
  seedReviewedRun,
  withIngressEnv,
  type Feed,
  type InboundMailInput,
} from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const SHARED = AGENT_ADDRESS;

const inSchema = (fn: (pool: pg.Pool) => Promise<void>) => withIngressEnv(() => withTestSchema(fn));

type ClassifyResult = StageResult<Classification>;

/** A stage double that records every classify call and answers with `answer`. */
function stagesAnswering(answer: (input: ClassifyInput) => ClassifyResult | Promise<ClassifyResult>) {
  const calls: ClassifyInput[] = [];
  const stages: DecideDeps["stages"] = {
    async classify(input) {
      calls.push(input);
      return answer(input);
    },
  };
  return { calls, stages };
}

const invoiceClassification = (attemptId: string): ClassifyResult => ({
  ok: true,
  attemptId,
  value: { categories: ["invoice"], observations: ["A vendor invoice."], abstain: false, reason: "The message is an invoice." },
});

/** A stage that must not be called. */
const neverClassify = () => stagesAnswering(() => assert.fail("classify must not be called"));

const deps = (stages: DecideDeps["stages"]): DecideDeps => ({ stages, sharedAddress: SHARED });

type DecisionRow = {
  id: string;
  event_id: string;
  agent_id: string;
  skill_id: string;
  version_id: string;
  generation: number;
  mode: string;
  action: string;
  rule_id: string | null;
  recipient: string | null;
  reason: string;
  classification: Classification | null;
  stage_attempt_id: string | null;
};

const decisionsFor = async (pool: pg.Pool, eventId: string) =>
  (await pool.query<DecisionRow>("select * from decisions where event_id = $1", [eventId])).rows;

async function onlyDecision(pool: pg.Pool, eventId: string): Promise<DecisionRow> {
  const rows = await decisionsFor(pool, eventId);
  assert.equal(rows.length, 1, "exactly one decision");
  return rows[0]!;
}

type EffectRow = {
  id: string;
  effect_key: string;
  agent_id: string;
  skill_id: string;
  decision_id: string;
  version_id: string;
  generation: number;
  recipient: string;
  payload: { from: string; to: string; subject: string; text: string };
  payload_hash: string;
  status: string;
};

const effects = async (pool: pg.Pool) => (await pool.query<EffectRow>("select * from outbox_effects order by created_at")).rows;
const sendJobs = async (pool: pg.Pool) =>
  (await pool.query<{ id: string; agent_id: string; ref_id: string; payload: unknown; status: string }>("select * from jobs where kind = 'outbox.send' order by created_at")).rows;

/** A feed that has received one message: the event, and the job the way the worker would hold it. */
async function receive(pool: pg.Pool, feedOptions: Parameters<typeof seedFeed>[1], mail: Partial<InboundMailInput> = {}) {
  const feed = await seedFeed(pool, feedOptions);
  const delivered = await deliver(pool, feed.mail(mail));
  assert.equal(delivered.status, "admitted");
  const job = await decideJobFor(pool, delivered.eventId);
  return { feed, eventId: delivered.eventId, job };
}

const deterministic = (recipients = [FINANCE]) => ({ manual: deterministicManualFixture(recipients), recipients });

// ---------------------------------------------------------------------------------------------------------------
// Shadow

test("shadow mode records the forward it would make and creates no outbox row or send job", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, eventId, job } = await receive(pool, { mode: "shadow", ...deterministic() });
    const classify = neverClassify();
    assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done");

    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "forward");
    assert.equal(decision.mode, "shadow");
    assert.equal(decision.rule_id, "invoice-subject-to-finance");
    assert.equal(decision.recipient, "finance@example.com");
    assert.equal(decision.reason, "matched:invoice-subject-to-finance");
    assert.equal(decision.agent_id, feed.agent.id);
    assert.equal(decision.skill_id, feed.skill.id);
    assert.equal(decision.version_id, feed.version.id);
    assert.equal(decision.generation, feed.activation!.generation);
    assert.equal(decision.classification, null);
    assert.equal(decision.stage_attempt_id, null);
    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
    assert.equal(classify.calls.length, 0);
  });
});

test("a shadow event never becomes live because the skill went live while it waited", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, eventId, job } = await receive(pool, { mode: "shadow", ...deterministic() });
    await setActivation(pool, {
      agentId: feed.agent.id,
      skillId: feed.skill.id,
      versionId: feed.version.id,
      mode: "live",
      allowedRecipients: [FINANCE.address],
      actor: "owner:test",
    });
    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.mode, "shadow");
    assert.equal(decision.action, "forward");
    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Live

test("a live forward creates exactly one outbox row and one outbox.send job, however often it is handled", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, eventId, job } = await receive(pool, { mode: "live", ...deterministic() }, { fromName: "Vendor Billing", text: "Please pay invoice INV-2001. Amount due: EUR 640.00." });
    const classify = neverClassify();
    assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done");
    assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done");

    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "forward");
    assert.equal(decision.mode, "live");
    assert.equal(decision.recipient, FINANCE.address);

    const rows = await effects(pool);
    assert.equal(rows.length, 1);
    const [effect] = rows;
    const event = (await pool.query<{ delivery_key: string }>("select delivery_key from inbound_events where id = $1", [eventId])).rows[0]!;
    assert.equal(effect!.status, "pending");
    assert.equal(effect!.effect_key, effectKey(event.delivery_key, feed.skill.id, "forward", FINANCE.address));
    assert.equal(effect!.agent_id, feed.agent.id);
    assert.equal(effect!.skill_id, feed.skill.id);
    assert.equal(effect!.decision_id, decision.id);
    assert.equal(effect!.version_id, feed.version.id);
    assert.equal(effect!.generation, feed.activation!.generation);
    assert.equal(effect!.recipient, FINANCE.address);
    assert.equal(effect!.payload_hash, digestOf(effect!.payload));
    assert.equal(effect!.payload.from, SHARED);
    assert.equal(effect!.payload.to, FINANCE.address);
    assert.match(effect!.payload.subject, /^Fwd: Invoice INV-2001/);
    assert.match(effect!.payload.text, /Original from: Vendor Billing <billing@feed\d+\.vendor\.example\.com>/);
    assert.match(effect!.payload.text, /Agent rule: invoice-subject-to-finance/);
    assert.match(effect!.payload.text, /Please pay invoice INV-2001/);

    // The payload is what buildForwardPayload makes from the stored mail, so the sender can rebuild and compare it.
    const mail = (await pool.query<{ mail: Parameters<typeof buildForwardPayload>[0]["mail"] }>("select mail from inbound_events where id = $1", [eventId])).rows[0]!.mail;
    assert.deepEqual(effect!.payload, buildForwardPayload({ skillTitle: feed.skill.title, ruleId: "invoice-subject-to-finance", sharedAddress: SHARED, recipient: FINANCE.address, mail }));

    const sends = await sendJobs(pool);
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.ref_id, effect!.id);
    assert.equal(sends[0]!.agent_id, feed.agent.id);
    assert.deepEqual(sends[0]!.payload, { effectId: effect!.id });
    assert.equal(sends[0]!.status, "queued");
    assert.equal(classify.calls.length, 0);
  });
});

test("two handlers racing on one live event write one decision, one effect, and one send job", { skip }, async () => {
  await inSchema(async (pool) => {
    const { eventId, job } = await receive(pool, { mode: "live", ...deterministic() });
    const results = await Promise.all(Array.from({ length: 4 }, () => handleMailDecide(pool, job, deps(neverClassify().stages))));
    assert.deepEqual(results, ["done", "done", "done", "done"]);
    assert.equal((await decisionsFor(pool, eventId)).length, 1);
    assert.equal((await effects(pool)).length, 1);
    assert.equal((await sendJobs(pool)).length, 1);
  });
});

test("only a forward can create an effect: a live skip or review records its decision alone", { skip }, async () => {
  await inSchema(async (pool) => {
    const loop = await receive(pool, { mode: "live", ...deterministic() }, { headers: [["X-AQD-Effect", "a".repeat(64)]] });
    assert.equal(await handleMailDecide(pool, loop.job, deps(neverClassify().stages)), "done");
    const skipped = await onlyDecision(pool, loop.eventId);
    assert.equal(skipped.action, "skip");
    assert.equal(skipped.reason, "loop");

    const bank = await receive(pool, { mode: "live", ...deterministic() }, { subject: "Invoice with new bank details", text: "Our bank details have changed. Please use the new account." });
    assert.equal(await handleMailDecide(pool, bank.job, deps(neverClassify().stages)), "done");
    const review = await onlyDecision(pool, bank.eventId);
    assert.equal(review.action, "review");
    assert.equal(review.reason, "matched:bank-change");

    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
  });
});

test("truncated mail is reviewed, never forwarded", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live", ...deterministic() });
    const delivered = await deliver(pool, feed.mail(), { body: { raw: null, truncated: true, rawSize: 2_000_000 } });
    const job = await decideJobFor(pool, delivered.eventId);
    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, delivered.eventId);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "truncated");
    assert.equal((await effects(pool)).length, 0);
  });
});

test("an oversize message routed by its header block is reviewed with its sender on record, never forwarded", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live", ...deterministic() });
    // An invoice that would be forwarded at a normal size, bounced through another domain, over the size cap.
    const mail = feed.mail({ envelopeFrom: "bounce@mailer.vendor.example.com", subject: "Invoice INV-4001 (scanned pages)" });
    const delivered = await deliver(pool, mail, { body: { raw: null, truncated: true, rawSize: 2_000_000, head: headerBlock(mail) } });
    assert.equal(delivered.status, "admitted");
    const job = await decideJobFor(pool, delivered.eventId);
    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, delivered.eventId);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "truncated");
    assert.equal(decision.agent_id, feed.agent.id);
    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
  });
});

test("a live decision commits its decision, outbox row, and send job together or not at all", { skip }, async () => {
  await inSchema(async (pool) => {
    const { eventId, job } = await receive(pool, { mode: "live", ...deterministic() });

    // The send job cannot be written, after the decision and the effect were: nothing may stay committed, or a forward
    // would be recorded as decided with no job ever to send it.
    const removeFault = await failJobInserts(pool, "outbox.send");
    await assert.rejects(handleMailDecide(pool, job, deps(neverClassify().stages)), /injected fault/);
    assert.equal((await decisionsFor(pool, eventId)).length, 0);
    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
    await removeFault();

    // The worker's retry of the same job then records all three, once.
    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "forward");
    const rows = await effects(pool);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.decision_id, decision.id);
    const sends = await sendJobs(pool);
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.ref_id, rows[0]!.id);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The live check

test("a generation bumped between admission and decision turns the forward into a review and queues nothing", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, eventId, job } = await receive(pool, { mode: "live", ...deterministic() });
    // Same mode, version, and recipients; only the cap changes, and that is a new generation.
    const changed = await setActivation(pool, {
      agentId: feed.agent.id,
      skillId: feed.skill.id,
      versionId: feed.version.id,
      mode: "live",
      allowedRecipients: [FINANCE.address],
      dailyCap: 25,
      actor: "owner:test",
    });
    assert.equal(changed.generation, feed.activation!.generation + 1);

    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "live_check:generation_changed");
    assert.equal(decision.mode, "live");
    assert.equal(decision.generation, feed.activation!.generation, "the decision stays pinned to the generation of admission");
    // The rule and recipient that would have been used stay on the record.
    assert.equal(decision.rule_id, "invoice-subject-to-finance");
    assert.equal(decision.recipient, FINANCE.address);
    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
  });
});

test("pausing the skill while a live event waits turns its forward into a review", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, eventId, job } = await receive(pool, { mode: "live", ...deterministic() });
    await setActivation(pool, { agentId: feed.agent.id, skillId: feed.skill.id, versionId: feed.version.id, mode: "paused", actor: "owner:test" });
    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "live_check:paused");
    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
  });
});

test("an activation that is shadow, or gone, at decision time is a failed live check", { skip }, async () => {
  await inSchema(async (pool) => {
    const demoted = await receive(pool, { mode: "live", ...deterministic() });
    await setActivation(pool, { agentId: demoted.feed.agent.id, skillId: demoted.feed.skill.id, versionId: demoted.feed.version.id, mode: "shadow", actor: "owner:test" });
    assert.equal(await handleMailDecide(pool, demoted.job, deps(neverClassify().stages)), "done");
    assert.equal((await onlyDecision(pool, demoted.eventId)).reason, "live_check:mode_changed");

    const removed = await receive(pool, { mode: "live", ...deterministic() });
    await pool.query("delete from activations where skill_id = $1", [removed.feed.skill.id]);
    assert.equal(await handleMailDecide(pool, removed.job, deps(neverClassify().stages)), "done");
    assert.equal((await onlyDecision(pool, removed.eventId)).reason, "live_check:no_activation");

    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
  });
});

test("a recipient the activation no longer allows is a failed live check", { skip }, async () => {
  await inSchema(async (pool) => {
    // Version approves Finance and Audit; the rule forwards to Finance; the live activation only allows Audit.
    const { eventId, job } = await receive(pool, {
      mode: "live",
      manual: deterministicManualFixture([FINANCE, AUDIT]),
      recipients: [FINANCE, AUDIT],
      allowedRecipients: [AUDIT.address],
    });
    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "live_check:recipient_not_allowed");
    assert.equal(decision.recipient, FINANCE.address);
    assert.equal((await effects(pool)).length, 0);
  });
});

test("a recipient that is the shared agent address is never forwarded to, even if the activation lists it", { skip }, async () => {
  await inSchema(async (pool) => {
    const loopback = { id: "agent-copy", address: SHARED, label: "The agent itself", source: "owner" as const };
    const { feed, eventId, job } = await receive(pool, {
      mode: "live",
      manual: deterministicManualFixture([loopback, FINANCE]),
      recipients: [loopback, FINANCE],
      allowedRecipients: [FINANCE.address],
    });
    // setActivation refuses the shared address, so list it directly, as an older activation (from before the address was set) could.
    await pool.query("update activations set allowed_recipients = $2::text[] where skill_id = $1", [feed.skill.id, [SHARED, FINANCE.address]]);
    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "live_check:recipient_is_shared_address");
    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
  });
});

test("a recipient that is the feed's own address or the list's posting address is never forwarded to", { skip }, async () => {
  await inSchema(async (pool) => {
    // The forward goes back to the sender the feed is enrolled as.
    const sender = "billing@north.vendor.example.com";
    const own = { id: "sender-copy", address: sender, label: "Sender", source: "owner" as const };
    const back = await receive(pool, { sender, mode: "live", manual: deterministicManualFixture([own, FINANCE]), recipients: [own, FINANCE], allowedRecipients: [sender, FINANCE.address] });
    assert.equal(await handleMailDecide(pool, back.job, deps(neverClassify().stages)), "done");
    assert.equal((await onlyDecision(pool, back.eventId)).reason, "live_check:recipient_is_source");

    // The forward goes to the group the mail was posted to, named in List-Post.
    const group = { id: "group", address: "finance-team@example.org", label: "The group", source: "owner" as const };
    const posted = await receive(
      pool,
      { mode: "live", manual: deterministicManualFixture([group, FINANCE]), recipients: [group, FINANCE], allowedRecipients: [group.address, FINANCE.address] },
      { headers: [["List-Post", "<mailto:finance-team@example.org>"]] },
    );
    assert.equal(await handleMailDecide(pool, posted.job, deps(neverClassify().stages)), "done");
    assert.equal((await onlyDecision(pool, posted.eventId)).reason, "live_check:recipient_is_source");

    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The pinned version

test("a version approved while the event waited does not change how it is judged", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, eventId, job } = await receive(pool, { mode: "shadow", ...deterministic([FINANCE, AUDIT]) });

    // A second version forwards the same invoices to Audit, and the activation moves to it before the job runs.
    const run = await seedReviewedRun(pool, feed.agent, {
      skill: feed.skill,
      revision: 2,
      manual: deterministicManualFixture([AUDIT, FINANCE]),
      recipients: [AUDIT, FINANCE],
    });
    const second = await approveRun(pool, feed.agent, run);
    assert.notEqual(second.id, feed.version.id);
    await setActivation(pool, { agentId: feed.agent.id, skillId: feed.skill.id, versionId: second.id, mode: "shadow", actor: "owner:test" });

    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.version_id, feed.version.id);
    assert.equal(decision.recipient, FINANCE.address, "the pinned version's rule decides, not the newer one's");
    assert.equal(decision.action, "forward");
  });
});

test("a live event whose version changed while it waited is reviewed, and the pinned version is still the one recorded", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, eventId, job } = await receive(pool, { mode: "live", ...deterministic([FINANCE, AUDIT]) });
    const run = await seedReviewedRun(pool, feed.agent, {
      skill: feed.skill,
      revision: 2,
      manual: deterministicManualFixture([AUDIT, FINANCE]),
      recipients: [AUDIT, FINANCE],
    });
    const second = await approveRun(pool, feed.agent, run);
    await setActivation(pool, { agentId: feed.agent.id, skillId: feed.skill.id, versionId: second.id, mode: "live", allowedRecipients: [AUDIT.address], actor: "owner:test" });

    assert.equal(await handleMailDecide(pool, job, deps(neverClassify().stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.version_id, feed.version.id);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "live_check:generation_changed");
    assert.equal((await effects(pool)).length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Classification

test("a version with a category rule asks the classifier once and records its answer and attempt on the decision", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, eventId, job } = await receive(pool, { mode: "live" });
    const attemptId = await seedClassifyAttempt(pool, job);
    const classify = stagesAnswering(() => invoiceClassification(attemptId));
    assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done");

    assert.equal(classify.calls.length, 1);
    const [call] = classify.calls;
    assert.deepEqual(call!.scope, { agentId: feed.agent.id, skillId: feed.skill.id, jobId: job.id });
    assert.equal(call!.eventId, eventId);
    assert.equal(call!.versionId, feed.version.id);
    assert.deepEqual(call!.categories.map((category) => category.id), ["invoice"]);
    assert.equal(call!.mail.from.address, feed.sender);

    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "forward");
    assert.equal(decision.rule_id, "invoice-to-finance");
    assert.deepEqual(decision.classification, { categories: ["invoice"], observations: ["A vendor invoice."], abstain: false, reason: "The message is an invoice." });
    assert.equal(decision.stage_attempt_id, attemptId);
    assert.equal((await effects(pool)).length, 1);
    assert.equal((await sendJobs(pool)).length, 1);

    // A second run finds the decision and does not ask again.
    assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done");
    assert.equal(classify.calls.length, 1);
  });
});

test("when classification fails the decision is a review that says the classification was unavailable", { skip }, async () => {
  await inSchema(async (pool) => {
    for (const failure of ["timeout", "invalid_result", "missing_result", "model_error"] as const) {
      const { eventId, job } = await receive(pool, { mode: "live" });
      const attemptId = await seedClassifyAttempt(pool, job);
      const classify = stagesAnswering(() => ({ ok: false, reason: failure, detail: "The stage failed.", attemptId }));
      assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done", failure);
      const decision = await onlyDecision(pool, eventId);
      assert.equal(decision.action, "review", failure);
      assert.equal(decision.reason, "classification_unavailable:invoice-to-finance", failure);
      assert.equal(decision.classification, null);
      assert.equal(decision.stage_attempt_id, attemptId, "the failed attempt is kept for the audit trail");
    }
    assert.equal((await effects(pool)).length, 0);
    assert.equal((await sendJobs(pool)).length, 0);
  });
});

test("a classify stage that throws, or an abstaining classification, is also a review", { skip }, async () => {
  await inSchema(async (pool) => {
    const thrown = await receive(pool, { mode: "shadow" });
    const throwing = stagesAnswering(() => {
      throw new Error("the model provider is down");
    });
    assert.equal(await handleMailDecide(pool, thrown.job, deps(throwing.stages)), "done");
    const failed = await onlyDecision(pool, thrown.eventId);
    assert.equal(failed.action, "review");
    assert.equal(failed.reason, "classification_unavailable:invoice-to-finance");
    assert.equal(failed.stage_attempt_id, null);

    const abstained = await receive(pool, { mode: "shadow" });
    const attemptId = await seedClassifyAttempt(pool, abstained.job);
    const abstaining = stagesAnswering(() => ({ ok: true, attemptId, value: { categories: [], observations: [], abstain: true, reason: "Not sure what this is." } }));
    assert.equal(await handleMailDecide(pool, abstained.job, deps(abstaining.stages)), "done");
    const decision = await onlyDecision(pool, abstained.eventId);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "classification_unavailable:invoice-to-finance");
    assert.equal(decision.classification?.abstain, true, "the abstention itself is kept");
    assert.equal(decision.stage_attempt_id, attemptId);
  });
});

test("a superseded or cancelled classify attempt asks for the job to run again and decides nothing yet", { skip }, async () => {
  await inSchema(async (pool) => {
    const { eventId, job } = await receive(pool, { mode: "live" });
    for (const reason of ["superseded", "cancelled"] as const) {
      const classify = stagesAnswering(() => ({ ok: false, reason, detail: "Not this attempt." }));
      assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "retry", reason);
      assert.equal((await decisionsFor(pool, eventId)).length, 0);
    }
    const attemptId = await seedClassifyAttempt(pool, job);
    assert.equal(await handleMailDecide(pool, job, deps(stagesAnswering(() => invoiceClassification(attemptId)).stages)), "done");
    assert.equal((await onlyDecision(pool, eventId)).action, "forward");
  });
});

test("a stage attempt id that is not a row of this agent is left off rather than blocking the decision", { skip }, async () => {
  await inSchema(async (pool) => {
    const { eventId, job } = await receive(pool, { mode: "shadow" });
    const classify = stagesAnswering(() => invoiceClassification(randomUUID()));
    assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "forward");
    assert.equal(decision.stage_attempt_id, null);

    // Another agent's attempt is no better.
    const other = await receive(pool, { mode: "shadow" });
    const foreign = await seedClassifyAttempt(pool, job);
    assert.equal(await handleMailDecide(pool, other.job, deps(stagesAnswering(() => invoiceClassification(foreign)).stages)), "done");
    assert.equal((await onlyDecision(pool, other.eventId)).stage_attempt_id, null);
  });
});

test("a deterministic-only version never calls the classifier", { skip }, async () => {
  await inSchema(async (pool) => {
    const classify = neverClassify();
    const forwarded = await receive(pool, { mode: "live", ...deterministic() });
    assert.equal(await handleMailDecide(pool, forwarded.job, deps(classify.stages)), "done");
    assert.equal((await onlyDecision(pool, forwarded.eventId)).action, "forward");

    const unmatched = await receive(pool, { mode: "live", ...deterministic() }, { subject: "Lunch on Friday?", text: "Anyone free for lunch on Friday around noon?" });
    assert.equal(await handleMailDecide(pool, unmatched.job, deps(classify.stages)), "done");
    const decision = await onlyDecision(pool, unmatched.eventId);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "no_rule");
    assert.equal(classify.calls.length, 0);
  });
});

test("a category rule is not worth a model call when a higher-priority rule already decides", { skip }, async () => {
  await inSchema(async (pool) => {
    // The default manual has a category rule, but the bank-change rule outranks it.
    const { eventId, job } = await receive(pool, { mode: "live" }, { subject: "Invoice: new bank details", text: "Our bank details have changed; use the new account." });
    const classify = neverClassify();
    assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done");
    const decision = await onlyDecision(pool, eventId);
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "matched:bank-change");
    assert.equal(classify.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// What a job may touch

test("a job for another agent cannot read or decide this agent's event", { skip }, async () => {
  await inSchema(async (pool) => {
    const { eventId, job } = await receive(pool, { mode: "live", ...deterministic() });
    const bystander = await newAgent(pool, "bystander");
    const foreign: DecideJob = { id: job.id, agentId: bystander.id, payload: job.payload };
    const classify = neverClassify();
    assert.equal(await handleMailDecide(pool, foreign, deps(classify.stages)), "done");
    assert.equal((await decisionsFor(pool, eventId)).length, 0);
    assert.equal((await effects(pool)).length, 0);
    assert.equal(classify.calls.length, 0);

    // The real owner's job still decides.
    assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done");
    assert.equal((await decisionsFor(pool, eventId)).length, 1);
  });
});

test("events with nothing to decide are done without a decision", { skip }, async () => {
  await inSchema(async (pool) => {
    const classify = neverClassify();
    const feed = await seedFeed(pool, { mode: "paused", ...deterministic() });
    const paused = await deliver(pool, feed.mail());
    const unknown = randomUUID();

    const cases: { name: string; feed: Feed; eventId: string }[] = [
      { name: "a paused event", feed, eventId: paused.eventId },
      { name: "an event that does not exist", feed, eventId: unknown },
    ];
    // A conflicting copy and an unassigned event never reach decide in production; a stray job for one must still do nothing.
    const live = await seedFeed(pool, { mode: "live", ...deterministic() });
    const original = await deliver(pool, live.mail({ messageId: "<stray-1@vendor.example.com>", text: "Invoice one. EUR 1." }));
    const conflict = await deliver(pool, live.mail({ messageId: "<stray-1@vendor.example.com>", text: "Invoice one. EUR 999." }));
    assert.equal(conflict.status, "duplicate_conflict");
    cases.push({ name: "a duplicate_conflict event", feed: live, eventId: conflict.eventId });
    const stranger = await deliver(pool, { ...live.mail({ from: "someone@elsewhere.example.net" }) });
    assert.equal(stranger.status, "unassigned");
    cases.push({ name: "an unassigned event", feed: live, eventId: stranger.eventId });

    for (const { name, feed: owner, eventId } of cases) {
      const job = await enqueueJob(pool, { kind: "mail.decide", agentId: owner.agent.id, refId: `stray-${eventId}`, payload: { eventId } });
      assert.equal(await handleMailDecide(pool, job, deps(classify.stages)), "done", name);
      assert.equal((await decisionsFor(pool, eventId)).length, 0, name);
    }
    assert.equal((await decisionsFor(pool, original.eventId)).length, 0, "the original was never handled");
    assert.equal((await effects(pool)).length, 0);
    assert.equal(classify.calls.length, 0);
  });
});

test("a job payload that is not a mail.decide payload is an error, not a silent skip", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed } = await receive(pool, { mode: "shadow", ...deterministic() });
    for (const payload of [{}, { eventId: "not-a-uuid" }, { eventId: randomUUID(), extra: true }, null]) {
      await assert.rejects(handleMailDecide(pool, { id: randomUUID(), agentId: feed.agent.id, payload }, deps(neverClassify().stages)), /Invalid mail\.decide job payload/);
    }
  });
});

test("a stored message that no longer satisfies the mail contract is an error for the worker to surface", { skip }, async () => {
  await inSchema(async (pool) => {
    const { eventId, job } = await receive(pool, { mode: "shadow", ...deterministic() });
    await pool.query("update inbound_events set mail = '{\"subject\": 1}'::jsonb where id = $1", [eventId]);
    await assert.rejects(handleMailDecide(pool, job, deps(neverClassify().stages)), /mail contract/);
    assert.equal((await decisionsFor(pool, eventId)).length, 0);
  });
});

test("decisions are kept per event: two messages from one feed get two decisions, and two effects only when live", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live", ...deterministic() });
    const first = await deliver(pool, feed.mail({ subject: "Invoice INV-1", text: "Invoice one." }));
    const second = await deliver(pool, feed.mail({ subject: "Invoice INV-2", text: "Invoice two." }));
    for (const eventId of [first.eventId, second.eventId]) {
      assert.equal(await handleMailDecide(pool, await decideJobFor(pool, eventId), deps(neverClassify().stages)), "done");
    }
    assert.equal(await countRows(pool, "select 1 from decisions where agent_id = $1", [feed.agent.id]), 2);
    const rows = await effects(pool);
    assert.equal(rows.length, 2);
    assert.equal(new Set(rows.map((row) => row.effect_key)).size, 2);
    assert.equal((await sendJobs(pool)).length, 2);
  });
});
