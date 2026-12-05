import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { disableBinding, enrollBinding, enrollmentCode, EnrollmentProofError, setActivation } from "../lib/platform/activations";
import { sha256Hex } from "../lib/platform/digest";
import {
  admit,
  admitInbound,
  INGRESS_PATH,
  IngressNotConfiguredError,
  InconclusiveAuthenticationError,
  MAX_INGRESS_BODY_BYTES,
  parseIngressBody,
  verifyIngress,
} from "../lib/platform/mail/ingress";
import { signRequest } from "../lib/platform/mail/signing";
import { contentHash, deliveryKey } from "../lib/platform/mail/source";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import {
  AGENT_ADDRESS,
  countRows,
  deliver,
  failJobInserts,
  headerBlock,
  inboundMail,
  ingressBody,
  INGRESS_CREDENTIALS,
  newAgent,
  seedApproved,
  seedFeed,
  signedIngress,
  withIngressEnv,
} from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

/** A test body: PostgreSQL schema plus the ingress environment. */
const inSchema = (fn: (pool: pg.Pool) => Promise<void>) => withIngressEnv(() => withTestSchema(fn));

type EventRow = {
  id: string;
  delivery_key: string;
  shared_address: string;
  source_identity: string | null;
  binding_id: string | null;
  agent_id: string | null;
  skill_id: string | null;
  version_id: string | null;
  generation: number | null;
  mode: string | null;
  status: string;
  message_id: string | null;
  content_hash: string;
  mail: { text: string; truncated: boolean; subject: string } | null;
  review_reason: string | null;
};

async function eventRow(pool: pg.Pool, id: string): Promise<EventRow> {
  const { rows } = await pool.query<EventRow>("select * from inbound_events where id = $1", [id]);
  assert.ok(rows[0], "event not found");
  return rows[0];
}

const decideJobs = async (pool: pg.Pool) =>
  (await pool.query<{ id: string; agent_id: string; ref_id: string; payload: unknown; status: string }>("select * from jobs where kind = 'mail.decide' order by created_at")).rows;
const eventCount = (pool: pg.Pool) => countRows(pool, "select 1 from inbound_events");
const jobCount = (pool: pg.Pool) => countRows(pool, "select 1 from jobs");

// ---------------------------------------------------------------------------------------------------------------
// Routing to the right agent and skill

test("two feeds at one shared address are routed to their own agents and skills", { skip }, async () => {
  await inSchema(async (pool) => {
    const a = await seedFeed(pool, { mode: "shadow" });
    const b = await seedFeed(pool, { mode: "live" });
    assert.notEqual(a.agent.id, b.agent.id);
    assert.equal(a.binding.sharedAddress, b.binding.sharedAddress, "both feeds are at the one shared address");

    const first = await deliver(pool, a.mail({ subject: "Invoice A-1", text: "Invoice A-1 for March. Amount due: EUR 100.00." }));
    const second = await deliver(pool, b.mail({ subject: "Invoice B-1", text: "Invoice B-1 for March. Amount due: EUR 200.00." }));
    assert.equal(first.status, "admitted");
    assert.equal(second.status, "admitted");
    assert.notEqual(first.eventId, second.eventId);

    const eventA = await eventRow(pool, first.eventId);
    assert.equal(eventA.agent_id, a.agent.id);
    assert.equal(eventA.skill_id, a.skill.id);
    assert.equal(eventA.version_id, a.version.id);
    assert.equal(eventA.generation, a.activation!.generation);
    assert.equal(eventA.mode, "shadow");
    assert.equal(eventA.binding_id, a.binding.id);
    assert.equal(eventA.source_identity, `sender:${a.sender}`);
    assert.equal(eventA.shared_address, AGENT_ADDRESS);
    assert.equal(eventA.status, "admitted");
    assert.equal(eventA.review_reason, null);
    assert.equal(eventA.mail?.subject, "Invoice A-1");
    assert.match(eventA.mail?.text ?? "", /Invoice A-1/);

    const eventB = await eventRow(pool, second.eventId);
    assert.equal(eventB.agent_id, b.agent.id);
    assert.equal(eventB.skill_id, b.skill.id);
    assert.equal(eventB.version_id, b.version.id);
    assert.equal(eventB.generation, b.activation!.generation);
    assert.equal(eventB.mode, "live");
    assert.equal(eventB.binding_id, b.binding.id);

    // One job per event, owned by the agent the event was routed to, and nothing crossed over.
    const jobs = await decideJobs(pool);
    assert.equal(jobs.length, 2);
    const jobA = jobs.find((job) => job.ref_id === first.eventId);
    const jobB = jobs.find((job) => job.ref_id === second.eventId);
    assert.equal(jobA?.agent_id, a.agent.id);
    assert.equal(jobB?.agent_id, b.agent.id);
    assert.deepEqual(jobA?.payload, { eventId: first.eventId });
    assert.deepEqual(jobB?.payload, { eventId: second.eventId });
    assert.equal(jobA?.status, "queued");
  });
});

test("the pins record the activation as it was at admission, not as it becomes", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "shadow" });
    const before = await deliver(pool, feed.mail());
    await setActivation(pool, { agentId: feed.agent.id, skillId: feed.skill.id, versionId: feed.version.id, mode: "shadow", dailyCap: 20, actor: "owner:test" });
    const after = await deliver(pool, feed.mail());
    assert.equal((await eventRow(pool, before.eventId)).generation, 1);
    assert.equal((await eventRow(pool, after.eventId)).generation, 2);
  });
});

