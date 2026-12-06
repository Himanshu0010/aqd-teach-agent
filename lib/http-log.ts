// One structured line per request to the app's own JSON routes (docs/platform/ARCHITECTURE.md, "Logs and traces"): `http.request`
// with the method, the route template and the path (never the query string, which is where a client puts what it searched for),
// the status, how long it took and, once the route knows it, the caller's agent. The request runs under a trace of its own, whose
// id is echoed in the `x-aqd-trace-id` response header so a person reporting a problem can hand it over.
//
// No request takes its trace id from the request until it has proved who sent it: anyone can send the header, and a trace an
// outsider chose could be made to collide with someone else's mail. So every request starts under a new trace, and only a route
// whose caller has authenticated as one of our own processes (the WhatsApp RPC once its token checks out, the ingress once the
// Email Worker's signature does) switches to the trace the caller named, with `note.adoptTrace(fn)`. A rejected request's lines
// stay under its own new trace.
import { AsyncLocalStorage } from "node:async_hooks";
import { errorFields, log, newTraceId, TRACE_HEADER, traceIdFromHeaders, withLogContext, type LogFields } from "./log";

/** The levels a route may ask for its line; a 5xx is always an error (unless it is a recurring failure, see RequestNote). */
export type RequestLogLevel = "debug" | "info" | "warn";

/**
 * Adds fields to the request's `http.request` line (an agent id once the session is resolved, an outcome code). `note.quiet()` logs a
 * successful answer at debug: for a poll that found nothing (the WhatsApp bot's notice poll every 30 s), which is not worth a line.
 * `note.level(level)` sets the line's level whatever the status below 500: debug for an answer only a scanner gets, warn for one an
 * operator should see (a wrong ops token). `note.recurring()` logs the line at debug even for a 5xx: for a failure that was logged when
 * it began and has not changed since (the bot's notice poll every 30 s while the database is down).
 * `note.adoptTrace(fn)` runs `fn` under the trace the request names in `x-aqd-trace-id`, and names that trace on the request's line and
 * in its answer: only once the caller has proved it is one of our own processes. Without a valid header `fn` runs under the request's own.
 */
export type RequestNote = ((fields: LogFields) => void) & {
  quiet(): void;
  level(level: RequestLogLevel): void;
  recurring(): void;
  adoptTrace<T>(fn: () => T): T;
};

export type RequestLogOptions = {
  /** A route a monitor polls (health): a successful answer is logged at debug, so an idle deployment does not log every poll. */
  quiet?: boolean;
  /**
   * The route's own pattern (`/api/ops/trace/[id]`). The line then carries it as `route` and leaves the path out: for a route whose
   * path is what the caller looked up (the ops routes promise never to log the id they were asked about).
   */
  route?: string;
};

type RequestState = { traceId: string; fields: LogFields; quiet: boolean; recurring: boolean; level?: RequestLogLevel };

function noteFor(state: RequestState, req: Request): RequestNote {
  const note = (fields: LogFields) => {
    Object.assign(state.fields, fields);
  };
  return Object.assign(note, {
    quiet: () => {
      state.quiet = true;
    },
    level: (level: RequestLogLevel) => {
      state.level = level;
    },
    recurring: () => {
      state.recurring = true;
    },
    adoptTrace: <T>(fn: () => T): T => {
      const adopted = traceIdFromHeaders(req.headers);
      if (adopted === null) return fn();
      state.traceId = adopted;
      return withLogContext({ traceId: adopted }, fn);
    },
  });
}

// On globalThis, like lib/log.ts, so the Next app's separately bundled routes share one store.
const g = globalThis as typeof globalThis & { __aqdHttpLog?: AsyncLocalStorage<RequestState> };
const requests = (g.__aqdHttpLog ??= new AsyncLocalStorage<RequestState>());

