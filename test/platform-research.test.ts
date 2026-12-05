import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { revokeConnection, type Connection } from "../lib/platform/connections";
import type { ManualProposal } from "../lib/platform/contracts";
import { EVALUATOR_VERSION } from "../lib/platform/policy";
import {
  cancelResearch,
  confirmScope,
  createResearchHandlers,
  EVIDENCE_CONCURRENCY,
  getResearchRun,
  latestResearchRun,
  ResearchAnswerError,
  ResearchScopeError,
  ResearchStateError,
  settleRevokedRuns,
  startResearch,
  submitAnswers,
  type ResearchRun,
  type StoredReplayMetrics,
} from "../lib/platform/research";
import { AuthoringTransitionError, ResearchRunNotFoundError, approveVersion, getSkill, proposalDigest, SkillNotFoundError } from "../lib/platform/skills";
import { ComposioError } from "../lib/platform/sources/composio-connect";
import { FakeGmailSource, type GmailEvidenceSource } from "../lib/platform/sources/gmail";
import { importCsv } from "../lib/platform/sources/import";
import { leaseJobs } from "../lib/platform/jobs";
import { ACTOR, drainJobs, evidenceByCohort, gmailMessage, invoiceCsv, jobById, jobsOf, newGmailConnection, seedOwner } from "./fixtures/research-data";
import { BRIEF, failed, FakeStages, ok } from "./fixtures/research-stages";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

const noGmail = (): GmailEvidenceSource => {
  throw new Error("this test does not read Gmail");
};
const handlersFor = (stages: FakeStages, gmailFor: (connection: Connection) => GmailEvidenceSource = noGmail) => createResearchHandlers({ stages, gmailFor });

/** An owner with `count` imported examples and a research run waiting for its scope (interpret has run). */
async function awaitingScope(pool: pg.Pool, stages: FakeStages, count = 40) {
  const owner = await seedOwner(pool);
  await importCsv(pool, { agentId: owner.agent.id, skillId: owner.skill.id, csv: invoiceCsv(count), actor: ACTOR });
  const handlers = handlersFor(stages);
  const run = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
  await drainJobs(pool, handlers);
  return { ...owner, handlers, runId: run.id };
}

const skillState = async (pool: pg.Pool, skillId: string) => (await pool.query("select authoring_state from skills where id = $1", [skillId])).rows[0].authoring_state as string;
const runOf = async (pool: pg.Pool, agentId: string, skillId: string, runId: string): Promise<ResearchRun> => (await getResearchRun(pool, agentId, skillId, runId))!;
const scope = { source: { kind: "import" as const } };

// ---------------------------------------------------------------------------------------------------------------
// The whole loop

test("research runs from the first description to a manual the owner can review, over two rounds of questions", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    const get = () => runOf(pool, agent.id, skill.id, runId);

    // Start and interpret.
    let run = await get();
    assert.equal(run.status, "awaiting_scope");
    assert.equal(run.revision, 1);
    assert.deepEqual(run.brief, BRIEF);
    assert.equal(await skillState(pool, skill.id), "researching");
    assert.equal(stages.interpretInputs.length, 1);
    assert.deepEqual(stages.interpretInputs[0]!.scope.agentId, agent.id);
    assert.equal(stages.interpretInputs[0]!.title, "Invoice triage");
    assert.deepEqual((await jobsOf(pool, "research.interpret")).map((job) => [job.ref_id, job.status]), [[runId, "done"]]);

    // Scope, acquire, research the training batches.
    run = await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    assert.equal(run.status, "acquiring");
    assert.ok(run.sourceId);
    await drainJobs(pool, handlers);

    run = await get();
    assert.equal(run.status, "needs_answers");
    assert.equal(run.revision, 1);
    assert.equal(await skillState(pool, skill.id), "needs_answers");
    assert.deepEqual(run.progress, { batches: 2, done: 2 });
    const batches = await jobsOf(pool, "research.evidence");
    assert.deepEqual(batches.map((job) => [job.ref_id, job.status, (job.payload.evidenceIds as string[]).length]), [[`${runId}:0`, "done", 25], [`${runId}:1`, "done", 7]]);
    assert.deepEqual(batches.map((job) => job.payload.batchIndex), [0, 1]);
    assert.deepEqual((await jobsOf(pool, "research.synthesize")).map((job) => [job.ref_id, job.status]), [[`${runId}:1`, "done"]], "synthesis was queued exactly once");

    // What the stages saw.
    const cohorts = await evidenceByCohort(pool, run.sourceId!);
    assert.equal(cohorts.train.length, 32);
    assert.equal(cohorts.holdout.length, 8);
    assert.equal(stages.researchInputs.length, 2);
    assert.equal(stages.synthesisInputs.length, 1);
    const first = stages.synthesisInputs[0]!;
    assert.equal(first.revision, 1);
    assert.equal(first.findings.length, 2);
    assert.equal(first.evidenceIndex.length, 32);
    assert.deepEqual(first.coverage, { acquired: 40, eligible: 32, labelled: 32, unmatched: 0, excluded: 0 });
    assert.deepEqual([first.previousQuestions, first.answers, first.recipients], [[], {}, []]);
    assert.equal(first.attachments.attachments.length, 0);

    // The first proposal asks its questions, and its replay is stored on the run.
    assert.equal(run.proposal!.questions.length, 3);
    const replay1 = run.metrics.replay as StoredReplayMetrics;
    assert.deepEqual([replay1.revision, replay1.repeatable, replay1.items, replay1.labelled], [1, true, 8, 8]);
    assert.deepEqual(replay1.agreement, { compared: 8, agreed: 6, rate: 0.75 });
    assert.equal((await pool.query("select count(*)::int as n from replay_items where research_run_id = $1 and kind = 'policy'", [runId])).rows[0].n, 8);

    // The owner answers; revision 2 follows from the same findings.
    const answered = await submitAnswers(pool, {
      agentId: agent.id,
      skillId: skill.id,
      runId,
      answers: { "q-bank-changes": "always", "q-attachments": "review", "q-new-vendors": "review" },
      recipients: [{ id: "finance", address: "Finance@Example.com", label: "Finance" }],
      actor: ACTOR,
    });
    assert.equal(answered.status, "synthesizing");
    assert.equal(answered.revision, 2);
    assert.equal(await skillState(pool, skill.id), "researching");
    assert.deepEqual(answered.recipients, [{ id: "finance", address: "finance@example.com", label: "Finance", source: "owner" }]);
    await drainJobs(pool, handlers);

    run = await get();
    assert.equal(run.status, "ready_for_review");
    assert.equal(run.revision, 2);
    assert.equal(await skillState(pool, skill.id), "ready_for_review");
    assert.deepEqual(run.proposal!.questions, []);
    assert.equal(run.proposal!.recipients[0]!.source, "owner");
    const second = stages.synthesisInputs[1]!;
    assert.equal(second.revision, 2);
    assert.deepEqual(second.previousQuestions.map((question) => question.id), ["q-bank-changes", "q-attachments", "q-new-vendors"]);
    assert.deepEqual(second.answers, { "q-bank-changes": "always", "q-attachments": "review", "q-new-vendors": "review" });
    assert.deepEqual(second.recipients.map((recipient) => recipient.address), ["finance@example.com"]);
    assert.deepEqual(second.findings, first.findings, "answers reuse the research; they do not repeat it");
    assert.equal(stages.researchInputs.length, 2, "no second research pass");
    assert.deepEqual((await jobsOf(pool, "research.synthesize")).map((job) => job.ref_id), [`${runId}:1`, `${runId}:2`]);

    const replay2 = run.metrics.replay as StoredReplayMetrics;
    assert.deepEqual([replay2.revision, replay2.repeatable, replay2.items], [2, true, 8]);
    assert.equal(Object.keys(run.metrics).length, 1, "the earlier revision's metrics were replaced");
    assert.equal((await pool.query("select count(*)::int as n from replay_items where research_run_id = $1 and kind = 'policy'", [runId])).rows[0].n, 8, "and so were its replay rows");

    // The run can be approved: the stored proposal and recipients are what the owner reviewed.
    const approved = await approveVersion(pool, {
      agentId: agent.id,
      skillId: skill.id,
      runId,
      revision: 2,
      expectedDigest: proposalDigest({ manual: run.proposal, recipients: run.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: agent.revision }),
      approvedBy: ACTOR,
      evaluatorVersion: EVALUATOR_VERSION,
    });
    assert.equal(approved.version, 1);
    await assert.rejects(
      submitAnswers(pool, { agentId: agent.id, skillId: skill.id, runId, answers: {}, recipients: [{ id: "audit", address: "audit@example.com", label: "Audit" }], actor: ACTOR }),
      (error: unknown) => error instanceof ResearchStateError && /already approved/.test(error.message),
    );

    // Held-out evidence never reached a stage that learns from it, and nothing cites it.
    const holdout = cohorts.holdout;
    const transcript = stages.researchTranscript();
    for (const ref of holdout) {
      assert.ok(!transcript.includes(ref.id), `held-out id ${ref.id} reached a stage`);
      assert.ok(!transcript.includes(ref.subject), `held-out subject "${ref.subject}" reached a stage`);
    }
    for (const ref of cohorts.train) assert.ok(transcript.includes(ref.id), "training evidence did reach the stages");
    assert.equal(stages.classifyInputs.length, 0);
    const trainIds = new Set(cohorts.train.map((ref) => ref.id));
    const cited = (proposal: ManualProposal) => proposal.rules.flatMap((rule) => [...rule.evidenceIds, ...rule.counterexampleIds]);
    for (const id of cited(run.proposal!)) assert.ok(trainIds.has(id));

    const operations = (await pool.query("select operation from audit_events where agent_id = $1 and operation like 'research.%' order by created_at, operation", [agent.id])).rows.map((row) => row.operation);
    for (const expected of ["research.start", "research.scope", "research.acquired", "research.proposal", "research.answers"]) assert.ok(operations.includes(expected), expected);
    assert.ok(!JSON.stringify((await pool.query("select detail from audit_events where agent_id = $1", [agent.id])).rows).includes("Please find invoice"), "no mail text in the audit trail");
  });
});