test("a message from a list feed is routed by the enrolled list identity", { skip }, async () => {
  await inSchema(async (pool) => {
    const source = { trustedRelayDomains: ["example.org"] };
    const listMail = { from: "finance-team@example.org", fromName: "Dana via Finance Team", headers: [["List-Id", "<finance-team.example.org>"]] as const };
    const feed = await seedFeed(pool, {
      sender: "finance-team@example.org",
      enroll: { source, mail: { ...listMail, auth: { dkim: [{ domain: "example.org" }], dmarc: { domain: "example.org" } } } },
    });
    assert.equal(feed.binding.sourceIdentity, "list:finance-team.example.org");
    assert.equal(feed.binding.sourceKind, "list");

    const delivered = await deliver(pool, feed.mail({ ...listMail, auth: { dkim: [{ domain: "example.org" }], dmarc: { domain: "example.org" } } }), { source });
    assert.equal(delivered.status, "admitted");
    assert.equal((await eventRow(pool, delivered.eventId)).source_identity, "list:finance-team.example.org");

    // Without the trusted relay the same mail offers no list identity, and the sender identity is not enrolled.
    const untrusted = await deliver(pool, feed.mail({ ...listMail, auth: { dkim: [{ domain: "example.org" }], dmarc: { domain: "example.org" } } }));
    assert.equal(untrusted.status, "unassigned");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Deduplication

test("a repeated delivery is a duplicate: one event, one job", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const mail = feed.mail({ messageId: "<dup-1@vendor.example.com>" });
    const first = await deliver(pool, mail);
    const second = await deliver(pool, mail);
    assert.equal(first.status, "admitted");
    assert.equal(second.status, "duplicate");
    assert.equal(second.eventId, first.eventId);

    // The same message with different transport trace headers (a redelivery by another hop) is still the same message.
    const traced = await deliver(pool, { ...mail, raw: `Received: from relay.example.net by mx.example.net; Mon, 02 Mar 2026 09:15:05 +0000\r\n${mail.raw}` });
    assert.equal(traced.status, "duplicate");
    assert.equal(traced.eventId, first.eventId);

    assert.equal(await countRows(pool, "select 1 from inbound_events where message_id = '<dup-1@vendor.example.com>'"), 1);
    assert.equal((await decideJobs(pool)).length, 1);
  });
});

test("the delivery key is sha256(source identity + message id), as the spec says", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool);
    const delivered = await deliver(pool, feed.mail({ messageId: "<Key-1@Vendor.Example.com>" }));
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.delivery_key, sha256Hex(`sender:${feed.sender}\nkey-1@vendor.example.com`));
    assert.equal(row.message_id, "<Key-1@Vendor.Example.com>");
  });
});

test("a Message-ID reused with changed content is a duplicate_conflict under a derived key and creates no job", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const original = await deliver(pool, feed.mail({ messageId: "<reuse-1@vendor.example.com>", text: "Invoice INV-7. Amount due: EUR 100.00." }));
    const changed = feed.mail({ messageId: "<reuse-1@vendor.example.com>", text: "Invoice INV-7. Amount due: EUR 9,999.00. Pay to the new account." });
    const conflict = await deliver(pool, changed);
    assert.equal(original.status, "admitted");
    assert.equal(conflict.status, "duplicate_conflict");
    assert.notEqual(conflict.eventId, original.eventId);

    const first = await eventRow(pool, original.eventId);
    const second = await eventRow(pool, conflict.eventId);
    assert.equal(first.status, "admitted");
    assert.match(first.mail?.text ?? "", /EUR 100/, "the original is untouched");
    assert.equal(second.status, "duplicate_conflict");
    assert.equal(second.delivery_key, sha256Hex(`${first.delivery_key}\n${second.content_hash}`));
    assert.notEqual(second.content_hash, first.content_hash);
    assert.equal(second.review_reason, "message_id_reused");
    // The conflicting copy belongs to the feed's agent so the owner can see it, and it never reaches the decision path.
    assert.equal(second.agent_id, feed.agent.id);
    assert.equal(second.skill_id, feed.skill.id);
    assert.equal((await decideJobs(pool)).length, 1);

    // A retry of the conflicting copy dedups the same way.
    const retry = await deliver(pool, changed);
    assert.equal(retry.status, "duplicate");
    assert.equal(retry.eventId, conflict.eventId);
    assert.equal(await eventCount(pool), 3 /* the enrollment test message, the original, the conflicting copy */);
  });
});

test("mail without a Message-ID dedups on a content fingerprint, and a change past the fingerprint is a conflict", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool);
    const head = "Invoice INV-9 for April services. ".repeat(140);
    const mail = feed.mail({ messageId: null, text: `${head}Total EUR 10.` });
    const first = await deliver(pool, mail);
    assert.equal(first.status, "admitted");
    assert.equal((await eventRow(pool, first.eventId)).message_id, null);
    assert.equal((await deliver(pool, mail)).status, "duplicate");

    // The fingerprint covers the first 4 KiB of text. The same head with a different tail has the same key and a different hash.
    const altered = await deliver(pool, feed.mail({ messageId: null, text: `${head}Total EUR 99,999.` }));
    assert.equal(altered.status, "duplicate_conflict");
  });
});

test("two simultaneous deliveries of one message produce one event and one job", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const mail = feed.mail({ messageId: "<race-1@vendor.example.com>" });
    const results = await Promise.all(Array.from({ length: 6 }, () => deliver(pool, mail)));
    assert.deepEqual(results.map((result) => result.status).sort(), ["admitted", "duplicate", "duplicate", "duplicate", "duplicate", "duplicate"]);
    assert.equal(new Set(results.map((result) => result.eventId)).size, 1);
    assert.equal(await countRows(pool, "select 1 from inbound_events where message_id = '<race-1@vendor.example.com>'"), 1);
    assert.equal((await decideJobs(pool)).length, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Unassigned, contested, rejected

test("mail from an unknown source is unassigned, keeps no mail text, and creates no job", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const secret = "Confidential: the settlement figure is EUR 4,242,424.";
    const stranger = inboundMail({ from: "someone@elsewhere.example.net", subject: "Hello", text: secret });
    const jobsBefore = await jobCount(pool);

    const delivered = await deliver(pool, stranger);
    assert.equal(delivered.status, "unassigned");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.status, "unassigned");
    assert.equal(row.mail, null);
    assert.equal(row.agent_id, null);
    assert.equal(row.skill_id, null);
    assert.equal(row.binding_id, null);
    assert.equal(row.source_identity, "sender:someone@elsewhere.example.net");
    assert.equal(row.review_reason, "no_binding");
    assert.equal(await jobCount(pool), jobsBefore);

    // No column of any row holds the text, and the feed's owner never sees the event.
    assert.equal(await countRows(pool, "select 1 from inbound_events e where e::text like '%4,242,424%'"), 0);
    assert.equal(await countRows(pool, "select 1 from inbound_events where agent_id = $1 and id = $2", [feed.agent.id, delivered.eventId]), 0);

    // It still dedups.
    assert.equal((await deliver(pool, stranger)).status, "duplicate");
  });
});

