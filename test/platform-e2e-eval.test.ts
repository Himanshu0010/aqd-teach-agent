// scripts/platform-eval.ts: the numbers it prints must be the replay's own, for a stored version and for a fixture corpus,
// and the corpus run must be reproducible.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { closePlatformPool } from "../lib/platform/db";
import { evaluateCorpus, evaluateVersion, EvalUsageError, formatEvalReport, main, parseEvalArgs } from "../scripts/platform-eval";
import { CORPUS_A, CORPUS_B } from "./fixtures/platform-inbox";
import { ScriptedStages } from "./fixtures/platform-inbox/scripted";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { seedApproved } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const VERSION = randomUUID();

// ---------------------------------------------------------------------------------------------------------------
// Arguments

test("the command line names a version or a corpus, and nothing else is accepted", () => {
  assert.deepEqual(parseEvalArgs(["--help"]), { kind: "help" });
  assert.deepEqual(parseEvalArgs(["--version", VERSION]), { kind: "version", versionId: VERSION, policyOnly: false, scripted: false });
  assert.deepEqual(parseEvalArgs(["--version", VERSION, "--policy-only"]), { kind: "version", versionId: VERSION, policyOnly: true, scripted: false });
  assert.deepEqual(parseEvalArgs(["--scripted", "--version", VERSION]), { kind: "version", versionId: VERSION, policyOnly: false, scripted: true });
  assert.deepEqual(parseEvalArgs(["--corpus", "a"]), { kind: "corpus", corpus: CORPUS_A });
  assert.deepEqual(parseEvalArgs(["--corpus", "b"]), { kind: "corpus", corpus: CORPUS_B });

  const refuses = (argv: string[], pattern: RegExp) => assert.throws(() => parseEvalArgs(argv), (error) => error instanceof EvalUsageError && pattern.test(error.message), argv.join(" "));
  refuses([], /exactly one of --version and --corpus/);
  refuses(["--version", VERSION, "--corpus", "a"], /exactly one/);
  refuses(["--version", "nope"], /needs a skill version id/);
  refuses(["--version"], /needs a value/);
  refuses(["--corpus", "z"], /no fixture corpus "z"/);
  refuses(["--corpus", "a", "--policy-only"], /go with --version/);
  refuses(["--version", VERSION, "--policy-only", "--scripted"], /nothing to do/);
  refuses(["--version", VERSION, "--version", VERSION], /twice/);
  refuses(["--frobnicate"], /Unknown option/);
});

// ---------------------------------------------------------------------------------------------------------------
// Corpus

test("corpus A is researched from scratch and its manual agrees with what people did on the held-out mail", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const report = await evaluateCorpus({ pool, corpus: CORPUS_A });
    const { metrics } = report;
    assert.equal(report.subject, "corpus a (Invoice triage)");
    assert.equal(metrics.items, 6, "the newest fifth of 31 threads");
    assert.equal(metrics.labelled, 4, "the two .eml held-out messages carry no known outcome");
    assert.deepEqual(metrics.agreement, { compared: 4, agreed: 4, rate: 1 });
    assert.deepEqual(metrics.forwardPrecision, { predicted: 2, correct: 2, rate: 1 });
    assert.equal(metrics.wouldForward, 2);
    assert.equal(metrics.wouldReview, 2);
    assert.equal(metrics.wouldSkip, 2);
    assert.equal(metrics.reviewRate, 0.3333);
    assert.deepEqual(metrics.perRule, { "bank-details-review": { matched: 1, decided: 1 }, "vendor-invoice-forward": { matched: 2, decided: 2 } });
    assert.deepEqual(metrics.undecidedBy, { loop: 2, attachment_only: 1 }, "the guards decide the delivery reports and the attachment-only invoice");
    assert.deepEqual(metrics.classification, { needed: 2, used: 2, missing: 0 });
    assert.equal(report.repeatable, true);
    assert.deepEqual(report.disagreements, []);
    assert.deepEqual(report.fresh, { items: 6, classified: 2, failed: 0, needed: 2 });
  });
});

test("corpus B has a different history, a different destination, and no category rule", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const report = await evaluateCorpus({ pool, corpus: CORPUS_B });
    assert.equal(report.metrics.items, 2);
    assert.deepEqual(report.metrics.agreement, { compared: 2, agreed: 2, rate: 1 });
    assert.deepEqual(report.metrics.forwardPrecision, { predicted: 1, correct: 1, rate: 1 });
    assert.deepEqual(report.fresh, { items: 2, classified: 0, failed: 0, needed: 0 }, "a manual with no category rule never calls the classifier");
    const manual = (await pool.query<{ manual: { recipients: { address: string }[] } }>("select manual from skill_versions")).rows[0]!.manual;
    assert.deepEqual(manual.recipients.map((recipient) => recipient.address), ["ap@b-corp.example.net"]);
  });
});

test("running a corpus twice gives the same numbers", { skip }, async () => {
  const results: string[] = [];
  for (let run = 0; run < 2; run++) {
    await withTestSchema(async (pool) => {
      const { versionId: _versionId, ...numbers } = await evaluateCorpus({ pool, corpus: CORPUS_A });
      results.push(JSON.stringify(numbers));
    });
  }
  assert.equal(results[0], results[1]);
});

// ---------------------------------------------------------------------------------------------------------------
// A stored version