test("a run with a category rule classifies held-out messages during replay and nowhere else", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages({ proposal: { category: true } });
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    const run = await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers);
    const done = await runOf(pool, agent.id, skill.id, runId);
    assert.equal(done.status, "needs_answers");
    const cohorts = await evidenceByCohort(pool, run.sourceId!);
    const holdoutIds = new Set(cohorts.holdout.map((ref) => ref.id));
    assert.equal(stages.classifyInputs.length, 4);
    for (const input of stages.classifyInputs) assert.ok(holdoutIds.has(input.eventId));
    const replay = done.metrics.replay as StoredReplayMetrics;
    assert.deepEqual(replay.classification, { needed: 4, used: 4, missing: 0 });
    const research = JSON.stringify([stages.interpretInputs, stages.researchInputs, stages.synthesisInputs]);
    for (const id of holdoutIds) assert.ok(!research.includes(id), "the learning stages still never see the holdout");
  });
});

/** The approval the owner would make for the run as it stands, with the digest of its stored proposal. */
async function tryApprove(pool: pg.Pool, owner: { agent: { id: string; revision: number }; skill: { id: string } }, runId: string) {
  const run = (await getResearchRun(pool, owner.agent.id, owner.skill.id, runId))!;
  return approveVersion(pool, {
    agentId: owner.agent.id,
    skillId: owner.skill.id,
    runId,
    revision: run.revision,
    expectedDigest: proposalDigest({ manual: run.proposal, recipients: run.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: owner.agent.revision }),
    approvedBy: ACTOR,
    evaluatorVersion: EVALUATOR_VERSION,
  });
}

test("a run is published for review only together with its held-out replay, so it cannot be approved before the numbers exist", { skip }, async () => {
  await withTestSchema(async (pool) => {
    type Seen = { status: string; skill: string; metrics: Record<string, unknown>; hasProposal: boolean; approval: unknown };
    const seen: Seen[] = [];
    let owner: Awaited<ReturnType<typeof awaitingScope>> | undefined;
    let looked = false;
    // The classifier runs during the replay (several messages at once): look at the run, and try to approve it, once.
    const stages = new FakeStages({
      proposal: { category: true, questions: false },
      classify: async (input) => {
        if (owner && !looked) {
          looked = true;
          const run = await runOf(pool, owner.agent.id, owner.skill.id, owner.runId);
          const approval = await tryApprove(pool, owner, owner.runId).then(() => "approved", (error: unknown) => error);
          seen.push({ status: run.status, skill: await skillState(pool, owner.skill.id), metrics: run.metrics, hasProposal: run.proposal !== null, approval });
        }
        return ok({ categories: input.categories.slice(0, 1).map((category) => category.id), observations: [], abstain: false, reason: "Looks like an invoice." });
      },
    });
    owner = await awaitingScope(pool, stages);
    await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, scope, actor: ACTOR });
    await drainJobs(pool, owner.handlers);

    assert.equal(seen.length, 1, "the replay ran");
    assert.deepEqual([seen[0]!.status, seen[0]!.skill, seen[0]!.metrics, seen[0]!.hasProposal], ["synthesizing", "researching", { proposed: 1 }, true], "mid-replay the run is not yet reviewable");
    assert.ok(seen[0]!.approval instanceof AuthoringTransitionError, "and the approval was refused");
    assert.equal((await pool.query("select count(*)::int as n from skill_versions")).rows[0].n, 0);

    const run = await runOf(pool, owner.agent.id, owner.skill.id, owner.runId);
    assert.equal(run.status, "ready_for_review");
    assert.equal(await skillState(pool, owner.skill.id), "ready_for_review");
    const replay = run.metrics.replay as StoredReplayMetrics;
    assert.deepEqual([Object.keys(run.metrics), replay.revision, replay.items], [["replay"], run.revision, 8], "published with the replay of its own revision");
    // Once published it can be approved (the owner's destination is what the forward rule needs).
    await pool.query("update research_runs set recipients = $2::jsonb where id = $1", [owner.runId, JSON.stringify([{ id: "finance", address: "finance@example.com", label: "Finance", source: "owner" }])]);
    assert.equal((await tryApprove(pool, owner, owner.runId)).version, 1);
  });
});

