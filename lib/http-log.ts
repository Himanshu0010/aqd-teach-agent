// One structured line per request to the app's own JSON routes (docs/platform/ARCHITECTURE.md, "Logs and traces"): `http.request`
// with the method, the route template and the path (never the query string, which is where a client puts what it searched for),
// the status, how long it took and, once the route knows it, the caller's agent. The request runs under a trace of its own, whose
// id is echoed in the `x-aqd-trace-id` response header so a person reporting a problem can hand it over.
//
// Browser-facing routes (the dashboard's owner APIs, sign-in, health) take no trace id from the request: anyone can send the
// header, and a trace an outsider chose could be made to collide with someone else's mail. Our own processes' calls (the
// WhatsApp RPC, the signed ingress) adopt theirs, and do so in their own routes.
import { AsyncLocalStorage } from "node:async_hooks";
import { errorFields, log, newTraceId, TRACE_HEADER, traceIdFromHeaders, withLogContext, type LogFields } from "./log";

/** The levels a route may ask for its line; a 5xx is always an error. */
export type RequestLogLevel = "debug" | "info" | "warn";

/**
 * Adds fields to the request's `http.request` line (an agent id once the session is resolved, an outcome code). `note.quiet()` logs a
 * successful answer at debug: for a poll that found nothing (the WhatsApp bot's notice poll every 30 s), which is not worth a line.
 * `note.level(level)` sets the line's level whatever the status below 500: debug for an answer only a scanner gets (an ops route that
 * is switched off), warn for one an operator should see (a wrong ops token).
 */
export type RequestNote = ((fields: LogFields) => void) & { quiet(): void; level(level: RequestLogLevel): void };

export type RequestLogOptions = {
  /** `new` (the default) always starts a new trace; `header` adopts a valid `x-aqd-trace-id`, for calls from our own processes. */
  trace?: "new" | "header";
  /** A route a monitor polls (health): a successful answer is logged at debug, so an idle deployment does not log every poll. */
  quiet?: boolean;
  /**
   * The route's own pattern (`/api/ops/trace/[id]`). The line then carries it as `route` and leaves the path out: for a route whose
   * path is what the caller looked up (the ops routes promise never to log the id they were asked about).
   */
  route?: string;
};

type RequestState = { fields: LogFields; quiet: boolean; level?: RequestLogLevel };

function noteFor(state: RequestState): RequestNote {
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
  });
}

// On globalThis, like lib/log.ts, so the Next app's separately bundled routes share one store.
const g = globalThis as typeof globalThis & { __aqdHttpLog?: AsyncLocalStorage<RequestState> };
const requests = (g.__aqdHttpLog ??= new AsyncLocalStorage<RequestState>());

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
 * Runs a route handler under a trace and logs its `http.request` line when it answers: info normally, error for a 5xx, debug for a
 * quiet route's success. A handler that throws is logged (500, its error class and code) and the error goes on to Next. Inside a
 * request that is already logged (a wrapped helper called from a wrapped route) it adds nothing but the handler's notes.
 */
export async function withRequestLog(req: Request, handler: (note: RequestNote) => Promise<Response> | Response, options: RequestLogOptions = {}): Promise<Response> {
  const outer = requests.getStore();
  if (outer !== undefined) return handler(noteFor(outer));

  const traceId = (options.trace === "header" ? traceIdFromHeaders(req.headers) : null) ?? newTraceId();
  const state: RequestState = { fields: {}, quiet: options.quiet === true };
  const note = noteFor(state);
  const started = performance.now();
  const path = options.route === undefined ? pathOf(req) : null;
  const where = path === null ? { route: options.route!.slice(0, 200) } : { route: routeTemplate(path), path };
  const base = () => ({ method: req.method, ...where, ...state.fields, durationMs: Math.round(performance.now() - started) });

  return withLogContext({ traceId }, () =>
    requests.run(state, async () => {
      let response: Response;
      try {
        response = await handler(note);
      } catch (error) {
        log.error("http.request", { ...base(), status: 500, ...errorFields(error) });
        throw error;
      }
      const fields = { ...base(), status: response.status };
      if (response.status >= 500) log.error("http.request", fields);
      else if (state.level !== undefined) log[state.level]("http.request", fields);
      else if (state.quiet && response.status < 400) log.debug("http.request", fields);
      else log.info("http.request", fields);
      return withTraceHeader(response, traceId);
    }),
  );
}
