// Cross-module checks for the foundation: each module is tested on its own elsewhere, these tests chain them the way the
// ingress route, the decide job, and the dashboard will, so a contract mismatch between two modules fails here.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as v from "valibot";
import { enrollBinding, resolveBinding, setActivation } from "../lib/platform/activations";
import { listActivity } from "../lib/platform/activity";
import { agentEmailAddress, emailIngressKeyId, emailIngressSecret } from "../lib/platform/config";
import { Classification, IngressBody, NormalizedMail, SendBody, parseJobPayload } from "../lib/platform/contracts";
import { digestOf, sha256Hex } from "../lib/platform/digest";
import { completeJob, enqueueJob, leaseJobs } from "../lib/platform/jobs";
import { parseMime } from "../lib/platform/mail/mime";
import { signRequest, verifyRequest } from "../lib/platform/mail/signing";
import { contentHash, deliveryKey, normalizeMessageId, sourceCandidates } from "../lib/platform/mail/source";
import { evaluate, needsClassification, type PolicyVersion } from "../lib/platform/policy";
import { getVersion } from "../lib/platform/skills";
import { fixtures, SHARED_ADDRESS, type MailFixture } from "./fixtures/mail";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { captureTestMessage, FINANCE, seedApproved } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const SECRET = "aqd-test-vector-secret-0123456789abcdef";
const INGRESS_PATH = "/api/platform/ingress/email";
const ACTOR = "owner:foundation-test";

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const platformEnv = { AQD_AGENT_EMAIL_ADDRESS: SHARED_ADDRESS, AQD_EMAIL_INGRESS_SECRET: SECRET, AQD_EMAIL_INGRESS_KEY_ID: "ingress-test" };

/** The body the Email Worker would POST for a message, as the exact string that gets signed. */
function ingressBody(fixture: MailFixture): string {
  const raw = Buffer.from(fixture.raw);
  const body: IngressBody = {
    v: 1,
    envelope: fixture.envelope,
    receivedAt: "2026-03-02T09:15:02.000Z",
    rawSize: raw.length,
    rawSha256: sha256Hex(raw),
    raw: raw.toString("base64"),
    truncated: false,
    cfAuthenticationResults: fixture.authResults,
  };
  return JSON.stringify(body);
}

/** What the ingress route does with a verified body: parse the contract, then the message. */
async function normalize(body: IngressBody): Promise<NormalizedMail> {
  return parseMime(body.raw === null ? "" : Buffer.from(body.raw, "base64"), {
    cfAuthenticationResults: body.cfAuthenticationResults,
    truncated: body.truncated,
    rawSha256: body.rawSha256,
    rawSize: body.rawSize,
  });
}

test("a signed ingress request is verified, parsed, and resolved to a source identity", async () => {
  await withEnv(platformEnv, async () => {
    const fixture = fixtures.vendorInvoice();
    const body = ingressBody(fixture);
    const keys = { [emailIngressKeyId()]: emailIngressSecret() };
    const headers = await signRequest({ secret: emailIngressSecret(), keyId: emailIngressKeyId(), method: "POST", pathname: INGRESS_PATH, body });

    assert.deepEqual(await verifyRequest({ keys, method: "POST", pathname: INGRESS_PATH, headers, body }), { ok: true, keyId: "ingress-test" });
    const swappedHash = JSON.stringify({ ...JSON.parse(body), rawSha256: sha256Hex("something else") });
    for (const forged of [swappedHash, `${body} `]) {
      assert.deepEqual(await verifyRequest({ keys, method: "POST", pathname: INGRESS_PATH, headers, body: forged }), { ok: false, reason: "bad_signature" });
    }

    const parsed = v.parse(IngressBody, JSON.parse(body));
    const mail = await normalize(parsed);
    assert.deepEqual(v.parse(NormalizedMail, mail), mail);
    assert.equal(mail.rawSha256, parsed.rawSha256);
    assert.equal(mail.rawSize, parsed.rawSize);
    assert.equal(mail.truncated, false);
    assert.equal(mail.malformed, false);

    const candidates = sourceCandidates(mail, parsed.envelope);
    assert.deepEqual(candidates, ["sender:billing@vendor.example.com"]);

    // A redelivery of the same message maps to the same key and the same content hash, which is how admission dedups.
    const again = await normalize(v.parse(IngressBody, JSON.parse(body)));
    assert.equal(deliveryKey(candidates[0]!, again), deliveryKey(candidates[0]!, mail));
    assert.equal(contentHash(again), contentHash(mail));
  });
});