test("a replay that fails is retried without writing the manual again, and one that never completes fails the run instead of publishing it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    // Transient: the first classification is interrupted, the retry replays the stored proposal and publishes it.
    let interrupt = 1;
    const flaky = new FakeStages({ proposal: { category: true }, classify: (input) => (interrupt-- > 0 ? failed("cancelled", "interrupted") : ok({ categories: input.categories.slice(0, 1).map((category) => category.id), observations: [], abstain: false, reason: "Invoice." })) });
    const transient = await awaitingScope(pool, flaky);
    await confirmScope(pool, { agentId: transient.agent.id, skillId: transient.skill.id, runId: transient.runId, scope, actor: ACTOR });
    const ran = await drainJobs(pool, transient.handlers);
    assert.deepEqual(ran.filter((entry) => entry.kind === "research.synthesize").map((entry) => entry.result), ["retry", "done"]);
    assert.equal(flaky.synthesisInputs.length, 1, "the manual was written once");
    const published = await runOf(pool, transient.agent.id, transient.skill.id, transient.runId);
    assert.equal(published.status, "needs_answers");
    assert.equal((published.metrics.replay as StoredReplayMetrics).revision, 1);

    // Permanent: every attempt is interrupted. The run fails with a readable reason and is never offered for review.
    const broken = new FakeStages({ proposal: { category: true, questions: false }, classify: () => failed("cancelled", "interrupted") });
    const stuck = await awaitingScope(pool, broken);
    await confirmScope(pool, { agentId: stuck.agent.id, skillId: stuck.skill.id, runId: stuck.runId, scope, actor: ACTOR });
    const attempts = await drainJobs(pool, stuck.handlers);
    assert.deepEqual(attempts.filter((entry) => entry.kind === "research.synthesize").map((entry) => entry.result), ["retry", "retry", "retry", "retry", "done"]);
    assert.equal(broken.synthesisInputs.length, 1, "retries replay the stored manual; they do not write it again");
    const failedRun = await runOf(pool, stuck.agent.id, stuck.skill.id, stuck.runId);
    assert.equal(failedRun.status, "failed");
    assert.match(failedRun.error!, /could not be checked against the held-out messages, so it was not published/);
    assert.deepEqual(failedRun.metrics, { proposed: 1 }, "no replay numbers were invented");
    assert.equal(await skillState(pool, stuck.skill.id), "researching", "the skill never claimed a reviewable manual");
    await assert.rejects(tryApprove(pool, stuck, stuck.runId), AuthoringTransitionError);
    assert.equal((await getSkill(pool, stuck.agent.id, stuck.skill.id))!.authoringState, "researching");
    assert.equal((await pool.query("select count(*)::int as n from jobs where status in ('queued', 'leased')")).rows[0].n, 0);
  });
});

test("a run cancelled during its replay stays cancelled and publishes nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    let target: { agentId: string; skillId: string; runId: string } | undefined;
    const stages = new FakeStages({
      proposal: { category: true },
      classify: async (input) => {
        const run = target;
        target = undefined;
        if (run) await cancelResearch(pool, { ...run, actor: ACTOR });
        return failed("cancelled", "the run was cancelled");
      },
    });
    const owner = await awaitingScope(pool, stages);
    await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, scope, actor: ACTOR });
    target = { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId };
    const ran = await drainJobs(pool, owner.handlers);
    assert.deepEqual(ran.filter((entry) => entry.kind === "research.synthesize").map((entry) => entry.result), ["done"], "no retries for a run that is gone");
    const run = await runOf(pool, owner.agent.id, owner.skill.id, owner.runId);
    assert.equal(run.status, "cancelled");
    assert.equal(run.metrics.replay, undefined);
    assert.equal(await skillState(pool, owner.skill.id), "researching");
  });
});

test("at most three evidence batches are in flight, and synthesis is queued once when the last one lands", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages, 130); // 104 training items: five batches
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers, { kinds: ["research.acquire"] });

    assert.equal(EVIDENCE_CONCURRENCY, 3);
    assert.deepEqual((await jobsOf(pool, "research.evidence")).map((job) => job.ref_id), [`${runId}:0`, `${runId}:1`, `${runId}:2`], "only the first three batches are queued");
    const run = await runOf(pool, agent.id, skill.id, runId);
    assert.deepEqual(run.progress, { batches: 5, done: 0 });

    // Finishing batch 0 frees a slot for batch 3.
    const leased = await leaseJobs(pool, { owner: "t", kinds: ["research.evidence"], limit: 10, leaseMs: 60_000 });
    assert.equal(leased.length, 3);
    const zero = leased.find((job) => (job.payload as { batchIndex: number }).batchIndex === 0)!;
    assert.equal(await handlers["research.evidence"](pool, zero), "done");
    assert.deepEqual((await jobsOf(pool, "research.evidence")).map((job) => job.ref_id), [0, 1, 2, 3].map((index) => `${runId}:${index}`));
    assert.equal((await jobsOf(pool, "research.synthesize")).length, 0);
    for (const job of leased.filter((candidate) => candidate !== zero)) assert.equal(await handlers["research.evidence"](pool, job), "done");

    await drainJobs(pool, handlers);
    assert.equal((await jobsOf(pool, "research.evidence")).length, 5);
    assert.deepEqual((await jobsOf(pool, "research.synthesize")).map((job) => job.ref_id), [`${runId}:1`]);
    assert.equal(stages.synthesisInputs[0]!.findings.length, 5);
    assert.equal(stages.researchInputs.length, 5, "each batch was researched once");
    const sizes = stages.researchInputs.map((input) => input.items.length).sort((a, b) => a - b);
    assert.deepEqual(sizes, [4, 25, 25, 25, 25]);
  });
});

test("batches that finish at the same moment still queue synthesis once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages, 70); // 56 training items: three batches
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers, { kinds: ["research.acquire"] });
    const leased = await leaseJobs(pool, { owner: "t", kinds: ["research.evidence"], limit: 10, leaseMs: 60_000 });
    assert.equal(leased.length, 3);
    const results = await Promise.all(leased.map((job) => handlers["research.evidence"](pool, job)));
    assert.deepEqual(results, ["done", "done", "done"]);
    assert.equal((await jobsOf(pool, "research.synthesize")).length, 1);
    const run = await runOf(pool, agent.id, skill.id, runId);
    assert.equal(run.status, "synthesizing");
    assert.deepEqual(run.progress, { batches: 3, done: 3 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Redelivery and late results

test("a job delivered twice does its work once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers);
    const before = { research: stages.researchInputs.length, synth: stages.synthesisInputs.length, interpret: stages.interpretInputs.length };
    const snapshot = await runOf(pool, agent.id, skill.id, runId);

    for (const [kind, ref] of [["research.interpret", runId], ["research.acquire", runId], ["research.evidence", `${runId}:0`], ["research.evidence", `${runId}:1`], ["research.synthesize", `${runId}:1`]] as const) {
      assert.equal(await handlers[kind](pool, await jobById(pool, kind, ref)), "done", `${kind} ${ref}`);
    }
    assert.deepEqual({ research: stages.researchInputs.length, synth: stages.synthesisInputs.length, interpret: stages.interpretInputs.length }, before, "no stage ran again");
    assert.deepEqual(await runOf(pool, agent.id, skill.id, runId), snapshot);
    assert.equal((await jobsOf(pool, "research.synthesize")).length, 1);
  });
});

test("an evidence job redelivered after its findings were stored finishes the bookkeeping without the stage", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages, 70);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers, { kinds: ["research.acquire"] });
    const leased = await leaseJobs(pool, { owner: "t", kinds: ["research.evidence"], limit: 10, leaseMs: 60_000 });
    for (const job of leased.slice(0, 2)) await handlers["research.evidence"](pool, job);
    assert.equal(stages.researchInputs.length, 2);
    // The first batch's worker lost its lease after committing; the job is delivered again.
    assert.equal(await handlers["research.evidence"](pool, leased[0]!), "done");
    assert.equal(stages.researchInputs.length, 2, "the stage was not called again");
    assert.equal((await jobsOf(pool, "research.synthesize")).length, 0);
    await handlers["research.evidence"](pool, leased[2]!);
    assert.equal((await jobsOf(pool, "research.synthesize")).length, 1);
    assert.equal(await handlers["research.evidence"](pool, leased[2]!), "done");
    assert.equal((await jobsOf(pool, "research.synthesize")).length, 1, "and synthesis stays queued once");
  });
});

