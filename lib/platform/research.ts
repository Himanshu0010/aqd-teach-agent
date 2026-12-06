// Research orchestration (docs/platform/ARCHITECTURE.md, "Jobs"): the commands the owner API calls and the job handlers
// the worker runs. A run moves queued -> interpreting -> awaiting_scope -> acquiring -> researching -> synthesizing ->
// needs_answers | ready_for_review, with failed and cancelled as terminal states; the owner's answers start another
// synthesis revision. The Flue stages are injected (PlatformStages), so nothing here depends on a model.
//
// Rules every step follows:
// - Every query is constrained by agent_id, and a run is only touched through its own skill.
// - A handler re-checks that its run is still in the status it expects and is still the skill's newest run before it
//   writes, so a cancelled or superseded run ignores late stage results.
// - Stages see training evidence only. Held-out evidence reaches the classifier during replay and nothing else.
// - A stage failure returns 'retry' until the job's attempts are used up; then the run fails with a readable error.
// - A proposal is published (`needs_answers` or `ready_for_review`, and the skill's authoring state with it) only in the
//   same write that stores its held-out replay, so no run the owner can review or approve lacks its numbers. Until then
//   the run stays `synthesizing`, with the proposal stored and `metrics.proposed` naming its revision.
import * as v from "valibot";
import { audit } from "./audit";
import type { Connection } from "./connections";
import {
  AnswersInput,
  EvidenceFindings,
  GoalBrief,
  isUuid,
  ManualProposal,
  parseJobPayload,
  ResearchScopeInput,
  type ObservedOutcome,
  type Question,
  type Recipient,
  type ResearchStatus,
} from "./contracts";
import { inTransaction, type Queryable } from "./db";
import {
  assignCohorts,
  CohortsNotAssignedError,
  EvidenceSourceNotFoundError,
  evidenceCounts,
  evidenceIndex,
  retainEvidence,
  trainBatches,
  trainItemsById,
} from "./evidence";
import { cancelJobs, enqueueJob, type Job } from "./jobs";
import { settleRemembered } from "./owner/remembered";
import { interpretOwnerContext, synthesisOwnerContext } from "./owner/stage-context";
import { freshSimulation, policyReplay, ReplayError, ReplayInterruptedError, type ReplayMetrics } from "./replay";
import { AuthoringTransitionError, getSkill, ResearchRunNotFoundError, SkillNotFoundError, transitionAuthoring } from "./skills";
import { ComposioError } from "./sources/composio-connect";
import {
  acquireFromGmail,
  GmailAcquireError,
  GmailAccessError,
  GmailBoundsSchema,
  GmailConnectionError,
  mayRetry,
  resolveGmailConnection,
  type GmailEvidenceSource,
} from "./sources/gmail";
import { carryOverImports } from "./sources/import";
import type { EvidenceBatchInput, PlatformStages, StageResult, SynthesisInput } from "./stage-io";
import { attachmentSnapshot } from "./subagents";

/** The most `research.evidence` jobs that are queued or running for one run at a time. */
export const EVIDENCE_CONCURRENCY = 3;

/** Run statuses in which the pipeline is working or waiting on the owner's scope. */
const IN_FLIGHT: readonly ResearchStatus[] = ["queued", "interpreting", "awaiting_scope", "acquiring", "researching", "synthesizing"];
const AUTHORITATIVE_BASES: readonly ObservedOutcome["basis"][] = ["labelled", "sent_copy", "owner_verified"];
const MAX_ERROR_LENGTH = 400;

// ---------------------------------------------------------------------------------------------------------------
// Errors

/** The command does not apply to the run as it stands (wrong status, not the skill's newest run, already approved). */
export class ResearchStateError extends Error {
  override name = "ResearchStateError";
}

/** The scope the owner chose cannot be used: no imported examples, or a Gmail connection that may not be read. */
export class ResearchScopeError extends Error {
  override name = "ResearchScopeError";
}

/** The owner's answers cannot be accepted: an unknown question, or nothing to submit. */
export class ResearchAnswerError extends Error {
  override name = "ResearchAnswerError";
}

// ---------------------------------------------------------------------------------------------------------------
// Rows

type FindingsDoc = { plan?: string[][]; batches?: Record<string, unknown> };

type RunRow = {
  id: string;
  agent_id: string;
  skill_id: string;
  revision: number;
  status: ResearchStatus;
  brief: GoalBrief | null;
  findings: FindingsDoc | null;
  proposal: ManualProposal | null;
  answers: Record<string, string>;
  recipients: Recipient[];
  /** Every question the owner has been asked, so an answer keeps its prompt (null or missing on a database not yet migrated to 003). */
  question_log?: Question[] | null;
  metrics: { proposed?: number; replay?: { revision?: number } & Record<string, unknown> };
  attachment_revision: number;
  source_id: string | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
  newest: boolean;
};

