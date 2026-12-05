// The whole loop, end to end, in process: two agents, the real worker loop, the real stage runner on the faux provider, the
// real ingress route, the real outbox and the FakeTransport. The flow and its assertions are scripts/platform-e2e.ts; this file
// runs it against a throwaway schema and checks the shape of what it reports. It must finish in under a minute.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { stopPlatformFlue } from "../lib/platform/flue";
import { formatSummary, runPlatformE2e, withScratchSchema, type E2eSummary } from "../scripts/platform-e2e";
import { NEW_MAIL_A, NEW_MAIL_B } from "./fixtures/platform-inbox";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

// Everything in this file runs in one process, and the platform Flue runtime is one per process.
process.env.PLATFORM_FLUE_DB = ":memory:";
after(() => stopPlatformFlue());

const skip = !testDatabaseUrl();

test("two agents: research, approval, enrollment, shadow, live, pause, and isolation, with the real worker loop", { skip, timeout: 90_000 }, async () => {
  const started = Date.now();
  const lines: string[] = [];
  let outcome: E2eSummary | undefined;
  await withTestSchema(async (pool) => {
    outcome = await runPlatformE2e({ pool, databaseUrl: testDatabaseUrl()!, log: (line) => lines.push(line) });
  });
  const result = outcome!;
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 60_000, `the end-to-end run took ${elapsed} ms; it must stay under a minute`);

  // Research.
  assert.equal(result.research.historyAccepted, 32, "29 CSV rows and 3 .eml files");
  assert.equal(result.research.historyExcluded, 1, "the exact duplicate");
  assert.ok(result.research.questions >= 3 && result.research.questions <= 7);
  assert.equal(result.research.reviewerNotes, true);
  assert.ok(result.reviewerTurns >= 2, "the attached reviewer was consulted");
  assert.equal(result.research.firstReplay.revision, 1);
  assert.equal(result.research.finalReplay.revision, 2);
  assert.equal(result.research.finalReplay.forwardPrecision.rate, 1);
  assert.deepEqual(result.research.rules.map((rule) => rule.id).sort(), ["bank-details-review", "delivery-reports-skip", "statements-review", "vendor-invoice-forward"]);
  assert.equal(result.version.version, 1);

  // Decisions: every fixture got what its manual says, in shadow and in live, and agent B got only its own.
  const phases = (phase: string) => result.decisions.filter((row) => row.phase === phase);
  assert.equal(phases("shadow").length, NEW_MAIL_A.length);
  assert.ok(phases("shadow").every((row) => row.mode === "shadow" && row.effect === null), "shadow decisions have no effect");
  assert.deepEqual(phases("shadow").filter((row) => row.action === "forward").map((row) => row.fixture).sort(), ["invoice-paperco", "invoice-vendor"], "shadow logs what would have been forwarded");
  assert.equal(phases("live").length, 5);
  assert.deepEqual(phases("live").map((row) => [row.fixture, row.action, row.effect]), [
    ["invoice-vendor", "forward", "sent"],
    ["bank-change", "review", null],
    ["dsn", "skip", null],
    ["attachment-only", "review", null],
    ["injection", "review", null],
  ]);
  assert.equal(phases("paused").length, 0, "nothing is decided while paused");
  assert.equal(phases("agent-b").length, NEW_MAIL_B.length);
  assert.deepEqual(phases("agent-b").map((row) => [row.fixture, row.action]), [["b-purchase-order", "forward"], ["b-receipt", "forward"], ["b-bank-change", "review"]]);

  // Sends: one for A's invoice, two for B's own mail, each to its own agent's recipient.
  assert.deepEqual(result.sends.map((send) => [send.agent, send.to]), [["A", "finance@example.com"], ["B", "ap@b-corp.example.net"], ["B", "ap@b-corp.example.net"]]);
  assert.match(result.sends[0]!.subject, /^Fwd: Invoice INV-1008/);

  // Isolation and the reviewer.
  assert.ok(result.isolation.length >= 2);
  assert.deepEqual(result.agentRevisionBumps, { onAttach: 1, onDisable: 1 });

  // The report is readable.
  const report = formatSummary(result);
  for (const text of ["End-to-end run passed", "Research", "Decisions", "invoice-vendor", "finance@example.com", "version 1"]) assert.ok(report.includes(text), `the summary mentions ${text}`);
  assert.ok(lines.length >= 15, "the run narrated its steps");
});

test("the scratch schema of the script variant is dropped afterwards, or kept on request", { skip }, async () => {
  const url = testDatabaseUrl()!;
  const pg = (await import("pg")).default;
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const exists = async (schema: string) => (await admin.query("select 1 from information_schema.schemata where schema_name = $1", [schema])).rowCount === 1;
    const dropped = await withScratchSchema(url, async (pool, schema) => {
      assert.equal(await exists(schema), true);
      assert.equal((await pool.query("select count(*)::int as n from platform_migrations")).rows[0].n > 0, true, "the schema is migrated");
      return schema;
    });
    assert.equal(await exists(dropped), false, "dropped");
    const kept = await withScratchSchema(url, async (_pool, schema) => schema, { keep: true });
    assert.equal(await exists(kept), true, "kept");
    await admin.query(`drop schema ${kept} cascade`);
  } finally {
    await admin.end();
  }
});
