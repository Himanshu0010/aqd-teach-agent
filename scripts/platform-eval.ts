// Measures how a skill version does on held-out mail: `npm run platform:eval`.
//
//   npm run platform:eval -- --version <skill version id>   a stored version, over the held-out mail of the run behind it
//   npm run platform:eval -- --corpus a|b                   a synthetic fixture corpus, researched and approved from scratch
//
// It runs the fresh simulation (the classifier decides each held-out message where a category rule could change the
// outcome) and then the policy replay, and prints agreement with what people actually did, forward precision, the review
// rate, and per-rule counts. A version needs AQD_PLATFORM_DATABASE_URL and, unless `--scripted` or `--policy-only`, the
// configured model (PLATFORM_MODEL) for the classifier. The corpus mode needs only the database: it uses a scratch schema and
// the scripted stages (test/fixtures/platform-inbox), so its numbers are reproducible and show what the policy and the
// replay do with a manual a careful analyst would write.
//
// This is an operator tool: given a version id it reads the version's agent from the version itself. It never sends mail,
// and prints evidence ids (and, for a fixture corpus, the made-up subjects), never message text.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { ensurePersonalAgent, getAgent } from "../lib/platform/agents";
import { isUuid } from "../lib/platform/contracts";
import { closePlatformPool, getPlatformPool } from "../lib/platform/db";
import { cancelJobs, enqueueJob } from "../lib/platform/jobs";
import { EVALUATOR_VERSION } from "../lib/platform/policy";
import { freshSimulation, policyReplay, type FreshSimulationResult, type PolicyReplayResult, type ReplayMetrics } from "../lib/platform/replay";
import { confirmScope, getResearchRun, startResearch, submitAnswers } from "../lib/platform/research";
import { approveVersion, createEmailSkill, proposalDigest } from "../lib/platform/skills";
import { importCsv, importEml } from "../lib/platform/sources/import";
import type { PlatformStages } from "../lib/platform/stage-io";
import { startPlatformFlue, stopPlatformFlue } from "../lib/platform/flue";
import { createPlatformStages } from "../lib/platform/stages";
import { FakeTransport } from "../lib/platform/transport/fake";
import { createPlatformWorker, silentLogger } from "../lib/platform/worker";
import { corpusById, type Corpus } from "../test/fixtures/platform-inbox";
import { withScratchSchema } from "../test/fixtures/platform-inbox/scratch-schema";
import { ScriptedStages } from "../test/fixtures/platform-inbox/scripted";
import { settle } from "../test/fixtures/platform-inbox/worker-harness";

const SHARED_ADDRESS = "agent@agents.example.org";

/** The command line asked for something that cannot be done. The message is meant to be read. */
export class EvalUsageError extends Error {
  override name = "EvalUsageError";
}

export type Disagreement = {
  evidenceId: string;
  /** The decision the policy reaches. */
  decided: string;
  /** What people actually did. */
  observed: string;
  /** The subject, for a fixture corpus only. */
  subject?: string;
};

export type EvalReport = {
  /** What was evaluated: `version <id>` or `corpus <id>`. */
  subject: string;
  versionId: string;
  /** What the fresh simulation did; null with `--policy-only`, which only decides again from the classifications already saved. */
  fresh: FreshSimulationResult | null;
  metrics: ReplayMetrics;
  repeatable: boolean;
  unstable: string[];
  disagreements: Disagreement[];
};

export type EvaluateVersionOptions = {
  pool: pg.Pool;
  versionId: string;
  /** Only `classify` is used, and only where a category rule could change an outcome. */
  stages: Pick<PlatformStages, "classify">;
  /** Skip the fresh simulation and decide again from the classifications an earlier one saved. */
  policyOnly?: boolean;
  /** Include each disagreeing message's subject. For synthetic data only. */
  subjects?: boolean;
  subject?: string;
};

type Observed = { action: string | null; destination: string | null; basis: string };

