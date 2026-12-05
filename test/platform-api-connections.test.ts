// Gmail connections through the owner APIs: no key means "import instead", a link is started and refreshed through the
// allowlisted Composio client, the mailbox comes from Composio and never from the request, one account at a time, and
// revoking stops the research that was reading through it.
import { PHONES, send, testDatabaseUrl, withApi as withApiBase, withEnv, worker, type Api, type Reply } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as connectionRoute from "../app/api/agent/connections/[id]/route";
import * as connectionsRoute from "../app/api/agent/connections/route";
import * as researchRoute from "../app/api/agent/skills/[id]/research/route";
import * as skillsRoute from "../app/api/agent/skills/route";
import { createConnection, revokeConnection } from "../lib/platform/connections";
import { enqueueJob } from "../lib/platform/jobs";
import type { ConnectionRefreshResponse, ConnectionRevokeResponse, ConnectionStartResponse, ConnectionsResponse, EmailSkillDetail, ResearchView } from "../lib/platform/views";
import { composioServer, executed, TEST_KEY, toolCalls, type RecordedRequest } from "./fixtures/research-composio";
import { ACTOR, newGmailConnection, newSkill, seedGmailRun } from "./fixtures/research-data";

const skip = !testDatabaseUrl();
/** The operator approves alice and bob to connect Gmail (AQD_GMAIL_OWNER_PHONES); carol is not approved. */
const APPROVED = { AQD_GMAIL_OWNER_PHONES: `${PHONES.alice},${PHONES.bob}` };
const withApi = (fn: (api: Api) => Promise<void>, options: { env?: Record<string, string | undefined> } = {}) => withApiBase(fn, { env: { ...APPROVED, ...options.env } });
const LINK = "https://connect.composio.dev/link/lk_test_123";

/** Runs fn with the global fetch answered by a scripted Composio server (the routes use the global fetch) and the key set. */
async function withComposio<T>(options: Parameters<typeof composioServer>[0], fn: (requests: RecordedRequest[]) => Promise<T>): Promise<T> {
  const server = composioServer(options);
  const original = globalThis.fetch;
  globalThis.fetch = server.fetch;
  try {
    return await withEnv({ COMPOSIO_API_KEY: TEST_KEY, ...APPROVED }, () => fn(server.requests));
  } finally {
    globalThis.fetch = original;
  }
}

const profileOf = (address: string | null) => (slug: string) =>
  address === null
    ? { successful: false, error: "No connected account found for toolkit gmail" }
    : executed(slug, { emailAddress: address, messagesTotal: 12 });

test("without a Composio key Gmail is unavailable and the owner is told to import", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice } = api;
    const list = await send(connectionsRoute.GET, alice, "GET", "/api/agent/connections");
    assert.deepEqual([list.status, list.body satisfies ConnectionsResponse], [200, { connections: [], gmailAvailable: false }]);

    const start = await send(connectionsRoute.POST, alice, "POST", "/api/agent/connections");
    assert.equal(start.status, 503);
    assert.equal(start.body.code, "composio_not_configured");
    assert.match(start.body.error, /Import example messages instead/);
    assert.equal((await pool.query("select count(*)::int as n from connections")).rows[0].n, 0, "no connection was created");

    // A connection that exists cannot be refreshed without the key either.
    const agent = await api.agentOf(alice);
    const pending = await createConnection(pool, agent.id, { vendor: "composio_connect", accountLabel: "Gmail" }, ACTOR);
    const refresh = await send(connectionRoute.GET, alice, "GET", `/api/agent/connections/${pending.id}`, { id: pending.id });
    assert.deepEqual([refresh.status, refresh.body.code], [503, "composio_not_configured"]);

    // Two spellings of the key that disagree are as good as none, and say so the same way.
    await withEnv({ COMPOSIO_API_KEY: "ck_one_aaaaaaaa", COMPOSION_API_KEY: "ck_two_bbbbbbbb" }, async () => {
      assert.equal((await send(connectionsRoute.GET, alice, "GET", "/api/agent/connections")).body.gmailAvailable, false);
      assert.equal((await send(connectionsRoute.POST, alice, "POST", "/api/agent/connections")).status, 503);
    });
    // The alias alone works.
    await withEnv({ COMPOSION_API_KEY: "ck_alias_cccccccc" }, async () => {
      assert.equal((await send(connectionsRoute.GET, alice, "GET", "/api/agent/connections")).body.gmailAvailable, true);
    });
  });
});

