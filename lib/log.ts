// Structured logs and trace ids for every process: the Next app, the platform worker and the WhatsApp bot
// (docs/platform/ARCHITECTURE.md, "Logs and traces").
//
// One line per event on stdout, a JSON object Cloud Logging reads as is: `ts`, `severity`, `service`, `event`, then the fields of
// the active log context (traceId, agentId, jobId, kind, attempt, ...), then the call's own fields. An event is a dotted name
// (`job.settled`, `mail.ingress.accepted`); fields are ids, counts, sizes, durations, statuses and codes.
//
// The sink redacts every line (lib/redact.ts), whoever wrote the call: content and secrets are dropped by property name, email
// addresses and phone numbers are masked, strings are cut, errors become `{ name, code, message }`. Logging never throws and
// never waits: a value it cannot serialize is replaced, a line it cannot build becomes a `log.failed` line, and a sink that throws
// is ignored.
//
// Context travels with async work (AsyncLocalStorage): whatever runs inside `withLogContext(fields, fn)`, including timers and
// promises it starts, logs with those fields and writes rows with that trace id (`currentTraceId()`, read by the insert helpers).
//
// Environment: AQD_LOG_LEVEL = debug | info | warn | error (default info); AQD_LOG_FORMAT = pretty for one readable line per event
// in development (default JSON). The service name is set once by each entry point with `setLogService` ("app" in
// instrumentation.ts, "worker" in scripts/platform-worker.ts, "whatsapp" in scripts/whatsapp.ts).
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { assignRedacted, lengthBucket, maskContacts, maskPhoneNumber, newWalk, redactForLog, serializeError, type SerializedError } from "./redact";

// What the sink applies, for code that prints values outside a log line (an ops report showing a row), and the helpers callers use
// for what the sink cannot recognise by itself (a phone written without its `+`, a length that should not be exact).
export { lengthBucket, maskContacts, maskPhoneNumber, redactForLog, serializeError, type SerializedError };

export type LogLevel = "debug" | "info" | "warn" | "error";
/** Cloud Logging's names for the four levels. */
export type Severity = "DEBUG" | "INFO" | "WARNING" | "ERROR";
export type LogFields = Record<string, unknown>;

/** One event as the sink sees it, after redaction. */
export type LogRecord = { ts: string; severity: Severity; service: string; event: string; [field: string]: unknown };

/** Receives each line (JSON, or the pretty form) and the record it was made from. */
export type LogSink = (line: string, record: LogRecord) => void;

export interface Logger {
  /** The service this logger writes as. */
  readonly service: string;
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line (after the context's fields, before the call's own). */
  child(fields: LogFields): Logger;
}

/** The header that carries a trace id between our own processes (the WhatsApp bot to the app, a signed ingress request). */
export const TRACE_HEADER = "x-aqd-trace-id";

const SEVERITY: Readonly<Record<LogLevel, Severity>> = { debug: "DEBUG", info: "INFO", warn: "WARNING", error: "ERROR" };
const RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };
const RESERVED: ReadonlySet<string> = new Set(["ts", "severity", "service", "event"]);
const TRACE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const EVENT = /^[A-Za-z0-9_.:-]{1,100}$/;
const SERVICE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const DEFAULT_SERVICE = "aqd";
const EMPTY: Readonly<LogFields> = Object.freeze({});

type Store = { fields: Readonly<LogFields>; sink?: LogSink; level?: LogLevel };
type LogState = { service: string; storage: AsyncLocalStorage<Store> };

// On globalThis, so the Next app's separately bundled routes and its instrumentation hook share one service name and one context.
const g = globalThis as typeof globalThis & { __aqdLog?: LogState };
const state = (): LogState => (g.__aqdLog ??= { service: DEFAULT_SERVICE, storage: new AsyncLocalStorage<Store>() });

// ---------------------------------------------------------------------------------------------------------------
// Service

/** Names the process for every line the default logger writes. Each entry point calls it once at start; a name that is not a short word is ignored. */
export function setLogService(service: string): void {
  if (typeof service === "string" && SERVICE.test(service)) state().service = service;
}

/** The process's service name: what `setLogService` set, or `aqd` before that. */
export function logService(): string {
  return state().service;
}

// ---------------------------------------------------------------------------------------------------------------
// Trace ids and context

/**
 * An error as two log fields, its class and its code (`{ errorName: "DatabaseError", errorCode: "23505" }`), and never its message.
 * For the hot paths whose errors come from places that quote what they refused (a database row, a provider's answer about a prompt):
 * the sink would keep a short, masked message under `error`, and these call sites do not want even that.
 */
export function errorFields(error: unknown): { errorName: string; errorCode?: string | number } {
  const { name, code } = serializeError(error ?? {});
  return code === undefined ? { errorName: name } : { errorName: name, errorCode: code };
}

/** A configuration error's message: it starts with the variable it is about (`AQD_X is not set`, `AQD_X must be ...`). */
const CONFIG_MESSAGE = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+) (is not set|must|and)\b/;