/** Runs the fresh simulation and the policy replay for one approved version, and reads the disagreements. */
export async function evaluateVersion(options: EvaluateVersionOptions): Promise<EvalReport> {
  const { pool, versionId } = options;
  if (!isUuid(versionId)) throw new EvalUsageError("The version id is not a valid id.");
  const owner = await pool.query<{ agent_id: string }>("select agent_id from skill_versions where id = $1", [versionId]);
  const agentId = owner.rows[0]?.agent_id;
  if (agentId === undefined) throw new EvalUsageError("There is no skill version with that id.");

  let fresh: FreshSimulationResult | null = null;
  if (options.policyOnly !== true) {
    // The classify stage records its attempts against a job, so the evaluation holds a cancelled one of its own: nothing leases it.
    const job = await enqueueJob(pool, { kind: "replay.fresh", agentId, refId: `eval:${versionId}:${randomUUID()}`, payload: { versionId } });
    await cancelJobs(pool, { jobIds: [job.id] });
    fresh = await freshSimulation(pool, { agentId, versionId, stages: options.stages, jobId: job.id, sharedAddress: SHARED_ADDRESS });
  }
  const replay: PolicyReplayResult = await policyReplay(pool, { agentId, versionId, sharedAddress: SHARED_ADDRESS });

  const disagreements = await describeDisagreements(pool, agentId, versionId, replay.metrics.disagreements, options.subjects === true);
  return { subject: options.subject ?? `version ${versionId}`, versionId, fresh, metrics: replay.metrics, repeatable: replay.repeatable, unstable: replay.unstable, disagreements };
}

async function describeDisagreements(pool: pg.Pool, agentId: string, versionId: string, ids: readonly string[], subjects: boolean): Promise<Disagreement[]> {
  if (ids.length === 0) return [];
  const { rows } = await pool.query<{ evidence_id: string; predicted: { decision?: { action?: string; ruleId?: string | null; recipient?: string | null } }; expected: Observed; subject: string }>(
    `select i.evidence_id, i.predicted, i.expected, e.subject
     from replay_items i join evidence_refs e on e.id = i.evidence_id and e.agent_id = i.agent_id
     where i.agent_id = $1 and i.version_id = $2 and i.kind = 'policy' and i.evidence_id = any($3::uuid[])
     order by e.received_at`,
    [agentId, versionId, [...ids]],
  );
  return rows.map((row) => ({
    evidenceId: row.evidence_id,
    decided: `${row.predicted.decision?.action ?? "?"}${row.predicted.decision?.recipient ? ` to ${row.predicted.decision.recipient}` : ""}${row.predicted.decision?.ruleId ? ` (${row.predicted.decision.ruleId})` : ""}`,
    observed: `${row.expected.action ?? "unknown"}${row.expected.destination ? ` to ${row.expected.destination}` : ""} [${row.expected.basis}]`,
    ...(subjects ? { subject: row.subject } : {}),
  }));
}

export type EvaluateCorpusOptions = { pool: pg.Pool; corpus: Corpus };

/**
 * Researches a fixture corpus from scratch with the scripted stages (through the real worker, so every handler runs), has its
 * owner answer the questions and approve, and evaluates the approved version.
 */