export type ResearchRun = {
  id: string;
  agentId: string;
  skillId: string;
  /** The proposal revision: 1 for the first synthesis, plus one for each time the owner's answers were applied. */
  revision: number;
  status: ResearchStatus;
  /** The evidence source the run reads, once the owner has confirmed the scope. */
  sourceId: string | null;
  brief: GoalBrief | null;
  proposal: ManualProposal | null;
  answers: Record<string, string>;
  recipients: Recipient[];
  /** Every question the owner has been asked in this run, older rounds included (the open ones are in `proposal.questions`). */
  questionLog: Question[];
  /** What each researched batch found, in batch order. A batch whose stored findings no longer parse is left out. */
  findings: EvidenceFindings[];
  /**
   * `{ replay: { revision, repeatable, ...ReplayMetrics } }` for every run the owner can review: a proposal is published
   * only together with its replay on the held-out evidence. While a revision is being written and replayed (`synthesizing`),
   * it is `{ proposed: revision }` once the proposal is stored, and empty before.
   */
  metrics: Record<string, unknown>;
  /** Evidence batches researched so far, or null before the batches are planned. */
  progress: { batches: number; done: number } | null;
  attachmentRevision: number;
  /** A readable reason, when the run failed. */
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const NEWEST_SQL = `not exists (select 1 from research_runs n where n.skill_id = r.skill_id and n.agent_id = r.agent_id and (n.created_at, n.id) > (r.created_at, r.id))`;
const SELECT_RUN = `select r.*, ${NEWEST_SQL} as newest from research_runs r`;

/** The findings of every researched batch, in batch order; one that no longer parses is skipped rather than failing the whole run. */
function storedFindings(doc: FindingsDoc | null): EvidenceFindings[] {
  const batches = doc?.batches ?? {};
  return Object.keys(batches)
    .sort((a, b) => Number(a) - Number(b))
    .flatMap((key) => {
      const parsed = v.safeParse(EvidenceFindings, batches[key]);
      return parsed.success ? [parsed.output] : [];
    });
}

/** Every question the owner has been asked in a run, the open ones included: what to show next to an answer. */
export function askedQuestionsOf(run: Pick<ResearchRun, "questionLog" | "proposal">): Question[] {
  return askedQuestions({ question_log: run.questionLog, proposal: run.proposal });
}

function toRun(row: RunRow): ResearchRun {
  const plan = row.findings?.plan;
  return {
    id: row.id,
    agentId: row.agent_id,
    skillId: row.skill_id,
    revision: row.revision,
    status: row.status,
    sourceId: row.source_id,
    brief: row.brief,
    proposal: row.proposal,
    answers: row.answers,
    recipients: row.recipients,
    questionLog: row.question_log ?? [],
    findings: storedFindings(row.findings),
    metrics: row.metrics,
    progress: plan === undefined ? null : { batches: plan.length, done: Object.keys(row.findings?.batches ?? {}).length },
    attachmentRevision: row.attachment_revision,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** One of the skill's runs, or null when it is not the agent's. */
export async function getResearchRun(db: Queryable, agentId: string, skillId: string, runId: string): Promise<ResearchRun | null> {
  if (!isUuid(runId) || !isUuid(skillId)) return null;
  const { rows } = await db.query<RunRow>(`${SELECT_RUN} where r.id = $1 and r.skill_id = $2 and r.agent_id = $3`, [runId, skillId, agentId]);
  return rows[0] ? toRun(rows[0]) : null;
}

/** The skill's newest run, or null when it has none or is not the agent's. */
export async function latestResearchRun(db: Queryable, agentId: string, skillId: string): Promise<ResearchRun | null> {
  if (!isUuid(skillId)) return null;
  const { rows } = await db.query<RunRow>(`${SELECT_RUN} where r.skill_id = $1 and r.agent_id = $2 order by r.created_at desc, r.id desc limit 1`, [skillId, agentId]);
  return rows[0] ? toRun(rows[0]) : null;
}

/** Locks a run of the skill for the rest of the transaction. */
async function lockRun(tx: Queryable, agentId: string, skillId: string, runId: string): Promise<RunRow> {
  if (!isUuid(runId) || !isUuid(skillId)) throw new ResearchRunNotFoundError();
  const { rows } = await tx.query<RunRow>(`${SELECT_RUN} where r.id = $1 and r.skill_id = $2 and r.agent_id = $3 for update of r`, [runId, skillId, agentId]);
  if (!rows[0]) throw new ResearchRunNotFoundError();
  return rows[0];
}

/** The most questions kept in a run's log: a manual is never asked more than seven at a time, so this is several rounds of them. */
const MAX_LOGGED_QUESTIONS = 30;

/**
 * Every question the owner has been asked in this run: the log of earlier rounds, then the questions open in the stored
 * proposal (the latest wording of a question replaces an older one with the same id). Used to write the log when answers are
 * taken, and to tell the next revision what each answer was an answer to.
 */
function askedQuestions(run: Pick<RunRow, "question_log" | "proposal">): Question[] {
  const byId = new Map<string, Question>();
  for (const question of run.question_log ?? []) byId.set(question.id, question);
  for (const question of run.proposal?.questions ?? []) byId.set(question.id, question);
  return [...byId.values()].slice(-MAX_LOGGED_QUESTIONS);
}

const cut = (message: string) => (message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH - 3)}...` : message);

// ---------------------------------------------------------------------------------------------------------------
// Commands

export type StartResearchInput = { agentId: string; skillId: string; actor: string };

/**
 * Starts research for an email skill: a new run at revision 1 in `queued`, the skill moved to `researching`, and a
 * `research.interpret` job. A skill has one run in flight at a time (ResearchStateError otherwise); starting again after
 * a failed, cancelled, reviewed, or approved run makes a newer run, which supersedes the older ones. When the skill already
 * has an approved version, the new run starts with that version's answers, questions and destinations.
 * Throws SkillNotFoundError when the skill is not the agent's email skill.
 */
export async function startResearch(db: Queryable, input: StartResearchInput): Promise<ResearchRun> {
  const { agentId, skillId, actor } = input;
  if (!isUuid(skillId)) throw new SkillNotFoundError();
  return inTransaction(db, async (tx) => {
    // The lock serializes concurrent starts of one skill.
    const skills = await tx.query<{ authoring_state: string }>("select authoring_state from skills where id = $1 and agent_id = $2 and kind = 'email_triage' for update", [skillId, agentId]);
    if (!skills.rows[0]) throw new SkillNotFoundError();
    const newest = await tx.query<{ status: ResearchStatus }>("select status from research_runs where skill_id = $1 and agent_id = $2 order by created_at desc, id desc limit 1", [skillId, agentId]);
    if (newest.rows[0] && IN_FLIGHT.includes(newest.rows[0].status)) throw new ResearchStateError("Research is already running for this skill. Cancel it or wait for it to finish.");

    if (skills.rows[0].authoring_state !== "researching") await transitionAuthoring(tx, agentId, skillId, "researching");
    // Amending an approved manual starts from what the owner already decided: the answers they gave, the questions those
    // answered, and the destinations they approved. They are not asked again; they review the result and change what they want.
    const prior = await tx.query<{ recipients: Recipient[]; answers: Record<string, string>; question_log: Question[] | null; proposal: ManualProposal | null }>(
      `select v.recipients, r.answers, r.question_log, r.proposal
       from skill_versions v join research_runs r on r.id = v.research_run_id and r.agent_id = v.agent_id
       where v.skill_id = $1 and v.agent_id = $2 order by v.version desc limit 1`,
      [skillId, agentId],
    );
    const seed = prior.rows[0];
    const { rows } = await tx.query<RunRow>(
      `insert into research_runs (agent_id, skill_id, revision, status, answers, recipients, question_log)
       values ($1, $2, 1, 'queued', $3::jsonb, $4::jsonb, $5::jsonb) returning *, true as newest`,
      [
        agentId,
        skillId,
        JSON.stringify(seed?.answers ?? {}),
        JSON.stringify(seed?.recipients ?? []),
        JSON.stringify(seed === undefined ? [] : askedQuestions(seed)),
      ],
    );
    const run = rows[0]!;
    await enqueueJob(tx, { kind: "research.interpret", agentId, refId: run.id, payload: { runId: run.id } });
    await audit(tx, { agentId, actor, operation: "research.start", target: run.id, detail: { skillId } });
    return toRun(run);
  });
}

export type ConfirmScopeInput = { agentId: string; skillId: string; runId: string; scope: ResearchScopeInput; actor: string };

/**
 * The owner chooses where the examples come from, once the brief is ready (`awaiting_scope`). An `import` scope needs the
 * skill to hold at least one accepted example; the skill's examples are closed to further imports, and when earlier runs
 * already took examples the new run takes those too (see carryOverImports). A `gmail` scope needs a
 * connection the agent owns that may be read (active, not revoked, with an approved mailbox, the only active Gmail connection) and creates the
 * source with the owner's bounds. The run moves to `acquiring` and a `research.acquire` job is queued.
 * Throws ResearchStateError (wrong status or not the newest run) or ResearchScopeError (the scope cannot be used).
 */
export async function confirmScope(db: Queryable, input: ConfirmScopeInput): Promise<ResearchRun> {
  const { agentId, skillId, runId, actor } = input;
  const scope = v.parse(ResearchScopeInput, input.scope);
  return inTransaction(db, async (tx) => {
    const run = await lockRun(tx, agentId, skillId, runId);
    if (!run.newest) throw new ResearchStateError("A newer research run exists for this skill.");
    if (run.status !== "awaiting_scope") throw new ResearchStateError(`The research run is ${run.status}; the scope can only be confirmed while it awaits one.`);

    let sourceId: string;
    const detail: Record<string, unknown> = { kind: scope.source.kind };
    if (scope.source.kind === "import") {
      // Prefer the open import source; otherwise reuse the newest one that holds examples.
      const found = await tx.query<{ id: string; status: string }>(
        `select s.id, s.status from evidence_sources s
         where s.agent_id = $1 and s.skill_id = $2 and s.kind = 'import'
           and exists (select 1 from evidence_refs e where e.source_id = s.id and e.agent_id = s.agent_id)
         order by (s.status = 'pending') desc, s.created_at desc limit 1`,
        [agentId, skillId],
      );
      if (!found.rows[0]) throw new ResearchScopeError("Import at least one example message before starting research.");
      sourceId = found.rows[0].id;
      if (found.rows[0].status === "pending") {
        // Examples added since an earlier run sit in a new source; bring the earlier ones along so the rerun learns from all of them.
        detail.carried = await carryOverImports(tx, agentId, skillId, sourceId);
        // Closing the source keeps later uploads out of a split that is about to be made.
        await tx.query("update evidence_sources set status = 'acquired', updated_at = now() where id = $1 and agent_id = $2 and status = 'pending'", [sourceId, agentId]);
      }
    } else {
      const { connectionId, query, after, before, maxMessages } = scope.source;
      try {
        await resolveGmailConnection(tx, agentId, connectionId);
      } catch (error) {
        if (error instanceof GmailConnectionError) throw new ResearchScopeError(error.message);
        throw error;
      }
      const bounds = { query, after, before, max_messages: maxMessages };
      const created = await tx.query<{ id: string }>(
        "insert into evidence_sources (agent_id, skill_id, kind, connection_id, query, status) values ($1, $2, 'gmail', $3, $4::jsonb, 'pending') returning id",
        [agentId, skillId, connectionId, JSON.stringify(bounds)],
      );
      sourceId = created.rows[0]!.id;
      Object.assign(detail, { connectionId, after, before, maxMessages });
    }

    const { rows } = await tx.query<RunRow>(
      "update research_runs set status = 'acquiring', source_id = $3, error = null, updated_at = now() where id = $1 and agent_id = $2 returning *, true as newest",
      [runId, agentId, sourceId],
    );
    await enqueueJob(tx, { kind: "research.acquire", agentId, refId: runId, payload: { runId } });
    await audit(tx, { agentId, actor, operation: "research.scope", target: runId, detail: { ...detail, sourceId } });
    return toRun(rows[0]!);
  });
}

export type SubmitAnswersInput = {
  agentId: string;
  skillId: string;
  runId: string;
  /** Question id to a choice id or free text, for a question that is open or was answered before. Answers merge over earlier ones. */
  answers: AnswersInput["answers"];
  /** The destinations the owner approves. When non-empty it replaces the run's list; empty keeps it. */
  recipients?: AnswersInput["recipients"];
  actor: string;
};

/**
 * Applies the owner's answers and destinations to a run that is waiting for them (`needs_answers`) or for review
 * (`ready_for_review`): the revision goes up by one, the run returns to `synthesizing`, the skill to `researching`, and a
 * `research.synthesize` job for the new revision is queued. Only the skill's newest run, and one that has not been
 * approved, can take answers. Throws ResearchStateError or ResearchAnswerError (an unknown question, or nothing to submit).
 */
export async function submitAnswers(db: Queryable, input: SubmitAnswersInput): Promise<ResearchRun> {
  const { agentId, skillId, runId, actor } = input;
  const parsed = v.parse(AnswersInput, { answers: input.answers, recipients: input.recipients ?? [] });
  if (Object.keys(parsed.answers).length === 0 && parsed.recipients.length === 0) throw new ResearchAnswerError("Answer at least one question or add a destination.");
  return inTransaction(db, async (tx) => {
    const run = await lockRun(tx, agentId, skillId, runId);
    if (!run.newest) throw new ResearchStateError("A newer research run exists for this skill; answer that one.");
    if (run.status !== "needs_answers" && run.status !== "ready_for_review") {
      throw new ResearchStateError(`The research run is ${run.status}; answers can only be submitted once it asks for them.`);
    }
    const approved = await tx.query("select 1 from skill_versions where research_run_id = $1 and agent_id = $2", [runId, agentId]);
    if (approved.rowCount) throw new ResearchStateError("This run was already approved. Start a new research run to change the manual.");
    // The examples are only kept for a limited time. Writing a manual from none would approve it with no evidence behind it.
    if (run.source_id !== null && (await evidenceCounts(tx, agentId, run.source_id)).total === 0) {
      throw new ResearchStateError("The examples this run read are no longer kept, so your answers cannot be applied to them. Start a new research run.");
    }

    // The questions now open, and any the owner answered before and may change their mind about.
    const known = new Set([...(run.proposal?.questions ?? []).map((question) => question.id), ...Object.keys(run.answers)]);
    const unknown = Object.keys(parsed.answers).filter((id) => !known.has(id));
    if (unknown.length > 0) throw new ResearchAnswerError(`There is no question "${unknown[0]}" to answer.`);

    const recipients: Recipient[] = parsed.recipients.length > 0 ? parsed.recipients.map((recipient) => ({ ...recipient, source: "owner" as const })) : run.recipients;
    const revision = run.revision + 1;
    const { rows } = await tx.query<RunRow>(
      `update research_runs set revision = $3, status = 'synthesizing', answers = $4::jsonb, recipients = $5::jsonb, question_log = $6::jsonb, error = null, updated_at = now()
       where id = $1 and agent_id = $2 returning *, true as newest`,
      [runId, agentId, revision, JSON.stringify({ ...run.answers, ...parsed.answers }), JSON.stringify(recipients), JSON.stringify(askedQuestions(run))],
    );
    await transitionAuthoring(tx, agentId, skillId, "researching");
    if (run.source_id !== null) await retainEvidence(tx, agentId, run.source_id);
    await enqueueJob(tx, { kind: "research.synthesize", agentId, refId: `${runId}:${revision}`, payload: { runId, revision } });
    await audit(tx, {
      agentId,
      actor,
      operation: "research.answers",
      target: runId,
      detail: { revision, answered: Object.keys(parsed.answers), recipients: recipients.map((recipient) => recipient.id) },
    });
    return toRun(rows[0]!);
  });
}

export type CancelResearchInput = { agentId: string; skillId: string; runId: string; actor: string };

/**
 * Cancels a run that is still working or waiting for its scope, and its queued and leased jobs. A stage that is still
 * running finishes into nothing: its handler finds the run cancelled and writes no result. A run that already asked
 * for answers or reached review is not cancelled; start a new run instead. Cancelling a cancelled run changes nothing.
 */
export async function cancelResearch(db: Queryable, input: CancelResearchInput): Promise<ResearchRun> {
  const { agentId, skillId, runId, actor } = input;
  return inTransaction(db, async (tx) => {
    const run = await lockRun(tx, agentId, skillId, runId);
    if (run.status === "cancelled") return toRun(run);
    if (!IN_FLIGHT.includes(run.status)) throw new ResearchStateError(`The research run is ${run.status}; only a run that is still working can be cancelled.`);
    const { rows } = await tx.query<RunRow>("update research_runs set status = 'cancelled', updated_at = now() where id = $1 and agent_id = $2 returning *, true as newest", [runId, agentId]);
    await cancelRunJobs(tx, agentId, runId);
    await audit(tx, { agentId, actor, operation: "research.cancel", target: runId, detail: { from: run.status } });
    return toRun(rows[0]!);
  });
}

/**
 * Fails the in-flight runs of a revoked connection, which revokeConnection reports (their acquire jobs were cancelled and
 * will never finish). Returns how many runs were failed.
 */
export async function settleRevokedRuns(db: Queryable, agentId: string, runIds: readonly string[], actor: string): Promise<number> {
  let settled = 0;
  for (const runId of runIds.filter(isUuid)) {
    if (await failRun(db, agentId, runId, "The Gmail connection was revoked, so research stopped.", { actor })) settled++;
  }
  return settled;
}

/** The research job kinds, each with the run statuses in which it is the job that moves the run on. */
const WORKING_STATUSES: Readonly<Record<keyof ResearchHandlers, readonly ResearchStatus[]>> = {
  "research.interpret": ["queued", "interpreting"],
  "research.acquire": ["acquiring"],
  "research.evidence": ["researching"],
  "research.synthesize": ["synthesizing"],
};

const isResearchKind = (kind: string): kind is keyof ResearchHandlers => Object.hasOwn(WORKING_STATUSES, kind);

/** What a research job does, in the words the owner reads when its failure stops the run. */
function stepLabel(kind: keyof ResearchHandlers, payload: unknown): string {
  switch (kind) {
    case "research.interpret":
      return "Understanding the goal";
    case "research.acquire":
      return "Reading the mail";
    case "research.synthesize":
      return "Writing the manual";
    case "research.evidence": {
      const batch = (payload as { batchIndex?: unknown } | null)?.batchIndex;
      return typeof batch === "number" && Number.isInteger(batch) && batch >= 0 ? `Researching batch ${batch + 1}` : "Researching the examples";
    }
  }
}

const stoppedBecause = (kind: keyof ResearchHandlers, payload: unknown): string =>
  `${stepLabel(kind, payload)} could not be completed, so research stopped. Start the research again.`;

/**
 * Fails the run of a research job that failed for good (a permanent error, or the last attempt used up), with a reason
 * the owner can read; the handlers fail their run themselves only for a stage failure they return, never for an error they
 * throw. Touches the run only while it is in a status this kind of job works on (and, for a synthesis, at the job's
 * revision), so a late failure of an older job never fails a run that has moved on. Other kinds of job do nothing.
 * Returns whether a run was failed.
 */
export async function failRunOfFailedJob(db: Queryable, job: Pick<Job, "agentId" | "kind" | "payload">): Promise<boolean> {
  if (!isResearchKind(job.kind)) return false;
  const payload = job.payload as { runId?: unknown; revision?: unknown } | null;
  if (typeof payload?.runId !== "string" || !isUuid(payload.runId)) return false;
  const revision = job.kind === "research.synthesize" && typeof payload.revision === "number" ? payload.revision : undefined;
  if (job.kind === "research.synthesize" && revision === undefined) return false;
  return failRun(db, job.agentId, payload.runId, stoppedBecause(job.kind, job.payload), {
    actor: "worker",
    statuses: WORKING_STATUSES[job.kind],
    ...(revision === undefined ? {} : { revision }),
  });
}

/**
 * Fails the runs that nothing will ever move on: a run working (not waiting for the owner) with no queued or leased
 * research job left and a research job of its current step that failed for good. This is what is left when a job's
 * lease ran out on its last attempt (the queue fails it without the worker settling anything) or when the worker could
 * not record the failure of its run. Returns how many runs were failed.
 */
export async function failStalledRuns(db: Queryable, options: { limit?: number } = {}): Promise<number> {
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer.");
  const { rows } = await db.query<{ agent_id: string; run_id: string; kind: keyof ResearchHandlers; payload: unknown; revision: number }>(
    `select r.agent_id, r.id as run_id, r.revision, f.kind, f.payload
     from research_runs r
     join lateral (
       select j.kind, j.payload from jobs j
       where j.agent_id = r.agent_id and j.kind like 'research.%' and j.status = 'failed' and j.payload ->> 'runId' = r.id::text
         and case j.kind
               when 'research.interpret' then r.status in ('queued', 'interpreting')
               when 'research.acquire' then r.status = 'acquiring'
               when 'research.evidence' then r.status = 'researching'
               when 'research.synthesize' then r.status = 'synthesizing' and j.payload ->> 'revision' = r.revision::text
               else false
             end
       order by j.updated_at desc
       limit 1
     ) f on true
     where r.status in ('queued', 'interpreting', 'acquiring', 'researching', 'synthesizing')
       and not exists (
         select 1 from jobs a
         where a.agent_id = r.agent_id and a.kind like 'research.%' and a.status in ('queued', 'leased') and a.payload ->> 'runId' = r.id::text
       )
     order by r.updated_at
     limit $1`,
    [limit],
  );
  let failed = 0;
  for (const row of rows) {
    if (await failRunOfFailedJob(db, { agentId: row.agent_id, kind: row.kind, payload: row.payload })) failed++;
  }
  return failed;
}

/** Cancels the queued and leased research jobs of a run, except `keep`. */
async function cancelRunJobs(tx: Queryable, agentId: string, runId: string, keep?: string): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `select id from jobs where agent_id = $1 and kind like 'research.%' and payload ->> 'runId' = $2 and status in ('queued', 'leased') and id <> coalesce($3::uuid, '00000000-0000-0000-0000-000000000000')`,
    [agentId, runId, keep ?? null],
  );
  if (rows.length > 0) await cancelJobs(tx, { jobIds: rows.map((row) => row.id) });
}

/**
 * Marks a run failed with a readable reason and cancels its other jobs. False when the run is not in flight any more, or,
 * with `statuses` or `revision`, not in one of those statuses or at that revision.
 */
async function failRun(
  db: Queryable,
  agentId: string,
  runId: string,
  reason: string,
  options: { actor?: string; keepJob?: string; statuses?: readonly ResearchStatus[]; revision?: number } = {},
): Promise<boolean> {
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ status: string }>(
      `update research_runs set status = 'failed', error = $3, updated_at = now()
       where id = $1 and agent_id = $2 and status = any($4::text[]) and ($5::int is null or revision = $5) returning status`,
      [runId, agentId, cut(reason), options.statuses ?? IN_FLIGHT, options.revision ?? null],
    );
    if (!rows[0]) return false;
    await cancelRunJobs(tx, agentId, runId, options.keepJob);
    await audit(tx, { agentId, actor: options.actor ?? "worker", operation: "research.fail", target: runId, detail: { reason: cut(reason) } });
    return true;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Job handlers

/**
 * The outcome of a handler: `done` completes the job, `retry` asks the worker to run it again after a backoff. A handler
 * returns `done` after it has failed its run for good, so the failure lives on the run (`error`), not in the job. An
 * unexpected error (a database failure) is thrown, and the worker should settle the job like a `retry`; when that job
 * then fails for good (a permanent error, or no attempts left) the worker fails the run with failRunOfFailedJob, and
 * failStalledRuns catches what it could not (a lease that ran out on the last attempt).
 */
/** What a research handler may be told besides its job: a signal that aborts when the job's lease is gone (cancelled or taken over). */
export type ResearchContext = { signal?: AbortSignal };

export type ResearchHandler = (db: Queryable, job: Job, context?: ResearchContext) => Promise<"done" | "retry">;

export type ResearchHandlers = {
  "research.interpret": ResearchHandler;
  "research.acquire": ResearchHandler;
  "research.evidence": ResearchHandler;
  "research.synthesize": ResearchHandler;
};

export type ResearchDeps = {
  stages: PlatformStages;
  /** The Gmail reader for a connection (the platform wires Composio here; tests pass a fake). */
  gmailFor: (connection: Connection) => GmailEvidenceSource;
};

const isFinalAttempt = (job: Job): boolean => job.attempts >= job.maxAttempts;

/**
 * The four research job handlers. Each takes the database and the leased job, never throws for an expected failure,
 * and returns `done` or `retry`. A stage or source failure returns `retry` until the job has used its attempts and then
 * fails the run; a run that was cancelled or superseded meanwhile ends the job quietly with `done`.
 */
export function createResearchHandlers(deps: ResearchDeps): ResearchHandlers {
  return {
    "research.interpret": (db, job, context) => interpret(db, job, deps, context),
    "research.acquire": (db, job, context) => acquire(db, job, deps, context),
    "research.evidence": (db, job, context) => researchBatch(db, job, deps, context),
    "research.synthesize": (db, job, context) => synthesize(db, job, deps, context),
  };
}

/** A failed stage: finish quietly if the run moved on, retry while attempts remain, otherwise fail the run. */
async function stageFailed(db: Queryable, job: Job, runId: string, expect: readonly ResearchStatus[], what: string, result: Extract<StageResult<unknown>, { ok: false }>): Promise<"done" | "retry"> {
  if (!(await isWorking(db, job.agentId, runId, expect))) return "done";
  if (!isFinalAttempt(job)) return "retry";
  await failRun(db, job.agentId, runId, `${what} failed (${result.reason}). ${result.detail}`.trim(), { keepJob: job.id });
  return "done";
}

/** True while the run is the skill's newest and in one of `statuses`. */
async function isWorking(db: Queryable, agentId: string, runId: string, statuses: readonly ResearchStatus[]): Promise<boolean> {
  const { rows } = await db.query<{ status: ResearchStatus; newest: boolean }>(`${SELECT_RUN} where r.id = $1 and r.agent_id = $2`, [runId, agentId]);
  return rows[0] !== undefined && rows[0].newest && statuses.includes(rows[0].status);
}

// -- interpret ---------------------------------------------------------------------------------------------------

async function interpret(db: Queryable, job: Job, deps: ResearchDeps, context: ResearchContext = {}): Promise<"done" | "retry"> {
  const { runId } = parseJobPayload("research.interpret", job.payload);
  const agentId = job.agentId;
  const claimed = await db.query<{ skill_id: string }>(
    `update research_runs r set status = 'interpreting', updated_at = now()
     where r.id = $1 and r.agent_id = $2 and r.status in ('queued', 'interpreting') and ${NEWEST_SQL}
     returning r.skill_id`,
    [runId, agentId],
  );
  const skillId = claimed.rows[0]?.skill_id;
  if (skillId === undefined) return "done";
  const skill = await getSkill(db, agentId, skillId);
  if (skill === null) return "done";
  if (context.signal?.aborted) return "done"; // The lease is gone (the run was cancelled, or another worker has the job): no model call.

  const result = await deps.stages.interpret({
    scope: { agentId, skillId, jobId: job.id },
    runId,
    title: skill.title,
    goal: skill.goal,
    ...(skill.intent.narration === undefined ? {} : { narration: skill.intent.narration }),
    // What the agent remembers about the owner: context for the brief, never authority (docs/platform/PERSONAL_LAYER.md).
    ...(await interpretOwnerContext(db, agentId, skillId)),
  });
  if (!result.ok) return stageFailed(db, job, runId, ["interpreting"], "Understanding the goal", result);

  const brief = v.safeParse(GoalBrief, result.value);
  if (!brief.success) return stageFailed(db, job, runId, ["interpreting"], "Understanding the goal", { ok: false, reason: "invalid_result", detail: "The brief was not valid." });
  await db.query(
    `update research_runs r set brief = $3::jsonb, status = 'awaiting_scope', updated_at = now()
     where r.id = $1 and r.agent_id = $2 and r.status = 'interpreting' and ${NEWEST_SQL}`,
    [runId, agentId, JSON.stringify(brief.output)],
  );
  return "done";
}

// -- acquire -----------------------------------------------------------------------------------------------------

async function acquire(db: Queryable, job: Job, deps: ResearchDeps, _context: ResearchContext = {}): Promise<"done" | "retry"> {
  const { runId } = parseJobPayload("research.acquire", job.payload);
  const agentId = job.agentId;
  const { rows } = await db.query<RunRow>(`${SELECT_RUN} where r.id = $1 and r.agent_id = $2`, [runId, agentId]);
  const run = rows[0];
  if (!run || !run.newest || run.status !== "acquiring") return "done";
  const fail = async (reason: string) => {
    await failRun(db, agentId, runId, reason, { keepJob: job.id });
    return "done" as const;
  };
  if (run.source_id === null) return fail("The research run has no evidence source.");
  const source = (await db.query<{ kind: string; connection_id: string | null; query: unknown }>("select kind, connection_id, query from evidence_sources where id = $1 and agent_id = $2", [run.source_id, agentId])).rows[0];
  if (!source) return fail("The evidence source is missing.");

  try {
    if (source.kind === "gmail") {
      const bounds = v.safeParse(GmailBoundsSchema, source.query);
      if (!bounds.success || source.connection_id === null) return await fail("The Gmail search bounds are not valid.");
      const connection = await resolveGmailConnection(db, agentId, source.connection_id);
      await acquireFromGmail(db, {
        agentId,
        runId,
        sourceId: run.source_id,
        gmail: deps.gmailFor(connection),
        bounds: { query: bounds.output.query, after: bounds.output.after, before: bounds.output.before, maxMessages: bounds.output.max_messages },
      });
    }
  } catch (error) {
    if (error instanceof GmailAcquireError && error.changed) return "done";
    if (mayRetry(error) && !isFinalAttempt(job)) return "retry";
    return fail(`Reading mail failed: ${ownerMessage(error)}`);
  }

  const split = await assignCohorts(db, agentId, run.source_id);
  if (split.train === 0) return fail("No usable messages were found for this source. Widen the search or import more examples.");
  const batches = await trainBatches(db, agentId, { sourceId: run.source_id });
  const plan = batches.map((batch) => batch.map((item) => item.id));

  await inTransaction(db, async (tx) => {
    const { rows: moved } = await tx.query(
      `update research_runs r set status = 'researching', findings = $3::jsonb, error = null, updated_at = now()
       where r.id = $1 and r.agent_id = $2 and r.status = 'acquiring' and ${NEWEST_SQL} returning r.id`,
      [runId, agentId, JSON.stringify({ plan, batches: {} } satisfies FindingsDoc)],
    );
    if (moved.length === 0) return;
    for (let batchIndex = 0; batchIndex < Math.min(EVIDENCE_CONCURRENCY, plan.length); batchIndex++) {
      await enqueueBatch(tx, agentId, runId, batchIndex, plan[batchIndex]!);
    }
    await audit(tx, { agentId, actor: "worker", operation: "research.acquired", target: runId, detail: { threads: split.threads, train: split.train, holdout: split.holdout, batches: plan.length } });
  });
  return "done";
}

/** The message of an error that was written for the owner; anything else is not shown, since it may be an internal failure. */
function ownerMessage(error: unknown): string {
  const safe = error instanceof GmailAccessError || error instanceof GmailConnectionError || error instanceof GmailAcquireError || error instanceof ComposioError || error instanceof RangeError;
  return safe ? error.message : "an unexpected error occurred.";
}

function enqueueBatch(tx: Queryable, agentId: string, runId: string, batchIndex: number, evidenceIds: string[]) {
  return enqueueJob(tx, { kind: "research.evidence", agentId, refId: `${runId}:${batchIndex}`, payload: { runId, batchIndex, evidenceIds } });
}

// -- evidence ----------------------------------------------------------------------------------------------------

async function researchBatch(db: Queryable, job: Job, deps: ResearchDeps, context: ResearchContext = {}): Promise<"done" | "retry"> {
  const { runId, batchIndex, evidenceIds } = parseJobPayload("research.evidence", job.payload);
  const agentId = job.agentId;
  const { rows } = await db.query<RunRow>(`${SELECT_RUN} where r.id = $1 and r.agent_id = $2`, [runId, agentId]);
  const run = rows[0];
  if (!run || !run.newest || run.status !== "researching" || run.brief === null || run.source_id === null) return "done";

  // A retry after the findings were stored only has to finish the bookkeeping.
  if (run.findings?.batches?.[String(batchIndex)] === undefined) {
    const items = await trainItemsById(db, agentId, { sourceId: run.source_id }, evidenceIds);
    if (items.length !== evidenceIds.length) {
      await failRun(db, agentId, runId, `Evidence for batch ${batchIndex + 1} is no longer available. Start the research again.`, { keepJob: job.id });
      return "done";
    }
    if (context.signal?.aborted) return "done";
    const snapshot = await attachmentSnapshot(db, agentId, { stage: "research", skillId: run.skill_id });
    const input: EvidenceBatchInput = {
      scope: { agentId, skillId: run.skill_id, jobId: job.id },
      runId,
      batchId: `${runId}:${batchIndex}`,
      brief: run.brief,
      items,
      attachments: snapshot,
    };
    const result = await deps.stages.researchBatch(input);
    if (!result.ok) return stageFailed(db, job, runId, ["researching"], `Researching batch ${batchIndex + 1}`, result);
    const findings = v.safeParse(EvidenceFindings, result.value);
    if (!findings.success || !citesOnly(findings.output, new Set(evidenceIds))) {
      return stageFailed(db, job, runId, ["researching"], `Researching batch ${batchIndex + 1}`, { ok: false, reason: "invalid_result", detail: "The findings were not valid or cited evidence outside the batch." });
    }
    return recordBatch(db, agentId, runId, batchIndex, findings.output);
  }
  return recordBatch(db, agentId, runId, batchIndex, null);
}

function citesOnly(findings: EvidenceFindings, allowed: ReadonlySet<string>): boolean {
  return [...findings.patterns, ...findings.exceptions, ...findings.gaps].every((finding) =>
    [...finding.evidenceIds, ...finding.counterexampleIds].every((id) => allowed.has(id)),
  );
}

type BatchProgress = { done: number; expected: number; plan: string[][]; revision: number };

/**
 * Stores one batch's findings (or, with null, only re-checks progress), starts the batch that this one frees a slot for,
 * and, once every batch has findings, moves the run to `synthesizing` and queues revision 1's synthesis, exactly once.
 */
async function recordBatch(db: Queryable, agentId: string, runId: string, batchIndex: number, findings: EvidenceFindings | null): Promise<"done"> {
  await inTransaction(db, async (tx) => {
    const progress = `(select count(*) from jsonb_object_keys(r.findings -> 'batches'))::int as done, jsonb_array_length(r.findings -> 'plan') as expected, r.findings -> 'plan' as plan, r.revision`;
    const { rows } =
      findings === null
        ? await tx.query<BatchProgress>(
            `select ${progress} from research_runs r where r.id = $1 and r.agent_id = $2 and r.status = 'researching' and ${NEWEST_SQL} for update`,
            [runId, agentId],
          )
        : await tx.query<BatchProgress>(
            `update research_runs r set findings = jsonb_set(coalesce(r.findings, '{}'::jsonb), array['batches', $3::text], $4::jsonb, true), updated_at = now()
             where r.id = $1 and r.agent_id = $2 and r.status = 'researching' and ${NEWEST_SQL}
             returning ${progress}`,
            [runId, agentId, String(batchIndex), JSON.stringify(findings)],
          );
    const state = rows[0];
    if (!state) return; // The run was cancelled or superseded: the late result is dropped.

    const following = state.plan[batchIndex + EVIDENCE_CONCURRENCY];
    if (following !== undefined) await enqueueBatch(tx, agentId, runId, batchIndex + EVIDENCE_CONCURRENCY, following);

    if (state.done >= state.expected) {
      const moved = await tx.query("update research_runs set status = 'synthesizing', updated_at = now() where id = $1 and agent_id = $2 and status = 'researching'", [runId, agentId]);
      if (moved.rowCount === 1) {
        await enqueueJob(tx, { kind: "research.synthesize", agentId, refId: `${runId}:${state.revision}`, payload: { runId, revision: state.revision } });
      }
    }
  });
  return "done";
}

// -- synthesize --------------------------------------------------------------------------------------------------

async function synthesize(db: Queryable, job: Job, deps: ResearchDeps, context: ResearchContext = {}): Promise<"done" | "retry"> {
  const { runId, revision } = parseJobPayload("research.synthesize", job.payload);
  const agentId = job.agentId;
  const { rows } = await db.query<RunRow>(`${SELECT_RUN} where r.id = $1 and r.agent_id = $2`, [runId, agentId]);
  const run = rows[0];
  if (!run || !run.newest || run.revision !== revision || run.source_id === null) return "done";
  // A run leaves `synthesizing` only when its replay is stored (or it fails or is cancelled), so any other status means
  // this delivery is stale or the revision is already finished.
  if (run.status !== "synthesizing") return "done";

  if (context.signal?.aborted) return "done";
  // A retry after the proposal was stored only has to replay it; the stage is not asked to write the manual again.
  if (run.metrics.proposed !== revision) {
    const stored = await runSynthesis(db, job, deps, run);
    if (stored !== "stored") return stored;
  }
  return replayProposal(db, job, deps, runId, revision, context);
}

async function runSynthesis(db: Queryable, job: Job, deps: ResearchDeps, run: RunRow): Promise<"stored" | "done" | "retry"> {
  const agentId = job.agentId;
  const sourceId = run.source_id!;
  if (run.brief === null) {
    await failRun(db, agentId, run.id, "The research run has no brief.", { keepJob: job.id });
    return "done";
  }
  const index = await evidenceIndex(db, agentId, { sourceId });
  if (index.length === 0) {
    await failRun(db, agentId, run.id, "The examples this run read are no longer kept, so the manual cannot be written from them. Start a new research run.", { keepJob: job.id });
    return "done";
  }
  const counts = await evidenceCounts(db, agentId, sourceId);
  const labelled = index.filter((entry) => entry.observed.action !== null && AUTHORITATIVE_BASES.includes(entry.observed.basis)).length;
  const excluded = (await db.query<{ excluded: unknown }>("select counters -> 'excluded' as excluded from evidence_sources where id = $1 and agent_id = $2", [sourceId, agentId])).rows[0]?.excluded;
  const snapshot = await attachmentSnapshot(db, agentId, { stage: "synthesis", skillId: run.skill_id });
  const skill = await getSkill(db, agentId, run.skill_id);

  const batches = run.findings?.batches ?? {};
  const findings = Object.keys(batches)
    .sort((a, b) => Number(a) - Number(b))
    .map((key) => v.parse(EvidenceFindings, batches[key]));
  const input: SynthesisInput = {
    scope: { agentId, skillId: run.skill_id, jobId: job.id },
    runId: run.id,
    revision: run.revision,
    brief: run.brief,
    findings,
    evidenceIndex: index.map((entry) => ({ id: entry.id, subject: entry.subject, from: entry.from, observed: entry.observed })),
    coverage: { acquired: counts.total, eligible: index.length, labelled, unmatched: index.length - labelled, excluded: typeof excluded === "number" ? excluded : 0 },
    // Every question the owner has been asked, with its trade-off and choices, so an answer that arrives as a bare choice id
    // is still read next to what it answered. The rules of the manual being revised let the model change only what an answer needs.
    previousQuestions: askedQuestions(run).map((question) => ({
      id: question.id,
      prompt: question.prompt,
      tradeoff: question.tradeoff,
      choices: question.choices.map((choice) => ({ id: choice.id, label: choice.label })),
    })),
    previousRules: (run.proposal?.rules ?? []).map((rule) => ({ id: rule.id, priority: rule.priority, action: rule.action, ...(rule.recipientId === undefined ? {} : { recipientId: rule.recipientId }) })),
    answers: run.answers,
    recipients: run.recipients,
    // The goal as the owner wrote it for this skill: an address in it may be proposed as theirs (manualProblem checks it word for word).
    ...(skill === null ? {} : { goal: { text: skill.goal, ...(skill.intent.narration === undefined ? {} : { narration: skill.intent.narration }) } }),
    attachments: snapshot,
    // What the agent remembers about the owner, and the ids of the memory entries and earlier skills it shows, frozen with the
    // attempt: a question may say it remembered only what is in them (manualProblem). Context for the questions, never authority.
    ...(await synthesisOwnerContext(db, agentId, run.skill_id)),
  };
  const result = await deps.stages.synthesize(input);
  if (!result.ok) return stageFailed(db, job, run.id, ["synthesizing"], "Writing the manual", result);

  const proposal = v.safeParse(ManualProposal, result.value);
  if (!proposal.success || !citesTraining(proposal.output, new Set(index.map((entry) => entry.id)))) {
    return stageFailed(db, job, run.id, ["synthesizing"], "Writing the manual", { ok: false, reason: "invalid_result", detail: "The manual was not valid or cited evidence it was not given." });
  }
  // The evidence base the owner sees beside the rules is what the platform counted, never what the stage reported. A question that says
  // it remembered an answer keeps its preselected choice only when the source it cites supports it, and its note is written here from
  // that source, not by the model: a preselected answer is a statement about what the owner said (owner/remembered.ts).
  const manual: ManualProposal = { ...proposal.output, coverage: input.coverage, questions: settleRemembered(input.owner, proposal.output.questions, input.goal) };

  // The proposal is stored for the replay to read, but not published: the run stays `synthesizing` until the replay is stored.
  const { rowCount } = await db.query(
    `update research_runs r set proposal = $3::jsonb, metrics = jsonb_build_object('proposed', r.revision), attachment_revision = $5, error = null, updated_at = now()
     where r.id = $1 and r.agent_id = $2 and r.status = 'synthesizing' and r.revision = $4 and ${NEWEST_SQL}`,
    [run.id, agentId, JSON.stringify(manual), run.revision, snapshot.agentRevision],
  );
  return rowCount === 1 ? "stored" : "done";
}

/** Thrown inside the publishing transaction to roll it back when the skill no longer accepts the result. */
class StaleResult extends Error {}

/** Every evidence id a proposal cites must be training evidence the stage was given. */
function citesTraining(proposal: ManualProposal, allowed: ReadonlySet<string>): boolean {
  const cited = [
    ...proposal.rules.flatMap((rule) => [...rule.evidenceIds, ...rule.counterexampleIds]),
    ...proposal.categories.flatMap((category) => category.examples),
  ];
  return cited.every((id) => allowed.has(id));
}

/**
 * Replays the stored proposal on the held-out evidence, then publishes it: in one write the run takes the replay metrics
 * and moves to `needs_answers` (the proposal has questions) or `ready_for_review`, and the skill follows. If the replay
 * cannot be completed by the job's last attempt, the manual is not published and the run fails with a readable reason.
 */
async function replayProposal(db: Queryable, job: Job, deps: ResearchDeps, runId: string, revision: number, context: ResearchContext = {}): Promise<"done" | "retry"> {
  const agentId = job.agentId;
  let replay: Record<string, unknown>;
  // A run that was cancelled or superseded while its held-out messages were being replayed stops asking the classifier and writes nothing.
  const stillWanted = () => isWorking(db, agentId, runId, ["synthesizing"]);
  const watch = context.signal === undefined ? { stillWanted } : { stillWanted, signal: context.signal };
  try {
    await freshSimulation(db, { agentId, runId, stages: deps.stages, jobId: job.id, ...watch });
    const result = await policyReplay(db, { agentId, runId, ...watch });
    replay = { revision, repeatable: result.repeatable, unstable: result.unstable, ...result.metrics };
  } catch (error) {
    if (!isReplayFailure(error) && !(error instanceof ReplayInterruptedError)) throw error;
    if (!(await isWorking(db, agentId, runId, ["synthesizing"]))) return "done"; // Cancelled meanwhile: nothing to retry.
    if (!isFinalAttempt(job)) return "retry";
    await failRun(db, agentId, runId, "The manual could not be checked against the held-out messages, so it was not published. Start the research again.", { keepJob: job.id });
    return "done";
  }

  await inTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ skill_id: string; status: ResearchStatus; rules: number; questions: number }>(
      `update research_runs r
         set metrics = jsonb_build_object('replay', $3::jsonb),
             status = case when jsonb_array_length(r.proposal -> 'questions') > 0 then 'needs_answers' else 'ready_for_review' end,
             updated_at = now()
       where r.id = $1 and r.agent_id = $2 and r.status = 'synthesizing' and r.revision = $4 and r.metrics ->> 'proposed' = $4::text and ${NEWEST_SQL}
       returning r.skill_id, r.status, jsonb_array_length(r.proposal -> 'rules')::int as rules, jsonb_array_length(r.proposal -> 'questions')::int as questions`,
      [runId, agentId, JSON.stringify(replay), revision],
    );
    const published = rows[0];
    if (!published) return; // Cancelled or superseded meanwhile: the late replay is dropped.
    try {
      await transitionAuthoring(tx, agentId, published.skill_id, published.status === "needs_answers" ? "needs_answers" : "ready_for_review");
    } catch (error) {
      if (error instanceof AuthoringTransitionError) throw new StaleResult();
      throw error;
    }
    await audit(tx, { agentId, actor: "worker", operation: "research.proposal", target: runId, detail: { revision, status: published.status, rules: published.rules, questions: published.questions } });
  }).catch((error: unknown) => {
    if (!(error instanceof StaleResult)) throw error;
  });
  return "done";
}

/** Replay failures that say the work cannot proceed (the proposal or evidence is unusable), as opposed to bugs. */
const isReplayFailure = (error: unknown): boolean =>
  error instanceof ReplayError || error instanceof CohortsNotAssignedError || error instanceof EvidenceSourceNotFoundError;

/** Replay metrics as stored on a run, for readers of `ResearchRun.metrics`. */
export type StoredReplayMetrics = { revision: number; repeatable: boolean; unstable: string[] } & ReplayMetrics;
