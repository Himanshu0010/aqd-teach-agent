import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { FINANCE } from "./helpers/platform-fixtures";
import type { Decision, ObservedOutcome } from "../lib/platform/contracts";
import { assignCohorts, evidenceIndex, holdoutItems } from "../lib/platform/evidence";
import { EVALUATOR_VERSION } from "../lib/platform/policy";
import { freshSimulation, judge, policyReplay, ReplayError, ReplayInterruptedError, summarizeReplay } from "../lib/platform/replay";
import { approveVersion, proposalDigest, transitionAuthoring } from "../lib/platform/skills";
import type { SynthesisInput } from "../lib/platform/stage-io";
import { importCsv } from "../lib/platform/sources/import";
import { ACTOR, invoiceCsv, seedOwner } from "./fixtures/research-data";
import { BRIEF, failed, FakeStages, ok, proposalFor, type ProposalOptions } from "./fixtures/research-stages";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();

/**
 * An owner whose imported examples (invoiceCsv) are split into cohorts, and a research run holding a proposal over them.
 * With 40 threads the newest 8 (threads 32 to 39) are held out.
 */
async function seedReplay(pool: pg.Pool, options: ProposalOptions & { count?: number; withProposal?: boolean } = {}) {
  const owner = await seedOwner(pool);
  const { agent, skill } = owner;
  const imported = await importCsv(pool, { agentId: agent.id, skillId: skill.id, csv: invoiceCsv(options.count ?? 40), actor: ACTOR });
  await assignCohorts(pool, agent.id, imported.sourceId);
  const index = await evidenceIndex(pool, agent.id, { sourceId: imported.sourceId });
  const proposal = proposalFor({ revision: 2, brief: BRIEF, coverage: { acquired: 0, eligible: 0, labelled: 0, unmatched: 0, excluded: 0 }, evidenceIndex: index, recipients: [FINANCE] } as unknown as SynthesisInput, { questions: false, ...options });
  await transitionAuthoring(pool, agent.id, skill.id, "researching");
  await transitionAuthoring(pool, agent.id, skill.id, "ready_for_review");
  const run = await pool.query<{ id: string }>(
    "insert into research_runs (agent_id, skill_id, revision, status, proposal, recipients, source_id) values ($1, $2, 2, 'ready_for_review', $3::jsonb, $4::jsonb, $5) returning id",
    [agent.id, skill.id, options.withProposal === false ? null : JSON.stringify(proposal), JSON.stringify([FINANCE]), imported.sourceId],
  );
  const holdout = await holdoutItems(pool, agent.id, { sourceId: imported.sourceId });
  return { ...owner, sourceId: imported.sourceId, runId: run.rows[0]!.id, proposal, holdout, jobId: randomUUID() };
}

const items = async (pool: pg.Pool, runId: string, kind: "fresh" | "policy") =>
  (await pool.query("select * from replay_items where research_run_id = $1 and kind = $2 order by evidence_id", [runId, kind])).rows;
const subjectOf = (holdout: { id: string; subject: string }[], subject: string) => holdout.find((ref) => ref.subject === subject)!.id;

// ---------------------------------------------------------------------------------------------------------------
// Policy replay

