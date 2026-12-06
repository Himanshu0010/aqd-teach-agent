// Public, signed ingress for the Email Worker (docs/platform/ARCHITECTURE.md, "Email ingress protocol"). There is no
// session here: the HMAC signature over the exact request bytes is the authentication, and it is checked before the body
// is parsed. Answers: 200 once the event is committed, 401 for a bad signature, 400 for a body that is not an ingress
// body, 413 for an oversize body, and 503 for anything that should make the Worker temp-fail so the sender retries
// (platform not configured, missing credentials, database errors). No mail content is logged or returned.
//
// Logs (docs/platform/ARCHITECTURE.md, "Logs and traces"): `mail.ingress.received` (the body's size and the key id it claims),
// then the library's verified / signature_rejected / malformed / routed / stored lines, `mail.ingress.failed` for a 503, and the
// request's `http.request` line with the status and duration. All of them carry the request's trace.
import { withRequestLog, type RequestNote } from "@/lib/http-log";
import { errorFields, log } from "@/lib/log";
import { trustedListRelayDomains } from "@/lib/platform/config";
import { getPlatformPool, isPlatformConfigured } from "@/lib/platform/db";
import { admitInbound, InconclusiveAuthenticationError, IngressNotConfiguredError, MAX_INGRESS_BODY_BYTES } from "@/lib/platform/mail/ingress";
import { SIGNING_HEADERS } from "@/lib/platform/mail/signing";
import { readCapped } from "@/lib/read-body";

export const runtime = "nodejs";

const HEADERS = { "cache-control": "no-store" };
// Every answer names the request's trace in `x-aqd-trace-id` (withRequestLog), so the sender (or `npm run platform:mail-sim`) can
// find the message in the logs.
const reply = (body: Record<string, unknown>, status: number) => Response.json(body, { status, headers: HEADERS });
const unavailable = () => reply({ error: "unavailable" }, 503);
/** The key id a request claims, when it has the shape of one: it is logged before the signature says whether it is ours. */
const KEY_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The request runs under one trace (the Worker's `x-aqd-trace-id` when it sends a valid one, otherwise a new one): the event, its
 * `mail.decide` job, and everything that job leads to carry it (docs/platform/ARCHITECTURE.md, "Logs and traces").
 */
export function POST(req: Request) {
  return withRequestLog(req, (note) => admit(req, note), { trace: "header" });
}

async function admit(req: Request, note: RequestNote) {
  if (!isPlatformConfigured()) {
    log.error("mail.ingress.failed", { reason: "not_configured" });
    return reply({ error: "not_configured" }, 503);
  }
  const rawBody = await readCapped(req, MAX_INGRESS_BODY_BYTES);
  const claimedKey = req.headers.get(SIGNING_HEADERS.keyId) ?? "";
  if (rawBody === undefined) {
    log.warn("mail.ingress.received", { outcome: "too_large", maxBytes: MAX_INGRESS_BODY_BYTES, keyId: KEY_ID.test(claimedKey) ? claimedKey : null });
    return reply({ error: "too_large" }, 413);
  }
  log.info("mail.ingress.received", { bytes: Buffer.byteLength(rawBody), keyId: KEY_ID.test(claimedKey) ? claimedKey : null });

  // The relays whose signature is trusted to cover List-Id (AQD_TRUSTED_LIST_RELAY_DOMAINS). A bad value is an operator
  // mistake: the Worker temp-fails and the sender retries once it is fixed. The line names the variable, never its value.
  let trustedRelayDomains: string[];
  try {
    trustedRelayDomains = trustedListRelayDomains();
  } catch {
    log.error("mail.ingress.failed", { reason: "config", variable: "AQD_TRUSTED_LIST_RELAY_DOMAINS" });
    return unavailable();
  }

  try {
    const outcome = await admitInbound(
      getPlatformPool(),
      { rawBody, headers: req.headers, method: req.method, pathname: new URL(req.url).pathname },
      { source: { trustedRelayDomains } },
    );
    if (outcome.ok) {
      note({ outcome: outcome.status, eventId: outcome.eventId });
      return reply({ status: outcome.status, eventId: outcome.eventId }, 200);
    }
    // The library logged why (a reason code such as "stale" or "bad_signature"; never mail content).
    note({ outcome: outcome.error, ...("reason" in outcome ? { reason: outcome.reason } : {}) });
    switch (outcome.error) {
      case "unauthorized":
        return reply({ error: "unauthorized" }, 401);
      case "too_large":
        return reply({ error: "too_large" }, 413);
      case "malformed":
        return reply({ error: "malformed", reason: outcome.reason }, 400);
    }
  } catch (error) {
    log.error("mail.ingress.failed", failure(error));
    return unavailable();
  }
}

/**
 * What to log about a failure. A configuration error names the missing variable (never its value). Anything else is
 * its class and database code only, since a database error message can quote the values being written, which come from mail.
 */
function failure(error: unknown): Record<string, string | number> {
  if (error instanceof IngressNotConfiguredError) {
    const variable = /\b(AQD_[A-Z_]+)\b/.exec(error.message)?.[1];
    return { reason: "config", ...(variable === undefined ? {} : { variable }) };
  }
  if (error instanceof InconclusiveAuthenticationError) return { reason: "temperror" };
  return { reason: "error", ...errorFields(error) };
}