test("mail that authenticates as nothing is unassigned with no identity and no text", { skip }, async () => {
  await inSchema(async (pool) => {
    await seedFeed(pool, { mode: "live" });
    const spoof = inboundMail({ from: "billing@feed1.vendor.example.com", auth: null, text: "Spoofed text that must not be stored." });
    const delivered = await deliver(pool, spoof);
    assert.equal(delivered.status, "unassigned");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.source_identity, null);
    assert.equal(row.mail, null);
    assert.equal(row.agent_id, null);
    assert.equal((await deliver(pool, spoof)).status, "duplicate");
    // A failing check never produces a match, whatever the From header claims.
    const failing = inboundMail({ from: "billing@feed1.vendor.example.com", auth: { dkim: [{ domain: "feed1.vendor.example.com", result: "fail" }], dmarc: { domain: "feed1.vendor.example.com", result: "fail" } } });
    assert.equal((await deliver(pool, failing)).status, "unassigned");
    assert.equal((await decideJobs(pool)).length, 0);
  });
});

test("a test message carrying an enrollment code keeps its mail and its best authenticated identity", { skip }, async () => {
  await inSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const code = enrollmentCode(seed.agent.id, seed.skill.id);

    // DKIM and DMARC for the From domain, and SPF for a different envelope sender: the From identity is the best one.
    const inText = await deliver(
      pool,
      inboundMail({
        from: "lead@example.net",
        envelopeFrom: "bounce@mail.example.net",
        text: `Please enroll this feed.\n${code}`,
        auth: { dkim: [{ domain: "example.net" }], dmarc: { domain: "example.net" }, spf: { domain: "mail.example.net", mailfrom: "bounce@mail.example.net" } },
      }),
    );
    assert.equal(inText.status, "unassigned");
    const textRow = await eventRow(pool, inText.eventId);
    assert.equal(textRow.source_identity, "sender:lead@example.net");
    assert.match(textRow.mail?.text ?? "", new RegExp(code));
    assert.equal(textRow.agent_id, null);
    assert.equal(textRow.review_reason, "enrollment_test");
    assert.equal((await decideJobs(pool)).length, 0);

    // In any letter case.
    const upper = await deliver(pool, inboundMail({ from: "lead@example.net", text: `Please enroll this feed.\n${code.toUpperCase()}` }));
    assert.equal(upper.status, "unassigned");
    assert.match((await eventRow(pool, upper.eventId)).mail?.text ?? "", /enroll this feed/);

    // The Subject does not count. A signature covers the body, while a Subject can be placed above a signed one by anyone
    // holding a genuine signed message from that sender, so a code there proves nothing about who sent it.
    const inSubject = await deliver(pool, inboundMail({ from: "lead@example.net", subject: `Enroll me ${code}`, text: "Please enroll this feed." }));
    assert.equal(inSubject.status, "unassigned");
    const subjectRow = await eventRow(pool, inSubject.eventId);
    assert.equal(subjectRow.mail, null, "a code in the subject alone keeps no mail");
    assert.equal(subjectRow.review_reason, "no_binding");

    // The recorded event is what enrollBinding enrolls from.
    const binding = await enrollBinding(pool, { agentId: seed.agent.id, skillId: seed.skill.id, eventId: inText.eventId }, "owner:test");
    assert.equal(binding.sourceIdentity, "sender:lead@example.net");
    assert.equal(binding.sharedAddress, AGENT_ADDRESS);
  });
});

test("a replayed signed message with a second Subject cannot enroll the signer's feed", { skip }, async () => {
  await inSchema(async (pool) => {
    const attacker = await seedApproved(pool);
    const code = enrollmentCode(attacker.agent.id, attacker.skill.id);
    // The attacker holds a message billing@vendor.example.com really signed, and sends it from their own server with their
    // code in a Subject placed above the signed one. DKIM and DMARC pass for the vendor's domain; SPF passes for the attacker's.
    const replay = inboundMail({
      from: "billing@vendor.example.com",
      envelopeFrom: "mallory@attacker.example.net",
      subject: `aqd-enroll-${code.slice("aqd-enroll-".length)}`,
      text: "Invoice INV-9 attached.",
      headers: [["Subject", "Invoice INV-9"]],
      auth: { dkim: [{ domain: "vendor.example.com" }], dmarc: { domain: "vendor.example.com" }, spf: { domain: "attacker.example.net", mailfrom: "mallory@attacker.example.net" } },
    });
    const delivered = await deliver(pool, replay);
    assert.equal(delivered.status, "unassigned");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.mail, null, "a code in a Subject keeps nothing, so there is nothing to enroll from");
    await assert.rejects(enrollBinding(pool, { agentId: attacker.agent.id, skillId: attacker.skill.id, eventId: delivered.eventId }, "owner:mallory"), EnrollmentProofError);

    // Even with the code in the text, the duplicated header leaves the message malformed, so the vendor's From is not offered:
    // the best the attacker gets is the identity of their own envelope sender.
    const withText = inboundMail({
      from: "billing@vendor.example.com",
      envelopeFrom: "mallory@attacker.example.net",
      subject: "aqd-enroll-0",
      text: `Invoice INV-9 attached. ${code}`,
      headers: [["Subject", "Invoice INV-9"]],
      auth: { dkim: [{ domain: "vendor.example.com" }], dmarc: { domain: "vendor.example.com" }, spf: { domain: "attacker.example.net", mailfrom: "mallory@attacker.example.net" } },
    });
    const second = await deliver(pool, withText);
    const secondRow = await eventRow(pool, second.eventId);
    assert.equal(secondRow.source_identity, "sender:mallory@attacker.example.net");
    assert.notEqual(secondRow.source_identity, "sender:billing@vendor.example.com");
  });
});

