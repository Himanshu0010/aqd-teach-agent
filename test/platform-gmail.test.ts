import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { revokeConnection } from "../lib/platform/connections";
import {
  acquireFromGmail,
  assertGmailBindable,
  FakeGmailSource,
  GmailAccessError,
  GmailAcquireError,
  GmailConnectionError,
  resolveGmailConnection,
  type FetchedGmailMessage,
  type GmailBounds,
} from "../lib/platform/sources/gmail";
import { ACTOR, gmailMessage, newGmailConnection, seedGmailRun, seedOwner } from "./fixtures/research-data";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const BOUNDS: GmailBounds = { query: "list:finance-team.example.org", after: "2026-01-01", before: "2026-12-31", maxMessages: 100 };

const many = (count: number, overrides: (index: number) => Partial<FetchedGmailMessage> = () => ({})) =>
  Array.from({ length: count }, (_, index) => gmailMessage(index, overrides(index)));

async function setup(pool: pg.Pool, options: { mailbox?: string | null } = {}) {
  const owner = await seedOwner(pool, { gmail: true, mailbox: options.mailbox });
  const run = await seedGmailRun(pool, owner.agent, owner.skill, owner.connection!);
  return { ...owner, ...run, connection: owner.connection! };
}

const sourceRow = async (pool: pg.Pool, sourceId: string) => (await pool.query("select status, counters from evidence_sources where id = $1", [sourceId])).rows[0];
const stored = async (pool: pg.Pool, sourceId: string) =>
  (await pool.query("select external_id, thread_key, from_addr, subject, observed, cohort, headers from evidence_refs where source_id = $1 order by external_id", [sourceId])).rows;

// ---------------------------------------------------------------------------------------------------------------
// FakeGmailSource

test("FakeGmailSource lists newest first within the window, pages by offset, and records its calls", async () => {
  const gmail = new FakeGmailSource({ messages: many(5), pageSize: 2 });
  const first = await gmail.listMessageIds({ query: "q", maxResults: 10 });
  assert.deepEqual(first.ids.map((ref) => ref.id), ["g004", "g003"]);
  assert.equal(first.nextPageToken, "2");
  const second = await gmail.listMessageIds({ query: "q", maxResults: 10, pageToken: first.nextPageToken! });
  assert.deepEqual(second.ids.map((ref) => ref.id), ["g002", "g001"]);
  assert.deepEqual((await gmail.listMessageIds({ query: "q", maxResults: 10, pageToken: "4" })).ids.map((ref) => ref.id), ["g000"]);
  assert.equal((await gmail.listMessageIds({ query: "q", maxResults: 1 })).ids.length, 1, "maxResults caps the page");

  // Messages are dated 2026-02-01 + index days; `after` is inclusive and `before` exclusive.
  const window = await gmail.listMessageIds({ query: "q", after: "2026-02-02", before: "2026-02-04", maxResults: 10 });
  assert.deepEqual(window.ids.map((ref) => ref.id), ["g002", "g001"]);
  assert.equal(gmail.listCalls.length, 5);
  assert.deepEqual(await gmail.profile(), { emailAddress: "owner@example.com" });
  assert.equal(gmail.profileCalls, 1);
  assert.equal((await gmail.fetchMessage("g002")).id, "g002");
  await assert.rejects(gmail.fetchMessage("missing"), /gone/);
  assert.deepEqual(gmail.fetchCalls, ["g002", "missing"]);
});

// ---------------------------------------------------------------------------------------------------------------
// acquireFromGmail

test("acquireFromGmail pages through ids, fetches each message, stores evidence, and reconciles the counts", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId } = await setup(pool);
    const gmail = new FakeGmailSource({ messages: many(7), pageSize: 3 });
    const result = await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail, bounds: BOUNDS, limits: { pageSize: 3 } });

    assert.deepEqual(result.counters, { listed: 7, fetched: 7, accepted: 7, skipped: 0, errored: 0, excluded: 0 });
    assert.equal(result.pages, 3);
    assert.equal(result.stoppedBy, "exhausted");
    assert.deepEqual(gmail.listCalls.map((call) => [call.pageToken, call.maxResults]), [[undefined, 3], ["3", 3], ["6", 3]]);
    assert.deepEqual(gmail.listCalls[0], { query: BOUNDS.query, after: "2026-01-01", before: "2026-12-31", maxResults: 3 });
    assert.equal(gmail.fetchCalls.length, 7);

    const rows = await stored(pool, sourceId);
    assert.equal(rows.length, 7);
    assert.deepEqual(rows[0]!.observed, { action: null, destination: null, basis: "unknown" });
    assert.equal(rows[0]!.cohort, null);
    const source = await sourceRow(pool, sourceId);
    assert.equal(source.status, "acquired");
    assert.deepEqual(source.counters, result.counters);
    const audits = await pool.query("select detail from audit_events where operation = 'source.acquire'");
    assert.equal(audits.rows[0].detail.listed, 7);
    assert.ok(!JSON.stringify(audits.rows).includes("Invoice INV"), "no mail content in the audit trail");
  });
});