export async function evaluateCorpus(options: EvaluateCorpusOptions): Promise<EvalReport> {
  const { pool, corpus } = options;
  const stages = new ScriptedStages();
  const worker = createPlatformWorker({
    pool,
    stages,
    transport: new FakeTransport(),
    gmailFor: () => {
      throw new Error("The corpus evaluation does not read Gmail.");
    },
    logger: silentLogger,
    backoffMs: () => 0,
    sharedAddress: SHARED_ADDRESS,
  });
  const agent = await ensurePersonalAgent(pool, `eval-${corpus.id}-${randomUUID().slice(0, 8)}`, `Eval ${corpus.id.toUpperCase()}`);
  const actor = `owner:${agent.ownerId}`;
  const skill = await createEmailSkill(pool, agent.id, { title: corpus.title, goal: corpus.goal, narration: corpus.narration }, actor);
  await importCsv(pool, { agentId: agent.id, skillId: skill.id, csv: corpus.csv, actor });
  if (corpus.eml.length > 0) await importEml(pool, { agentId: agent.id, skillId: skill.id, files: corpus.eml, actor });

  const advance = async (expected: "awaiting_scope" | "needs_answers" | "ready_for_review", runId: string) => {
    await settle(worker);
    const run = (await getResearchRun(pool, agent.id, skill.id, runId))!;
    assert.equal(run.status, expected, `the research run is ${run.status}${run.error ? `: ${run.error}` : ""}`);
    return run;
  };
  const run = await startResearch(pool, { agentId: agent.id, skillId: skill.id, actor });
  await advance("awaiting_scope", run.id);
  await confirmScope(pool, { agentId: agent.id, skillId: skill.id, runId: run.id, scope: { source: { kind: "import" } }, actor });
  await advance("needs_answers", run.id);
  await submitAnswers(pool, { agentId: agent.id, skillId: skill.id, runId: run.id, answers: { ...corpus.answers }, recipients: [corpus.recipient], actor });
  const ready = await advance("ready_for_review", run.id);

  const capability = (await getAgent(pool, agent.id))!.revision;
  const version = await approveVersion(pool, {
    agentId: agent.id,
    skillId: skill.id,
    runId: run.id,
    revision: ready.revision,
    expectedDigest: proposalDigest({ manual: ready.proposal, recipients: ready.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: capability }),
    approvedBy: actor,
    evaluatorVersion: EVALUATOR_VERSION,
  });
  return evaluateVersion({ pool, versionId: version.id, stages, subjects: true, subject: `corpus ${corpus.id} (${corpus.title})` });
}

// ---------------------------------------------------------------------------------------------------------------
// Output

