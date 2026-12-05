// What a revision knows: the questions behind the owner's answers, the manual being revised, an amendment that starts from
// what the owner already decided, evidence that must outlive a slow human, and cancelled work that must stop.
import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import type { Connection } from "../lib/platform/connections";
import { EVALUATOR_VERSION } from "../lib/platform/policy";
import {
  cancelResearch,
  confirmScope,
  createResearchHandlers,
  getResearchRun,
  ResearchStateError,
  startResearch,
  submitAnswers,
  type ResearchRun,
} from "../lib/platform/research";
import { approveVersion, proposalDigest } from "../lib/platform/skills";
import { purgeExpiredEvidence, WAITING_RUN_GRACE_DAYS } from "../lib/platform/retention";
import type { GmailEvidenceSource } from "../lib/platform/sources/gmail";
import { importCsv } from "../lib/platform/sources/import";
import { answeredQuestions } from "../lib/platform/stages";
import { ACTOR, drainJobs, invoiceCsv, seedOwner } from "./fixtures/research-data";
import { FakeStages } from "./fixtures/research-stages";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();
const DAY = 24 * 60 * 60 * 1000;
const noGmail = (): GmailEvidenceSource => {
  throw new Error("this test does not read Gmail");
};
const handlersFor = (stages: FakeStages) => createResearchHandlers({ stages, gmailFor: (_connection: Connection) => noGmail() });
const scope = { source: { kind: "import" as const } };
const FINANCE = { id: "finance", address: "finance@example.com", label: "Finance" };

/** An owner whose run has been read and is waiting for answers. */
async function waitingForAnswers(pool: pg.Pool, stages: FakeStages) {
  const owner = await seedOwner(pool);
  await importCsv(pool, { agentId: owner.agent.id, skillId: owner.skill.id, csv: invoiceCsv(40), actor: ACTOR });
  const handlers = handlersFor(stages);
  const started = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
  await drainJobs(pool, handlers);
  await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: started.id, scope, actor: ACTOR });
  await drainJobs(pool, handlers);
  return { ...owner, handlers, runId: started.id };
}

const get = async (pool: pg.Pool, owner: { agent: { id: string }; skill: { id: string } }, runId: string): Promise<ResearchRun> =>
  (await getResearchRun(pool, owner.agent.id, owner.skill.id, runId))!;

async function approve(pool: pg.Pool, owner: { agent: { id: string; revision: number }; skill: { id: string } }, run: ResearchRun) {
  return approveVersion(pool, {
    agentId: owner.agent.id,
    skillId: owner.skill.id,
    runId: run.id,
    revision: run.revision,
    expectedDigest: proposalDigest({ manual: run.proposal!, recipients: run.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: owner.agent.revision }),
    approvedBy: ACTOR,
    evaluatorVersion: EVALUATOR_VERSION,
  });
}

test("every later revision is told what each answer answered, and which manual it is revising, even when no question is open", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const owner = await waitingForAnswers(pool, stages);
    const first = await get(pool, owner, owner.runId);
    assert.equal(first.status, "needs_answers");
    assert.deepEqual(first.questionLog, [], "nothing is logged until answers are taken");

    await submitAnswers(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, answers: { "q-bank-changes": "always", "q-attachments": "review", "q-new-vendors": "review" }, recipients: [FINANCE], actor: ACTOR });
    await drainJobs(pool, owner.handlers);
    const second = stages.synthesisInputs[1]!;

    // The question, its trade-off and its choices travel with the answer, so "always" is read as the choice it names.
    const bank = second.previousQuestions.find((question) => question.id === "q-bank-changes")!;
    assert.deepEqual([bank.prompt, bank.tradeoff, bank.choices], ["Should changes to bank details always come to you?", "Safer, but every such mail waits for you.", [{ id: "always", label: "Always" }, { id: "never", label: "Never" }]]);
    assert.deepEqual(
      answeredQuestions(second).find((entry) => entry.id === "q-bank-changes"),
      { id: "q-bank-changes", prompt: "Should changes to bank details always come to you?", tradeoff: "Safer, but every such mail waits for you.", answer: "always", choice: "Always" },
    );
    // The rules of the manual being revised are passed so the model changes only what the answers need.
    assert.deepEqual(second.previousRules.map((rule) => [rule.id, rule.priority, rule.action]), [["bank-change", 100, "review"], ["invoice-to-finance", 80, "forward"]]);
    assert.equal(stages.synthesisInputs[0]!.previousRules.length, 0, "the first pass has no earlier manual");

    // Revision 2 asked nothing, so a third revision (the owner changing their mind) has no open question at all.
    const reviewed = await get(pool, owner, owner.runId);
    assert.deepEqual(reviewed.proposal!.questions, []);
    assert.deepEqual(reviewed.questionLog.map((question) => question.id), ["q-bank-changes", "q-attachments", "q-new-vendors"]);
    await submitAnswers(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, answers: { "q-bank-changes": "never" }, actor: ACTOR });
    await drainJobs(pool, owner.handlers);
    const third = stages.synthesisInputs[2]!;
    assert.equal(third.revision, 3);
    assert.deepEqual(third.previousQuestions.map((question) => question.id), ["q-bank-changes", "q-attachments", "q-new-vendors"], "the prompts survive a round that asked nothing new");
    assert.equal(answeredQuestions(third).find((entry) => entry.id === "q-bank-changes")!.choice, "Never");
    assert.equal(answeredQuestions(third).length, 3, "all three answers are still read next to their questions");
  });
});

