// The operator's read-only measurements of the platform (docs/platform/ARCHITECTURE.md, "Measurement"): how long a decision
// takes from the moment mail arrived, how much of the mail is reviewed, how sends went, how often the model fails, and what
// a research run costs. It reads counts, times and cost only, never mail text, and writes nothing. It is the numbers the
// plan's performance gate asks for, so the pilot review can state them instead of reconstructing them.
import type { Queryable } from "./db";

/** Decision latency above this, at the 95th percentile, is an alert (the plan's target: 60 seconds from accepted event to decision). */
export const DECISION_P95_TARGET_SECONDS = 60;

export type PlatformReport = {
  /** The window every figure covers, in days. */
  days: number;
  decisions: {
    total: number;
    /** Seconds from the mail being received to its decision being recorded. Null with no decisions. */
    latencySeconds: { p50: number | null; p95: number | null; max: number | null };
    /** Decisions by mode and action: how much is forwarded, reviewed, skipped. */
    byModeAndAction: Record<string, number>;
    /** Review decisions over all decisions, per mode. */
    reviewRate: Record<string, number | null>;
    /** Decisions the platform wrote itself because the decision job failed (`decide_failed`). */
    decideFailed: number;
  };
  inbound: {
    /** Messages stored by status. A redelivery of the same message is deduplicated before it is stored, so duplicates are not counted here. */
    byStatus: Record<string, number>;
    /** The same message ID with different content: stored as a conflict for a person to read. */
    duplicateConflicts: number;
  };
  sends: {
    effectsByStatus: Record<string, number>;
    attemptsByStatus: Record<string, number>;
    /** Sends whose outcome is unknown and need a person. */
    unknown: number;
  };
  model: {
    /** Per stage: attempts by outcome and the share that failed. */
    stages: Record<string, { settled: number; failed: number; failureRate: number | null; tokens: number; costUsd: number; turns: number }>;
  };
  research: {
    runs: number;
    /** Estimated model cost of the research runs that started in the window, in US dollars; null when none recorded any usage. */
    costPerRunUsd: { average: number | null; max: number | null };
  };
  /** What needs attention now, in a sentence each. Empty when everything is within its target. */
  alerts: string[];
};

type Pair = { key: string; n: number };

const toRecord = (rows: Pair[]): Record<string, number> => Object.fromEntries(rows.map((row) => [row.key, row.n]));
const round = (value: number | null, places = 3): number | null => (value === null ? null : Math.round(value * 10 ** places) / 10 ** places);
const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000);