test("a person the operator has not approved cannot see, start, or finish a Gmail connection, however the key is set", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice, carol } = api;
    await withComposio({ execute: (slug) => profileOf("owner@example.com")(slug), other: () => ({ data: { redirect_url: LINK, status: "initiated" } }) }, async (requests) => {
      // Carol has a key on the deployment and a session, but is not in AQD_GMAIL_OWNER_PHONES.
      assert.equal((await send(connectionsRoute.GET, carol, "GET", "/api/agent/connections")).body.gmailAvailable, false);
      const start = await send(connectionsRoute.POST, carol, "POST", "/api/agent/connections");
      assert.deepEqual([start.status, start.body.code], [403, "gmail_not_approved"]);
      const carolAgent = await api.agentOf(carol);
      const pending = await createConnection(pool, carolAgent.id, { vendor: "composio_connect", accountLabel: "Gmail" }, ACTOR);
      const finish = await send(connectionRoute.GET, carol, "GET", `/api/agent/connections/${pending.id}`, { id: pending.id });
      assert.deepEqual([finish.status, finish.body.code], [403, "gmail_not_approved"]);
      assert.equal((await pool.query("select status, mailbox from connections where id = $1", [pending.id])).rows[0].status, "pending");
      assert.equal(requests.length, 0, "Composio was never asked on behalf of someone who may not connect");

      // The approved person sees it as available.
      assert.equal((await send(connectionsRoute.GET, alice, "GET", "/api/agent/connections")).body.gmailAvailable, true);
    });
    // With nobody approved (or a malformed list) Gmail is off for everyone, whatever the key.
    for (const phones of [undefined, "", "not a phone"]) {
      await withEnv({ AQD_GMAIL_OWNER_PHONES: phones, COMPOSIO_API_KEY: TEST_KEY }, async () => {
        assert.equal((await send(connectionsRoute.GET, alice, "GET", "/api/agent/connections")).body.gmailAvailable, false, String(phones));
        assert.equal((await send(connectionsRoute.POST, alice, "POST", "/api/agent/connections")).status, 403);
      });
    }
  });
});

test("another owner cannot take over a mailbox the first owner connected, even after it was revoked, and the first owner can connect it again", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice, bob } = api;
    // Composio's one consumer key keeps pointing at alice's account after she revokes: that grant is not hers to give away.
    await withComposio({ execute: (slug) => profileOf("alice.private@example.com")(slug), other: () => ({ data: { redirect_url: LINK, status: "initiated" } }) }, async () => {
      const aliceStart = await send(connectionsRoute.POST, alice, "POST", "/api/agent/connections");
      const aliceId = (aliceStart.body as ConnectionStartResponse).connection.id;
      const connected = await send(connectionRoute.GET, alice, "GET", `/api/agent/connections/${aliceId}`, { id: aliceId });
      assert.deepEqual([connected.status, connected.body.connection.status, connected.body.connection.mailbox], [200, "active", "alice.private@example.com"]);
      assert.equal((await send(connectionRoute.DELETE, alice, "DELETE", `/api/agent/connections/${aliceId}`, { id: aliceId })).status, 200);

      // Bob, also approved, starts a link (the key is already connected, so there is nothing to consent to) and finishes it.
      const bobStart = await send(connectionsRoute.POST, bob, "POST", "/api/agent/connections");
      assert.equal(bobStart.status, 201, bobStart.text);
      const bobId = (bobStart.body as ConnectionStartResponse).connection.id;
      const taken = await send(connectionRoute.GET, bob, "GET", `/api/agent/connections/${bobId}`, { id: bobId });
      assert.deepEqual([taken.status, taken.body.code], [409, "connection_unavailable"]);
      assert.match(taken.body.error, /already connected by someone else/);
      assert.ok(!taken.text.includes("alice.private"), "the mailbox is not named to the other person");
      assert.deepEqual((await pool.query("select status, mailbox from connections where id = $1", [bobId])).rows[0], { status: "pending", mailbox: null });

      // Alice, who connected it first, can connect it again.
      const again = await send(connectionsRoute.POST, alice, "POST", "/api/agent/connections");
      const againId = (again.body as ConnectionStartResponse).connection.id;
      const reconnected = await send(connectionRoute.GET, alice, "GET", `/api/agent/connections/${againId}`, { id: againId });
      assert.deepEqual([reconnected.status, reconnected.body.connection.status], [200, "active"]);
    });
  });
});

