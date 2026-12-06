// The ops HTTP routes (app/api/ops/**, lib/platform/ops-http.ts): off (404) unless AQD_OPS_TOKEN has at least 32 characters, 401 for a missing
// or wrong bearer token, 200 with the views for the right one, each call logged without the token. And the content-leak test: a schema whose
// every content column carries a canary, read through every CLI command (tables and --json) and every route, with no canary in any output.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { captureLogs, newTraceId } from "../lib/log";
import { parseOpsArgs, runOps } from "../scripts/platform-ops";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { seedJob, seedMailStory, seedTurnStory, withAppEnv } from "./helpers/platform-ops";
import { seedLiveSkill } from "./platform-outbox-fixtures";

const status = await import("../app/api/ops/status/route");
const trace = await import("../app/api/ops/trace/[id]/route");
const agents = await import("../app/api/ops/agents/[id]/route");

const skip = !testDatabaseUrl();
const TOKEN = "ops-token-for-tests-0123456789abcdef";
const ORIGIN = "https://agent.example.com";

type Reply = { status: number; headers: Headers; body: any; text: string };

/** The `x-aqd-trace-id` of every answer, in order. */
const traces: (string | null)[] = [];

async function call(route: "status" | "trace" | "agent", options: { id?: string; authorization?: string | null } = {}): Promise<Reply> {
  const headers = new Headers();
  const authorization = options.authorization === undefined ? `Bearer ${TOKEN}` : options.authorization;
  if (authorization !== null) headers.set("authorization", authorization);
  const id = options.id ?? "x";
  const path = route === "status" ? "/api/ops/status" : route === "trace" ? `/api/ops/trace/${encodeURIComponent(id)}` : `/api/ops/agents/${encodeURIComponent(id)}`;
  const request = new Request(`${ORIGIN}${path}`, { headers });
  const context = { params: Promise.resolve({ id }) };
  const response = route === "status" ? await status.GET(request) : route === "trace" ? await trace.GET(request, context as never) : await agents.GET(request, context as never);
  const text = await response.text();
  traces.push(response.headers.get("x-aqd-trace-id"));
  return { status: response.status, headers: response.headers, body: text === "" ? null : JSON.parse(text), text };
}

test("the ops routes are off without AQD_OPS_TOKEN or with one shorter than 32 characters: a bare 404 that names nothing, and no line", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const capture = captureLogs({ level: "debug" });
    for (const token of [undefined, "", "x".repeat(31)]) {
      await withAppEnv(pool, { AQD_OPS_TOKEN: token }, () =>
        capture.run(async () => {
          for (const route of ["status", "trace", "agent"] as const) {
            for (const authorization of [null, `Bearer ${token ?? ""}`, `Bearer ${TOKEN}`]) {
              const reply = await call(route, { authorization });
              assert.equal(reply.status, 404, `${route} with token ${JSON.stringify(token)}`);
              // What Next answers for a route handler that calls notFound(): no body, no JSON, no trace, nothing saying the platform is there.
              assert.equal(reply.text, "", "no body");
              assert.equal(reply.headers.get("content-type"), null, "no content type");
              assert.equal(reply.headers.get("x-aqd-trace-id"), null, "no trace header");
              assert.equal(reply.headers.get("cache-control"), null);
              assert.deepEqual([...reply.headers.keys()], [], "no header of its own at all");
            }
          }
        }),
      );
    }
    assert.deepEqual(capture.records, [], "a scanner probing a disabled route writes nothing");
  });
});