test("a cancelled run ignores a stage result that arrives late and stops its jobs", { skip }, async () => {
  await withTestSchema(async (pool) => {
    // Cancel while the first evidence batch is being researched.
    let cancelNext = true;
    let owner: { agentId: string; skillId: string; runId: string } | undefined;
    const stages = new FakeStages({
      researchBatch: async (input) => {
        if (cancelNext && owner) {
          cancelNext = false;
          await cancelResearch(pool, { ...owner, actor: ACTOR });
        }
        return ok({ patterns: [{ id: "late", description: "arrived late", evidenceIds: input.items.slice(0, 1).map((item) => item.id), counterexampleIds: [], support: 1 }], exceptions: [], gaps: [], outcomeNotes: [] });
      },
    });
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    owner = { agentId: agent.id, skillId: skill.id, runId };
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers);

    const run = await runOf(pool, agent.id, skill.id, runId);
    assert.equal(run.status, "cancelled");
    assert.deepEqual(run.progress, { batches: 2, done: 0 }, "the late findings were not stored");
    assert.equal(stages.synthesisInputs.length, 0);
    assert.equal((await jobsOf(pool, "research.synthesize")).length, 0);
    assert.equal((await pool.query("select count(*)::int as n from jobs where status in ('queued', 'leased')")).rows[0].n, 0);
    assert.equal(run.proposal, null);
  });
});

test("cancelling during interpretation and during synthesis stores nothing from the late result", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    await importCsv(pool, { agentId: owner.agent.id, skillId: owner.skill.id, csv: invoiceCsv(40), actor: ACTOR });
    let target: { agentId: string; skillId: string; runId: string } | undefined;
    const cancelOnce = async () => {
      const run = target;
      target = undefined;
      if (run) await cancelResearch(pool, { ...run, actor: ACTOR });
    };
    const stages = new FakeStages({
      interpret: async () => {
        await cancelOnce();
        return ok(BRIEF);
      },
    });
    const handlers = handlersFor(stages);
    const first = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
    target = { agentId: owner.agent.id, skillId: owner.skill.id, runId: first.id };
    await drainJobs(pool, handlers);
    const cancelled = await runOf(pool, owner.agent.id, owner.skill.id, first.id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.brief, null);

    // A new run goes on to synthesis, where it is cancelled before the proposal is stored.
    const second = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
    const lateSynth = new FakeStages({
      synthesize: async (input) => {
        await cancelOnce();
        return (await new FakeStages().synthesize(input));
      },
    });
    const lateHandlers = handlersFor(lateSynth);
    await drainJobs(pool, lateHandlers);
    await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: second.id, scope, actor: ACTOR });
    target = { agentId: owner.agent.id, skillId: owner.skill.id, runId: second.id };
    await drainJobs(pool, lateHandlers);
    const run = await runOf(pool, owner.agent.id, owner.skill.id, second.id);
    assert.equal(run.status, "cancelled");
    assert.equal(run.proposal, null);
    assert.equal(lateSynth.synthesisInputs.length, 1, "the stage did run");
    assert.equal(await skillState(pool, owner.skill.id), "researching", "the skill does not claim a proposal that was dropped");
    assert.deepEqual(run.metrics, {});
  });
});

test("a superseded run does not write: handlers act only for the skill's newest run", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers, { kinds: ["research.acquire"] });
    const before = stages.researchInputs.length;
    // A newer run appears while the old one is still marked as researching.
    await pool.query("insert into research_runs (agent_id, skill_id, status, created_at) values ($1, $2, 'queued', now() + interval '1 second')", [agent.id, skill.id]);
    const leased = await leaseJobs(pool, { owner: "t", kinds: ["research.evidence"], limit: 10, leaseMs: 60_000 });
    for (const job of leased) assert.equal(await handlers["research.evidence"](pool, job), "done");
    assert.equal(stages.researchInputs.length, before, "no stage ran for the superseded run");
    assert.deepEqual((await runOf(pool, agent.id, skill.id, runId)).progress, { batches: 2, done: 0 });
    await assert.rejects(confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR }), ResearchStateError);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Failures

test("a stage that keeps failing is retried until the job's attempts are used and then fails the run readably", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages({ researchBatch: () => failed("model_error", "provider unavailable") });
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    const ran = await drainJobs(pool, handlers);

    const run = await runOf(pool, agent.id, skill.id, runId);
    assert.equal(run.status, "failed");
    assert.match(run.error!, /^Researching batch \d failed \(model_error\)\. provider unavailable$/);
    const evidence = ran.filter((entry) => entry.kind === "research.evidence");
    const firstJob = evidence[0]!.job.id;
    assert.deepEqual(evidence.filter((entry) => entry.job.id === firstJob).map((entry) => entry.result), ["retry", "retry", "retry", "retry", "done"], "five attempts, retry until the last");
    assert.equal(stages.synthesisInputs.length, 0);
    assert.equal((await pool.query("select count(*)::int as n from jobs where status in ('queued', 'leased')")).rows[0].n, 0, "the run's other jobs were cancelled");
    assert.equal(await skillState(pool, skill.id), "researching");
    assert.ok((await pool.query("select 1 from audit_events where operation = 'research.fail' and target = $1", [runId])).rowCount);
  });
});

test("an interpretation that fails the same way ends the run, and one that succeeds on a retry carries on", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    let calls = 0;
    const flaky = new FakeStages({ interpret: () => (++calls < 3 ? failed("timeout", "slow") : ok(BRIEF)) });
    const run = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
    const ran = await drainJobs(pool, handlersFor(flaky));
    assert.deepEqual(ran.map((entry) => entry.result), ["retry", "retry", "done"]);
    assert.equal((await runOf(pool, owner.agent.id, owner.skill.id, run.id)).status, "awaiting_scope");

    const broken = await seedOwner(pool);
    const brokenRun = await startResearch(pool, { agentId: broken.agent.id, skillId: broken.skill.id, actor: ACTOR });
    await drainJobs(pool, handlersFor(new FakeStages({ interpret: () => failed("invalid_result", "no brief") })));
    const failedRun = await runOf(pool, broken.agent.id, broken.skill.id, brokenRun.id);
    assert.equal(failedRun.status, "failed");
    assert.equal(failedRun.error, "Understanding the goal failed (invalid_result). no brief");

    // A new run can follow a failed one.
    const again = await startResearch(pool, { agentId: broken.agent.id, skillId: broken.skill.id, actor: ACTOR });
    assert.notEqual(again.id, brokenRun.id);
    assert.equal((await latestResearchRun(pool, broken.agent.id, broken.skill.id))!.id, again.id);
  });
});

test("a stage result that breaks the contract is treated as a failure", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages({
      researchBatch: () =>
        ok({ patterns: [{ id: "x", description: "cites something it was never given", evidenceIds: ["11111111-1111-4111-8111-111111111111"], counterexampleIds: [], support: 1 }], exceptions: [], gaps: [], outcomeNotes: [] }),
    });
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers);
    const run = await runOf(pool, agent.id, skill.id, runId);
    assert.equal(run.status, "failed");
    assert.match(run.error!, /invalid_result.*cited evidence outside the batch/);

    // A manual that cites held-out evidence is refused too, however well formed.
    const second = await awaitingScope(pool, new FakeStages({
      synthesize: async (input) => {
        const proposal = (await new FakeStages().synthesize(input)) as { ok: true; value: ManualProposal };
        const held = (await pool.query<{ id: string }>("select id from evidence_refs where cohort = 'holdout' and agent_id = $1 limit 1", [input.scope.agentId])).rows[0]!.id;
        return ok({ ...proposal.value, rules: proposal.value.rules.map((rule, index) => (index === 0 ? { ...rule, evidenceIds: [held] } : rule)) });
      },
    }));
    await confirmScope(pool, { agentId: second.agent.id, skillId: second.skill.id, runId: second.runId, scope, actor: ACTOR });
    await drainJobs(pool, second.handlers);
    const bad = await runOf(pool, second.agent.id, second.skill.id, second.runId);
    assert.equal(bad.status, "failed");
    assert.match(bad.error!, /Writing the manual failed \(invalid_result\).*cited evidence it was not given/);
    assert.equal(bad.proposal, null);
  });
});

