// `npm run platform:report [-- --days 7] [--json]`: the operator's read-only measurements of the platform database named
// by AQD_PLATFORM_DATABASE_URL: decision latency, review rate, sends, model failure rate, research cost per run, and the
// alerts that follow from them. It reads counts, times and cost only, never mail text, and writes nothing.
import { platformDatabaseUrl } from "../lib/platform/config";
import { closePlatformPool, getPlatformPool } from "../lib/platform/db";
import { platformReport, type PlatformReport } from "../lib/platform/report";

/** The report as lines for a person to read. */
export function formatReport(report: PlatformReport): string {
  const seconds = (value: number | null) => (value === null ? "n/a" : `${value} s`);
  const percent = (value: number | null) => (value === null ? "n/a" : `${Math.round(value * 1000) / 10}%`);
  const dollars = (value: number | null) => (value === null ? "n/a" : `$${value}`);
  const record = (values: Record<string, number>) => (Object.keys(values).length === 0 ? "none" : Object.entries(values).map(([key, n]) => `${key}=${n}`).join(" "));
  const lines = [
    `Platform report, last ${report.days} day(s)`,
    `Decisions: ${report.decisions.total}. Latency from arrival: p50 ${seconds(report.decisions.latencySeconds.p50)}, p95 ${seconds(report.decisions.latencySeconds.p95)}, max ${seconds(report.decisions.latencySeconds.max)}.`,
    `  by mode and action: ${record(report.decisions.byModeAndAction)}`,
    `  review rate: ${Object.entries(report.decisions.reviewRate).map(([mode, rate]) => `${mode} ${percent(rate)}`).join(", ") || "n/a"}. Held because a decision failed: ${report.decisions.decideFailed}.`,
    `Mail stored by status: ${record(report.inbound.byStatus)}. Reused message IDs: ${report.inbound.duplicateConflicts}.`,
    `Sends: effects ${record(report.sends.effectsByStatus)}; attempts ${record(report.sends.attemptsByStatus)}; unknown now ${report.sends.unknown}.`,
    ...Object.entries(report.model.stages).map(
      ([stage, figures]) => `Stage ${stage}: ${figures.settled} settled, ${figures.failed} failed (${percent(figures.failureRate)}), ${figures.turns} model calls, ${figures.tokens} tokens, ${dollars(figures.costUsd)}.`,
    ),
    `Research: ${report.research.runs} run(s). Cost per run: average ${dollars(report.research.costPerRunUsd.average)}, max ${dollars(report.research.costPerRunUsd.max)}.`,
    report.alerts.length === 0 ? "Alerts: none." : `Alerts:\n${report.alerts.map((alert) => `  - ${alert}`).join("\n")}`,
  ];
  return lines.join("\n");
}

/** `--days <n>` and `--json`. Anything else is a usage error. */
export function parseReportArgs(argv: readonly string[]): { days: number; json: boolean } {
  let days = 7;
  let json = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--json") json = true;
    else if (arg === "--days") {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 1 || value > 365) throw new Error("--days must be a whole number from 1 to 365.");
      days = value;
    } else throw new Error(`Unknown argument "${arg}". Use --days <n> and --json.`);
  }
  return { days, json };
}

async function main(): Promise<void> {
  const { days, json } = parseReportArgs(process.argv.slice(2));
  if (!platformDatabaseUrl()) throw new Error("AQD_PLATFORM_DATABASE_URL is not set.");
  try {
    const report = await platformReport(getPlatformPool(), { days });
    console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
  } finally {
    await closePlatformPool();
  }
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
