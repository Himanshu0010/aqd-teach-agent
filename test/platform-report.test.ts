import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { DECISION_P95_TARGET_SECONDS, platformReport, reportAlerts, type PlatformReport } from "../lib/platform/report";
import { formatReport, parseReportArgs } from "../scripts/platform-report";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { seedEffect, seedLiveSkill } from "./platform-outbox-fixtures";

const skip = !testDatabaseUrl();

/** A decision `seconds` after its event arrived, in the given mode and action, with the mail's text left out of every table the report reads. */
// Both rows of a decision are stamped from one instant, so the latency a test asks for is exact whatever the machine's load.
const BASE = new Date(Date.now() - 60 * 60 * 1000);
async function decide(pool: pg.Pool, seed: Awaited<ReturnType<typeof seedLiveSkill>>, options: { seconds: number; mode?: "shadow" | "live"; action?: "forward" | "review" | "skip"; reason?: string }) {
  const mode = options.mode ?? "live";
  const action = options.action ?? "forward";
  const event = await pool.query<{ id: string }>(
    `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail, received_at)
     values ($1, 'agent@agents.example.com', 'list:x', $2, $3, $4, $5, $6, $7, 'admitted', $8, '{}'::jsonb, $9) returning id`,
    [randomUUID(), seed.bindingId, seed.agent.id, seed.skill.id, seed.version.id, seed.activation.generation, mode, "0".repeat(64), BASE],
  );
  await pool.query(
    `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz + $12 * interval '1 second')`,
    [event.rows[0]!.id, seed.agent.id, seed.skill.id, seed.version.id, seed.activation.generation, mode, action, action === "forward" ? "invoice" : null, action === "forward" ? "finance@example.com" : null, options.reason ?? "matched:invoice", BASE, options.seconds],
  );
}

test("the report gives decision latency percentiles, review rate, sends, model failures, and research cost, from counts and times only", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    for (const seconds of [1, 1, 2, 2, 3, 4, 5, 6, 7, 100]) await decide(pool, seed, { seconds, action: "forward" });
    await decide(pool, seed, { seconds: 2, action: "review", reason: "no_rule" });
    await decide(pool, seed, { seconds: 2, action: "review", reason: "decide_failed" });
    await decide(pool, seed, { seconds: 2, mode: "shadow", action: "skip" });
    // The effects come with a forward decision each; make them take 2 seconds like the others.
    for (const status of ["sent", "unknown"]) {
      const { decisionId } = await seedEffect(pool, seed, { status });
      await pool.query("update inbound_events set received_at = $2 where id = (select event_id from decisions where id = $1)", [decisionId, BASE]);
      await pool.query("update decisions set created_at = $2::timestamptz + interval '2 seconds' where id = $1", [decisionId, BASE]);
    }
    // A research run with two stage attempts that used the model, and a classify attempt that failed.
    const run = (await pool.query<{ id: string }>("insert into research_runs (agent_id, skill_id, status) values ($1, $2, 'ready_for_review') returning id", [seed.agent.id, seed.skill.id])).rows[0]!.id;
    const job = (await pool.query<{ id: string }>("insert into jobs (kind, agent_id, ref_id, payload) values ('research.evidence', $1, $2, $3::jsonb) returning id", [seed.agent.id, `${run}:0`, JSON.stringify({ runId: run })])).rows[0]!.id;
    const attempt = (stage: string, status: string, usage: unknown, n: number) => {
      const id = randomUUID();
      return pool.query(
        `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result, usage)
         values ($1, $2, $3, 0, $4, 'x', $5, $6, $7, $8, $9::jsonb, $10::jsonb)`,
        [id, job, seed.agent.id, stage, `${stage}-${id}`, `key-${n}`, "0".repeat(64), status, status === "settled" ? "{}" : null, usage === null ? null : JSON.stringify(usage)],
      );
    };
    await attempt("research", "settled", { turns: 3, failedTurns: 0, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200, cost: 0.05, modelMs: 9000 }, 1);
    await attempt("synthesis", "settled", { turns: 2, failedTurns: 0, input: 3000, output: 800, cacheRead: 0, cacheWrite: 0, totalTokens: 3800, cost: 0.15, modelMs: 20000 }, 2);
    await attempt("classify", "failed", null, 3);
    await attempt("classify", "settled", null, 4);

    const report = await platformReport(pool, { days: 7 });
    assert.equal(report.decisions.total, 15);
    assert.deepEqual(report.decisions.latencySeconds, { p50: 2, p95: 34.9, max: 100 });
    assert.deepEqual(report.decisions.byModeAndAction, { "live:forward": 12, "live:review": 2, "shadow:skip": 1 });
    assert.deepEqual(report.decisions.reviewRate, { live: 0.1429, shadow: 0 });
    assert.equal(report.decisions.decideFailed, 1);
    assert.equal(report.inbound.byStatus.admitted, 15);
    assert.deepEqual([report.sends.effectsByStatus.sent, report.sends.effectsByStatus.unknown, report.sends.unknown], [1, 1, 1]);
    assert.deepEqual(report.model.stages.classify, { settled: 1, failed: 1, failureRate: 0.5, tokens: 0, costUsd: 0, turns: 0 });
    assert.deepEqual([report.model.stages.synthesis!.tokens, report.model.stages.synthesis!.costUsd, report.model.stages.research!.turns], [3800, 0.15, 3]);
    assert.deepEqual([report.research.runs, report.research.costPerRunUsd], [2, { average: 0.2, max: 0.2 }], "two runs (the skill's own and this one); only the one that used the model has a cost");
    assert.ok(report.alerts.some((alert) => /unknown outcome/.test(alert)));
    assert.ok(report.alerts.some((alert) => /could not be decided/.test(alert)));
    assert.ok(!report.alerts.some((alert) => /95th percentile/.test(alert)), "p95 of 34.9 s is within the target");
    assert.ok(!JSON.stringify(report).includes("finance@example.com"), "no addresses, no text");

    // A window with nothing in it reports nulls, not zeros that look like measurements.
    assert.deepEqual((await platformReport(pool, { days: 1 })).decisions.total, 15, "the decisions are an hour old");
    const empty = await platformReport(await emptyPool(pool), { days: 7 });
    assert.deepEqual([empty.decisions.total, empty.decisions.latencySeconds, empty.research.costPerRunUsd], [0, { p50: null, p95: null, max: null }, { average: null, max: null }]);
    await assert.rejects(platformReport(pool, { days: 0 }), RangeError);
    await assert.rejects(platformReport(pool, { days: 1.5 }), RangeError);
  });
});