test("a stored version can be evaluated again, policy only, with the classifications its fresh replay saved", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const report = await evaluateCorpus({ pool, corpus: CORPUS_A });
    const again = await evaluateVersion({ pool, versionId: report.versionId, stages: new ScriptedStages(), policyOnly: true });
    assert.equal(again.fresh, null);
    assert.deepEqual(again.metrics, report.metrics, "the policy replay over the saved classifications gives the same numbers");
    assert.match(formatEvalReport(again), /policy only: 2 saved classification\(s\) used, 0 missing/);
    // Without subjects, a disagreement would be named by its evidence id, never by anything from the message.
    assert.deepEqual(again.disagreements, []);
  });
});

test("a version whose research run has no evidence source cannot be evaluated", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seeded = await seedApproved(pool);
    // seedApproved's run has no evidence source, so there is nothing held out to replay.
    await assert.rejects(() => evaluateVersion({ pool, versionId: seeded.version.id, stages: new ScriptedStages(), policyOnly: true }), /evidence source/);
  });
});

test("an id that is not a skill version is refused, and so is one that does not exist", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(() => evaluateVersion({ pool, versionId: "nope", stages: new ScriptedStages() }), EvalUsageError);
    await assert.rejects(() => evaluateVersion({ pool, versionId: randomUUID(), stages: new ScriptedStages() }), (error) => error instanceof EvalUsageError && /no skill version/.test(error.message));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Output and the command

test("the report names every number the founder asked for", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const text = formatEvalReport(await evaluateCorpus({ pool, corpus: CORPUS_A }));
    for (const expected of [
      "Evaluation of corpus a (Invoice triage)",
      "held-out messages        6 (4 with a known outcome)",
      "agreement                100.0% (4 of 4 known outcomes)",
      "forward precision        100.0% (2 of 2 forwards",
      "review rate              33.3% (2 review, 2 forward, 2 skip)",
      "repeatable               yes",
      "classifier               2 classified, 0 failed, of 2 that needed it",
      "Per rule (matched / decided)",
      "vendor-invoice-forward",
      "Not decided by a rule: loop 2, attachment_only 1",
      "Disagreements (0)",
    ]) {
      assert.ok(text.includes(expected), `the report says "${expected}":\n${text}`);
    }
  });
});

test("the report lists disagreements, naming a message by subject only for a synthetic corpus", { skip }, async () => {
  await withTestSchema(async (pool) => {
    // Change what people did with the held-out invoice, so the manual's forward now disagrees with it.
    const report = await evaluateCorpus({ pool, corpus: CORPUS_A });
    await pool.query("update evidence_refs set observed = '{\"action\": \"review\", \"destination\": null, \"basis\": \"labelled\"}'::jsonb where subject = 'Invoice INV-1006 for March extras'");
    const withSubjects = await evaluateVersion({ pool, versionId: report.versionId, stages: new ScriptedStages(), subjects: true });
    assert.equal(withSubjects.disagreements.length, 1);
    assert.equal(withSubjects.disagreements[0]!.subject, "Invoice INV-1006 for March extras");
    assert.match(withSubjects.disagreements[0]!.decided, /^forward to finance@example\.com \(vendor-invoice-forward\)$/);
    assert.match(withSubjects.disagreements[0]!.observed, /^review \[labelled\]$/);
    assert.match(formatEvalReport(withSubjects), /Invoice INV-1006 for March extras: decided forward to finance@example\.com \(vendor-invoice-forward\); people did review \[labelled\]/);

    const withoutSubjects = await evaluateVersion({ pool, versionId: report.versionId, stages: new ScriptedStages() });
    assert.equal(withoutSubjects.disagreements[0]!.subject, undefined);
    assert.ok(!JSON.stringify(withoutSubjects).includes("INV-1006"), "by default only ids are reported");
    assert.match(formatEvalReport(withoutSubjects), new RegExp(`${withoutSubjects.disagreements[0]!.evidenceId}: decided forward`));
    assert.equal(withoutSubjects.metrics.agreement.rate, 0.75);
  });
});

test("main prints help, refuses a missing database, and evaluates a corpus in a scratch schema it drops", { skip }, async () => {
  assert.match(await main(["--help"], {}), /^Usage: npm run platform:eval/);
  await assert.rejects(() => main(["--corpus", "a"], {}), /AQD_PLATFORM_DATABASE_URL is not set/);
  const text = await main(["--corpus", "b"], { AQD_PLATFORM_DATABASE_URL: testDatabaseUrl() });
  assert.match(text, /^Evaluation of corpus b \(Purchase receipts\)/);
});

test("main evaluates a stored version with the scripted classifier or policy only, and refuses an unknown version", { skip }, async () => {
  const previous = process.env.AQD_PLATFORM_DATABASE_URL;
  try {
    await withTestSchema(async (pool) => {
      const evaluated = await evaluateCorpus({ pool, corpus: CORPUS_A });
      const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
      const url = new URL(testDatabaseUrl()!);
      url.searchParams.set("options", `-c search_path=${schema}`);
      process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
      const env = { ...process.env, AQD_PLATFORM_DATABASE_URL: url.toString() };

      const scripted = await main(["--version", evaluated.versionId, "--scripted"], env);
      assert.match(scripted, /Evaluation of version /);
      assert.match(scripted, /classifier\s+2 classified, 0 failed, of 2 that needed it/);
      const policy = await main(["--version", evaluated.versionId, "--policy-only"], env);
      assert.match(policy, /policy only: 2 saved classification\(s\) used, 0 missing/);
      await assert.rejects(() => main(["--version", randomUUID(), "--policy-only"], env), /no skill version/);
    });
  } finally {
    await closePlatformPool();
    if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
    else process.env.AQD_PLATFORM_DATABASE_URL = previous;
  }
});
