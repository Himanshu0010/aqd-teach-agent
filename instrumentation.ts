// The Next app's process-wide setup (Next calls `register` once per server instance, before it serves a request): every line the
// app logs is from the service `app` (docs/platform/ARCHITECTURE.md, "Logs and traces"). The logger is Node-only, so the Edge
// runtime is left alone.
import type { Instrumentation } from "next";

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { setLogService } = await import("./lib/log");
  setLogService("app");
}

/**
 * A request Next could not complete (a route or page that threw). Logged with the route, the method, the error's class and code, and the
 * setting a configuration error names (`configErrorFields`), never its message, the path's query string (a search can carry the owner's
 * words), headers, or the request body. The trace is the one the request ran under, when a wrapped route threw (lib/http-log.ts marks the
 * error with it); never the request's `x-aqd-trace-id`, which anyone can send, so a page's error has none.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const [{ configErrorFields, log }, { requestTraceOf }] = await Promise.all([import("./lib/log"), import("./lib/http-log")]);
  const traceId = requestTraceOf(error);
  log.error("http.request_failed", {
    ...(traceId === null ? {} : { traceId }),
    method: request.method,
    path: request.path.split("?")[0],
    route: context.routePath,
    routeType: context.routeType,
    ...configErrorFields(error),
  });
};