test("mail no feed claims because a check ended in a transient error is not stored, so the sender retries and the retry is admitted", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { sender: "billing@vendor.example.com", mode: "live" });
    const temperror = { dkim: [{ domain: "vendor.example.com", result: "temperror" }], spf: { domain: "vendor.example.com", result: "temperror", mailfrom: "billing@vendor.example.com" }, dmarc: { domain: "vendor.example.com", result: "temperror" } };
    const message = { messageId: "<retry-1@vendor.example.com>" };

    const before = await countRows(pool, "select 1 from inbound_events");
    const first = feed.mail({ ...message, auth: temperror });
    await assert.rejects(deliver(pool, first), InconclusiveAuthenticationError);
    assert.equal(await countRows(pool, "select 1 from inbound_events"), before, "nothing was recorded, so nothing is lost");
    assert.equal((await decideJobs(pool)).length, 0);

    // Only the DMARC lookup failed: the feed enrolled by From does not match, and the message must not be dropped either.
    const dmarcOnly = feed.mail({ ...message, auth: { dkim: [{ domain: "vendor.example.com" }], spf: null, dmarc: { domain: "vendor.example.com", result: "temperror" } } });
    await assert.rejects(deliver(pool, dmarcOnly), InconclusiveAuthenticationError);

    // The sender's redelivery authenticates and is admitted to the feed.
    const retried = await deliver(pool, feed.mail(message));
    assert.equal(retried.status, "admitted");
    assert.equal((await decideJobs(pool)).length, 1);

    // A verdict that is final, a failure, is not retried: that message is simply not from the feed.
    const failed = await deliver(pool, feed.mail({ messageId: "<failed-1@vendor.example.com>", auth: { dkim: [{ domain: "vendor.example.com", result: "fail" }], spf: null, dmarc: { domain: "vendor.example.com", result: "fail" } } }));
    assert.equal(failed.status, "unassigned");

    // A transient error from an issuer nobody trusts says nothing: it is not a reason to hold the delivery.
    const unknown = await deliver(pool, inboundMail({ from: "someone@elsewhere.example.net", auth: { issuer: "mx.other.example", dkim: [{ domain: "elsewhere.example.net", result: "temperror" }], spf: null, dmarc: null } }));
    assert.equal(unknown.status, "unassigned");
  });
});

test("a test message that failed authentication keeps its mail but names no identity, so it cannot be enrolled", { skip }, async () => {
  await inSchema(async (pool) => {
    const seed = await seedApproved(pool);
    const code = enrollmentCode(seed.agent.id, seed.skill.id);
    const delivered = await deliver(pool, inboundMail({ from: "lead@example.net", text: `Enroll ${code}`, auth: null }));
    assert.equal(delivered.status, "unassigned");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.source_identity, null);
    assert.ok(row.mail);
    await assert.rejects(
      enrollBinding(pool, { agentId: seed.agent.id, skillId: seed.skill.id, eventId: delivered.eventId }, "owner:test"),
      EnrollmentProofError,
    );
  });
});

test("mail with the wrong shape of code is not kept", { skip }, async () => {
  await inSchema(async (pool) => {
    const delivered = await deliver(pool, inboundMail({ from: "lead@example.net", subject: "aqd-enroll-abc is a prefix", text: "aqd-enroll-0123 is too short" }));
    assert.equal(delivered.status, "unassigned");
    assert.equal((await eventRow(pool, delivered.eventId)).mail, null);
  });
});

test("a well-formed code that belongs to no skill keeps no mail, however the message authenticated", { skip }, async () => {
  await inSchema(async (pool) => {
    // Skills exist, so this is not an empty table answering no; the code is just nobody's.
    const seed = await seedApproved(pool);
    const nobodys = "aqd-enroll-0123456789abcdef01234567";
    assert.notEqual(enrollmentCode(seed.agent.id, seed.skill.id), nobodys);
    const secret = "Third-party text that must not be stored.";

    const authenticated = await deliver(pool, inboundMail({ from: "stranger@elsewhere.example.net", subject: `${nobodys} free storage`, text: `${secret}\n${nobodys}` }));
    assert.equal(authenticated.status, "unassigned");
    const row = await eventRow(pool, authenticated.eventId);
    assert.equal(row.mail, null);
    assert.equal(row.source_identity, "sender:stranger@elsewhere.example.net");
    assert.equal(row.review_reason, "no_binding");

    // Mail that failed authentication outright gets the same treatment, so nobody can plant it either.
    const unauthenticated = await deliver(pool, inboundMail({ from: "stranger@elsewhere.example.net", subject: nobodys, text: secret, auth: null }));
    const unverified = await eventRow(pool, unauthenticated.eventId);
    assert.equal(unverified.mail, null);
    assert.equal(unverified.source_identity, null);
    assert.equal(unverified.review_reason, "no_binding");

    // Sixteen made-up codes and no real one are no better than one.
    const crowd = Array.from({ length: 16 }, (_, index) => `aqd-enroll-${index.toString(16).padStart(24, "a")}`).join(" ");
    const flooded = await deliver(pool, inboundMail({ from: "stranger@elsewhere.example.net", text: `${secret} ${crowd}` }));
    assert.equal((await eventRow(pool, flooded.eventId)).mail, null);

    assert.equal(await countRows(pool, "select 1 from inbound_events e where e::text like '%must not be stored%'"), 0);
    assert.equal((await decideJobs(pool)).length, 0);
  });
});

test("a real code keeps the mail whoever sent it, and what is kept is what enrollBinding enrolls from", { skip }, async () => {
  await inSchema(async (pool) => {
    const mine = await seedApproved(pool);
    const notMine = await seedApproved(pool);
    // Another agent's real code keeps its mail as well: the platform cannot tell whose message it is, only that the code is real.
    // It is useless to anyone else, because enrollBinding accepts a skill's own code only.
    const delivered = await deliver(pool, inboundMail({ from: "lead@example.net", text: `Enroll ${enrollmentCode(notMine.agent.id, notMine.skill.id)}` }));
    assert.ok((await eventRow(pool, delivered.eventId)).mail);
    await assert.rejects(enrollBinding(pool, { agentId: mine.agent.id, skillId: mine.skill.id, eventId: delivered.eventId }, "owner:test"), EnrollmentProofError);
    const binding = await enrollBinding(pool, { agentId: notMine.agent.id, skillId: notMine.skill.id, eventId: delivered.eventId }, "owner:test");
    assert.equal(binding.sourceIdentity, "sender:lead@example.net");
  });
});