test("with AQD_OPS_TOKEN set, a missing or wrong bearer token is 401, the right one is 200 with the views, and each call is logged without the token", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const story = await seedMailStory(pool, seed, { traceId: newTraceId(), base: new Date(Date.now() - 60_000) });
    await withAppEnv(pool, { AQD_OPS_TOKEN: TOKEN }, async () => {
      traces.length = 0;
      const capture = captureLogs({ level: "debug" });
      await capture.run(async () => {
        for (const authorization of [null, "", "Bearer", `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, `bearer ${TOKEN}`, TOKEN, `Basic ${TOKEN}`]) {
          const reply = await call("status", { authorization });
          assert.equal(reply.status, 401, JSON.stringify(authorization));
          assert.deepEqual(reply.body, { error: "unauthorized" });
          assert.equal(reply.headers.get("www-authenticate"), "Bearer");
        }
        const ok = await call("status");
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get("cache-control"), "no-store");
        assert.equal(ok.body.health.queued, 0);
        assert.equal(ok.body.agents, 1);

        const timeline = await call("trace", { id: story.eventId });
        assert.equal(timeline.status, 200);
        assert.equal(timeline.body.kind, "trace");
        assert.equal(timeline.body.entries.length, 8);
        assert.deepEqual(await call("trace", { id: "nothing-here" }).then((reply) => [reply.status, reply.body]), [404, { error: "nothing_found" }]);
        const byAgent = await call("trace", { id: seed.agent.id });
        assert.equal(byAgent.body.kind, "agent");

        const agent = await call("agent", { id: seed.agent.id });
        assert.equal(agent.status, 200);
        assert.equal(agent.body.skills[0].mode, "live");
        assert.equal((await call("agent", { id: seed.agent.ownerId })).body.id, seed.agent.id);
        assert.deepEqual(await call("agent", { id: randomUUID() }).then((reply) => [reply.status, reply.body]), [404, { error: "nothing_found" }]);
      });
      // Logged like every other app route (lib/http-log.ts), by the route pattern and never the path.
      const requests = capture.named("http.request");
      assert.equal(requests.length, 15);
      assert.deepEqual(requests.slice(0, 8).map((record) => [record.severity, record.route, record.status]), Array.from({ length: 8 }, () => ["WARNING", "/api/ops/status", 401]));
      assert.deepEqual(requests.slice(8, 10).map((record) => [record.severity, record.route, record.status]), [["INFO", "/api/ops/status", 200], ["INFO", "/api/ops/trace/[id]", 200]]);
      for (const record of requests) {
        assert.equal(record.method, "GET");
        assert.equal(typeof record.durationMs, "number");
        assert.equal(record.path, undefined, "the path holds the id that was looked up");
        assert.match(String(record.traceId), /^[0-9a-f]{32}$/, "each call runs under a trace of its own");
      }
      assert.equal(new Set(requests.map((record) => record.traceId)).size, 15);
      assert.deepEqual(traces, requests.map((record) => record.traceId), "each answer names its trace in x-aqd-trace-id");
      const everything = capture.lines.join("\n");
      assert.ok(!everything.includes(TOKEN.slice(4, 20)), "the token is never logged");
      assert.ok(!/authorization/i.test(everything), "nor the Authorization header");
      assert.ok(!everything.includes(story.eventId), "nor the id that was looked up (the route is logged by its pattern)");
    });
    await withAppEnv(pool, { AQD_OPS_TOKEN: TOKEN, AQD_PLATFORM_DATABASE_URL: undefined }, async () => {
      assert.deepEqual(await call("status").then((reply) => [reply.status, reply.body]), [503, { error: "not_configured" }]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// No content in any output

const CANARY = "zebra-canary-7319";

/** A schema whose every content column, and every free-text column that should hold a code, carries the canary. */
async function seedCanaries(pool: pg.Pool) {
  const seed = await seedLiveSkill(pool);
  const text = `${CANARY} invoice from the vendor, pay to account 1234`;
  const mailTrace = newTraceId();
  const turnTrace = newTraceId();
  const mail = await seedMailStory(pool, seed, { traceId: mailTrace, base: new Date(Date.now() - 120_000), text, reason: `${CANARY} because the model said so`, jobError: `provider said ${CANARY} about bob` });
  // The same email again from before trace ids, so the foreign-key path is read too.
  const old = await seedMailStory(pool, seed, { traceId: null, base: new Date(Date.now() - 100_000), text, recipient: "canary.person@example.com" });
  const turn = await seedTurnStory(pool, seed.agent.id, { traceId: turnTrace, base: new Date(Date.now() - 90_000), text, destination: "+971501234567", noticeError: `provider said ${CANARY}` });
  const agentId = seed.agent.id;
  await pool.query("update skills set title = $2, goal = $2 where agent_id = $1", [agentId, `${CANARY} title`]);
  await pool.query("update personal_agents set display_name = $2 where id = $1", [agentId, `${CANARY} name`]);
  await pool.query("insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model) values ($1, $2, now(), $3, 'faux/test')", [agentId, turn.turnId, text]);
  await pool.query("insert into owner_profile_fields (agent_id, key, value, source) values ($1, 'organisation', $2, 'dashboard')", [agentId, `${CANARY} org`]);
  await pool.query("insert into connections (agent_id, vendor, account_label, mailbox, status) values ($1, 'import', $2, 'canary.mailbox@example.com', 'active')", [agentId, `${CANARY} label`]);
  await pool.query(
    "insert into agent_schedules (agent_id, kind, status, exact, note, created_by, next_run_at, trace_id) values ($1, 'reminder', 'active', true, $2, 'owner', now() + interval '1 hour', $3)",
    [agentId, text, turnTrace],
  );
  await pool.query("insert into audit_events (agent_id, actor, operation, target, detail, trace_id) values ($1, $2, 'memory.add', $3, $4::jsonb, $5)", [agentId, `owner:${seed.agent.ownerId}`, turn.memoryId, JSON.stringify({ text, note: text }), turnTrace]);
  const failed = await seedJob(pool, agentId, { kind: "notice.send", status: "failed", attempts: 5, lastError: `TypeError: cannot read ${CANARY}` });
  return { seed, mail, old, turn, mailTrace, turnTrace, failed };
}

const SECRETS = (seeded: Awaited<ReturnType<typeof seedCanaries>>) => [
  CANARY,
  "finance@example.com",
  "canary.person@example.com",
  "canary.mailbox@example.com",
  "vendor@vendor.example.com",
  "+971501234567",
  "971501234567",
  seeded.seed.agent.ownerId,
  "pay to account",
];

test("no ops output carries content: every CLI command (tables and --json) and every route, over a schema with a canary in every content column", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seeded = await seedCanaries(pool);
    const ids = [
      seeded.mailTrace, seeded.turnTrace, seeded.mail.eventId, seeded.mail.messageId, seeded.mail.effectId, seeded.old.eventId, seeded.old.sendAttemptId,
      seeded.turn.turnId, seeded.turn.noticeId, seeded.turn.memoryId, seeded.turn.scheduleId, seeded.failed, seeded.seed.agent.id,
    ];
    const outputs: string[] = [];
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const code = await runOps(parseOpsArgs(argv), { write: (text) => out.push(text), pool });
      assert.equal(code, 0, argv.join(" "));
      outputs.push(out.join("\n"));
      return out.join("\n");
    };
    for (const json of [[], ["--json"]]) {
      await run(["status", ...json]);
      await run(["agents", ...json]);
      await run(["agent", seeded.seed.agent.id, ...json]);
      await run(["agent", seeded.seed.agent.ownerId, ...json]);
      await run(["jobs", "--limit", "500", ...json]);
      for (const id of ids) await run(["trace", id, ...json]);
    }
    // The outputs are not empty: they show the stories, by their metadata.
    const timeline = JSON.parse(await run(["trace", seeded.old.eventId, "--json"]));
    assert.equal(timeline.entries.length, 8);
    assert.ok(timeline.entries.some((entry: { detail: string }) => entry.detail.includes("to c…@example.com")), "the recipient is there, masked");
    const turnTimeline = JSON.parse(await run(["trace", seeded.turnTrace, "--json"]));
    assert.ok(turnTimeline.entries.some((entry: { detail: string }) => entry.detail.includes("to +97…4567")), "the phone is there, masked");
    assert.ok(turnTimeline.entries.some((entry: { label: string; detail: string }) => entry.label === "whatsapp message" && /\d+ chars/.test(entry.detail)), "the turn by its length");
    const mailTimeline = JSON.parse(await run(["trace", seeded.mailTrace, "--json"]));
    assert.ok(mailTimeline.entries.some((entry: { detail: string }) => entry.detail.includes("reason (text)")), "a free-text reason is shown as (text)");
    assert.ok(mailTimeline.entries.some((entry: { detail: string }) => entry.detail.includes("error (text)")), "and so is a free-text job error");

    await withAppEnv(pool, { AQD_OPS_TOKEN: TOKEN }, async () => {
      outputs.push((await call("status")).text);
      outputs.push((await call("agent", { id: seeded.seed.agent.id })).text);
      for (const id of ids) {
        const reply = await call("trace", { id });
        assert.equal(reply.status, 200, id);
        outputs.push(reply.text);
      }
    });

    const all = outputs.join("\n");
    for (const secret of SECRETS(seeded)) {
      const at = all.indexOf(secret);
      assert.equal(at, -1, `"${secret}" appeared in the ops output: …${all.slice(Math.max(0, at - 200), at + 100)}…`);
    }
  });
});