test("the manual's coverage is what the platform counted, whatever the stage reported", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages({
      synthesize: async (input) => {
        const proposal = (await new FakeStages().synthesize(input)) as { ok: true; value: ManualProposal };
        return ok({ ...proposal.value, coverage: { acquired: 9999, eligible: 9999, labelled: 9999, unmatched: 0, excluded: 5 } });
      },
    });
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages, 20);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers);
    const run = await runOf(pool, agent.id, skill.id, runId);
    assert.equal(run.status, "needs_answers");
    assert.deepEqual(stages.synthesisInputs[0]!.coverage, { acquired: 20, eligible: 16, labelled: 16, unmatched: 0, excluded: 0 });
    assert.deepEqual(run.proposal!.coverage, stages.synthesisInputs[0]!.coverage, "the stored (and so the approved) figures are the computed ones");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Gmail

async function gmailOwner(pool: pg.Pool, count = 40) {
  const owner = await seedOwner(pool, { gmail: true, mailbox: "owner@example.com" });
  const messages = Array.from({ length: count }, (_, index) => gmailMessage(index, index === 3 ? { text: "Our bank details have changed. Please use the new account." } : {}));
  return { ...owner, messages };
}

const gmailScope = (connectionId: string, maxMessages = 40) => ({ source: { kind: "gmail" as const, connectionId, query: "list:finance-team.example.org", after: "2026-01-01", before: "2026-12-31", maxMessages } });

test("research reads Gmail through the connection's source and reaches the same reviewable manual", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, connection, messages } = await gmailOwner(pool);
    const fake = new FakeGmailSource({ messages, pageSize: 15 });
    const used: string[] = [];
    const stages = new FakeStages();
    const handlers = createResearchHandlers({ stages, gmailFor: (c) => (used.push(c.id), fake) });

    const run = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR });
    await drainJobs(pool, handlers);
    const scoped = await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: run.id, scope: gmailScope(connection!.id), actor: ACTOR });
    const source = (await pool.query("select kind, connection_id, query, status from evidence_sources where id = $1", [scoped.sourceId])).rows[0];
    assert.deepEqual([source.kind, source.connection_id, source.status], ["gmail", connection!.id, "pending"]);
    assert.deepEqual(source.query, { query: "list:finance-team.example.org", after: "2026-01-01", before: "2026-12-31", max_messages: 40 });

    await drainJobs(pool, handlers);
    const done = await runOf(pool, agent.id, skill.id, run.id);
    assert.equal(done.status, "needs_answers");
    assert.deepEqual(used, [connection!.id]);
    assert.deepEqual(fake.listCalls.map((call) => call.maxResults), [40, 25, 10], "each page asks for what is still wanted");
    const counters = (await pool.query("select status, counters from evidence_sources where id = $1", [scoped.sourceId])).rows[0];
    assert.equal(counters.status, "acquired");
    assert.deepEqual(counters.counters, { listed: 40, fetched: 40, accepted: 40, skipped: 0, errored: 0, excluded: 0 });
    assert.equal(stages.synthesisInputs[0]!.coverage.acquired, 40);
    const cohorts = await evidenceByCohort(pool, scoped.sourceId!);
    assert.equal(cohorts.holdout.length, 8);
    for (const ref of cohorts.holdout) assert.ok(!stages.researchTranscript().includes(ref.id));
  });
});

test("a Gmail scope needs a connection the agent owns that may be read", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, connection } = await gmailOwner(pool);
    const other = await newAgent(pool);
    const handlers = handlersFor(new FakeStages());
    const run = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR });
    await drainJobs(pool, handlers);
    const confirm = (connectionId: string, runId = run.id) => confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope: gmailScope(connectionId), actor: ACTOR });
    const sources = async () => (await pool.query("select count(*)::int as n from evidence_sources")).rows[0].n;

    await assert.rejects(confirm("00000000-0000-4000-8000-000000000000"), (error: unknown) => error instanceof ResearchScopeError && /not found/.test(error.message));
    const foreign = await newGmailConnection(pool, other, "other@example.com");
    await assert.rejects(confirm(foreign.id), (error: unknown) => error instanceof ResearchScopeError, "another agent's connection looks like a missing one");
    assert.equal(await sources(), 0, "a refused scope creates nothing");
    assert.equal((await runOf(pool, agent.id, skill.id, run.id)).status, "awaiting_scope");

    await revokeConnection(pool, other.id, foreign.id, ACTOR);
    await revokeConnection(pool, agent.id, connection!.id, ACTOR);
    await assert.rejects(confirm(connection!.id), (error: unknown) => error instanceof ResearchScopeError && /revoked/.test(error.message));

    const pending = (await pool.query<{ id: string }>("insert into connections (agent_id, vendor, account_label) values ($1, 'composio_connect', 'x') returning id", [agent.id])).rows[0]!.id;
    await assert.rejects(confirm(pending), (error: unknown) => error instanceof ResearchScopeError && /not active yet/.test(error.message));
    assert.equal(await sources(), 0);
  });
});

test("a Gmail connection with no approved mailbox cannot be read, at the scope or behind the queue's back", { skip }, async () => {
  await withTestSchema(async (pool) => {
    // The Composio key still holds another agent's grant; this connection was activated without a mailbox to pin it.
    const { agent, skill, connection, messages } = await gmailOwner(pool);
    await pool.query("update connections set mailbox = null where id = $1", [connection!.id]);
    const fake = new FakeGmailSource({ messages });
    const handlers = createResearchHandlers({ stages: new FakeStages(), gmailFor: () => fake });
    const run = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR });
    await drainJobs(pool, handlers);
    await assert.rejects(
      confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: run.id, scope: gmailScope(connection!.id), actor: ACTOR }),
      (error: unknown) => error instanceof ResearchScopeError && /no approved mailbox/.test(error.message),
    );
    assert.equal((await pool.query("select count(*)::int as n from evidence_sources")).rows[0].n, 0, "a refused scope creates nothing");

    // With the mailbox on record the scope is accepted; then it is lost before the acquire job runs.
    await pool.query("update connections set mailbox = 'owner@example.com' where id = $1", [connection!.id]);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: run.id, scope: gmailScope(connection!.id), actor: ACTOR });
    await pool.query("update connections set mailbox = null where id = $1", [connection!.id]);
    const ran = await drainJobs(pool, handlers);
    assert.deepEqual(ran.map((entry) => entry.result), ["done"], "no retry: nothing about this is transient");
    const failedRun = await runOf(pool, agent.id, skill.id, run.id);
    assert.equal(failedRun.status, "failed");
    assert.match(failedRun.error!, /^Reading mail failed: This Gmail connection has no approved mailbox/);
    assert.deepEqual([fake.profileCalls, fake.listCalls.length, fake.fetchCalls.length], [0, 0, 0], "nothing was read");
  });
});