/** Builds the report for the last `days` days (1 to 365). Pure reads. */
export async function platformReport(db: Queryable, options: { days?: number } = {}): Promise<PlatformReport> {
  const days = options.days ?? 7;
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new RangeError("days must be an integer from 1 to 365.");
  const since = `now() - ${days} * interval '1 day'`;

  const latency = await db.query<{ total: number; p50: number | null; p95: number | null; max: number | null }>(
    `select count(*)::int as total,
            percentile_cont(0.5) within group (order by extract(epoch from (d.created_at - e.received_at)))::float8 as p50,
            percentile_cont(0.95) within group (order by extract(epoch from (d.created_at - e.received_at)))::float8 as p95,
            max(extract(epoch from (d.created_at - e.received_at)))::float8 as max
     from decisions d join inbound_events e on e.id = d.event_id
     where d.created_at > ${since}`,
  );
  const byAction = await db.query<Pair>(`select d.mode || ':' || d.action as key, count(*)::int as n from decisions d where d.created_at > ${since} group by 1`);
  const failedDecisions = await db.query<{ n: number }>(`select count(*)::int as n from decisions d where d.created_at > ${since} and d.reason = 'decide_failed'`);
  const inbound = await db.query<Pair>(`select status as key, count(*)::int as n from inbound_events where received_at > ${since} group by 1`);
  const effects = await db.query<Pair>(`select status as key, count(*)::int as n from outbox_effects where created_at > ${since} group by 1`);
  const attempts = await db.query<Pair>(`select status as key, count(*)::int as n from effect_attempts where started_at > ${since} group by 1`);
  const unknown = await db.query<{ n: number }>("select count(*)::int as n from outbox_effects where status = 'unknown'");
  const stages = await db.query<{ stage: string; settled: number; failed: number; tokens: number; cost: number; turns: number }>(
    `select stage,
            count(*) filter (where status = 'settled')::int as settled,
            count(*) filter (where status = 'failed')::int as failed,
            coalesce(sum((usage ->> 'totalTokens')::float8), 0)::float8 as tokens,
            coalesce(sum((usage ->> 'cost')::float8), 0)::float8 as cost,
            coalesce(sum((usage ->> 'turns')::float8), 0)::float8 as turns
     from stage_attempts where created_at > ${since} group by stage`,
  );
  const runs = await db.query<{ runs: number; average: number | null; max: number | null }>(
    `select count(*)::int as runs, avg(cost)::float8 as average, max(cost)::float8 as max from (
       select r.id, (select sum((a.usage ->> 'cost')::float8) from stage_attempts a join jobs j on j.id = a.job_id and j.agent_id = a.agent_id
                     where j.kind like 'research.%' and j.payload ->> 'runId' = r.id::text and a.usage is not null) as cost
       from research_runs r where r.created_at > ${since}
     ) runs`,
  );
  const stuck = await db.query<{ failed: number; oldest_ms: number | null }>(
    `select (select count(*) from jobs where status = 'failed' and updated_at > ${since})::int as failed,
            (select (extract(epoch from (now() - min(run_after))) * 1000)::float8 from jobs where status = 'queued' and run_after <= now()) as oldest_ms`,
  );

  const modeActions = toRecord(byAction.rows);
  const reviewRate: Record<string, number | null> = {};
  for (const mode of new Set(Object.keys(modeActions).map((key) => key.split(":")[0]!))) {
    const total = Object.entries(modeActions).filter(([key]) => key.startsWith(`${mode}:`)).reduce((sum, [, n]) => sum + n, 0);
    reviewRate[mode] = ratio(modeActions[`${mode}:review`] ?? 0, total);
  }
  const inboundByStatus = toRecord(inbound.rows);
  const stageSummary: PlatformReport["model"]["stages"] = {};
  for (const row of stages.rows) {
    stageSummary[row.stage] = { settled: row.settled, failed: row.failed, failureRate: ratio(row.failed, row.settled + row.failed), tokens: Math.round(row.tokens), costUsd: round(row.cost, 4) ?? 0, turns: Math.round(row.turns) };
  }
  const report: PlatformReport = {
    days,
    decisions: {
      total: latency.rows[0]!.total,
      latencySeconds: { p50: round(latency.rows[0]!.p50), p95: round(latency.rows[0]!.p95), max: round(latency.rows[0]!.max) },
      byModeAndAction: modeActions,
      reviewRate,
      decideFailed: failedDecisions.rows[0]!.n,
    },
    inbound: { byStatus: inboundByStatus, duplicateConflicts: inboundByStatus.duplicate_conflict ?? 0 },
    sends: { effectsByStatus: toRecord(effects.rows), attemptsByStatus: toRecord(attempts.rows), unknown: unknown.rows[0]!.n },
    model: { stages: stageSummary },
    research: { runs: runs.rows[0]!.runs, costPerRunUsd: { average: round(runs.rows[0]!.average, 4), max: round(runs.rows[0]!.max, 4) } },
    alerts: [],
  };
  report.alerts = reportAlerts(report, stuck.rows[0]!);
  return report;
}

/** The alert sentences for a report and the queue's state. Pure. */
export function reportAlerts(report: PlatformReport, queue: { failed: number; oldest_ms: number | null }): string[] {
  const alerts: string[] = [];
  const p95 = report.decisions.latencySeconds.p95;
  if (p95 !== null && p95 > DECISION_P95_TARGET_SECONDS) alerts.push(`Decisions take ${p95} s at the 95th percentile, over the ${DECISION_P95_TARGET_SECONDS} s target.`);
  if (queue.oldest_ms !== null && queue.oldest_ms > DECISION_P95_TARGET_SECONDS * 1000) alerts.push(`The oldest waiting job has waited ${Math.round(queue.oldest_ms / 1000)} s.`);
  if (report.sends.unknown > 0) alerts.push(`${report.sends.unknown} send(s) have an unknown outcome and need a person.`);
  if (report.decisions.decideFailed > 0) alerts.push(`${report.decisions.decideFailed} message(s) could not be decided and were held for review.`);
  if (queue.failed > 0) alerts.push(`${queue.failed} job(s) failed for good in the last ${report.days} day(s).`);
  for (const [stage, figures] of Object.entries(report.model.stages)) {
    if (figures.failureRate !== null && figures.failureRate > 0.2 && figures.settled + figures.failed >= 5) alerts.push(`The ${stage} stage failed ${Math.round(figures.failureRate * 100)}% of its attempts.`);
  }
  return alerts;
}