test("a Gmail link is started, refreshed until Composio reports the account, and activated with the mailbox Composio reports", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice, bob } = api;
    let reported: string | null = null;
    await withComposio(
      { execute: (slug) => profileOf(reported)(slug), other: () => ({ data: { redirect_url: LINK, status: "initiated" } }) },
      async (requests) => {
        const start = await send(connectionsRoute.POST, alice, "POST", "/api/agent/connections");
        assert.equal(start.status, 201, start.text);
        const started = start.body as ConnectionStartResponse;
        assert.equal(started.redirectUrl, LINK);
        assert.deepEqual([started.connection.vendor, started.connection.status, started.connection.mailbox], ["composio_connect", "pending", null]);
        assert.deepEqual(Object.keys(started.connection).sort(), ["accountLabel", "createdAt", "id", "mailbox", "revokedAt", "status", "updatedAt", "vendor"], "no secret reference or scope is shown");
        const id = started.connection.id;

        // Asking again before finishing reuses the pending connection.
        assert.equal((await send(connectionsRoute.POST, alice, "POST", "/api/agent/connections")).body.connection.id, id);
        assert.equal((await pool.query("select count(*)::int as n from connections")).rows[0].n, 1);

        // Composio has no connected account yet: still pending, not an error.
        const waiting = await send(connectionRoute.GET, alice, "GET", `/api/agent/connections/${id}`, { id });
        assert.deepEqual([waiting.status, (waiting.body as ConnectionRefreshResponse).connected, waiting.body.connection.status], [200, false, "pending"]);

        // Composio reports the account: the connection becomes active with THAT mailbox, whatever the request says.
        reported = "Owner@Example.com";
        const connected = await send(connectionRoute.GET, alice, "GET", `/api/agent/connections/${id}?mailbox=evil@example.com`, { id, headers: { "x-mailbox": "evil@example.com" } });
        assert.equal(connected.status, 200, connected.text);
        assert.deepEqual([connected.body.connected, connected.body.connection.status, connected.body.connection.mailbox, connected.body.connection.accountLabel], [true, "active", "owner@example.com", "owner@example.com"]);
        assert.equal((await pool.query("select mailbox from connections where id = $1", [id])).rows[0].mailbox, "owner@example.com");
        assert.equal((await pool.query("select count(*)::int as n from audit_events where operation = 'connection.activate' and target = $1", [id])).rows[0].n, 1);

        // Refreshing an active connection changes nothing while the account is the same.
        const again = await send(connectionRoute.GET, alice, "GET", `/api/agent/connections/${id}`, { id });
        assert.deepEqual([again.status, again.body.connected, again.body.connection.status], [200, true, "active"]);

        // The account behind the key changed: refused, and the approved mailbox is kept.
        reported = "someone-else@example.com";
        const changed = await send(connectionRoute.GET, alice, "GET", `/api/agent/connections/${id}`, { id });
        assert.deepEqual([changed.status, changed.body.code], [409, "mailbox_changed"]);
        assert.ok(!changed.text.includes("someone-else"), "the other account is not named");
        assert.equal((await pool.query("select mailbox from connections where id = $1", [id])).rows[0].mailbox, "owner@example.com");
        reported = "owner@example.com";

        // One Gmail account at a time on a deployment: another owner can neither start nor finish a link.
        const second = await send(connectionsRoute.POST, bob, "POST", "/api/agent/connections");
        assert.deepEqual([second.status, second.body.code], [409, "connection_unavailable"]);
        const bobAgent = await api.agentOf(bob);
        const bobPending = await createConnection(pool, bobAgent.id, { vendor: "composio_connect", accountLabel: "Gmail" }, ACTOR);
        const blocked = await send(connectionRoute.GET, bob, "GET", `/api/agent/connections/${bobPending.id}`, { id: bobPending.id });
        assert.deepEqual([blocked.status, blocked.body.code], [409, "connection_unavailable"]);
        assert.equal((await pool.query("select status from connections where id = $1", [bobPending.id])).rows[0].status, "pending");

        // Everything sent to Composio was allowlisted, carried the key in its header only, and never a mailbox from a request.
        const calls = toolCalls(requests);
        assert.deepEqual([...new Set(calls.map((call) => call.name))].sort(), ["COMPOSIO_MANAGE_CONNECTIONS", "COMPOSIO_MULTI_EXECUTE_TOOL"]);
        assert.deepEqual([...new Set(calls.filter((call) => call.name === "COMPOSIO_MULTI_EXECUTE_TOOL").map((call) => call.args.tools[0].tool_slug))], ["GMAIL_GET_PROFILE"]);
        assert.ok(requests.every((request) => request.headers["x-consumer-api-key"] === TEST_KEY));
        assert.ok(!JSON.stringify(requests.map((request) => request.body)).includes("evil@example.com"));
        assert.ok(!JSON.stringify([started, connected.body]).includes(TEST_KEY));
      },
    );
  });
});