test("acquireFromGmail stops at maxMessages with a short last page, and at the page cap", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId } = await setup(pool);
    const gmail = new FakeGmailSource({ messages: many(20), pageSize: 4 });
    const result = await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail, bounds: { ...BOUNDS, maxMessages: 10 }, limits: { pageSize: 4 } });
    assert.deepEqual(result.counters, { listed: 10, fetched: 10, accepted: 10, skipped: 0, errored: 0, excluded: 0 });
    assert.equal(result.stoppedBy, "max_messages");
    assert.deepEqual(gmail.listCalls.map((call) => call.maxResults), [4, 4, 2], "the last page asks only for what is left");
    assert.equal(gmail.fetchCalls.length, 10);

    const capped = new FakeGmailSource({ messages: many(30), pageSize: 3 });
    const second = await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail: capped, bounds: BOUNDS, limits: { maxPages: 2 } });
    assert.equal(second.stoppedBy, "page_cap");
    assert.equal(second.pages, 2);
    assert.equal(second.counters.listed, 6);

    const endless = new FakeGmailSource({ messages: many(3), pageSize: 3, endlessPages: true });
    const third = await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail: endless, bounds: BOUNDS, limits: { maxPages: 5 } });
    assert.equal(third.stoppedBy, "page_cap", "a source that never ends is cut off");
    assert.equal(third.counters.listed, 3, "ids seen again are not listed twice");

    const exact = await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail: new FakeGmailSource({ messages: many(4), pageSize: 4 }), bounds: { ...BOUNDS, maxMessages: 4 } });
    assert.equal(exact.stoppedBy, "exhausted", "reaching the cap exactly when nothing is left is not a truncation");
  });
});

test("acquireFromGmail keeps skipped, errored, and excluded messages apart and the totals reconcile", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId } = await setup(pool);
    const messages = many(10, (index) => {
      if (index === 5) return { text: "", subject: "" };
      if (index === 6) return { receivedAt: null };
      if (index === 7) return { from: "" };
      return {};
    });
    const gmail = new FakeGmailSource({ messages, pageSize: 4, vanished: ["g001"], failFetch: ["g002", "g003"] });
    const result = await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail, bounds: BOUNDS });
    const { counters } = result;
    assert.deepEqual(counters, { listed: 10, fetched: 7, accepted: 4, skipped: 1, errored: 2, excluded: 3 });
    assert.equal(counters.listed, counters.fetched + counters.skipped + counters.errored);
    assert.equal(counters.fetched, counters.accepted + counters.excluded);
    assert.equal((await stored(pool, sourceId)).length, 4);
    assert.deepEqual((await sourceRow(pool, sourceId)).counters, counters);
  });
});

test("acquireFromGmail gives up when too many fetches fail, and leaves the source retryable", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId } = await setup(pool);
    const messages = many(40);
    const gmail = new FakeGmailSource({ messages, failFetch: messages.map((message) => message.id) });
    await assert.rejects(acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail, bounds: BOUNDS }), (error: unknown) => error instanceof GmailAcquireError && error.retryable && /failed to return/.test(error.message));
    assert.ok(gmail.fetchCalls.length < 40, "it stopped early");
    assert.equal((await sourceRow(pool, sourceId)).status, "pending", "a retry may work, so the source stays open");
  });
});