const percent = (rate: number | null) => (rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`);

/** The report, readable. */
export function formatEvalReport(report: EvalReport): string {
  const { metrics } = report;
  const lines = [
    `Evaluation of ${report.subject}`,
    "",
    `  held-out messages        ${metrics.items} (${metrics.labelled} with a known outcome)`,
    `  agreement                ${percent(metrics.agreement.rate)} (${metrics.agreement.agreed} of ${metrics.agreement.compared} known outcomes)`,
    `  forward precision        ${percent(metrics.forwardPrecision.rate)} (${metrics.forwardPrecision.correct} of ${metrics.forwardPrecision.predicted} forwards were what people did; ${metrics.wouldForwardUnlabelled} more have no known outcome)`,
    `  review rate              ${percent(metrics.reviewRate)} (${metrics.wouldReview} review, ${metrics.wouldForward} forward, ${metrics.wouldSkip} skip)`,
    `  repeatable               ${report.repeatable ? "yes" : `no, ${report.unstable.length} decision(s) differed between runs`}`,
  ];
  if (report.fresh !== null) {
    lines.push(`  classifier               ${report.fresh.classified} classified, ${report.fresh.failed} failed, of ${report.fresh.needed} that needed it`);
  } else {
    lines.push(`  classifier               policy only: ${metrics.classification.used} saved classification(s) used, ${metrics.classification.missing} missing`);
  }
  lines.push("", "Per rule (matched / decided)");
  const rules = Object.entries(metrics.perRule).sort((a, b) => b[1].decided - a[1].decided || a[0].localeCompare(b[0]));
  if (rules.length === 0) lines.push("  no rule matched anything");
  for (const [id, counts] of rules) lines.push(`  ${id.padEnd(30)} ${String(counts.matched).padStart(3)} / ${String(counts.decided).padStart(3)}`);
  const undecided = Object.entries(metrics.undecidedBy);
  lines.push("", `Not decided by a rule: ${undecided.length === 0 ? "none" : undecided.map(([reason, n]) => `${reason} ${n}`).join(", ")}`);
  lines.push("", `Disagreements (${report.disagreements.length})`);
  if (report.disagreements.length === 0) lines.push("  none");
  for (const entry of report.disagreements) lines.push(`  ${entry.subject ?? entry.evidenceId}: decided ${entry.decided}; people did ${entry.observed}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Command line

export type EvalArgs = { kind: "help" } | { kind: "version"; versionId: string; policyOnly: boolean; scripted: boolean } | { kind: "corpus"; corpus: Corpus };

const USAGE = `Usage: npm run platform:eval -- (--version <id> | --corpus a|b) [options]

  --version <id>   evaluate a stored skill version over the held-out mail of its research run
  --corpus a|b     evaluate a synthetic fixture corpus, researched from scratch with the scripted stages
  --policy-only    (with --version) decide again from the classifications an earlier run saved; no model
  --scripted       (with --version) classify with the scripted classifier instead of the configured model
  --help           print this text`;

export function parseEvalArgs(argv: readonly string[]): EvalArgs {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    if (flag === "--help" || flag === "-h") return { kind: "help" };
    if (flag === "--policy-only" || flag === "--scripted") {
      switches.add(flag);
      continue;
    }
    if (flag !== "--version" && flag !== "--corpus") throw new EvalUsageError(`Unknown option ${JSON.stringify(flag.slice(0, 40))}.\n\n${USAGE}`);
    const value = argv[++index];
    if (value === undefined || value.startsWith("--")) throw new EvalUsageError(`${flag} needs a value.`);
    if (values.has(flag)) throw new EvalUsageError(`${flag} was given twice.`);
    values.set(flag, value);
  }
  const version = values.get("--version");
  const corpus = values.get("--corpus");
  if ((version === undefined) === (corpus === undefined)) throw new EvalUsageError(`Give exactly one of --version and --corpus.\n\n${USAGE}`);
  if (corpus !== undefined) {
    if (switches.size > 0) throw new EvalUsageError("--policy-only and --scripted go with --version; a corpus always uses the scripted stages.");
    try {
      return { kind: "corpus", corpus: corpusById(corpus) };
    } catch (error) {
      throw new EvalUsageError((error as Error).message);
    }
  }
  if (!isUuid(version)) throw new EvalUsageError("--version needs a skill version id.");
  if (switches.has("--policy-only") && switches.has("--scripted")) throw new EvalUsageError("--policy-only runs no classifier, so --scripted has nothing to do with it.");
  return { kind: "version", versionId: version!, policyOnly: switches.has("--policy-only"), scripted: switches.has("--scripted") };
}

/** Runs the evaluation the arguments ask for and returns the text to print. */
export async function main(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): Promise<string> {
  const args = parseEvalArgs(argv);
  if (args.kind === "help") return USAGE;
  const url = env.AQD_PLATFORM_DATABASE_URL?.trim();
  if (!url) throw new EvalUsageError("AQD_PLATFORM_DATABASE_URL is not set.");

  if (args.kind === "corpus") {
    return formatEvalReport(await withScratchSchema(url, (pool) => evaluateCorpus({ pool, corpus: args.corpus })));
  }
  const pool = getPlatformPool();
  try {
    let stages: Pick<PlatformStages, "classify">;
    if (args.policyOnly || args.scripted) stages = new ScriptedStages();
    else {
      await startPlatformFlue();
      stages = createPlatformStages({ db: pool });
    }
    return formatEvalReport(await evaluateVersion({ pool, versionId: args.versionId, stages, policyOnly: args.policyOnly }));
  } finally {
    await stopPlatformFlue();
    await closePlatformPool();
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (text) => {
      console.log(text);
      process.exit(0);
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(error instanceof EvalUsageError ? 2 : 1);
    },
  );
}