test("answeredQuestions reads a choice id as its label, passes free text as written, and survives an answer whose question is unknown", () => {
  const input = {
    previousQuestions: [{ id: "q", prompt: "Forward statements?", tradeoff: "Risky.", choices: [{ id: "yes", label: "Yes, forward" }] }],
    answers: { q: "yes", free: "Only from the north office", gone: "x" },
  };
  assert.deepEqual(answeredQuestions({ ...input, answers: { q: "yes" } }), [{ id: "q", prompt: "Forward statements?", tradeoff: "Risky.", answer: "yes", choice: "Yes, forward" }]);
  const all = answeredQuestions(input);
  assert.deepEqual(all.find((entry) => entry.id === "q")!.choice, "Yes, forward");
  assert.deepEqual(all.find((entry) => entry.id === "free"), { id: "free", prompt: "free", answer: "Only from the north office" });
  assert.deepEqual(all.find((entry) => entry.id === "gone"), { id: "gone", prompt: "gone", answer: "x" });
});

test("amending an approved manual starts from the answers, questions and destinations the owner already gave, so none of it is asked again", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const owner = await waitingForAnswers(pool, stages);
    await submitAnswers(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, answers: { "q-bank-changes": "always", "q-attachments": "review", "q-new-vendors": "review" }, recipients: [FINANCE], actor: ACTOR });
    await drainJobs(pool, owner.handlers);
    const approvedRun = await get(pool, owner, owner.runId);
    await approve(pool, owner, approvedRun);

    // A new run for the same skill.
    const amend = await startResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, actor: ACTOR });
    assert.deepEqual(amend.answers, approvedRun.answers, "the earlier answers carry over");
    assert.deepEqual(amend.recipients.map((recipient) => recipient.address), ["finance@example.com"], "so do the approved destinations");
    assert.deepEqual(amend.questionLog.map((question) => question.id), ["q-bank-changes", "q-attachments", "q-new-vendors"], "and the questions they answered");

    // Its first synthesis is not a first pass: the answers and the questions behind them are in the input.
    const quiet = new FakeStages({ proposal: { questions: false } });
    const handlers = handlersFor(quiet);
    await drainJobs(pool, handlers);
    await confirmScope(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: amend.id, scope, actor: ACTOR });
    await drainJobs(pool, handlers);
    const input = quiet.synthesisInputs[0]!;
    assert.equal(input.revision, 1);
    assert.deepEqual(input.answers, approvedRun.answers);
    assert.deepEqual(input.recipients.map((recipient) => recipient.address), ["finance@example.com"]);
    assert.equal(input.previousQuestions.length, 3);
    assert.equal((await get(pool, owner, amend.id)).status, "ready_for_review", "with nothing new to ask it goes straight to review");

    // A skill that was never approved starts from nothing, as before.
    const fresh = await seedOwner(pool);
    const clean = await startResearch(pool, { agentId: fresh.agent.id, skillId: fresh.skill.id, actor: ACTOR });
    assert.deepEqual([clean.answers, clean.recipients, clean.questionLog], [{}, [], []]);
  });
});

