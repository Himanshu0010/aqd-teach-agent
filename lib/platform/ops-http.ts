// The read-only ops HTTP routes for a deployed instance (app/api/ops/**; docs/platform/PILOT_RUNBOOK.md, "Operating it"): the same views as
// `npm run platform:ops -- status | trace <id> | agent <id>`, for an operator (or Claude acting as one) who cannot open a shell on the VM.
//
// - Off unless AQD_OPS_TOKEN is set to at least 32 characters. While off, every route answers a bare 404: no body, no content type, no
//   trace header and no log line, which is what Next answers for a route handler that calls notFound(). It names neither the routes nor
//   the platform, though it is not byte for byte the HTML page Next renders for a path with no route at all.
// - `Authorization: Bearer <token>`, compared in constant time after hashing both sides (so neither the length nor a prefix of the token can
//   be learned from timing). A missing or wrong token is 401.
// - Read-only, metadata only: the bodies are lib/platform/ops.ts results passed through `redactOpsOutput`, the log redaction.
// - Each call is logged like every other app route, as one `http.request` line from `withRequestLog` (lib/http-log.ts) under a new trace
//   that the answer names in `x-aqd-trace-id`, but by its route pattern only: the path, which holds the id that was looked up, is left
//   out, and so are the token and the Authorization header. A call while the routes are off is not logged at all (see above), so a
//   scanner probing a disabled endpoint does not fill the log; a wrong token is a warning.
import { createHash, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { withRequestLog } from "../http-log";
import { errorFields, log } from "../log";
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

/** Runs one ops route: a bare 404 while off, 401 without the token, 503 without a platform database, then the reader's view (or 404 for null). */
export async function opsRoute(req: Request, route: string, read: OpsRead): Promise<Response> {
  // Checked before withRequestLog, so a disabled route adds no trace header and writes no line: nothing in the answer says what is there.
  const token = opsToken();
  if (token === undefined) return new Response(null, { status: 404 });
  return withRequestLog(
    req,
    async (note) => {
      if (!opsAuthorized(req, token)) {
        note.level("warn");
        return reply(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
      }
      if (!isPlatformConfigured()) return reply(503, { error: "not_configured" });
      try {
        const view = await read(getPlatformPool());
        if (view === null) return reply(404, { error: "nothing_found" });
        return reply(200, redactOpsOutput(view));
      } catch (error) {
        // The class and code only: a database error can quote the id it was given, and the id is never logged.
        log.error("ops.request_failed", { route, ...errorFields(error) });
        return reply(500, { error: "failed" });
      }
    },
    { route },
  );
}