test("while two agents hold active Gmail connections neither can start reading", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const first = await gmailOwner(pool);
    const second = await seedOwner(pool);
    await newGmailConnection(pool, second.agent, "second@example.com");
    const run = await startResearch(pool, { agentId: first.agent.id, skillId: first.skill.id, actor: ACTOR });
    await drainJobs(pool, handlersFor(new FakeStages()));
    await assert.rejects(
      confirmScope(pool, { agentId: first.agent.id, skillId: first.skill.id, runId: run.id, scope: gmailScope(first.connection!.id), actor: ACTOR }),
      (error: unknown) => error instanceof ResearchScopeError && /one connected account/.test(error.message),
    );
  });
});

test("a connection revoked after the scope was confirmed fails the run with a readable reason", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, connection, messages } = await gmailOwner(pool);
    const handlers = createResearchHandlers({ stages: new FakeStages(), gmailFor: () => new FakeGmailSource({ messages }) });
    const run = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR });
    await drainJobs(pool, handlers);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: run.id, scope: gmailScope(connection!.id), actor: ACTOR });

    // Revoking cancels the queued acquire job and reports the run, which the caller settles.
    const revoked = await revokeConnection(pool, agent.id, connection!.id, ACTOR);
    assert.deepEqual(revoked.cancelledRunIds, [run.id]);
    assert.equal(await settleRevokedRuns(pool, agent.id, revoked.cancelledRunIds, ACTOR), 1);
    const failedRun = await runOf(pool, agent.id, skill.id, run.id);
    assert.equal(failedRun.status, "failed");
    assert.equal(failedRun.error, "The Gmail connection was revoked, so research stopped.");
    assert.equal(await settleRevokedRuns(pool, agent.id, [run.id, "not-a-uuid"], ACTOR), 0, "settling twice changes nothing");
    assert.equal(await settleRevokedRuns(pool, (await newAgent(pool)).id, [run.id], ACTOR), 0, "another agent cannot settle it");
    assert.equal((await drainJobs(pool, handlers)).length, 0);
  });
});

test("an acquire job that finds its connection revoked fails the run instead of reading", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, connection } = await gmailOwner(pool);
    const fake = new FakeGmailSource({ messages: [gmailMessage(1)] });
    const handlers = createResearchHandlers({ stages: new FakeStages(), gmailFor: () => fake });
    const run = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR });
    await drainJobs(pool, handlers);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: run.id, scope: gmailScope(connection!.id), actor: ACTOR });
    await pool.query("update connections set status = 'revoked', revoked_at = now() where id = $1", [connection!.id]); // revoked behind the queue's back
    const ran = await drainJobs(pool, handlers);
    assert.deepEqual(ran.map((entry) => entry.result), ["done"], "no retry: revoking is not transient");
    const failedRun = await runOf(pool, agent.id, skill.id, run.id);
    assert.equal(failedRun.status, "failed");
    assert.match(failedRun.error!, /^Reading mail failed: This Gmail connection was revoked/);
    assert.equal(fake.profileCalls + fake.listCalls.length, 0);
  });
});

test("Gmail failures are retried only while a retry could help", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, connection, messages } = await gmailOwner(pool);
    // A timeout is transient: retried to the last attempt, then the run fails.
    const slow: GmailEvidenceSource = { profile: async () => { throw new ComposioError("timeout", "Composio Connect did not answer in time."); }, listMessageIds: async () => ({ ids: [], nextPageToken: null }), fetchMessage: async () => { throw new Error("unused"); } };
    let source: GmailEvidenceSource = slow;
    const handlers = createResearchHandlers({ stages: new FakeStages(), gmailFor: () => source });
    const run = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR });
    await drainJobs(pool, handlers);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: run.id, scope: gmailScope(connection!.id), actor: ACTOR });
    const ran = await drainJobs(pool, handlers);
    assert.deepEqual(ran.map((entry) => entry.result), ["retry", "retry", "retry", "retry", "done"]);
    const timedOut = await runOf(pool, agent.id, skill.id, run.id);
    assert.equal(timedOut.status, "failed");
    assert.equal(timedOut.error, "Reading mail failed: Composio Connect did not answer in time.");

    // A lost grant is final on the first attempt.
    const next = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR });
    await drainJobs(pool, handlers);
    source = new FakeGmailSource({ messages, accessLostAfterFetches: 0 });
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: next.id, scope: gmailScope(connection!.id), actor: ACTOR });
    const lost = await drainJobs(pool, handlers);
    assert.deepEqual(lost.map((entry) => entry.result), ["done"]);
    assert.match((await runOf(pool, agent.id, skill.id, next.id)).error!, /^Reading mail failed: No active connection found for toolkit/);
    assert.equal((await pool.query("select status from evidence_sources where id = $1", [(await runOf(pool, agent.id, skill.id, next.id)).sourceId])).rows[0].status, "failed");

    // An internal error is not shown to the owner.
    const third = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR });
    await drainJobs(pool, handlers);
    source = { ...slow, profile: async () => { throw new TypeError("secret internal detail"); } };
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: third.id, scope: gmailScope(connection!.id), actor: ACTOR });
    await drainJobs(pool, handlers);
    assert.equal((await runOf(pool, agent.id, skill.id, third.id)).error, "Reading mail failed: an unexpected error occurred.");
  });
});

test("a source that yields no usable messages fails the run with advice", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, connection } = await gmailOwner(pool);
    const handlers = createResearchHandlers({ stages: new FakeStages(), gmailFor: () => new FakeGmailSource({ messages: [] }) });
    const run = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor: ACTOR });
    await drainJobs(pool, handlers);
    await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: run.id, scope: gmailScope(connection!.id), actor: ACTOR });
    await drainJobs(pool, handlers);
    const failedRun = await runOf(pool, agent.id, skill.id, run.id);
    assert.equal(failedRun.status, "failed");
    assert.match(failedRun.error!, /No usable messages were found/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Commands

test("startResearch makes one run at a time and a newer run supersedes older ones", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const input = { agentId: agent.id, skillId: skill.id, actor: ACTOR };
    const run = await startResearch(pool, input);
    assert.deepEqual([run.revision, run.status, run.sourceId, run.progress, run.error], [1, "queued", null, null, null]);
    assert.equal(await skillState(pool, skill.id), "researching");
    assert.deepEqual((await jobsOf(pool, "research.interpret")).map((job) => [job.ref_id, job.payload]), [[run.id, { runId: run.id }]]);
    await assert.rejects(startResearch(pool, input), (error: unknown) => error instanceof ResearchStateError && /already running/.test(error.message));

    await cancelResearch(pool, { ...input, runId: run.id });
    const next = await startResearch(pool, input);
    assert.notEqual(next.id, run.id);
    assert.equal(await skillState(pool, skill.id), "researching", "a skill already researching is not transitioned again");
    assert.equal((await latestResearchRun(pool, agent.id, skill.id))!.id, next.id);

    // A skill waiting for answers can start over: the old run is superseded, not touched.
    const stages = new FakeStages();
    const done = await awaitingScope(pool, stages);
    await confirmScope(pool, { agentId: done.agent.id, skillId: done.skill.id, runId: done.runId, scope, actor: ACTOR });
    await drainJobs(pool, done.handlers);
    assert.equal(await skillState(pool, done.skill.id), "needs_answers");
    const fresh = await startResearch(pool, { agentId: done.agent.id, skillId: done.skill.id, actor: ACTOR });
    assert.equal((await runOf(pool, done.agent.id, done.skill.id, done.runId)).status, "needs_answers");
    assert.equal(await skillState(pool, done.skill.id), "researching");
    await assert.rejects(
      submitAnswers(pool, { agentId: done.agent.id, skillId: done.skill.id, runId: done.runId, answers: { "q-bank-changes": "always" }, actor: ACTOR }),
      (error: unknown) => error instanceof ResearchStateError && /newer research run/.test(error.message),
    );
    assert.notEqual(fresh.id, done.runId);
  });
});