/** The same schema with its rows moved aside, by looking at a window that ended before they were written. */
async function emptyPool(pool: pg.Pool): Promise<pg.Pool> {
  await pool.query("update decisions set created_at = created_at - interval '30 days'");
  await pool.query("update inbound_events set received_at = received_at - interval '30 days'");
  await pool.query("update outbox_effects set created_at = created_at - interval '30 days'");
  await pool.query("update stage_attempts set created_at = created_at - interval '30 days'");
  await pool.query("update research_runs set created_at = created_at - interval '30 days'");
  return pool;
}

test("reportAlerts raises an alert only when something is over its target", () => {
  const base: PlatformReport = {
    days: 7,
    decisions: { total: 0, latencySeconds: { p50: null, p95: null, max: null }, byModeAndAction: {}, reviewRate: {}, decideFailed: 0 },
    inbound: { byStatus: {}, duplicateConflicts: 0 },
    sends: { effectsByStatus: {}, attemptsByStatus: {}, unknown: 0 },
    model: { stages: {} },
    research: { runs: 0, costPerRunUsd: { average: null, max: null } },
    alerts: [],
  };
  assert.deepEqual(reportAlerts(base, { failed: 0, oldest_ms: null }), []);
  assert.deepEqual(reportAlerts({ ...base, decisions: { ...base.decisions, latencySeconds: { p50: 1, p95: DECISION_P95_TARGET_SECONDS, max: 70 } } }, { failed: 0, oldest_ms: 1000 }), [], "exactly at the target is within it");
  const over = reportAlerts({ ...base, decisions: { ...base.decisions, latencySeconds: { p50: 1, p95: 75, max: 90 } }, model: { stages: { classify: { settled: 2, failed: 8, failureRate: 0.8, tokens: 0, costUsd: 0, turns: 0 }, research: { settled: 1, failed: 1, failureRate: 0.5, tokens: 0, costUsd: 0, turns: 0 } } } }, { failed: 2, oldest_ms: 90_000 });
  assert.equal(over.length, 4);
  assert.match(over[0]!, /75 s at the 95th percentile/);
  assert.ok(over.some((alert) => /classify stage failed 80%/.test(alert)));
  assert.ok(!over.some((alert) => /research stage/.test(alert)), "too few attempts to call a rate");
});

test("the report script parses its arguments and prints a readable summary without content", () => {
  assert.deepEqual(parseReportArgs([]), { days: 7, json: false });
  assert.deepEqual(parseReportArgs(["--days", "30", "--json"]), { days: 30, json: true });
  for (const bad of [["--days", "0"], ["--days", "x"], ["--days"], ["--unknown"]]) assert.throws(() => parseReportArgs(bad), Error, bad.join(" "));
  const text = formatReport({
    days: 7,
    decisions: { total: 4, latencySeconds: { p50: 1.5, p95: 3, max: 4 }, byModeAndAction: { "live:forward": 3, "live:review": 1 }, reviewRate: { live: 0.25 }, decideFailed: 0 },
    inbound: { byStatus: { admitted: 4 }, duplicateConflicts: 0 },
    sends: { effectsByStatus: { sent: 3 }, attemptsByStatus: { accepted: 3 }, unknown: 0 },
    model: { stages: { synthesis: { settled: 2, failed: 0, failureRate: 0, tokens: 5000, costUsd: 0.2, turns: 4 } } },
    research: { runs: 2, costPerRunUsd: { average: 0.1, max: 0.2 } },
    alerts: [],
  });
  assert.match(text, /p95 3 s/);
  assert.match(text, /review rate: live 25%/);
  assert.match(text, /Stage synthesis: 2 settled, 0 failed \(0%\), 4 model calls, 5000 tokens, \$0\.2\./);
  assert.match(text, /average \$0\.1, max \$0\.2/);
  assert.match(text, /Alerts: none\./);
});