test("owner messages are not evidence, and the owner's forward marks earlier messages of its thread as forwarded", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId } = await setup(pool);
    const at = (day: number, hour = 8) => new Date(Date.UTC(2026, 1, day, hour)).toISOString();
    const messages: FetchedGmailMessage[] = [
      gmailMessage(1, { id: "inv", threadId: "T1", receivedAt: at(2), subject: "Invoice INV-1" }),
      gmailMessage(2, { id: "reply", threadId: "T1", receivedAt: at(3), from: "lead@example.org", subject: "Re: Invoice INV-1" }),
      gmailMessage(3, { id: "fwd", threadId: "T1", receivedAt: at(4), from: "owner@example.com", to: ["Finance@Example.com", "audit@example.com"].map((a) => a.toLowerCase()), subject: "Fwd: Invoice INV-1", labelIds: ["SENT"] }),
      gmailMessage(4, { id: "late", threadId: "T1", receivedAt: at(9), from: "lead@example.org", subject: "Re: Invoice INV-1 again" }),
      gmailMessage(5, { id: "other", threadId: "T2", receivedAt: at(5), subject: "Invoice INV-2" }),
      gmailMessage(6, { id: "ownnote", threadId: "T3", receivedAt: at(6), from: "OWNER@example.com".toLowerCase(), subject: "Reminder to self", labelIds: ["SENT"] }),
      gmailMessage(7, { id: "alias", threadId: "T4", receivedAt: at(7), from: "owner.alias@example.com", subject: "Sent from an alias", labelIds: ["SENT"] }),
      gmailMessage(8, { id: "nofwd", threadId: "T5", receivedAt: at(8), subject: "Re: Something", from: "someone@example.net" }),
      gmailMessage(9, { id: "reply-only", threadId: "T5", receivedAt: at(9), from: "owner@example.com", subject: "Re: Something", labelIds: ["SENT"] }),
    ];
    const gmail = new FakeGmailSource({ messages });
    const { counters } = await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail, bounds: BOUNDS });
    assert.deepEqual(counters, { listed: 9, fetched: 9, accepted: 5, skipped: 0, errored: 0, excluded: 4 });

    const byId = Object.fromEntries((await stored(pool, sourceId)).map((row) => [row.external_id, row]));
    assert.deepEqual(Object.keys(byId).sort(), ["inv", "late", "nofwd", "other", "reply"]);
    const forwarded = { action: "forward", destination: "finance@example.com", basis: "sent_copy" };
    assert.deepEqual(byId.inv.observed, forwarded);
    assert.deepEqual(byId.reply.observed, forwarded);
    assert.deepEqual(byId.late.observed.basis, "unknown", "a message after the forward was not covered by it");
    assert.deepEqual(byId.other.observed, { action: null, destination: null, basis: "unknown" }, "another thread is not covered");
    assert.deepEqual(byId.nofwd.observed.basis, "unknown", "an owner reply that is not a forward proves nothing");
    assert.equal(byId.inv.thread_key, "T1");
  });
});

test("a forged Fwd with the owner's address in From but no SENT label is not the owner's forward and names no destination", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId } = await setup(pool);
    const at = (day: number) => new Date(Date.UTC(2026, 1, day, 8)).toISOString();
    const messages: FetchedGmailMessage[] = [
      gmailMessage(1, { id: "inv", threadId: "T1", receivedAt: at(2), subject: "Invoice INV-1" }),
      // Written by anyone: the owner's address in From, a Fwd subject, an address of the attacker's choosing in To, not from Sent Mail.
      gmailMessage(2, { id: "forged", threadId: "T1", receivedAt: at(4), from: "owner@example.com", to: ["attacker@evil.example.net"], subject: "Fwd: Invoice INV-1", labelIds: ["INBOX"] }),
    ];
    const { counters } = await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail: new FakeGmailSource({ messages }), bounds: BOUNDS });
    assert.equal(counters.accepted, 2, "the forged message is just another message in the inbox");
    const byId = Object.fromEntries((await stored(pool, sourceId)).map((row) => [row.external_id, row]));
    assert.deepEqual(byId.inv.observed, { action: null, destination: null, basis: "unknown" }, "the invoice is not marked as forwarded to the attacker's address");
    assert.ok(!JSON.stringify((await stored(pool, sourceId)).map((row) => row.observed)).includes("attacker"), "no destination was learned from it");
  });
});

test("acquireFromGmail replaces what an earlier attempt stored", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId } = await setup(pool);
    await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail: new FakeGmailSource({ messages: many(6) }), bounds: BOUNDS });
    assert.equal((await stored(pool, sourceId)).length, 6);
    const second = await acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail: new FakeGmailSource({ messages: many(4) }), bounds: BOUNDS });
    assert.equal(second.counters.accepted, 4);
    assert.equal((await stored(pool, sourceId)).length, 4, "the retry starts clean instead of piling up");
  });
});