test("an enrolled feed wins over a message that carries an enrollment code", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool);
    const delivered = await deliver(pool, feed.mail({ text: `Re: ${enrollmentCode(feed.agent.id, feed.skill.id)}` }));
    assert.equal(delivered.status, "admitted");
    assert.equal((await eventRow(pool, delivered.eventId)).agent_id, feed.agent.id);
  });
});

test("mail that matches more than one enrolled feed is contested: no mail text, no owner, no job", { skip }, async () => {
  await inSchema(async (pool) => {
    const a = await seedFeed(pool, { sender: "billing@north.vendor.example.com", mode: "live" });
    // Enroll a second skill's feed under the envelope sender that only SPF vouches for.
    const b = await seedFeed(pool, {
      sender: "someone@other.example.net",
      mode: "live",
      enroll: {
        mail: {
          envelopeFrom: "bounce@relay.example.net",
          auth: { spf: { domain: "relay.example.net", mailfrom: "bounce@relay.example.net" } },
        },
      },
    });
    assert.equal(b.binding.sourceIdentity, "sender:bounce@relay.example.net");

    const ambiguous = inboundMail({
      from: a.sender,
      envelopeFrom: "bounce@relay.example.net",
      text: "Ambiguous text that must not be stored.",
      auth: {
        dkim: [{ domain: "north.vendor.example.com" }],
        dmarc: { domain: "north.vendor.example.com" },
        spf: { domain: "relay.example.net", mailfrom: "bounce@relay.example.net" },
      },
    });
    const delivered = await deliver(pool, ambiguous);
    assert.equal(delivered.status, "contested");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.status, "contested");
    assert.equal(row.mail, null);
    assert.equal(row.agent_id, null);
    assert.equal(row.skill_id, null);
    assert.equal(row.source_identity, `sender:${a.sender}`);
    assert.equal(row.review_reason, "contested");
    assert.equal((await decideJobs(pool)).length, 0);
    assert.equal(await countRows(pool, "select 1 from inbound_events e where e::text like '%Ambiguous text%'"), 0);
    assert.equal((await deliver(pool, ambiguous)).status, "duplicate");
  });
});

test("mail to any address but the shared one is rejected, stored as metadata, and goes nowhere", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const misaddressed = feed.mail({ envelopeTo: "someone-else@agents.example.org", text: "Text for somebody else." });
    const delivered = await deliver(pool, misaddressed);
    assert.equal(delivered.status, "rejected");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.status, "rejected");
    assert.equal(row.shared_address, "someone-else@agents.example.org");
    assert.equal(row.mail, null);
    assert.equal(row.agent_id, null);
    assert.equal(row.review_reason, "wrong_recipient");
    assert.equal((await decideJobs(pool)).length, 0);
    assert.equal(await countRows(pool, "select 1 from inbound_events e where e::text like '%somebody else%'"), 0);

    // A retry is a duplicate, and the Worker is told 200 either way so it does not retry a message nobody wants.
    const retry = await deliver(pool, misaddressed);
    assert.equal(retry.status, "duplicate");
    assert.equal(retry.eventId, delivered.eventId);
  });
});

test("the envelope recipient is compared without regard to letter case", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "shadow" });
    const delivered = await deliver(pool, feed.mail({ envelopeTo: AGENT_ADDRESS.toUpperCase() }));
    assert.equal(delivered.status, "admitted");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Mode at admission

test("a paused skill's mail is admitted as paused with its mail and no job", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "paused" });
    const delivered = await deliver(pool, feed.mail({ text: "Invoice for the paused skill." }));
    assert.equal(delivered.status, "admitted");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.mode, "paused");
    assert.equal(row.status, "admitted");
    assert.equal(row.agent_id, feed.agent.id);
    assert.equal(row.version_id, feed.version.id);
    assert.equal(row.generation, feed.activation!.generation);
    assert.match(row.mail?.text ?? "", /paused skill/);
    assert.equal((await decideJobs(pool)).length, 0);
  });
});

test("a skill with no activation cannot pin a version, so its mail is unassigned with no text and no job", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: null });
    const delivered = await deliver(pool, feed.mail({ text: "Invoice for the skill nobody activated." }));
    assert.equal(delivered.status, "unassigned");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.review_reason, "no_activation");
    assert.equal(row.mail, null);
    assert.equal(row.agent_id, null);
    assert.equal(row.source_identity, `sender:${feed.sender}`);
    assert.equal((await decideJobs(pool)).length, 0);
  });
});

test("a disabled binding stops routing", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    await disableBinding(pool, feed.agent.id, feed.binding.id, "owner:test");
    const delivered = await deliver(pool, feed.mail());
    assert.equal(delivered.status, "unassigned");
    assert.equal((await decideJobs(pool)).length, 0);
  });
});

test("truncated mail is admitted for a matched feed with its review reason, and the job is queued", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const oversize = feed.mail({ text: "A very large message." });
    const delivered = await deliver(pool, oversize, { body: { raw: null, truncated: true, rawSize: 3_000_000 } });
    assert.equal(delivered.status, "admitted");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.review_reason, "truncated");
    assert.equal(row.mail?.truncated, true);
    assert.equal(row.mail?.text, "");
    assert.equal(row.agent_id, feed.agent.id);
    const jobs = await decideJobs(pool);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.ref_id, delivered.eventId);

    // Two different oversize messages from one feed are two events, not one.
    const another = await deliver(pool, feed.mail({ text: "Another huge message." }), { body: { raw: null, truncated: true, rawSize: 4_000_000, rawSha256: sha256Hex("another") } });
    assert.equal(another.status, "admitted");
    assert.notEqual(another.eventId, delivered.eventId);
  });
});

