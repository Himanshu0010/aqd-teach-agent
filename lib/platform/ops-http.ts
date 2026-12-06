// The read-only ops HTTP routes for a deployed instance (app/api/ops/**; docs/platform/PILOT_RUNBOOK.md, "Operating it"): the same views as
// `npm run platform:ops -- status | trace <id> | agent <id>`, for an operator (or Claude acting as one) who cannot open a shell on the VM.
//
// - Off unless AQD_OPS_TOKEN is set to at least 32 characters: then every route answers 404, the same as a path that does not exist.
// - `Authorization: Bearer <token>`, compared in constant time after hashing both sides (so neither the length nor a prefix of the token can
//   be learned from timing). A missing or wrong token is 401.
// - Read-only, metadata only: the bodies are lib/platform/ops.ts results passed through `redactOpsOutput`, the log redaction.
// - Each call is logged as `ops.request` (route, status, durationMs; never the token or the Authorization header) under a new trace. A call
//   while the routes are off is logged at debug level only, so a scanner probing a disabled endpoint does not fill the log.
import { createHash, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { log, newTraceId, withLogContext } from "../log";
import { opsToken } from "./config";
import { getPlatformPool, isPlatformConfigured } from "./db";
import { redactOpsOutput } from "./ops";

const HEADERS = { "cache-control": "no-store" } as const;

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...HEADERS, ...headers } });
}

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** Whether the request carries `Bearer <token>`, compared in constant time on the two hashes. */
export function opsAuthorized(req: Request, token: string): boolean {
  return timingSafeEqual(digest(`Bearer ${token}`), digest(req.headers.get("authorization") ?? ""));
}

/** What a route's reader returns: the view, or null for "nothing has that id" (404). */
export type OpsRead = (db: pg.Pool) => Promise<unknown | null>;

/** Runs one ops route: 404 while off, 401 without the token, 503 without a platform database, then the reader's view (or 404 for null). */
export function opsRoute(req: Request, route: string, read: OpsRead): Promise<Response> {
  return withLogContext({ traceId: newTraceId() }, async () => {
    const started = Date.now();
    const done = (response: Response, level: "debug" | "info" | "warn" | "error" = "info", fields: Record<string, unknown> = {}): Response => {
      log[level]("ops.request", { route, method: req.method, status: response.status, durationMs: Date.now() - started, ...fields });
      return response;
    };
    const token = opsToken();
    if (token === undefined) return done(reply(404, { error: "not_found" }), "debug", { enabled: false });
    if (!opsAuthorized(req, token)) return done(reply(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" }), "warn");
    if (!isPlatformConfigured()) return done(reply(503, { error: "not_configured" }), "warn");
    try {
      const view = await read(getPlatformPool());
      if (view === null) return done(reply(404, { error: "nothing_found" }));
      return done(reply(200, redactOpsOutput(view)));
    } catch (error) {
      log.error("ops.request_failed", { route, error });
      return done(reply(500, { error: "failed" }), "error");
    }
  });
}