test("an oversize message is still attributed by its envelope and reaches the policy as a truncated review", async () => {
  await withEnv(platformEnv, async () => {
    const fixture = fixtures.vendorInvoice();
    const body = v.parse(IngressBody, {
      v: 1,
      envelope: fixture.envelope,
      receivedAt: "2026-03-02T09:15:02.000Z",
      rawSize: 3_000_000,
      rawSha256: sha256Hex("an oversize message"),
      raw: null,
      truncated: true,
      cfAuthenticationResults: fixture.authResults,
    });
    const mail = await normalize(body);
    assert.equal(mail.truncated, true);
    assert.equal(mail.malformed, false);
    assert.deepEqual(sourceCandidates(mail, body.envelope), ["sender:billing@vendor.example.com"]);

    const policy: PolicyVersion = { rules: [], categories: [], recipients: [FINANCE] };
    const decision = evaluate(policy, mail, null, { sharedAddress: agentEmailAddress()! });
    assert.equal(decision.action, "review");
    assert.equal(decision.reason, "truncated");
    assert.equal(decision.ruleId, null);
  });
});

test("an admitted message flows from binding resolution through decision and effect to the owner's activity", { skip }, async () => {
  await withEnv(platformEnv, () =>
    withTestSchema(async (pool) => {
      const sharedAddress = agentEmailAddress()!;
      const { agent, skill, version } = await seedApproved(pool);
      const stranger = await seedApproved(pool);

      // Enroll the senders from captured test messages (unassigned events carrying the skill's code), then activate the
      // approved version live toward Finance.
      const sourceIdentities: string[] = [];
      for (const captured of [fixtures.vendorInvoice(), fixtures.bankDetailsChange()]) {
        const message = await parseMime(captured.raw, { cfAuthenticationResults: captured.authResults });
        const sourceIdentity = sourceCandidates(message, captured.envelope)[0]!;
        sourceIdentities.push(sourceIdentity);
        const eventId = await captureTestMessage(pool, { agent, skill }, { message, sourceIdentity, sharedAddress });
        const binding = await enrollBinding(pool, { agentId: agent.id, skillId: skill.id, eventId }, ACTOR);
        assert.equal(binding.sourceIdentity, sourceIdentity);
      }
      const activation = await setActivation(pool, { agentId: agent.id, skillId: skill.id, mode: "live", versionId: version.id, allowedRecipients: [FINANCE.address], actor: ACTOR });

      // Admission: resolve the binding, pin the event to the activation, queue the decision job.
      const admit = async (fixture: MailFixture) => {
        const mail = await parseMime(fixture.raw, { cfAuthenticationResults: fixture.authResults });
        const candidates = sourceCandidates(mail, fixture.envelope);
        const resolved = await resolveBinding(pool, sharedAddress, candidates);
        assert.equal(resolved.status, "matched");
        if (resolved.status !== "matched") throw new Error("unreachable");
        const key = deliveryKey(resolved.binding.sourceIdentity, mail);
        const { rows } = await pool.query<{ id: string }>(
          `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode,
                                       status, message_id, content_hash, mail)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'admitted', $10, $11, $12::jsonb) returning id`,
          [key, sharedAddress, resolved.binding.sourceIdentity, resolved.binding.id, agent.id, skill.id, activation.versionId, activation.generation, activation.mode, normalizeMessageId(mail.messageId), contentHash(mail), JSON.stringify(mail)],
        );
        const eventId = rows[0]!.id;
        await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: eventId, payload: { eventId } });
        return { eventId, key, mail };
      };

      // The decide job: lease it, load the pinned event and version, classify only if needed, evaluate, record, enqueue the send.
      const decide = async (classification: Classification | null) => {
        const [job] = await leaseJobs(pool, { owner: "foundation-worker", kinds: ["mail.decide"], limit: 1, leaseMs: 60_000 });
        assert.ok(job, "the admitted event queued a mail.decide job");
        const { eventId } = parseJobPayload("mail.decide", job.payload);
        const { rows } = await pool.query<{ agent_id: string; skill_id: string; version_id: string; generation: number; mode: "paused" | "shadow" | "live"; delivery_key: string; mail: unknown }>(
          "select agent_id, skill_id, version_id, generation, mode, delivery_key, mail from inbound_events where id = $1",
          [eventId],
        );
        const event = rows[0]!;
        const mail = v.parse(NormalizedMail, event.mail);
        const pinned = (await getVersion(pool, event.agent_id, event.version_id))!;
        const policy: PolicyVersion = { rules: pinned.manual.rules, categories: pinned.manual.categories, recipients: pinned.recipients };
        const decision = evaluate(policy, mail, needsClassification(policy, mail, { sharedAddress }) ? classification : null, { sharedAddress });

        const recorded = await pool.query<{ id: string }>(
          `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason, classification)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb) returning id`,
          [eventId, event.agent_id, event.skill_id, event.version_id, event.generation, event.mode, decision.action, decision.ruleId, decision.recipient, decision.reason, JSON.stringify(classification)],
        );
        if (decision.action === "forward" && event.mode === "live") {
          const effectKey = digestOf({ deliveryKey: event.delivery_key, skillId: event.skill_id, action: decision.action, recipient: decision.recipient });
          const payload = v.parse(SendBody, { v: 1, effectKey, from: sharedAddress, to: decision.recipient, subject: `Fwd: ${mail.subject}`, text: mail.text });
          await pool.query(
            `insert into outbox_effects (effect_key, agent_id, skill_id, decision_id, version_id, generation, recipient, payload, payload_hash)
             values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
            [effectKey, event.agent_id, event.skill_id, recorded.rows[0]!.id, event.version_id, event.generation, decision.recipient, JSON.stringify(payload), digestOf(payload)],
          );
        }
        assert.equal(await completeJob(pool, job), true);
        return decision;
      };

      // A sender nobody enrolled resolves to no binding, so it is never admitted.
      const stray = fixtures.autoReply();
      const strayMail = await parseMime(stray.raw, { cfAuthenticationResults: stray.authResults });
      assert.deepEqual(await resolveBinding(pool, sharedAddress, sourceCandidates(strayMail, stray.envelope)), { status: "none" });

      const invoice = await admit(fixtures.vendorInvoice());
      const classification = v.parse(Classification, { categories: ["invoice"], observations: ["Amount and payment terms present."], abstain: false, reason: "An ordinary vendor invoice." });
      assert.deepEqual(
        await decide(classification),
        { action: "forward", ruleId: "invoice-to-finance", recipient: FINANCE.address, reason: "matched:invoice-to-finance", matchedRuleIds: ["invoice-to-finance"] },
      );

      // A bank-details change is decided by a deterministic rule outranking the category rule, so no classification is needed.
      await admit(fixtures.bankDetailsChange());
      const bank = await decide(null);
      assert.equal(bank.action, "review");
      assert.equal(bank.ruleId, "bank-change");

      // The same delivery cannot be admitted twice.
      const redelivered = await parseMime(fixtures.vendorInvoice().raw, { cfAuthenticationResults: fixtures.vendorInvoice().authResults });
      assert.equal(deliveryKey(sourceIdentities[0]!, redelivered), invoice.key);
      await assert.rejects(
        pool.query(
          "insert into inbound_events (delivery_key, shared_address, status, content_hash) values ($1, $2, 'rejected', $3)",
          [invoice.key, sharedAddress, contentHash(redelivered)],
        ),
        { code: "23505" },
      );

      const activity = await listActivity(pool, agent.id);
      assert.deepEqual(
        activity.map((item) => (item.kind === "decision" ? [item.action, item.ruleId, item.mode, item.versionNumber, item.effect?.status ?? null] : item.kind)),
        [["review", "bank-change", "live", 1, null], ["forward", "invoice-to-finance", "live", 1, "pending"], "research"],
      );
      // Another agent sees none of it: only its own research run.
      assert.deepEqual((await listActivity(pool, stranger.agent.id)).map((item) => [item.kind, item.skillId]), [["research", stranger.skill.id]]);
    }),
  );
});