test("policyReplay decides every held-out message and reports the metrics", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, holdout } = await seedReplay(pool);
    assert.equal(holdout.length, 8);
    assert.deepEqual(holdout.map((ref) => ref.subject), ["Invoice INV-1032", "Invoice INV-1033", "Updated bank details 34", "Newsletter 35", "Invoice INV-1036", "Invoice INV-1037", "Updated bank details 38", "Newsletter 39"]);

    const result = await policyReplay(pool, { agentId: agent.id, runId });
    assert.equal(result.repeatable, true);
    assert.deepEqual(result.unstable, []);
    const m = result.metrics;
    assert.deepEqual([m.items, m.labelled, m.wouldForward, m.wouldReview, m.wouldSkip, m.reviewRate], [8, 8, 4, 4, 0, 0.5]);
    assert.deepEqual(m.perRule, { "bank-change": { matched: 2, decided: 2 }, "invoice-to-finance": { matched: 6, decided: 4 } });
    assert.deepEqual(m.undecidedBy, { no_rule: 2 });
    assert.deepEqual(m.agreement, { compared: 8, agreed: 6, rate: 0.75 });
    assert.deepEqual(m.forwardPrecision, { predicted: 4, correct: 4, rate: 1 });
    assert.equal(m.wouldForwardUnlabelled, 0);
    assert.deepEqual(m.disagreements.sort(), [subjectOf(holdout, "Newsletter 35"), subjectOf(holdout, "Newsletter 39")].sort(), "labelled skip, predicted review");
    assert.deepEqual(m.classification, { needed: 0, used: 0, missing: 0 });

    const rows = await items(pool, runId, "policy");
    assert.equal(rows.length, 8);
    const news = rows.find((row) => row.evidence_id === subjectOf(holdout, "Newsletter 35"))!;
    assert.equal(news.agrees, false);
    assert.deepEqual(news.expected, { action: "skip", destination: null, basis: "labelled" });
    assert.equal(news.predicted.decision.action, "review");
    assert.equal(news.predicted.decision.reason, "no_rule");
    assert.equal(news.version_id, null);
    assert.equal(news.skill_id, (await pool.query("select skill_id from research_runs where id = $1", [runId])).rows[0].skill_id);
    const forward = rows.find((row) => row.evidence_id === subjectOf(holdout, "Invoice INV-1032"))!;
    assert.equal(forward.agrees, true);
    assert.equal(forward.predicted.decision.recipient, "finance@example.com");
    assert.ok(!JSON.stringify(rows).includes("Please find invoice"), "replay rows keep ids and decisions, never message text");
  });
});

test("policyReplay and freshSimulation replace their earlier rows instead of adding to them", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, jobId } = await seedReplay(pool);
    const stages = new FakeStages();
    for (let round = 0; round < 2; round++) {
      await freshSimulation(pool, { agentId: agent.id, runId, stages, jobId });
      await policyReplay(pool, { agentId: agent.id, runId });
    }
    assert.equal((await items(pool, runId, "fresh")).length, 8);
    assert.equal((await items(pool, runId, "policy")).length, 8);
  });
});

test("policyReplay with no held-out evidence reports zero items and no rates", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId } = await seedReplay(pool, { count: 4 });
    const { metrics, repeatable } = await policyReplay(pool, { agentId: agent.id, runId });
    assert.equal(repeatable, true);
    assert.deepEqual([metrics.items, metrics.labelled, metrics.reviewRate, metrics.agreement.rate, metrics.forwardPrecision.rate, metrics.disagreements], [0, 0, null, null, null, []]);
    assert.equal((await items(pool, runId, "policy")).length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Fresh simulation

test("a manual with no category rules never calls the classifier but still records its predictions", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, jobId } = await seedReplay(pool);
    const stages = new FakeStages();
    const result = await freshSimulation(pool, { agentId: agent.id, runId, stages, jobId });
    assert.deepEqual(result, { items: 8, classified: 0, failed: 0, needed: 0 });
    assert.equal(stages.classifyInputs.length, 0);
    const rows = await items(pool, runId, "fresh");
    assert.equal(rows.length, 8);
    assert.ok(rows.every((row) => row.predicted.classifier === "not_needed" && row.predicted.classification === null));
  });
});

test("freshSimulation classifies only the held-out messages whose outcome a category could change", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, jobId, holdout, sourceId } = await seedReplay(pool, { category: true });
    const stages = new FakeStages();
    const result = await freshSimulation(pool, { agentId: agent.id, runId, stages, jobId });
    // Invoices from the vendor domain wait on the category. The bank-change mails are decided by a higher rule, and
    // the newsletters match no rule that waits.
    assert.deepEqual(result, { items: 8, classified: 4, failed: 0, needed: 4 });
    assert.equal(stages.classifyInputs.length, 4);

    const heldOut = new Set(holdout.map((ref) => ref.id));
    const train = await evidenceIndex(pool, agent.id, { sourceId });
    for (const input of stages.classifyInputs) {
      assert.ok(heldOut.has(input.eventId), "classify sees held-out messages");
      assert.equal(input.versionId, runId, "a pre-approval simulation names the research run");
      assert.deepEqual(input.scope, { agentId: agent.id, skillId: (await pool.query("select skill_id from research_runs where id = $1", [runId])).rows[0].skill_id, jobId });
      assert.deepEqual(input.categories.map((category) => category.id), ["invoice"]);
      assert.match(input.mail.from.address, /@vendor\.example\.com$/);
      assert.ok(input.mail.text.length > 0);
    }
    assert.ok(!stages.classifyInputs.some((input) => train.some((entry) => entry.id === input.eventId)), "no training message is classified");

    const rows = await items(pool, runId, "fresh");
    const used = rows.filter((row) => row.predicted.classifier === "used");
    assert.equal(used.length, 4);
    assert.deepEqual(used[0].predicted.classification.categories, ["invoice"]);
    assert.equal(used[0].predicted.decision.action, "forward");
    assert.equal(rows.filter((row) => row.predicted.classifier === "not_needed").length, 4);
  });
});