/**
 * `errorFields`, plus what an operator needs when the error is a setting they got wrong: the `variable` it names and whether it was
 * `not_set` or `invalid` (`problem`), never its value. For the failures nothing else describes (the worker's start and shutdown, an
 * error a route or page let escape to Next), whose raw message could otherwise quote whatever failed. A message is read as a
 * configuration error only when it starts with the variable, which the platform's own (lib/platform/config.ts) always do and a
 * database or validation error never does.
 */
export function configErrorFields(error: unknown): { errorName: string; errorCode?: string | number; variable?: string; problem?: "not_set" | "invalid" } {
  const fields: ReturnType<typeof configErrorFields> = errorFields(error);
  try {
    const message = (error as { message?: unknown } | null)?.message;
    const match = typeof message === "string" ? CONFIG_MESSAGE.exec(message) : null;
    if (match !== null && match[1]!.length <= 64) {
      fields.variable = match[1]!;
      fields.problem = match[2] === "is not set" ? "not_set" : "invalid";
    }
  } catch {
    // An error whose message cannot be read is described by its class and code alone.
  }
  return fields;
}

/** A new trace id: 32 hex characters (the shape of a W3C and Cloud Trace trace id). */
export function newTraceId(): string {
  return randomBytes(16).toString("hex");
}

/** Whether `value` has the only shape a trace id may have: 1 to 64 characters of letters, digits, `_` and `-`. */
export function isTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE_ID.test(value);
}

type HeaderBag = Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