test("a Composio failure is a 502 that names neither the key nor the provider's message", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice } = api;
    const agent = await api.agentOf(alice);
    const pending = await createConnection(pool, agent.id, { vendor: "composio_connect", accountLabel: "Gmail" }, ACTOR);
    const failing = { override: () => new Response("upstream says: key ck_test_1234567890abcdef is bad", { status: 500 }) };
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      await withComposio(failing, async () => {
        const refresh = await send(connectionRoute.GET, alice, "GET", `/api/agent/connections/${pending.id}`, { id: pending.id });
        assert.deepEqual([refresh.status, refresh.body.code], [502, "composio_unavailable"]);
        assert.ok(!refresh.text.includes(TEST_KEY) && !refresh.text.includes("upstream"));
        const start = await send(connectionsRoute.POST, alice, "POST", "/api/agent/connections");
        assert.deepEqual([start.status, start.body.code], [502, "composio_unavailable"]);
      });
    } finally {
      console.error = original;
    }
    assert.deepEqual(logged, ["Owner API: Composio failed (http).", "Owner API: Composio failed (http)."], "the log names the failure's class, not its text");
    assert.equal((await pool.query("select count(*)::int as n from connections")).rows[0].n, 1, "a failed start leaves no new connection");
    assert.equal((await pool.query("select status from connections where id = $1", [pending.id])).rows[0].status, "pending");
  });
});