test("policyReplay uses the saved classifications and proves the decisions repeat", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, jobId } = await seedReplay(pool, { category: true });
    const stages = new FakeStages();
    await freshSimulation(pool, { agentId: agent.id, runId, stages, jobId });
    const calls = stages.classifyInputs.length;
    const result = await policyReplay(pool, { agentId: agent.id, runId });
    assert.equal(stages.classifyInputs.length, calls, "a policy replay never classifies");
    assert.equal(result.repeatable, true);
    assert.deepEqual(result.unstable, []);
    assert.deepEqual([result.metrics.wouldForward, result.metrics.wouldReview], [4, 4]);
    assert.deepEqual(result.metrics.classification, { needed: 4, used: 4, missing: 0 });
    assert.deepEqual(result.metrics.agreement, { compared: 8, agreed: 6, rate: 0.75 });

    // The policy rows carry the same decisions the fresh rows predicted.
    const fresh = await items(pool, runId, "fresh");
    const policy = await items(pool, runId, "policy");
    for (const row of policy) assert.deepEqual(row.predicted.decision, fresh.find((candidate) => candidate.evidence_id === row.evidence_id).predicted.decision);
  });
});

test("a message that needs a classification nobody saved is decided as review", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId } = await seedReplay(pool, { category: true });
    const { metrics, repeatable } = await policyReplay(pool, { agentId: agent.id, runId });
    assert.equal(repeatable, true);
    assert.deepEqual(metrics.classification, { needed: 4, used: 0, missing: 4 });
    assert.equal(metrics.wouldForward, 0);
    assert.deepEqual(metrics.undecidedBy, { classification_unavailable: 4, no_rule: 2 }, "no rule decided these: the waiting rule is the reason");
    assert.deepEqual(metrics.agreement, { compared: 8, agreed: 2, rate: 0.25 });
    assert.equal(metrics.disagreements.length, 6);
  });
});

test("a classifier failure is recorded and decided as review; a cancelled one stops the simulation", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, jobId, holdout } = await seedReplay(pool, { category: true });
    const slow = subjectOf(holdout, "Invoice INV-1033");
    const stages = new FakeStages({ classify: (input) => (input.eventId === slow ? failed("timeout", "classification timed out") : ok({ categories: ["invoice"], observations: [], abstain: false, reason: "invoice" })) });
    const result = await freshSimulation(pool, { agentId: agent.id, runId, stages, jobId });
    assert.deepEqual(result, { items: 8, classified: 3, failed: 1, needed: 4 });
    const row = (await items(pool, runId, "fresh")).find((candidate) => candidate.evidence_id === slow)!;
    assert.equal(row.predicted.classifier, "failed");
    assert.equal(row.predicted.failure, "timeout: classification timed out");
    assert.equal(row.predicted.decision.action, "review");
    assert.match(row.predicted.decision.reason, /^classification_unavailable:invoice-to-finance/);
    const replay = await policyReplay(pool, { agentId: agent.id, runId });
    assert.equal(replay.repeatable, true, "the failure is part of what repeats");
    assert.deepEqual([replay.metrics.wouldForward, replay.metrics.classification.missing], [3, 1]);
    assert.ok(replay.metrics.disagreements.includes(slow));

    await pool.query("delete from replay_items where research_run_id = $1", [runId]);
    for (const reason of ["cancelled", "superseded"] as const) {
      const interrupted = new FakeStages({ classify: () => failed(reason, "stop") });
      await assert.rejects(freshSimulation(pool, { agentId: agent.id, runId, stages: interrupted, jobId }), ReplayInterruptedError);
    }
    assert.equal((await items(pool, runId, "fresh")).length, 0, "an interrupted simulation stores nothing");
  });
});