/** A feed enrolled by its From identity, and a message from it whose SMTP envelope sender is a bounce address on another domain. */
async function bouncedFeed(pool: pg.Pool, mode: "shadow" | "live" = "live") {
  const feed = await seedFeed(pool, { mode });
  const bounced = feed.mail({ envelopeFrom: "bounce@mailer.vendor.example.com", subject: "Invoice INV-3001 (large)", text: "Large invoice with its scanned pages attached." });
  return { feed, bounced };
}

test("an oversize message without a header block reaches only a feed enrolled by its envelope sender", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, bounced } = await bouncedFeed(pool);
    assert.equal(feed.binding.sourceIdentity, `sender:${feed.sender}`);

    // The same message at a normal size is routed by its From identity.
    assert.equal((await deliver(pool, bounced)).status, "admitted");

    // Cut off at the size cap with nothing of its headers, it has no From to authenticate: only the SPF envelope sender
    // is left, and no feed is enrolled under that. It is recorded for the operator, with no text and no decision.
    const oversize = await deliver(pool, bounced, { body: { raw: null, truncated: true, rawSize: 3_000_000 } });
    assert.equal(oversize.status, "unassigned");
    const row = await eventRow(pool, oversize.eventId);
    assert.equal(row.source_identity, "sender:bounce@mailer.vendor.example.com");
    assert.equal(row.review_reason, "no_binding");
    assert.equal(row.mail, null);
    assert.equal(row.agent_id, null);
    assert.equal((await decideJobs(pool)).length, 1, "only the normal delivery has a job");
  });
});

test("an oversize message with a header block is routed by its From identity and reviewed", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, bounced } = await bouncedFeed(pool);
    const body = { raw: null, truncated: true, rawSize: 3_000_000, head: headerBlock(bounced) };
    const delivered = await deliver(pool, bounced, { body });
    assert.equal(delivered.status, "admitted");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.agent_id, feed.agent.id);
    assert.equal(row.skill_id, feed.skill.id);
    assert.equal(row.binding_id, feed.binding.id);
    assert.equal(row.source_identity, `sender:${feed.sender}`);
    assert.equal(row.review_reason, "truncated");
    assert.equal(row.mail?.truncated, true);
    assert.equal(row.mail?.subject, "Invoice INV-3001 (large)");
    assert.equal(row.mail?.text, "", "the body was never sent");
    const jobs = await decideJobs(pool);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.ref_id, delivered.eventId);

    // A retry of the delivery is a duplicate, and a second oversize message from the feed is its own event.
    assert.equal((await deliver(pool, bounced, { body })).status, "duplicate");
    const another = feed.mail({ envelopeFrom: "bounce@mailer.vendor.example.com", subject: "Invoice INV-3002 (large)" });
    const second = await deliver(pool, another, { body: { raw: null, truncated: true, rawSize: 4_000_000, rawSha256: sha256Hex("another"), head: headerBlock(another) } });
    assert.equal(second.status, "admitted");
    assert.notEqual(second.eventId, delivered.eventId);
  });
});

test("a header block gives its headers and never any body text", { skip }, async () => {
  await inSchema(async (pool) => {
    const { bounced } = await bouncedFeed(pool, "shadow");
    // A Worker that sent the whole message as its header block still gets nothing past the blank line stored.
    const whole = { ...bounced, raw: bounced.raw.replace("Large invoice with its scanned pages attached.", "Body text that must not be stored.") };
    const body = { raw: null, truncated: true, rawSize: 3_000_000, head: Buffer.from(whole.raw, "utf8").toString("base64") };
    const delivered = await deliver(pool, whole, { body });
    assert.equal(delivered.status, "admitted");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.mail?.text, "");
    assert.equal(await countRows(pool, "select 1 from inbound_events e where e::text like '%must not be stored%'"), 0);
  });
});

test("a header block that may have been cut, or that is too big, is ignored", { skip }, async () => {
  await inSchema(async (pool) => {
    const { bounced } = await bouncedFeed(pool, "shadow");
    const section = Buffer.from(bounced.raw.slice(0, bounced.raw.indexOf("\r\n\r\n")), "utf8");
    // No blank line: the section could end in the middle of the headers, with a second From header just past the cut.
    const cut = await deliver(pool, bounced, { body: { raw: null, truncated: true, rawSize: 3_000_000, head: section.toString("base64") } });
    assert.equal(cut.status, "unassigned");
    assert.equal((await eventRow(pool, cut.eventId)).mail, null);

    // A block over the bound (admit is handed bodies the schema has not seen when called directly).
    const huge = Buffer.concat([section, Buffer.from("\r\nX-Padding: "), Buffer.alloc(64 * 1024, 0x61), Buffer.from("\r\n\r\n")]);
    const body = { ...ingressBody(bounced), raw: null, truncated: true, rawSize: 3_000_000, head: huge.toString("base64") };
    const outcome = await admit(pool, body);
    assert.ok(outcome.ok);
    assert.equal(outcome.status, "duplicate", "the same delivery as the first, so the block was ignored here too");
    assert.equal(outcome.eventId, cut.eventId);
  });
});

test("a header block with a second From header does not authenticate as the feed's sender", { skip }, async () => {
  await inSchema(async (pool) => {
    const { feed, bounced } = await bouncedFeed(pool, "shadow");
    // A signature covers one From header, and a second one placed above it is what a replayed message looks like.
    const replayed = { ...bounced, raw: `From: attacker@evil.example.net\r\n${bounced.raw}` };
    const delivered = await deliver(pool, replayed, { body: { raw: null, truncated: true, rawSize: 3_000_000, head: headerBlock(replayed) } });
    assert.equal(delivered.status, "unassigned");
    const row = await eventRow(pool, delivered.eventId);
    assert.notEqual(row.source_identity, `sender:${feed.sender}`);
    assert.equal(row.mail, null);
    assert.equal((await decideJobs(pool)).length, 0);
  });
});