test("startResearch only works on the agent's own email skills", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const owner = await seedOwner(pool);
    const other = await newAgent(pool);
    await assert.rejects(startResearch(pool, { agentId: other.id, skillId: owner.skill.id, actor: ACTOR }), SkillNotFoundError);
    await assert.rejects(startResearch(pool, { agentId: owner.agent.id, skillId: "nope", actor: ACTOR }), SkillNotFoundError);
    await pool.query("insert into skills (agent_id, kind, title, goal, legacy_procedure_id) values ($1, 'browser_legacy', 'B', 'g', 'p')", [owner.agent.id]);
    const legacy = (await pool.query<{ id: string }>("select id from skills where kind = 'browser_legacy'")).rows[0]!.id;
    await assert.rejects(startResearch(pool, { agentId: owner.agent.id, skillId: legacy, actor: ACTOR }), SkillNotFoundError);
    assert.equal((await pool.query("select count(*)::int as n from research_runs")).rows[0].n, 0);
  });
});

test("confirmScope needs the right status and, for an import, at least one accepted example", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill } = await seedOwner(pool);
    const input = { agentId: agent.id, skillId: skill.id, actor: ACTOR };
    const run = await startResearch(pool, input);
    // Still queued: not yet awaiting a scope.
    await assert.rejects(confirmScope(pool, { ...input, runId: run.id, scope }), (error: unknown) => error instanceof ResearchStateError && /queued/.test(error.message));
    await drainJobs(pool, handlersFor(new FakeStages()));
    await assert.rejects(confirmScope(pool, { ...input, runId: run.id, scope }), (error: unknown) => error instanceof ResearchScopeError && /Import at least one example/.test(error.message));
    assert.equal((await runOf(pool, agent.id, skill.id, run.id)).status, "awaiting_scope");
    await assert.rejects(confirmScope(pool, { ...input, runId: run.id, scope: { source: { kind: "email" } } as never }), /Invalid/);
    await assert.rejects(confirmScope(pool, { ...input, runId: run.id, scope: { source: { kind: "gmail", connectionId: "x", query: "q", after: "2026-02-01", before: "2026-01-01" } } as never }), /Invalid/);

    await importCsv(pool, { ...input, csv: invoiceCsv(10) });
    const scoped = await confirmScope(pool, { ...input, runId: run.id, scope });
    assert.equal(scoped.status, "acquiring");
    assert.equal((await pool.query("select status from evidence_sources where id = $1", [scoped.sourceId])).rows[0].status, "acquired", "the import source is closed to further uploads");
    assert.deepEqual((await jobsOf(pool, "research.acquire")).map((job) => [job.ref_id, job.status]), [[run.id, "queued"]]);
    await assert.rejects(confirmScope(pool, { ...input, runId: run.id, scope }), (error: unknown) => error instanceof ResearchStateError && /acquiring/.test(error.message));
  });
});

test("a second run reuses the examples that were already imported", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const first = await awaitingScope(pool, stages, 12);
    const scoped = await confirmScope(pool, { agentId: first.agent.id, skillId: first.skill.id, runId: first.runId, scope, actor: ACTOR });
    await drainJobs(pool, first.handlers);
    assert.equal((await runOf(pool, first.agent.id, first.skill.id, first.runId)).status, "needs_answers");

    const again = await startResearch(pool, { agentId: first.agent.id, skillId: first.skill.id, actor: ACTOR });
    await drainJobs(pool, first.handlers);
    const second = await confirmScope(pool, { agentId: first.agent.id, skillId: first.skill.id, runId: again.id, scope, actor: ACTOR });
    assert.equal(second.sourceId, scoped.sourceId, "the same acquired source serves the new run");
    await drainJobs(pool, first.handlers);
    assert.equal((await runOf(pool, first.agent.id, first.skill.id, again.id)).status, "needs_answers");
    assert.equal((await pool.query("select count(*)::int as n from evidence_sources")).rows[0].n, 1);
  });
});

test("a second run learns from the earlier examples as well as the ones added since", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const first = await awaitingScope(pool, stages, 40);
    const ids = { agentId: first.agent.id, skillId: first.skill.id, actor: ACTOR };
    const scoped = await confirmScope(pool, { ...ids, runId: first.runId, scope });
    await drainJobs(pool, first.handlers);
    assert.equal(stages.synthesisInputs[0]!.coverage.acquired, 40);

    // The owner adds six more examples (and re-sends two of the old ones) to improve the manual, and researches again.
    await importCsv(pool, { ...ids, csv: invoiceCsv(8, 38) });
    const again = await startResearch(pool, ids);
    await drainJobs(pool, first.handlers);
    const second = await confirmScope(pool, { ...ids, runId: again.id, scope });
    assert.notEqual(second.sourceId, scoped.sourceId, "the new examples are a source of their own");
    const sources = (await pool.query<{ id: string; status: string; counters: Record<string, unknown> }>("select id, status, counters from evidence_sources where skill_id = $1 order by created_at", [first.skill.id])).rows;
    assert.deepEqual(sources.map((source) => source.status), ["acquired", "acquired"], "both are closed to further uploads");
    assert.equal(sources[1]!.counters.carried, 38, "the 38 earlier examples the new upload did not repeat came along");
    assert.equal((await pool.query("select count(*)::int as n from evidence_refs where source_id = $1", [second.sourceId])).rows[0].n, 46);
    assert.equal((await pool.query("select count(*)::int as n from evidence_refs where source_id = $1", [scoped.sourceId])).rows[0].n, 40, "the first source is untouched");
    const audited = (await pool.query("select detail from audit_events where operation = 'research.scope' and target = $1", [again.id])).rows[0];
    assert.equal(audited.detail.carried, 38);

    await drainJobs(pool, first.handlers);
    const rerun = await runOf(pool, first.agent.id, first.skill.id, again.id);
    assert.equal(rerun.status, "needs_answers");
    const input = stages.synthesisInputs[1]!;
    assert.equal(input.coverage.acquired, 46, "all of the examples reached the research");
    assert.equal(input.coverage.eligible, 37, "the whole set was split again: 46 threads, nine held out");
    assert.equal(rerun.proposal!.coverage.acquired, 46);
    const cohorts = await evidenceByCohort(pool, second.sourceId!);
    assert.deepEqual([cohorts.train.length, cohorts.holdout.length], [37, 9]);
    for (const ref of cohorts.holdout) assert.ok(!stages.researchTranscript().includes(ref.id), "held-out examples still never reach a stage");

    // A third run with nothing new reuses the combined source as it is.
    const third = await startResearch(pool, ids);
    await drainJobs(pool, first.handlers);
    assert.equal((await confirmScope(pool, { ...ids, runId: third.id, scope })).sourceId, second.sourceId);
  });
});

test("examples added after a cancelled run are carried over with the ones that run had taken", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const first = await awaitingScope(pool, new FakeStages(), 30);
    const ids = { agentId: first.agent.id, skillId: first.skill.id, actor: ACTOR };
    await confirmScope(pool, { ...ids, runId: first.runId, scope });
    await cancelResearch(pool, { ...ids, runId: first.runId });

    await importCsv(pool, { ...ids, csv: invoiceCsv(5, 30) });
    const again = await startResearch(pool, ids);
    await drainJobs(pool, first.handlers);
    const second = await confirmScope(pool, { ...ids, runId: again.id, scope });
    assert.equal((await pool.query("select count(*)::int as n from evidence_refs where source_id = $1", [second.sourceId])).rows[0].n, 35);
  });
});