test("classification is limited to a few messages at a time", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, jobId } = await seedReplay(pool, { category: true, count: 100 });
    let active = 0;
    let peak = 0;
    const stages = new FakeStages({
      classify: async () => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return ok({ categories: ["invoice"], observations: [], abstain: false, reason: "invoice" });
      },
    });
    const result = await freshSimulation(pool, { agentId: agent.id, runId, stages, jobId });
    assert.ok(result.needed >= 8);
    assert.ok(peak > 1 && peak <= 4, `peak concurrency ${peak}`);
    peak = 0;
    assert.equal((await freshSimulation(pool, { agentId: agent.id, runId, stages, jobId, concurrency: 1 })).needed, result.needed);
    assert.equal(peak, 1, "concurrency can be lowered to one");
  });
});

test("policyReplay reports a decision that no longer matches the saved prediction", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, runId, jobId, holdout } = await seedReplay(pool, { category: true });
    await freshSimulation(pool, { agentId: agent.id, runId, stages: new FakeStages(), jobId });
    const target = subjectOf(holdout, "Invoice INV-1032");
    await pool.query(
      `update replay_items set predicted = jsonb_set(predicted, '{decision,action}', '"skip"') where research_run_id = $1 and kind = 'fresh' and evidence_id = $2`,
      [runId, target],
    );
    const result = await policyReplay(pool, { agentId: agent.id, runId });
    assert.equal(result.repeatable, false);
    assert.deepEqual(result.unstable, [target]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Versions and isolation

test("a replay of an approved version uses its approved manual and recipients and is kept apart from the run's", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, runId, proposal, holdout } = await seedReplay(pool);
    const version = await approveVersion(pool, {
      agentId: agent.id,
      skillId: skill.id,
      runId,
      revision: 2,
      expectedDigest: proposalDigest({ manual: proposal, recipients: [FINANCE], evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: agent.revision }),
      approvedBy: ACTOR,
      evaluatorVersion: EVALUATOR_VERSION,
    });
    await policyReplay(pool, { agentId: agent.id, runId });
    const result = await policyReplay(pool, { agentId: agent.id, versionId: version.id });
    assert.deepEqual([result.metrics.items, result.metrics.wouldForward, result.metrics.agreement.rate], [8, 4, 0.75]);
    const rows = (await pool.query("select * from replay_items where version_id = $1 and kind = 'policy'", [version.id])).rows;
    assert.equal(rows.length, 8);
    assert.ok(rows.every((row) => row.research_run_id === null && row.skill_id === skill.id));
    assert.equal((await items(pool, runId, "policy")).length, 8, "the run's rows are untouched");

    const stages = new FakeStages();
    const fresh = await freshSimulation(pool, { agentId: agent.id, versionId: version.id, stages, jobId: randomUUID() });
    assert.equal(fresh.items, 8);
    assert.deepEqual(new Set(holdout.map((ref) => ref.id)).size, 8);
  });
});