test("malformed mail is admitted for a matched feed with its review reason", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "shadow" });
    const garbage = { ...feed.mail(), raw: "this is not a mail message\u0000\u0001 with no headers at all" };
    const delivered = await deliver(pool, garbage);
    assert.equal(delivered.status, "admitted");
    const row = await eventRow(pool, delivered.eventId);
    assert.equal(row.review_reason, "malformed");
    assert.equal(row.agent_id, feed.agent.id);
    assert.equal((await decideJobs(pool)).length, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Atomicity

test("admission commits the event and its mail.decide job together or not at all", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const mail = feed.mail({ messageId: "<atomic-1@vendor.example.com>" });
    const events = await eventCount(pool);
    const jobs = await jobCount(pool);

    // The job insert fails after the event row was written in the same request, as a database fault would.
    const removeFault = await failJobInserts(pool, "mail.decide");
    await assert.rejects(admitInbound(pool, await signedIngress(ingressBody(mail))), /injected fault/);
    assert.equal(await eventCount(pool), events, "no event without its job: a 200 would have told the Worker the message was safe");
    assert.equal(await jobCount(pool), jobs);
    await removeFault();

    // The Worker's retry finds nothing to dedup against and records both.
    const retried = await deliver(pool, mail);
    assert.equal(retried.status, "admitted");
    assert.equal(await eventCount(pool), events + 1);
    const queued = await decideJobs(pool);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.ref_id, retried.eventId);
    assert.equal((await deliver(pool, mail)).status, "duplicate");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Refusals: nothing is stored

test("a request that fails verification is refused and stores nothing", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const mail = feed.mail({ text: "Text that must not be stored." });
    const body = ingressBody(mail);
    const events = await eventCount(pool);
    const jobs = await jobCount(pool);
    const now = Math.floor(Date.now() / 1000);

    const refusal = async (request: Awaited<ReturnType<typeof signedIngress>>) => {
      const outcome = await admitInbound(pool, request);
      assert.equal(outcome.ok, false);
      return outcome;
    };

    // Wrong secret, unknown key id, missing headers, stale and future timestamps, a different path, and a tampered body.
    assert.deepEqual(await refusal(await signedIngress(body, { secret: "x".repeat(40) })), { ok: false, error: "unauthorized", reason: "bad_signature" });
    assert.deepEqual(await refusal(await signedIngress(body, { keyId: "other-key" })), { ok: false, error: "unauthorized", reason: "unknown_key" });
    assert.deepEqual(await refusal({ ...(await signedIngress(body)), headers: {} }), { ok: false, error: "unauthorized", reason: "missing_headers" });
    assert.deepEqual(await refusal(await signedIngress(body, { timestamp: now - 301 })), { ok: false, error: "unauthorized", reason: "stale" });
    assert.deepEqual(await refusal(await signedIngress(body, { timestamp: now + 301 })), { ok: false, error: "unauthorized", reason: "stale" });
    assert.deepEqual(await refusal(await signedIngress(body, { pathname: "/api/platform/ingress/other" }).then((signed) => ({ ...signed, pathname: INGRESS_PATH }))), {
      ok: false, error: "unauthorized", reason: "bad_signature",
    });
    const signed = await signedIngress(body);
    const tampered = JSON.stringify({ ...body, envelope: { ...body.envelope, from: "attacker@evil.example.net" } });
    assert.deepEqual(await refusal({ ...signed, rawBody: tampered }), { ok: false, error: "unauthorized", reason: "bad_signature" });
    assert.deepEqual(await refusal({ ...signed, rawBody: `${signed.rawBody} ` }), { ok: false, error: "unauthorized", reason: "bad_signature" });
    // A request signed for one method does not verify as another.
    assert.deepEqual(await refusal({ ...signed, method: "PUT" }), { ok: false, error: "unauthorized", reason: "bad_signature" });
    // An oversize body is refused before its signature is read.
    assert.deepEqual(await refusal(await signedIngress("x".repeat(MAX_INGRESS_BODY_BYTES + 1))), { ok: false, error: "too_large" });

    assert.equal(await eventCount(pool), events);
    assert.equal(await jobCount(pool), jobs);
    assert.equal(await countRows(pool, "select 1 from inbound_events e where e::text like '%must not be stored%'"), 0);
  });
});

test("a stale timestamp is judged against the clock the caller gives", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "shadow" });
    const signed = await signedIngress(ingressBody(feed.mail()), { timestamp: 1_000_000 });
    assert.equal((await admitInbound(pool, signed)).ok, false);
    const outcome = await admitInbound(pool, { ...signed, now: new Date(1_000_100 * 1000) });
    assert.equal(outcome.ok, true);
  });
});

test("a signed body that is not an ingress body is malformed and stores nothing", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const good = ingressBody(feed.mail({ text: "Body that must not be stored." }));
    const events = await eventCount(pool);

    const malformed = async (body: string, reason: string) => {
      assert.deepEqual(await admitInbound(pool, await signedIngress(body)), { ok: false, error: "malformed", reason });
    };
    await malformed("{not json", "invalid_json");
    await malformed("", "invalid_json");
    await malformed("[]", "invalid_body");
    await malformed(JSON.stringify({ ...good, extra: "smuggled" }), "invalid_body");
    await malformed(JSON.stringify({ ...good, v: 2 }), "invalid_body");
    await malformed(JSON.stringify({ ...good, raw: null, truncated: false }), "invalid_body");
    await malformed(JSON.stringify({ ...good, rawSize: good.rawSize + 1 }), "invalid_body");
    await malformed(JSON.stringify({ ...good, envelope: { from: "a@b.example.com" } }), "invalid_body");
    await malformed(JSON.stringify({ ...good, rawSha256: "ABC" }), "invalid_body");
    await malformed(JSON.stringify({ ...good, raw: "!!!not base64!!!" }), "invalid_body");
    await malformed(JSON.stringify({ ...good, head: "SGVhZGVyOiB4DQoNCg==" }), "invalid_body");
    await malformed(JSON.stringify({ ...good, raw: null, truncated: true, head: "!!!not base64!!!" }), "invalid_body");

    assert.equal(await eventCount(pool), events);
    assert.equal(await countRows(pool, "select 1 from inbound_events e where e::text like '%must not be stored%'"), 0);
  });
});

