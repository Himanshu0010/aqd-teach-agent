import { isSameOriginMutation, login, sessionCookie } from "@/lib/auth";
import { withRequestLog } from "@/lib/http-log";
import { log, maskPhoneNumber } from "@/lib/log";

export const runtime = "nodejs";
// Logged as `http.request` and one `auth.login` line: the outcome and the masked phone, never the password or the session token.
export function POST(req: Request) {
  return withRequestLog(req, () => signIn(req));
}

async function signIn(req: Request) {
  if (!isSameOriginMutation(req)) return refused("cross_origin", Response.json({ error: "Request must come from this app." }, { status: 403 }));
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") ?? "")) return refused("not_json", Response.json({ error: "Expected JSON." }, { status: 415 }));
  const length = Number(req.headers.get("content-length") ?? "0");
  if (!Number.isFinite(length) || length < 0 || length > 4096) return refused("too_large", Response.json({ error: "Request too large." }, { status: 413 }));
  let input: unknown;
  try {
    const reader = req.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4096) {
          await reader.cancel();
          return refused("too_large", Response.json({ error: "Request too large." }, { status: 413 }));
        }
        chunks.push(value);
      }
    }
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { return refused("invalid", Response.json({ error: "Invalid request." }, { status: 400 })); }
  const body = input as { phone?: unknown; password?: unknown } | null;
  if (!body || typeof body.phone !== "string" || body.phone.length > 64 || typeof body.password !== "string" || body.password.length > 256) return refused("invalid", Response.json({ error: "Invalid request." }, { status: 400 }));
  const result = await login(body.phone, body.password);
  const phone = maskPhoneNumber(body.phone);
  const headers = { "Cache-Control": "no-store" };
  if (result.status === "unconfigured") {
    log.error("auth.login", { outcome: "unconfigured", phone });
    return Response.json({ error: "Sign-in is not configured yet. Contact the administrator." }, { status: 503, headers });
  }
  if (result.status === "limited") {
    log.warn("auth.login", { outcome: "limited", phone });
    return Response.json({ error: "Too many attempts. Try again later." }, { status: 429, headers: { ...headers, "Retry-After": "900" } });
  }
  if (result.status === "invalid") {
    log.warn("auth.login", { outcome: "invalid", phone });
    return Response.json({ error: "Invalid phone number or password." }, { status: 401, headers });
  }
  log.info("auth.login", { outcome: "ok", phone, userId: result.user.id });
  return Response.json({ user: result.user }, { headers: { ...headers, "Set-Cookie": sessionCookie(result.token, req) } });
}

/** A request refused before the credentials were looked at: the reason code only. */
function refused(outcome: string, response: Response): Response {
  log.warn("auth.login", { outcome });
  return response;
}