test("replay refuses another agent's run or version, and a run without a usable proposal or source", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedReplay(pool);
    const intruder = await seedOwner(pool);
    const stages = new FakeStages();
    const jobId = randomUUID();
    for (const subject of [{ runId: owner.runId }, { runId: "not-a-uuid" }, { versionId: randomUUID() }, { versionId: "x" }]) {
      await assert.rejects(policyReplay(pool, { agentId: intruder.agent.id, ...subject }), ReplayError);
      await assert.rejects(freshSimulation(pool, { agentId: intruder.agent.id, ...subject, stages, jobId }), ReplayError);
    }
    assert.equal(stages.classifyInputs.length, 0);

    const noProposal = await seedReplay(pool, { withProposal: false });
    await assert.rejects(policyReplay(pool, { agentId: noProposal.agent.id, runId: noProposal.runId }), /no valid proposal/);
    const noSource = await seedReplay(pool);
    await pool.query("update research_runs set source_id = null where id = $1", [noSource.runId]);
    await assert.rejects(policyReplay(pool, { agentId: noSource.agent.id, runId: noSource.runId }), /no evidence source/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Pure metrics

const decision = (overrides: Partial<Decision>): Decision => ({ action: "review", ruleId: null, recipient: null, reason: "no_rule", matchedRuleIds: [], ...overrides });
const labelled = (action: ObservedOutcome["action"], destination: string | null = null): ObservedOutcome => ({ action, destination, basis: "labelled" });

test("judge compares an authoritative outcome with a decision, destination included", () => {
  const forward = decision({ action: "forward", ruleId: "r", recipient: "finance@example.com", reason: "matched:r" });
  assert.deepEqual(judge(forward, labelled("forward", "finance@example.com")), { comparable: true, agrees: true, destinationGraded: true });
  assert.deepEqual(judge(forward, labelled("forward", "Finance@Example.com")), { comparable: true, agrees: true, destinationGraded: true }, "destinations compare ignoring case");
  assert.deepEqual(judge(forward, labelled("forward", "Finance Team <Finance@Example.com>")), { comparable: true, agrees: true, destinationGraded: true }, "a display name around the address does not matter");
  assert.deepEqual(judge(forward, labelled("forward", "audit@example.com")), { comparable: true, agrees: false, destinationGraded: true });
  // When history sent it somewhere the owner did not approve, the destination cannot match by construction: only the action is judged.
  const approved = new Set(["finance@example.com"]);
  assert.deepEqual(judge(forward, labelled("forward", "audit@example.com"), approved), { comparable: true, agrees: true, destinationGraded: false }, "an unapproved historical destination is not graded");
  assert.deepEqual(judge(forward, labelled("forward", "Finance@Example.com"), approved), { comparable: true, agrees: true, destinationGraded: true });
  assert.deepEqual(judge(decision({ recipient: "other@example.com" }), labelled("forward", "finance@example.com"), new Set(["finance@example.com", "other@example.com"])), { comparable: true, agrees: false, destinationGraded: true }, "an approved destination that differs still disagrees");
  assert.deepEqual(judge(decision({}), labelled("forward", "audit@example.com"), approved), { comparable: true, agrees: false, destinationGraded: false }, "the action still has to match");
  assert.deepEqual(judge(forward, labelled("forward", null)), { comparable: true, agrees: true, destinationGraded: false }, "a labelled forward with no destination only needs a forward");
  assert.deepEqual(judge(forward, labelled("review")), { comparable: true, agrees: false, destinationGraded: false });
  assert.deepEqual(judge(decision({}), labelled("review")), { comparable: true, agrees: true, destinationGraded: false });
  assert.deepEqual(judge(decision({}), labelled("skip")), { comparable: true, agrees: false, destinationGraded: false });
  for (const basis of ["sent_copy", "owner_verified"] as const) assert.equal(judge(forward, { action: "forward", destination: "finance@example.com", basis }).comparable, true);
  for (const basis of ["inferred", "unknown"] as const) {
    assert.deepEqual(judge(forward, { action: "forward", destination: "x@y.io", basis }), { comparable: false, agrees: true, destinationGraded: false }, basis);
  }
  assert.deepEqual(judge(forward, { action: null, destination: null, basis: "labelled" }), { comparable: false, agrees: true, destinationGraded: false });
});

test("summarizeReplay counts rules, actions, agreement, precision and disagreements", () => {
  const forward = (ruleId: string, recipient = "finance@example.com") => decision({ action: "forward", ruleId, recipient, reason: `matched:${ruleId}`, matchedRuleIds: [ruleId] });
  const metrics = summarizeReplay([
    { evidenceId: "a", decision: forward("invoices"), observed: labelled("forward", "finance@example.com") },
    { evidenceId: "b", decision: forward("invoices"), observed: labelled("forward", "audit@example.com") },
    { evidenceId: "c", decision: forward("invoices"), observed: labelled("review") },
    { evidenceId: "d", decision: forward("invoices"), observed: { action: "forward", destination: "x@y.io", basis: "inferred" } },
    { evidenceId: "e", decision: forward("invoices"), observed: { action: null, destination: null, basis: "unknown" } },
    { evidenceId: "f", decision: decision({ action: "skip", ruleId: "reports", reason: "matched:reports", matchedRuleIds: ["reports", "invoices"] }), observed: labelled("skip") },
    { evidenceId: "g", decision: decision({ reason: "conflict:a,b", matchedRuleIds: ["a", "b"] }), observed: labelled("forward", "finance@example.com") },
    { evidenceId: "h", decision: decision({ reason: "attachment_only" }), observed: { action: null, destination: null, basis: "unknown" } },
    { evidenceId: "i", decision: decision({ action: "review", ruleId: "careful", reason: "matched:careful", matchedRuleIds: ["careful"] }), observed: labelled("review") },
  ]);
  assert.equal(metrics.items, 9);
  assert.equal(metrics.labelled, 6);
  assert.deepEqual([metrics.wouldForward, metrics.wouldReview, metrics.wouldSkip], [5, 3, 1]);
  assert.equal(metrics.reviewRate, 0.3333);
  assert.deepEqual(metrics.perRule, { invoices: { matched: 6, decided: 5 }, reports: { matched: 1, decided: 1 }, a: { matched: 1, decided: 0 }, b: { matched: 1, decided: 0 }, careful: { matched: 1, decided: 1 } });
  assert.deepEqual(metrics.undecidedBy, { conflict: 1, attachment_only: 1 });
  assert.deepEqual(metrics.agreement, { compared: 6, agreed: 3, rate: 0.5 });
  assert.deepEqual(metrics.forwardPrecision, { predicted: 3, correct: 1, rate: 0.3333 });
  assert.equal(metrics.wouldForwardUnlabelled, 2, "inferred and unknown outcomes cannot judge a forward");
  assert.deepEqual(metrics.disagreements, ["b", "c", "g"]);
  assert.deepEqual(metrics.classification, { needed: 0, used: 0, missing: 0 });
});

test("summarizeReplay of nothing has zeroes and null rates", () => {
  const metrics = summarizeReplay([]);
  assert.deepEqual([metrics.items, metrics.reviewRate, metrics.agreement, metrics.forwardPrecision, metrics.disagreements, metrics.perRule, metrics.undecidedBy], [0, null, { compared: 0, agreed: 0, rate: null }, { predicted: 0, correct: 0, rate: null }, [], {}, {}]);
});

test("summarizeReplay names what the manual would do with each disagreement, and does not grade a destination the owner replaced", () => {
  const forward = (recipient: string, ruleId = "invoices") => decision({ action: "forward", ruleId, recipient, reason: `matched:${ruleId}`, matchedRuleIds: [ruleId] });
  // History forwarded to the old finance address. The owner approved only the new one.
  const approved = new Set(["finance+new@example.com"]);
  const metrics = summarizeReplay(
    [
      { evidenceId: "a", decision: forward("finance+new@example.com"), observed: labelled("forward", "finance@example.com") },
      { evidenceId: "b", decision: forward("finance+new@example.com"), observed: labelled("forward", "Finance <finance@example.com>") },
      { evidenceId: "c", decision: forward("finance+new@example.com"), observed: labelled("review") },
      { evidenceId: "d", decision: decision({}), observed: labelled("forward", "finance@example.com") },
    ],
    undefined,
    approved,
  );
  assert.deepEqual(metrics.forwardPrecision, { predicted: 3, correct: 2, rate: 0.6667 }, "the changed destination is not held against the forwards");
  assert.deepEqual(metrics.agreement, { compared: 4, agreed: 2, rate: 0.5 });
  assert.equal(metrics.destinationNotGraded, 2);
  assert.deepEqual(metrics.disagreements, ["c", "d"]);
  assert.deepEqual(metrics.disagreementDecisions, [
    { evidenceId: "c", action: "forward", ruleId: "invoices", recipient: "finance+new@example.com", reason: "matched:invoices" },
    { evidenceId: "d", action: "review", ruleId: null, recipient: null, reason: "no_rule" },
  ]);
  // Without the set of approved destinations the old behaviour holds: the destination is always compared.
  const strict = summarizeReplay([{ evidenceId: "a", decision: forward("finance+new@example.com"), observed: labelled("forward", "finance@example.com") }]);
  assert.deepEqual([strict.forwardPrecision.correct, strict.destinationNotGraded], [0, 0]);
  const many = summarizeReplay(Array.from({ length: 80 }, (_, index) => ({ evidenceId: `e${index}`, decision: decision({}), observed: labelled("skip") })));
  assert.equal(many.disagreements.length, 80);
  assert.equal(many.disagreementDecisions!.length, 50, "the stored detail is bounded");
});