test("submitAnswers checks the status, the questions, and that there is something to submit", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    const base = { agentId: agent.id, skillId: skill.id, runId, actor: ACTOR };
    await assert.rejects(submitAnswers(pool, { ...base, answers: { "q-bank-changes": "always" } }), (error: unknown) => error instanceof ResearchStateError && /awaiting_scope/.test(error.message));
    await confirmScope(pool, { ...base, scope });
    await drainJobs(pool, handlers);

    await assert.rejects(submitAnswers(pool, { ...base, answers: {} }), ResearchAnswerError);
    await assert.rejects(submitAnswers(pool, { ...base, answers: { "q-unknown": "x" } }), (error: unknown) => error instanceof ResearchAnswerError && /no question "q-unknown"/.test(error.message));
    await assert.rejects(submitAnswers(pool, { ...base, answers: { "Not Kebab": "x" } }), /Invalid/);
    await assert.rejects(submitAnswers(pool, { ...base, answers: { "q-bank-changes": " " } }), /Invalid/);
    await assert.rejects(submitAnswers(pool, { ...base, answers: {}, recipients: [{ id: "a", address: "same@example.com", label: "A" }, { id: "b", address: "same@example.com", label: "B" }] }), /unique/);
    assert.equal((await runOf(pool, agent.id, skill.id, runId)).revision, 1, "nothing changed");
    assert.equal(await skillState(pool, skill.id), "needs_answers");

    // Destinations alone are a valid submission; answers merge, and a later list replaces the earlier one.
    const first = await submitAnswers(pool, { ...base, answers: { "q-bank-changes": "always" }, recipients: [{ id: "finance", address: "finance@example.com", label: "Finance" }] });
    assert.equal(first.revision, 2);
    await drainJobs(pool, handlers);
    assert.equal((await runOf(pool, agent.id, skill.id, runId)).status, "ready_for_review");
    await assert.rejects(submitAnswers(pool, { ...base, answers: { "q-attachments": "review" } }), ResearchAnswerError, "a question that is neither open nor answered");
    const second = await submitAnswers(pool, { ...base, answers: { "q-bank-changes": "never" } });
    assert.deepEqual(second.recipients.map((recipient) => recipient.id), ["finance"], "no new list keeps the old one");
    assert.deepEqual(second.answers, { "q-bank-changes": "never" }, "an answer given before can be changed");
    await drainJobs(pool, handlers);
    const third = await submitAnswers(pool, { ...base, answers: {}, recipients: [{ id: "audit", address: "audit@example.com", label: "Audit" }] });
    assert.deepEqual(third.recipients.map((recipient) => recipient.id), ["audit"], "a new list replaces the old one");
    assert.equal(third.revision, 4);
  });
});

test("submitAnswers keeps the evidence for the next synthesis", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    const run = await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId, scope, actor: ACTOR });
    await drainJobs(pool, handlers);
    await pool.query("update evidence_refs set expires_at = now() + interval '1 hour' where source_id = $1", [run.sourceId]);
    await submitAnswers(pool, { agentId: agent.id, skillId: skill.id, runId, answers: { "q-bank-changes": "always" }, actor: ACTOR });
    const days = (await pool.query<{ d: number }>("select min(extract(epoch from expires_at - now()) / 86400) as d from evidence_refs where source_id = $1", [run.sourceId])).rows[0]!.d;
    assert.ok(days > 6.9, `evidence now expires in ${days} days`);
  });
});

test("cancelResearch stops a working run and refuses one that has asked for answers", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const { agent, skill, handlers, runId } = await awaitingScope(pool, stages);
    const input = { agentId: agent.id, skillId: skill.id, runId, actor: ACTOR };
    await confirmScope(pool, { ...input, scope });
    const cancelled = await cancelResearch(pool, input);
    assert.equal(cancelled.status, "cancelled");
    assert.equal((await jobsOf(pool, "research.acquire"))[0]!.status, "cancelled");
    assert.equal((await cancelResearch(pool, input)).status, "cancelled", "cancelling twice is fine");
    assert.equal((await drainJobs(pool, handlers)).length, 0);
    await assert.rejects(confirmScope(pool, { ...input, scope }), ResearchStateError);

    const reviewed = await awaitingScope(pool, new FakeStages());
    await confirmScope(pool, { agentId: reviewed.agent.id, skillId: reviewed.skill.id, runId: reviewed.runId, scope, actor: ACTOR });
    await drainJobs(pool, reviewed.handlers);
    await assert.rejects(cancelResearch(pool, { agentId: reviewed.agent.id, skillId: reviewed.skill.id, runId: reviewed.runId, actor: ACTOR }), (error: unknown) => error instanceof ResearchStateError && /needs_answers/.test(error.message));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Owner isolation

test("one agent cannot see or drive another agent's research", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const owner = await awaitingScope(pool, stages);
    await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, scope, actor: ACTOR });
    await drainJobs(pool, owner.handlers);
    const intruder = await seedOwner(pool);
    const theirs = { agentId: intruder.agent.id, actor: ACTOR };

    // By the owner's ids, in every combination.
    assert.equal(await getResearchRun(pool, intruder.agent.id, owner.skill.id, owner.runId), null);
    assert.equal(await getResearchRun(pool, intruder.agent.id, intruder.skill.id, owner.runId), null, "a run is only reachable through its own skill");
    assert.equal(await getResearchRun(pool, owner.agent.id, intruder.skill.id, owner.runId), null);
    assert.equal(await latestResearchRun(pool, intruder.agent.id, owner.skill.id), null);
    assert.equal(await getResearchRun(pool, owner.agent.id, owner.skill.id, "not-a-uuid"), null);
    for (const skillId of [owner.skill.id, intruder.skill.id]) {
      await assert.rejects(confirmScope(pool, { ...theirs, skillId, runId: owner.runId, scope }), ResearchRunNotFoundError);
      await assert.rejects(submitAnswers(pool, { ...theirs, skillId, runId: owner.runId, answers: { "q-bank-changes": "always" } }), ResearchRunNotFoundError);
      await assert.rejects(cancelResearch(pool, { ...theirs, skillId, runId: owner.runId }), ResearchRunNotFoundError);
    }
    await assert.rejects(submitAnswers(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: "bad", answers: { "q-bank-changes": "always" }, actor: ACTOR }), ResearchRunNotFoundError);
    const untouched = await runOf(pool, owner.agent.id, owner.skill.id, owner.runId);
    assert.equal(untouched.status, "needs_answers");
    assert.equal(untouched.revision, 1);

    // A handler told to work on another agent's run does nothing: the job's agent decides who owns the run.
    const before = { research: stages.researchInputs.length, synth: stages.synthesisInputs.length };
    for (const [kind, ref] of [["research.interpret", owner.runId], ["research.acquire", owner.runId], ["research.evidence", `${owner.runId}:0`], ["research.synthesize", `${owner.runId}:1`]] as const) {
      const job = await jobById(pool, kind, ref, { agentId: intruder.agent.id });
      assert.equal(await owner.handlers[kind](pool, job), "done");
    }
    assert.deepEqual({ research: stages.researchInputs.length, synth: stages.synthesisInputs.length }, before);
    assert.deepEqual(await runOf(pool, owner.agent.id, owner.skill.id, owner.runId), untouched);
  });
});

test("every evidence row, source, and replay row a run creates belongs to the run's agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const owner = await awaitingScope(pool, stages);
    await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, scope, actor: ACTOR });
    await drainJobs(pool, owner.handlers);
    for (const table of ["evidence_sources", "evidence_refs", "replay_items", "research_runs", "jobs"]) {
      const { rows } = await pool.query(`select distinct agent_id from ${table}`);
      assert.deepEqual(rows.map((row) => row.agent_id), [owner.agent.id], table);
    }
  });
});