test("evidence of a run waiting for its owner outlives the seven days, then goes, and answering after that is refused with a clear reason", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const owner = await waitingForAnswers(pool, stages);
    const evidence = async () => (await pool.query("select count(*)::int as n from evidence_refs where agent_id = $1", [owner.agent.id])).rows[0].n as number;
    const replay = async () => (await pool.query("select count(*)::int as n from replay_items where agent_id = $1", [owner.agent.id])).rows[0].n as number;
    const before = await evidence();
    assert.ok(before > 0 && (await replay()) > 0);

    // Day 8: every evidence row has expired by its own clock, but the owner has not answered yet.
    await pool.query("update evidence_refs set expires_at = now() - interval '1 day' where agent_id = $1", [owner.agent.id]);
    const counts = await purgeExpiredEvidence(pool, new Date(Date.now() + DAY));
    assert.equal(counts.evidenceRefs, 0, "the run is waiting for its owner, so its evidence stays");
    assert.equal(await evidence(), before);
    assert.ok((await replay()) > 0, "and so does its held-out replay");

    // Answering on day 8 works on the evidence that is still there.
    const answered = await submitAnswers(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, answers: { "q-bank-changes": "always" }, recipients: [FINANCE], actor: ACTOR });
    assert.equal(answered.status, "synthesizing");
    await drainJobs(pool, owner.handlers);
    assert.equal((await get(pool, owner, owner.runId)).status, "ready_for_review", "waiting for the owner to approve, which also keeps the evidence");

    // Left alone past the grace period, the evidence goes like any other.
    const late = await purgeExpiredEvidence(pool, new Date(Date.now() + (WAITING_RUN_GRACE_DAYS + 2) * DAY));
    assert.equal(late.evidenceRefs, before);
    assert.equal(await evidence(), 0);
    await assert.rejects(
      submitAnswers(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, answers: { "q-attachments": "review" }, actor: ACTOR }),
      (error: unknown) => error instanceof ResearchStateError && /no longer kept.*Start a new research run/.test(error.message),
    );
    assert.equal((await get(pool, owner, owner.runId)).status, "ready_for_review", "the run is left as it was");
  });
});

test("a run whose evidence is gone fails its synthesis with a reason that says why, instead of publishing a manual with no examples behind it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const owner = await waitingForAnswers(pool, stages);
    await submitAnswers(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, answers: { "q-bank-changes": "always" }, recipients: [FINANCE], actor: ACTOR });
    // The evidence disappears after the answers were accepted and before the synthesis job ran.
    await pool.query("delete from replay_items where agent_id = $1", [owner.agent.id]);
    await pool.query("delete from evidence_refs where agent_id = $1", [owner.agent.id]);
    const calls = stages.synthesisInputs.length;
    await drainJobs(pool, owner.handlers);
    const run = await get(pool, owner, owner.runId);
    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /no longer kept.*Start a new research run/);
    assert.equal(stages.synthesisInputs.length, calls, "the model was not asked to write a manual from nothing");
  });
});

test("cancelled work stops: a stage is not started once the lease is gone, and a replay that is no longer wanted writes nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const stages = new FakeStages();
    const owner = await waitingForAnswers(pool, stages);
    const aborted = new AbortController();
    aborted.abort(new Error("The job lease was lost."));
    const handlers = createResearchHandlers({ stages, gmailFor: noGmail });

    // A synthesis that starts with its lease already gone asks nothing and stores nothing.
    await submitAnswers(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, answers: { "q-bank-changes": "always" }, recipients: [FINANCE], actor: ACTOR });
    const calls = stages.synthesisInputs.length;
    const jobs = await pool.query("select * from jobs where kind = 'research.synthesize' and status = 'queued' order by created_at desc limit 1");
    const job = { id: jobs.rows[0].id, kind: "research.synthesize", agentId: owner.agent.id, refId: jobs.rows[0].ref_id, payload: jobs.rows[0].payload, status: "leased", attempts: 1, maxAttempts: 5, leaseOwner: "t", leaseUntil: new Date(Date.now() + 60_000), runAfter: new Date(), lastError: null, createdAt: new Date(), updatedAt: new Date() };
    assert.equal(await handlers["research.synthesize"](pool, job as never, { signal: aborted.signal }), "done");
    assert.equal(stages.synthesisInputs.length, calls);
    assert.equal((await get(pool, owner, owner.runId)).status, "synthesizing", "nothing was stored");

    // The owner cancels the run while it is being replayed: the replay finds it is no longer wanted and writes no items.
    const before = (await pool.query("select count(*)::int as n from replay_items where agent_id = $1", [owner.agent.id])).rows[0].n as number;
    await cancelResearch(pool, { agentId: owner.agent.id, skillId: owner.skill.id, runId: owner.runId, actor: ACTOR });
    const { freshSimulation, policyReplay, ReplayInterruptedError } = await import("../lib/platform/replay");
    const stillWanted = async () => false;
    await assert.rejects(freshSimulation(pool, { agentId: owner.agent.id, runId: owner.runId, stages, jobId: job.id, stillWanted }), ReplayInterruptedError);
    await assert.rejects(policyReplay(pool, { agentId: owner.agent.id, runId: owner.runId, stillWanted }), ReplayInterruptedError);
    await assert.rejects(freshSimulation(pool, { agentId: owner.agent.id, runId: owner.runId, stages, jobId: job.id, signal: aborted.signal }), ReplayInterruptedError);
    assert.equal((await pool.query("select count(*)::int as n from replay_items where agent_id = $1", [owner.agent.id])).rows[0].n, before, "no replay rows were written for the cancelled run");
  });
});
