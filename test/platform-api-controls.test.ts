// Settling a send whose outcome is unknown, and the operator's global outbound stop, through the owner APIs.
import { send, testDatabaseUrl, withApi, withEnv } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import * as controlsRoute from "../app/api/agent/controls/outbound/route";
import * as agentRoute from "../app/api/agent/route";
import * as effectRoute from "../app/api/agent/effects/[id]/route";
import { setActivation } from "../lib/platform/activations";
import type { PersonalAgent } from "../lib/platform/agents";
import { isOutboundDisabled } from "../lib/platform/controls";
import type { AgentView, EffectView } from "../lib/platform/views";
import { seedApproved } from "./helpers/platform-fixtures";
import { AGENT_ADDRESS, seedEffect, type LiveSeed } from "./platform-outbox-fixtures";
import { randomUUID } from "node:crypto";

const skip = !testDatabaseUrl();

/** A live skill of this agent with a binding, ready for `seedEffect`. */
async function liveSeed(pool: pg.Pool, agent: PersonalAgent): Promise<LiveSeed> {
  const approved = await seedApproved(pool, { agent });
  const activation = await setActivation(pool, {
    agentId: agent.id, skillId: approved.skill.id, versionId: approved.version.id, mode: "live", allowedRecipients: ["finance@example.com"], actor: `owner:${agent.ownerId}`,
  });
  const { rows } = await pool.query<{ id: string }>(
    "insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind) values ($1, $2, $3, $4, 'list') returning id",
    [agent.id, approved.skill.id, AGENT_ADDRESS, `list:${randomUUID()}`],
  );
  return { ...approved, activation, bindingId: rows[0]!.id };
}

test("an owner says whether an unknown send went out, and only an unknown send can be settled", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice } = api;
    const agent = await api.agentOf(alice);
    const seed = await liveSeed(pool, agent);
    const sent = await seedEffect(pool, seed, { status: "unknown" });
    const notSent = await seedEffect(pool, seed, { status: "unknown" });
    const pending = await seedEffect(pool, seed, { status: "pending" });
    const resolve = (id: string, body: unknown) => send(effectRoute.POST, alice, "POST", `/api/agent/effects/${id}`, { id, body });
    assert.equal(((await send(agentRoute.GET, alice, "GET", "/api/agent")).body as AgentView).counts.unknownEffects, 2);

    const first = await resolve(sent.effectId, { resolution: "sent" });
    assert.equal(first.status, 200, first.text);
    const view = first.body as EffectView;
    assert.deepEqual([view.id, view.skillId, view.status, view.recipient, view.resolvable], [sent.effectId, seed.skill.id, "sent", "finance@example.com", false]);
    const second = await resolve(notSent.effectId, { resolution: "not_sent" });
    assert.deepEqual([second.status, second.body.status], [200, "failed"]);
    assert.equal(((await send(agentRoute.GET, alice, "GET", "/api/agent")).body as AgentView).counts.unknownEffects, 0);

    // Already settled, never unknown, not an effect, a resolution that does not exist.
    assert.deepEqual([(await resolve(sent.effectId, { resolution: "not_sent" })).status, (await pool.query("select status from outbox_effects where id = $1", [sent.effectId])).rows[0].status], [409, "sent"]);
    assert.equal((await resolve(pending.effectId, { resolution: "sent" })).status, 409);
    assert.equal((await resolve(randomUUID(), { resolution: "sent" })).status, 404);
    assert.equal((await resolve("not-an-id", { resolution: "sent" })).status, 404);
    assert.equal((await resolve(sent.effectId, { resolution: "maybe" })).status, 400);
    assert.equal((await resolve(sent.effectId, {})).status, 400);
    assert.equal((await resolve(sent.effectId, { resolution: "sent", note: "x" })).status, 400);

    const audited = (await pool.query<{ actor: string; detail: { resolution: string } }>("select actor, detail from audit_events where operation = 'outbox.resolved' order by created_at")).rows;
    assert.deepEqual(audited.map((row) => [row.actor, row.detail.resolution]), [[`owner:${alice.user.id}`, "sent"], [`owner:${alice.user.id}`, "not_sent"]]);
  });
});