test("acquireFromGmail validates the bounds before it reads anything", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId } = await setup(pool);
    const gmail = new FakeGmailSource({ messages: many(3) });
    const attempt = (bounds: Partial<GmailBounds>, limits?: { pageSize?: number; maxPages?: number }) =>
      acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail, bounds: { ...BOUNDS, ...bounds }, limits });
    await assert.rejects(attempt({ maxMessages: 501 }), RangeError);
    await assert.rejects(attempt({ maxMessages: 0 }), RangeError);
    await assert.rejects(attempt({ maxMessages: 1.5 }), RangeError);
    await assert.rejects(attempt({ query: "  " }), RangeError);
    await assert.rejects(attempt({ query: "x".repeat(501) }), RangeError);
    await assert.rejects(attempt({ after: "2026-12-31", before: "2026-01-01" }), RangeError);
    await assert.rejects(attempt({ after: "2026-01-01 OR in:sent" }), RangeError);
    await assert.rejects(attempt({}, { pageSize: 0 }), RangeError);
    await assert.rejects(attempt({}, { maxPages: 1001 }), RangeError);
    assert.equal(gmail.profileCalls + gmail.listCalls.length + gmail.fetchCalls.length, 0);
    assert.equal((await sourceRow(pool, sourceId)).status, "pending", "a bad request does not close the source");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Connection binding

test("a revoked connection refuses reads, before the read and while it is under way", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId, connection } = await setup(pool);
    const messages = many(12);

    // Revoked while the read is running: it stops at the next check.
    class RevokingSource extends FakeGmailSource {
      private revoked = false;
      override async fetchMessage(id: string) {
        const message = await super.fetchMessage(id);
        if (!this.revoked && this.fetchCalls.length >= 6) {
          this.revoked = true;
          await revokeConnection(pool, agent.id, connection.id, ACTOR);
        }
        return message;
      }
    }
    const gmail = new RevokingSource({ messages });
    await assert.rejects(
      acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail, bounds: BOUNDS }),
      (error: unknown) => error instanceof GmailConnectionError && error.code === "revoked" && /revoked/.test(error.message),
    );
    assert.ok(gmail.fetchCalls.length <= 8, `stopped after ${gmail.fetchCalls.length} fetches`);
    assert.equal((await stored(pool, sourceId)).length, 0, "nothing from the interrupted read is kept");
    assert.equal((await sourceRow(pool, sourceId)).status, "failed");

    // Revoked before the read: it never touches Gmail.
    const untouched = new FakeGmailSource({ messages });
    await assert.rejects(acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail: untouched, bounds: BOUNDS }), (error: unknown) => error instanceof GmailConnectionError && error.code === "revoked");
    assert.equal(untouched.profileCalls + untouched.listCalls.length + untouched.fetchCalls.length, 0);
  });
});

test("only one composio_connect connection may be active across all agents", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const first = await setup(pool);
    const second = await seedOwner(pool);
    const secondConnection = await newGmailConnection(pool, second.agent, "second@example.com");
    const secondRun = await seedGmailRun(pool, second.agent, second.skill, secondConnection);

    // Both are active, so neither agent may read: the key serves one user.
    for (const attempt of [
      () => resolveGmailConnection(pool, first.agent.id, first.connection.id),
      () => resolveGmailConnection(pool, second.agent.id, secondConnection.id),
      () => acquireFromGmail(pool, { agentId: first.agent.id, runId: first.runId, sourceId: first.sourceId, gmail: new FakeGmailSource({ messages: many(2) }), bounds: BOUNDS }),
      () => acquireFromGmail(pool, { agentId: second.agent.id, runId: secondRun.runId, sourceId: secondRun.sourceId, gmail: new FakeGmailSource({ messages: many(2), emailAddress: "second@example.com" }), bounds: BOUNDS }),
    ]) {
      await assert.rejects(attempt(), (error: unknown) => error instanceof GmailConnectionError && error.code === "single_user_key" && /one connected account/.test(error.message));
    }

    // Once one is revoked the other works, and the revoked one's agent cannot.
    await revokeConnection(pool, first.agent.id, first.connection.id, ACTOR);
    assert.equal((await resolveGmailConnection(pool, second.agent.id, secondConnection.id)).id, secondConnection.id);
    await assert.rejects(resolveGmailConnection(pool, first.agent.id, first.connection.id), (error: unknown) => error instanceof GmailConnectionError && error.code === "revoked");
    const result = await acquireFromGmail(pool, { agentId: second.agent.id, runId: secondRun.runId, sourceId: secondRun.sourceId, gmail: new FakeGmailSource({ messages: many(2), emailAddress: "second@example.com" }), bounds: BOUNDS });
    assert.equal(result.counters.accepted, 2);
  });
});