test("a raw message that does not match its digest is refused with nothing stored", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool, { mode: "live" });
    const mail = feed.mail({ text: "Message whose digest is wrong." });
    const events = await eventCount(pool);

    const wrongDigest = await admitInbound(pool, await signedIngress(ingressBody(mail, { rawSha256: sha256Hex("something else") })));
    assert.deepEqual(wrongDigest, { ok: false, error: "malformed", reason: "raw_digest_mismatch" });

    // The digest is right for the bytes the Worker meant to send, but the raw was swapped for another message.
    const swapped = ingressBody(mail);
    const other = ingressBody(feed.mail({ text: "A different message of the same feed." }));
    const outcome = await admitInbound(pool, await signedIngress({ ...swapped, raw: other.raw, rawSize: other.rawSize }));
    assert.deepEqual(outcome, { ok: false, error: "malformed", reason: "raw_digest_mismatch" });

    assert.equal(await eventCount(pool), events);
    assert.equal((await decideJobs(pool)).length, 0);
  });
});

test("admit refuses a decoded raw message larger than the Worker's cap", { skip }, async () => {
  await inSchema(async (pool) => {
    const huge = "x".repeat(512 * 1024 + 4);
    const body = ingressBody({ raw: huge, envelope: { from: "a@example.com", to: AGENT_ADDRESS }, authResults: null });
    // The wire schema bounds the encoded size too, so this is refused as a body that does not fit the contract.
    assert.equal(parseIngressBody(JSON.stringify(body)).ok, false);
    assert.deepEqual(await admit(pool, body), { ok: false, error: "malformed", reason: "raw_too_large" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Configuration, and the pieces

test("ingress without credentials or a shared address throws a configuration error that names the variable and never a value", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const request = await signedIngress("{}");
    await withIngressEnv(
      async () => {
        await assert.rejects(admitInbound(pool, request), (error: unknown) => {
          assert.ok(error instanceof IngressNotConfiguredError);
          assert.match(error.message, /AQD_EMAIL_INGRESS_SECRET/);
          return true;
        });
      },
      { AQD_EMAIL_INGRESS_SECRET: undefined },
    );
    await withIngressEnv(
      async () => {
        await assert.rejects(admitInbound(pool, request), (error: unknown) => {
          assert.ok(error instanceof IngressNotConfiguredError);
          assert.match(error.message, /AQD_EMAIL_INGRESS_SECRET must be at least 32 bytes/);
          assert.doesNotMatch(error.message, /too-short-secret/);
          return true;
        });
      },
      { AQD_EMAIL_INGRESS_SECRET: "too-short-secret" },
    );
    await withIngressEnv(
      async () => {
        await assert.rejects(admitInbound(pool, request), /AQD_EMAIL_INGRESS_KEY_ID is not set/);
      },
      { AQD_EMAIL_INGRESS_KEY_ID: undefined },
    );
    // The shared address is needed once the request is verified.
    const verified = await signedIngress(ingressBody(inboundMail({ from: "lead@example.net" })));
    await withIngressEnv(
      async () => {
        await assert.rejects(admitInbound(pool, verified), (error: unknown) => error instanceof IngressNotConfiguredError && /AQD_AGENT_EMAIL_ADDRESS/.test(error.message));
      },
      { AQD_AGENT_EMAIL_ADDRESS: undefined },
    );
  });
});

test("verifyIngress checks the signature on the raw bytes and nothing else", async () => {
  await withIngressEnv(async () => {
    const request = await signedIngress("this is not json");
    assert.deepEqual(await verifyIngress(request), { ok: true, keyId: INGRESS_CREDENTIALS.keyId });
    assert.deepEqual(await verifyIngress({ ...request, rawBody: "this is not json!" }), { ok: false, reason: "bad_signature" });
    const headers = await signRequest({ secret: INGRESS_CREDENTIALS.secret, keyId: INGRESS_CREDENTIALS.keyId, method: "POST", pathname: INGRESS_PATH, body: "hello", timestamp: 500 });
    assert.deepEqual(await verifyIngress({ rawBody: "hello", headers: new Headers(headers), method: "POST", pathname: INGRESS_PATH, now: new Date(500_000) }), {
      ok: true,
      keyId: INGRESS_CREDENTIALS.keyId,
    });
  });
});

test("parseIngressBody accepts a Worker body and reports only a reason for anything else", () => {
  const body = ingressBody(inboundMail({ from: "lead@example.net", text: "private words" }));
  const parsed = parseIngressBody(JSON.stringify(body));
  assert.ok(parsed.ok);
  assert.equal(parsed.body.envelope.to, AGENT_ADDRESS);
  const refused = parseIngressBody(JSON.stringify({ ...body, v: 9, raw: "private words" }));
  assert.deepEqual(refused, { ok: false, reason: "invalid_body" });
  assert.deepEqual(parseIngressBody("private words {"), { ok: false, reason: "invalid_json" });
});

test("the delivery key and content hash of an admitted event are the ones source.ts derives", { skip }, async () => {
  await inSchema(async (pool) => {
    const feed = await seedFeed(pool);
    const mail = feed.mail({ messageId: "<derive-1@vendor.example.com>" });
    const delivered = await deliver(pool, mail);
    const row = await eventRow(pool, delivered.eventId);
    const { parseMime } = await import("../lib/platform/mail/mime");
    const parsed = await parseMime(mail.raw, { cfAuthenticationResults: mail.authResults });
    assert.equal(row.delivery_key, deliveryKey(`sender:${feed.sender}`, parsed));
    assert.equal(row.content_hash, contentHash(parsed));
  });
});

test("mail delivered for one agent never creates jobs or events visible to another", { skip }, async () => {
  await inSchema(async (pool) => {
    const a = await seedFeed(pool, { mode: "live" });
    const bystander = await newAgent(pool, "bystander");
    await deliver(pool, a.mail());
    assert.equal(await countRows(pool, "select 1 from inbound_events where agent_id = $1", [bystander.id]), 0);
    assert.equal(await countRows(pool, "select 1 from jobs where agent_id = $1", [bystander.id]), 0);
    assert.equal(await countRows(pool, "select 1 from jobs where agent_id = $1 and kind = 'mail.decide'", [a.agent.id]), 1);
  });
});