test("only an operator can flip the global outbound stop, and the environment stop is separate", { skip }, async () => {
  await withApi(
    async (api) => {
      const { pool, alice, bob, carol } = api;
      const flip = (who: typeof alice | null, disabled: unknown) => send(controlsRoute.POST, who, "POST", "/api/agent/controls/outbound", { body: { disabled } });
      const stored = async () => (await pool.query<{ value: unknown }>("select value from platform_controls where key = 'outbound_disabled'")).rows[0]?.value;
      const status = async (who: typeof alice) => ((await send(agentRoute.GET, who, "GET", "/api/agent")).body as AgentView).platform;

      // An operator's stop needs no personal agent of their own.
      assert.equal((await flip(carol, true)).status, 200);
      assert.equal((await flip(carol, false)).status, 200);
      assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 0);

      assert.deepEqual([(await status(alice)).isOperator, (await status(bob)).isOperator, (await status(carol)).isOperator], [false, true, true], "carol's number is padded in the list");
      const refused = await flip(alice, true);
      assert.deepEqual([refused.status, refused.body.code], [403, "forbidden"]);
      assert.equal(await isOutboundDisabled(pool), false, "a refused request changes nothing");
      assert.equal((await flip(null, true)).status, 401);

      const on = await flip(bob, true);
      assert.deepEqual([on.status, on.body], [200, { outboundDisabled: true }]);
      assert.equal(await stored(), true);
      assert.equal((await status(alice)).outboundDisabled, true, "everyone sees the stop");
      const audited = (await pool.query<{ actor: string; detail: { from: unknown; to: unknown } }>("select actor, detail from audit_events where operation = 'controls.outbound_disabled'")).rows;
      assert.deepEqual(audited.map((row) => [row.actor, row.detail.to]), [[`operator:${carol.user.id}`, true], [`operator:${carol.user.id}`, false], [`operator:${bob.user.id}`, true]]);
      assert.ok((await pool.query("select agent_id from audit_events where operation = 'controls.outbound_disabled'")).rows.every((row) => row.agent_id === null), "a platform-wide act belongs to no agent");
      assert.deepEqual([(await flip(carol, false)).body, await stored()], [{ outboundDisabled: false }, false]);

      assert.equal((await flip(bob, "yes")).status, 400);
      assert.equal((await send(controlsRoute.POST, bob, "POST", "/api/agent/controls/outbound", { body: {} })).status, 400);
      assert.equal((await send(controlsRoute.POST, bob, "POST", "/api/agent/controls/outbound", { body: { disabled: true, extra: 1 } })).status, 400);

      // The environment stop stays on whatever the database says, and the answer says so.
      await withEnv({ AQD_OUTBOUND_DISABLED: "1" }, async () => {
        assert.deepEqual((await flip(bob, false)).body, { outboundDisabled: true });
        assert.equal((await status(alice)).outboundDisabled, true);
      });
      assert.equal((await status(alice)).outboundDisabled, false);
    },
    { env: { AQD_PLATFORM_OPERATOR_PHONES: " +12025550101 , +1 202 555 0102 ,, +12025550101" } },
  );
});

test("a malformed operator list makes nobody an operator", { skip }, async () => {
  await withApi(
    async (api) => {
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => void errors.push(args.join(" "));
      try {
        const reply = await send(controlsRoute.POST, api.bob, "POST", "/api/agent/controls/outbound", { body: { disabled: true } });
        assert.deepEqual([reply.status, reply.body.code], [403, "forbidden"]);
        assert.equal(((await send(agentRoute.GET, api.bob, "GET", "/api/agent")).body as AgentView).platform.isOperator, false);
      } finally {
        console.error = original;
      }
      assert.ok(errors.some((line) => line.includes("AQD_PLATFORM_OPERATOR_PHONES is not valid")));
      assert.ok(!errors.join("\n").includes("12025550101"), "the value is never logged");
      assert.equal(await isOutboundDisabled(api.pool), false);
    },
    { env: { AQD_PLATFORM_OPERATOR_PHONES: "+12025550101, 5550101" } },
  );
});