test("assertGmailBindable refuses a second active Gmail connection", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.doesNotReject(assertGmailBindable(pool));
    const owner = await seedOwner(pool, { gmail: true });
    await assert.rejects(assertGmailBindable(pool), (error: unknown) => error instanceof GmailConnectionError && error.code === "single_user_key");
    await assert.doesNotReject(assertGmailBindable(pool, owner.connection!.id), "the connection itself does not block its own activation");
    await revokeConnection(pool, owner.agent.id, owner.connection!.id, ACTOR);
    await assert.doesNotReject(assertGmailBindable(pool));
  });
});

test("an agent can only read through its own connection", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await setup(pool);
    const intruder = await seedOwner(pool);
    await assert.rejects(resolveGmailConnection(pool, intruder.agent.id, owner.connection.id), (error: unknown) => error instanceof GmailConnectionError && error.code === "not_found");
    await assert.rejects(resolveGmailConnection(pool, owner.agent.id, "not-a-uuid"), (error: unknown) => error instanceof GmailConnectionError && error.code === "not_found");
    await assert.rejects(
      acquireFromGmail(pool, { agentId: intruder.agent.id, runId: owner.runId, sourceId: owner.sourceId, gmail: new FakeGmailSource({ messages: many(1) }), bounds: BOUNDS }),
      (error: unknown) => error instanceof GmailAcquireError && error.changed,
      "another agent's run is simply not found",
    );
    assert.equal((await resolveGmailConnection(pool, owner.agent.id, owner.connection.id)).id, owner.connection.id);
  });
});

test("connections that are pending, not Gmail, or in the wrong state are refused with a clear reason", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const pending = (await pool.query<{ id: string }>("insert into connections (agent_id, vendor, account_label) values ($1, 'composio_connect', 'x') returning id", [agent.id])).rows[0]!.id;
    const importer = (await pool.query<{ id: string }>("insert into connections (agent_id, vendor, account_label, status) values ($1, 'import', 'x', 'active') returning id", [agent.id])).rows[0]!.id;
    await assert.rejects(resolveGmailConnection(pool, agent.id, pending), (error: unknown) => error instanceof GmailConnectionError && error.code === "not_active" && /not active yet/.test(error.message));
    await assert.rejects(resolveGmailConnection(pool, agent.id, importer), (error: unknown) => error instanceof GmailConnectionError && error.code === "wrong_vendor");
  });
});

test("the mailbox Gmail reports must be the one the connection was approved for", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const first = await setup(pool, { mailbox: "approved@example.com" });
    const wrong = new FakeGmailSource({ messages: many(3), emailAddress: "someone.else@example.com" });
    await assert.rejects(
      acquireFromGmail(pool, { agentId: first.agent.id, runId: first.runId, sourceId: first.sourceId, gmail: wrong, bounds: BOUNDS }),
      (error: unknown) => error instanceof GmailAccessError && /not the mailbox/.test(error.message),
    );
    assert.equal(wrong.listCalls.length, 0);
    assert.equal((await sourceRow(pool, first.sourceId)).status, "failed");

    // A match ignores case.
    await revokeConnection(pool, first.agent.id, first.connection.id, ACTOR);
    const second = await setup(pool, { mailbox: "Owner@Example.com" });
    const matched = await acquireFromGmail(pool, { agentId: second.agent.id, runId: second.runId, sourceId: second.sourceId, gmail: new FakeGmailSource({ messages: many(2), emailAddress: "OWNER@example.com" }), bounds: BOUNDS });
    assert.equal(matched.counters.accepted, 2);
  });
});