test("revoking a connection stops the research reading through it, and a revoked one is never asked about again", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice } = api;
    const agent = await api.agentOf(alice);
    const connection = await newGmailConnection(pool, agent, "owner@example.com");
    const skill = await newSkill(pool, agent);
    const { runId } = await seedGmailRun(pool, agent, skill, connection);
    await enqueueJob(pool, { kind: "research.acquire", agentId: agent.id, refId: runId, payload: { runId } });

    const revoked = await send(connectionRoute.DELETE, alice, "DELETE", `/api/agent/connections/${connection.id}`, { id: connection.id });
    assert.equal(revoked.status, 200, revoked.text);
    const body = revoked.body as ConnectionRevokeResponse;
    assert.deepEqual([body.connection.status, body.settledRuns], ["revoked", 1]);
    assert.notEqual(body.connection.revokedAt, null);
    const run = (await pool.query<{ status: string; error: string }>("select status, error from research_runs where id = $1", [runId])).rows[0]!;
    assert.equal(run.status, "failed");
    assert.match(run.error, /revoked/);
    assert.equal((await pool.query("select status from jobs where kind = 'research.acquire' and ref_id = $1", [runId])).rows[0].status, "cancelled");

    // Revoking again changes nothing; refreshing a revoked connection does not need the key and calls nobody.
    const twice = await send(connectionRoute.DELETE, alice, "DELETE", `/api/agent/connections/${connection.id}`, { id: connection.id });
    assert.deepEqual([twice.status, twice.body.settledRuns, twice.body.connection.status], [200, 0, "revoked"]);
    const refresh: Reply = await send(connectionRoute.GET, alice, "GET", `/api/agent/connections/${connection.id}`, { id: connection.id });
    assert.deepEqual([refresh.status, refresh.body.connected, refresh.body.connection.status], [200, false, "revoked"]);
    const listed = (await send(connectionsRoute.GET, alice, "GET", "/api/agent/connections")).body as ConnectionsResponse;
    assert.deepEqual(listed.connections.map((entry) => entry.status), ["revoked"]);

    // After the revoke another owner can connect.
    await withComposio({ other: () => ({ data: { redirect_url: LINK } }) }, async () => {
      const bobStart = await send(connectionsRoute.POST, api.bob, "POST", "/api/agent/connections");
      assert.equal(bobStart.status, 201, bobStart.text);
    });
  });
});

test("a Gmail scope names only the owner's own active connection, and the window and bounds are checked", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice, bob } = api;
    const aliceAgent = await api.agentOf(alice);
    const bobAgent = await api.agentOf(bob);
    const created = await send(skillsRoute.POST, alice, "POST", "/api/agent/skills", { body: { title: "Invoice triage", goal: "Forward invoices." } });
    const skillId = (created.body as EmailSkillDetail).skill.id;
    const runId = (created.body as EmailSkillDetail).research!.id;
    await worker(pool).drain();
    const scope = (connectionId: string, source: Record<string, unknown> = {}) =>
      send(researchRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/research`, {
        id: skillId,
        body: { action: "confirm_scope", runId, scope: { source: { kind: "gmail", connectionId, query: "list:finance-team.example.org", after: "2026-01-01", before: "2026-03-01", ...source } } },
      });

    // Not finished connecting, someone else's, and unknown: refused, and the last two look the same.
    const pending = await createConnection(pool, aliceAgent.id, { vendor: "composio_connect", accountLabel: "Gmail" }, ACTOR);
    const notYet = await scope(pending.id);
    assert.deepEqual([notYet.status, notYet.body.code], [400, "invalid_request"]);
    assert.match(notYet.body.error, /not active yet/);
    const bobs = await newGmailConnection(pool, bobAgent, "bob@example.com");
    const foreign = await scope(bobs.id);
    const unknown = await scope("0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b");
    assert.equal(foreign.status, 400);
    assert.deepEqual([foreign.status, foreign.body], [unknown.status, unknown.body]);

    // Once the other account is revoked, the owner's own active connection can be used; bounds that do not hold are refused first.
    await revokeConnection(pool, bobAgent.id, bobs.id, ACTOR);
    const mine = await newGmailConnection(pool, aliceAgent, "alice@example.com");
    for (const bad of [{ after: "2026-03-01", before: "2026-01-01" }, { after: "yesterday" }, { query: "" }, { maxMessages: 501 }, { maxMessages: 0 }]) {
      assert.equal((await scope(mine.id, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await pool.query("select count(*)::int as n from evidence_sources where kind = 'gmail'")).rows[0].n, 0, "a refused scope creates no source");

    // The owner's own active connection is accepted, with the bounds recorded for the read.
    const accepted = await scope(mine.id, { maxMessages: 50 });
    assert.equal(accepted.status, 200, accepted.text);
    assert.equal((accepted.body as ResearchView).status, "acquiring");
    const source = (await pool.query<{ connection_id: string; query: Record<string, unknown> }>("select connection_id, query from evidence_sources where kind = 'gmail'")).rows;
    assert.deepEqual(source.map((row) => [row.connection_id, row.query]), [[mine.id, { query: "list:finance-team.example.org", after: "2026-01-01", before: "2026-03-01", max_messages: 50 }]]);
  });
});
