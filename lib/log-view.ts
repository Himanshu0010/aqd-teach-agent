// Reading the processes' own log lines back, for `npm run platform:ops -- logs | tail` (docs/platform/PILOT_RUNBOOK.md, "Operating it").
//
// The app, the worker and the WhatsApp bot each write one JSON object per line (lib/log.ts). On the VM those lines come out of journald or
// docker with a prefix (`Dec 06 10:04:05 vm node[812]: {...}`), so a line is a log record when what follows its first `{` is one. A record
// is filtered by trace, service, level and age, then printed in the pretty form AQD_LOG_FORMAT=pretty uses, after the log redaction runs over
// it again: the lines were redacted when they were written, and redacting again costs nothing and covers a line some other writer produced.
// Anything that is not a log record (Next's own start-up lines, a stack trace) is passed through unchanged.
import { formatPrettyLine, type LogLevel, type LogRecord } from "./log";
import { redactForLog } from "./redact";

export type LogFilter = {
  /** A trace id, or a prefix of at least 8 characters (the pretty form shows the first 8). */
  traceId?: string;
  service?: string;
  /** The lowest level shown. */
  level?: LogLevel;
  /** Records written before this are dropped. */
  since?: Date;
};

const SEVERITY_RANK: Readonly<Record<string, number>> = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 };
const LEVEL_RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };
const MIN_TRACE_PREFIX = 8;

function isLogRecord(value: unknown): value is LogRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.ts === "string" && typeof record.event === "string" && typeof record.severity === "string" && typeof record.service === "string";
}

/** The log record a line carries (the whole line, or what follows its first `{`), or null when it carries none. */
export function parseLogLine(line: string): LogRecord | null {
  const start = line.indexOf("{");
  if (start < 0) return null;
  try {
    const value: unknown = JSON.parse(line.slice(start));
    return isLogRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Whether a record passes every filter that is set. */
export function matchesLogFilter(record: LogRecord, filter: LogFilter): boolean {
  if (filter.service !== undefined && record.service !== filter.service) return false;
  if (filter.level !== undefined && (SEVERITY_RANK[record.severity] ?? 0) < LEVEL_RANK[filter.level]) return false;
  if (filter.traceId !== undefined) {
    const traceId = record.traceId;
    if (typeof traceId !== "string") return false;
    if (traceId !== filter.traceId && !(filter.traceId.length >= MIN_TRACE_PREFIX && traceId.startsWith(filter.traceId))) return false;
  }
  if (filter.since !== undefined) {
    const at = Date.parse(record.ts);
    if (Number.isNaN(at) || at < filter.since.getTime()) return false;
  }
  return true;
}

/**
 * What to print for one input line: a log record that passes the filter as a pretty line (or, with `json`, as one redacted JSON object), a
 * line that is not a log record unchanged, and null for a record the filter drops.
 */
export function renderLogLine(line: string, filter: LogFilter, options: { json?: boolean } = {}): string | null {
  const record = parseLogLine(line);
  if (record === null) return line;
  if (!matchesLogFilter(record, filter)) return null;
  const safe = redactForLog(record) as LogRecord;
  return options.json ? JSON.stringify(safe) : formatPrettyLine(safe);
}

const RELATIVE = /^(\d{1,6})(s|m|h|d)$/;
const UNIT_MS: Readonly<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `--since`: an age (`90s`, `30m`, `2h`, `7d`) before `now`, or an ISO date and time. Null when it is neither. */
export function parseSince(value: string, now: Date = new Date()): Date | null {
  const relative = RELATIVE.exec(value.trim());
  if (relative !== null) return new Date(now.getTime() - Number(relative[1]) * UNIT_MS[relative[2]!]!);
  if (!/^\d{4}-\d{2}-\d{2}/.test(value.trim())) return null;
  const at = Date.parse(value.trim());
  return Number.isNaN(at) ? null : new Date(at);
}