/** The trace id an incoming request carries in `x-aqd-trace-id`, or null when there is none or it is not the safe shape. */
export function traceIdFromHeaders(headers: HeaderBag | null | undefined): string | null {
  try {
    if (!headers) return null;
    let value: unknown;
    if (typeof Headers !== "undefined" && headers instanceof Headers) value = headers.get(TRACE_HEADER);
    else {
      const bag = headers as Readonly<Record<string, unknown>>;
      const name = Object.keys(bag).find((key) => key.toLowerCase() === TRACE_HEADER);
      value = name === undefined ? undefined : bag[name];
    }
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return isTraceId(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Runs `fn` (sync or async) with `fields` added to the log context; what `fn` starts, timers and promises included, inherits them.
 * Contexts nest: the inner fields are merged over the outer ones. `undefined` values are ignored, and so is a `traceId` that is
 * not a valid trace id (the outer one stays). Returns what `fn` returns.
 */
export function withLogContext<T>(fields: LogFields, fn: () => T): T {
  let store: Store;
  try {
    const parent = state().storage.getStore();
    const merged: LogFields = { ...parent?.fields };
    for (const [key, value] of Object.entries(fields ?? {})) {
      if (value === undefined || (key === "traceId" && !isTraceId(value))) continue;
      merged[key] = value;
    }
    store = { ...parent, fields: Object.freeze(merged) };
  } catch {
    return fn();
  }
  return state().storage.run(store, fn);
}

/**
 * Runs `fn` (sync or async) with no log context fields: no trace, job or agent. For work that belongs to nobody's request even
 * though it was started from inside one: a background loop a message happened to wake (the WhatsApp bot's run polling and notice
 * claims), or an event an object emits in the context it was created in (pg reports a dropped pooled connection in the context of
 * whichever job first opened it, possibly hours earlier). What `fn` starts, timers included, inherits the empty context. A test's
 * capture and level stay, so the lines are still the test's to read. Returns what `fn` returns.
 */
export function withoutLogContext<T>(fn: () => T): T {
  let store: Store;
  try {
    const parent = state().storage.getStore();
    if (parent === undefined) return fn();
    store = { ...parent, fields: EMPTY };
  } catch {
    return fn();
  }
  return state().storage.run(store, fn);
}

/** The fields of the active log context (empty outside any). */
export function currentLogContext(): Readonly<LogFields> {
  return state().storage.getStore()?.fields ?? EMPTY;
}

/**
 * The trace id of the active context, or null. This is what the insert helpers write to `trace_id`, so a row records which
 * inbound event, request or job it came from.
 */
export function currentTraceId(): string | null {
  const traceId = state().storage.getStore()?.fields.traceId;
  return isTraceId(traceId) ? traceId : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Capturing (tests)

export type LogCapture = {
  /** Every line written inside `run`, in order. */
  readonly lines: string[];
  readonly records: LogRecord[];
  /** Runs `fn` (sync or async) with its lines going here instead of stdout; work it starts keeps writing here. */
  run<T>(fn: () => T): T;
  /** The records of one event. */
  named(event: string): LogRecord[];
};

/**
 * A sink scoped to the async work run inside `capture.run(fn)`: lines written there (by any logger, at any depth of calls) are
 * kept instead of printed. Nothing is global, so captures never leak between tests, even concurrent ones. `level` overrides
 * AQD_LOG_LEVEL inside the capture.
 */
export function captureLogs(options: { level?: LogLevel } = {}): LogCapture {
  const lines: string[] = [];
  const records: LogRecord[] = [];
  const sink: LogSink = (line, record) => {
    lines.push(line);
    records.push(record);
  };
  return {
    lines,
    records,
    run<T>(fn: () => T): T {
      const parent = state().storage.getStore();
      const level = options.level ?? parent?.level;
      return state().storage.run({ fields: parent?.fields ?? EMPTY, sink, ...(level === undefined ? {} : { level }) }, fn);
    },
    named: (event) => records.filter((record) => record.event === event),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Loggers

/** A logger that writes as `service` (whatever the process's name is), with `fields` on every line. */
export function createLogger(service: string, fields: LogFields = {}): Logger {
  const name = typeof service === "string" && SERVICE.test(service) ? service : DEFAULT_SERVICE;
  return makeLogger(() => name, fields);
}

/** The process's default logger: writes as `logService()` and picks up the active context. */
export const log: Logger = makeLogger(logService, EMPTY);

function makeLogger(serviceOf: () => string, bound: Readonly<LogFields>): Logger {
  return {
    get service() {
      return serviceOf();
    },
    debug: (event, fields) => write("debug", serviceOf, event, bound, fields),
    info: (event, fields) => write("info", serviceOf, event, bound, fields),
    warn: (event, fields) => write("warn", serviceOf, event, bound, fields),
    error: (event, fields) => write("error", serviceOf, event, bound, fields),
    child: (fields) => makeLogger(serviceOf, Object.freeze({ ...bound, ...fields })),
  };
}

function configuredLevel(): LogLevel {
  const raw = process.env.AQD_LOG_LEVEL?.trim().toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") return raw;
  if (raw === "warning") return "warn";
  return "info";
}

function write(level: LogLevel, serviceOf: () => string, event: string, bound: Readonly<LogFields>, fields: LogFields | undefined): void {
  let store: Store | undefined;
  try {
    store = state().storage.getStore();
    if (RANK[level] < RANK[store?.level ?? configuredLevel()]) return;
    const record = buildRecord(level, serviceOf(), event, store?.fields ?? EMPTY, bound, fields);
    emit(store?.sink, format(record), record);
  } catch {
    // Building the line failed in a way redaction did not foresee: say so, with nothing of what the call carried.
    try {
      const fallback: LogRecord = { ts: new Date().toISOString(), severity: "ERROR", service: logService(), event: "log.failed", failedEvent: EVENT.test(event) ? event : "invalid" };
      emit(store?.sink, JSON.stringify(fallback), fallback);
    } catch {
      // Nothing more to do: logging never throws.
    }
  }
}

function buildRecord(level: LogLevel, service: string, event: string, context: Readonly<LogFields>, bound: Readonly<LogFields>, fields: LogFields | undefined): LogRecord {
  const record: LogRecord = {
    ts: new Date().toISOString(),
    severity: SEVERITY[level],
    service: SERVICE.test(service) ? service : DEFAULT_SERVICE,
    // An event is a name, never a sentence: anything else could be a message with content in it.
    event: typeof event === "string" && EVENT.test(event) ? event : "log.invalid_event",
  };
  const walk = newWalk();
  assignRedacted(record, context, RESERVED, walk);
  assignRedacted(record, bound, RESERVED, walk);
  assignRedacted(record, fields, RESERVED, walk);
  return record;
}

function format(record: LogRecord): string {
  return process.env.AQD_LOG_FORMAT?.trim().toLowerCase() === "pretty" ? formatPrettyLine(record) : JSON.stringify(record);
}

const PRETTY_SKIP: ReadonlySet<string> = new Set([...RESERVED, "traceId"]);

/**
 * A record as one readable line, the form AQD_LOG_FORMAT=pretty writes and `npm run platform:ops -- logs` prints:
 * `12:04:05.120 INFO    worker job.settled [3f2a9c1e] kind=mail.decide outcome=done durationMs=41`.
 */
export function formatPrettyLine(record: LogRecord): string {
  const trace = typeof record.traceId === "string" ? ` [${record.traceId.slice(0, 8)}]` : "";
  const fields = Object.entries(record)
    .filter(([key]) => !PRETTY_SKIP.has(key))
    .map(([key, value]) => `${key}=${typeof value === "string" && /^[^\s"=]+$/.test(value) ? value : JSON.stringify(value)}`);
  return `${record.ts.slice(11, 23)} ${record.severity.padEnd(7)} ${record.service} ${record.event}${trace}${fields.length > 0 ? ` ${fields.join(" ")}` : ""}`;
}

function emit(sink: LogSink | undefined, line: string, record: LogRecord): void {
  try {
    if (sink) sink(line, record);
    else process.stdout.write(`${line}\n`);
  } catch {
    // A closed stdout or a failing test sink must not take the caller down.
  }
}