test("a connection with no recorded mailbox is refused, so the shared Composio key is not read on a guess", { skip }, async () => {
  await withTestSchema(async (pool) => {
    // Agent A's grant is still held by Composio after A's connection is revoked here. Agent B's connection is then
    // activated without a mailbox, as happens when Composio reports the account as already connected. B must not read it.
    const first = await setup(pool, { mailbox: "agent.a@example.com" });
    await revokeConnection(pool, first.agent.id, first.connection.id, ACTOR);
    const second = await setup(pool, { mailbox: null });
    assert.equal(second.connection.mailbox, null);

    await assert.rejects(
      resolveGmailConnection(pool, second.agent.id, second.connection.id),
      (error: unknown) => error instanceof GmailConnectionError && error.code === "no_mailbox" && /no approved mailbox/.test(error.message),
    );
    const leaky = new FakeGmailSource({ messages: many(3), emailAddress: "agent.a@example.com" });
    await assert.rejects(
      acquireFromGmail(pool, { agentId: second.agent.id, runId: second.runId, sourceId: second.sourceId, gmail: leaky, bounds: BOUNDS }),
      (error: unknown) => error instanceof GmailConnectionError && error.code === "no_mailbox",
    );
    assert.deepEqual([leaky.profileCalls, leaky.listCalls.length, leaky.fetchCalls.length], [0, 0, 0], "nothing was read");
    assert.equal((await stored(pool, second.sourceId)).length, 0);
    assert.equal((await sourceRow(pool, second.sourceId)).status, "failed", "a refusal no retry can cure leaves the source unusable");

    // Recording the mailbox is what makes the connection readable, and then only for that account.
    await pool.query("update connections set mailbox = 'agent.b@example.com' where id = $1", [second.connection.id]);
    await pool.query("update evidence_sources set status = 'pending' where id = $1", [second.sourceId]);
    await assert.rejects(
      acquireFromGmail(pool, { agentId: second.agent.id, runId: second.runId, sourceId: second.sourceId, gmail: leaky, bounds: BOUNDS }),
      (error: unknown) => error instanceof GmailAccessError && /not the mailbox/.test(error.message),
    );
    await pool.query("update evidence_sources set status = 'pending' where id = $1", [second.sourceId]);
    const own = await acquireFromGmail(pool, { agentId: second.agent.id, runId: second.runId, sourceId: second.sourceId, gmail: new FakeGmailSource({ messages: many(2), emailAddress: "Agent.B@example.com" }), bounds: BOUNDS });
    assert.equal(own.counters.accepted, 2);
  });
});

test("a lost grant mid read is not retryable, and a run that is no longer acquiring is left alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, sourceId } = await setup(pool);
    const lost = new FakeGmailSource({ messages: many(8), accessLostAfterFetches: 3 });
    await assert.rejects(acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail: lost, bounds: BOUNDS }), GmailAccessError);
    assert.equal((await sourceRow(pool, sourceId)).status, "failed");
    assert.equal((await stored(pool, sourceId)).length, 0);

    await pool.query("update evidence_sources set status = 'pending' where id = $1", [sourceId]);
    await pool.query("update research_runs set status = 'cancelled' where id = $1", [runId]);
    const gmail = new FakeGmailSource({ messages: many(3) });
    await assert.rejects(acquireFromGmail(pool, { agentId: agent.id, runId, sourceId, gmail, bounds: BOUNDS }), (error: unknown) => error instanceof GmailAcquireError && error.changed && !error.retryable);
    assert.equal(gmail.profileCalls, 0, "a cancelled run reads nothing");
    assert.equal((await sourceRow(pool, sourceId)).status, "pending", "and the source is not blamed for it");
  });
});

test("a run that reads another source, or a source that is not a Gmail source, is refused", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, runId, sourceId } = await setup(pool);
    const importSource = (await pool.query<{ id: string }>("insert into evidence_sources (agent_id, skill_id, kind) values ($1, $2, 'import') returning id", [agent.id, skill.id])).rows[0]!.id;
    const gmail = new FakeGmailSource({ messages: many(1) });
    await assert.rejects(acquireFromGmail(pool, { agentId: agent.id, runId, sourceId: importSource, gmail, bounds: BOUNDS }), (error: unknown) => error instanceof GmailAcquireError && /does not read this source/.test(error.message));
    await pool.query("update research_runs set source_id = $2 where id = $1", [runId, importSource]);
    await assert.rejects(acquireFromGmail(pool, { agentId: agent.id, runId, sourceId: importSource, gmail, bounds: BOUNDS }), (error: unknown) => error instanceof GmailAcquireError && /not a Gmail source/.test(error.message));
    assert.equal(gmail.profileCalls, 0);
    void sourceId;
  });
});
