import { isSameOriginMutation, revokeSession, sessionCookie } from "@/lib/auth";
import { withRequestLog } from "@/lib/http-log";
import { log } from "@/lib/log";

export const runtime = "nodejs";
// Logged as `http.request` and `auth.logout` (the outcome only; the session token is never logged).
export function POST(req: Request) {
  return withRequestLog(req, async () => {
    if (!isSameOriginMutation(req)) {
      log.warn("auth.logout", { outcome: "cross_origin" });
      return Response.json({ error: "Request must come from this app." }, { status: 403 });
    }
    await revokeSession(req);
    log.info("auth.logout", { outcome: "ok" });
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store", "Set-Cookie": sessionCookie("", req, true) } });
  });
}