// An error a wrapped route let escape carries its request's trace to Next's onRequestError (instrumentation.ts), which runs outside the
// request's log context. A symbol, not enumerable, so it never travels with the error anywhere else.
const ERROR_TRACE = Symbol.for("aqd.requestTraceId");

/** The trace of the request an error escaped from (see withRequestLog), or null for an error that did not come out of a wrapped route. */
export function requestTraceOf(error: unknown): string | null {
  try {
    const traceId = error !== null && typeof error === "object" ? (error as Record<symbol, unknown>)[ERROR_TRACE] : undefined;
    return typeof traceId === "string" ? traceId : null;
  } catch {
    return null;
  }
}

function markTrace(error: unknown, traceId: string): void {
  try {
    if (error !== null && typeof error === "object" && Object.isExtensible(error) && !Object.hasOwn(error, ERROR_TRACE)) {
      Object.defineProperty(error, ERROR_TRACE, { value: traceId, enumerable: false });
    }
  } catch {
    // A frozen or exotic error goes on without it: onRequestError then names no trace.
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_ID = /^(?:\d+|[0-9a-f]{16,}|[A-Za-z0-9_-]{20,})$/;

/** The route a path belongs to, with ids as `[id]`: `/api/agent/skills/[id]/approve`. Paths of other shapes are kept as they are. */
export function routeTemplate(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => (UUID.test(segment) || OPAQUE_ID.test(segment) ? "[id]" : segment))
    .join("/")
    .slice(0, 200);
}

function pathOf(req: Request): string {
  try {
    return new URL(req.url).pathname.slice(0, 300);
  } catch {
    return "invalid";
  }
}

/** Names the trace in the answer. A response whose headers cannot change (a redirect, a proxied fetch) is copied once. */
function withTraceHeader(response: Response, traceId: string): Response {
  try {
    response.headers.set(TRACE_HEADER, traceId);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set(TRACE_HEADER, traceId);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

/**
 * Runs a route handler under a new trace and logs its `http.request` line when it answers: info normally, error for a 5xx, debug for a
 * quiet route's success or a recurring failure. The line and the answer's `x-aqd-trace-id` name the request's trace: its own, or the one
 * it adopted once its caller authenticated (`note.adoptTrace`). A handler that throws is logged (500, its error class and code) and the
 * error goes on to Next, carrying the trace for onRequestError. Inside a request that is already logged (a wrapped helper called from a
 * wrapped route) it adds nothing but the handler's notes.
 */
export async function withRequestLog(req: Request, handler: (note: RequestNote) => Promise<Response> | Response, options: RequestLogOptions = {}): Promise<Response> {
  const outer = requests.getStore();
  if (outer !== undefined) return handler(noteFor(outer, req));

  const state: RequestState = { traceId: newTraceId(), fields: {}, quiet: options.quiet === true, recurring: false };
  const note = noteFor(state, req);
  const started = performance.now();
  const path = options.route === undefined ? pathOf(req) : null;
  const where = path === null ? { route: options.route!.slice(0, 200) } : { route: routeTemplate(path), path };
  // The trace is in the call's own fields: an adopted one is not the context this line is written in.
  const base = () => ({ traceId: state.traceId, method: req.method, ...where, ...state.fields, durationMs: Math.round(performance.now() - started) });

  return withLogContext({ traceId: state.traceId }, () =>
    requests.run(state, async () => {
      let response: Response;
      try {
        response = await handler(note);
      } catch (error) {
        log.error("http.request", { ...base(), status: 500, ...errorFields(error) });
        markTrace(error, state.traceId);
        throw error;
      }
      const fields = { ...base(), status: response.status };
      if (state.recurring) log.debug("http.request", fields);
      else if (response.status >= 500) log.error("http.request", fields);
      else if (state.level !== undefined) log[state.level]("http.request", fields);
      else if (state.quiet && response.status < 400) log.debug("http.request", fields);
      else log.info("http.request", fields);
      return withTraceHeader(response, state.traceId);
    }),
  );
}
