// Public, signed ingress for the Email Worker (docs/platform/ARCHITECTURE.md, "Email ingress protocol"). There is no
// session here: the HMAC signature over the exact request bytes is the authentication, and it is checked before the body
// is parsed. Answers: 200 once the event is committed, 401 for a bad signature, 400 for a body that is not an ingress
// body, 413 for an oversize body, and 503 for anything that should make the Worker temp-fail so the sender retries
// (platform not configured, missing credentials, database errors). No mail content is logged or returned.
import { currentTraceId, newTraceId, TRACE_HEADER, traceIdFromHeaders, withLogContext } from "@/lib/log";
import { trustedListRelayDomains } from "@/lib/platform/config";
import { getPlatformPool, isPlatformConfigured } from "@/lib/platform/db";
import { admitInbound, IngressNotConfiguredError, MAX_INGRESS_BODY_BYTES } from "@/lib/platform/mail/ingress";
import { readCapped } from "@/lib/read-body";

export const runtime = "nodejs";

const HEADERS = { "cache-control": "no-store" };
// Every answer names the request's trace, so the sender (or `npm run platform:mail-sim`) can find the message in the logs.
const reply = (body: Record<string, unknown>, status: number) => {
  const traceId = currentTraceId();
  return Response.json(body, { status, headers: traceId === null ? HEADERS : { ...HEADERS, [TRACE_HEADER]: traceId } });
};
const unavailable = () => reply({ error: "unavailable" }, 503);

/**
 * The request runs under one trace (the Worker's `x-aqd-trace-id` when it sends a valid one, otherwise a new one): the event, its
 * `mail.decide` job, and everything that job leads to carry it (docs/platform/ARCHITECTURE.md, "Logs and traces").
 */
export function POST(req: Request) {
  return withLogContext({ traceId: traceIdFromHeaders(req.headers) ?? newTraceId() }, () => admit(req));
}

async function admit(req: Request) {
  if (!isPlatformConfigured()) return reply({ error: "not_configured" }, 503);
  const rawBody = await readCapped(req, MAX_INGRESS_BODY_BYTES);
  if (rawBody === undefined) return reply({ error: "too_large" }, 413);

  // The relays whose signature is trusted to cover List-Id (AQD_TRUSTED_LIST_RELAY_DOMAINS). A bad value is an operator
  // mistake: the Worker temp-fails and the sender retries once it is fixed. The message names the variable, never its value.
  let trustedRelayDomains: string[];
  try {
    trustedRelayDomains = trustedListRelayDomains();
  } catch (error) {
    console.error(`Platform email ingress is misconfigured: ${error instanceof Error ? error.message : "invalid configuration"}`);
    return unavailable();
  }

  try {
    const outcome = await admitInbound(
      getPlatformPool(),
      { rawBody, headers: req.headers, method: req.method, pathname: new URL(req.url).pathname },
      { source: { trustedRelayDomains } },
    );
    if (outcome.ok) return reply({ status: outcome.status, eventId: outcome.eventId }, 200);
    switch (outcome.error) {
      case "unauthorized":
        // The reason is a code such as "stale" or "bad_signature"; it helps an operator and is never mail content.
        console.warn(`Platform email ingress refused a request: ${outcome.reason}.`);
        return reply({ error: "unauthorized" }, 401);
      case "too_large":
        return reply({ error: "too_large" }, 413);
      case "malformed":
        console.warn(`Platform email ingress refused a malformed body: ${outcome.reason}.`);
        return reply({ error: "malformed", reason: outcome.reason }, 400);
    }
  } catch (error) {
    console.error(`Platform email ingress failed: ${describeFailure(error)}.`);
    return unavailable();
  }
}

/**
 * What to log about a failure. A configuration error names the missing variable (never its value). Anything else is
 * its class and database code only, since a database error message can quote the values being written, which come from mail.
 */
function describeFailure(error: unknown): string {
  if (error instanceof IngressNotConfiguredError) return error.message.replace(/\.$/, "");
  const name = error instanceof Error ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? `${name} ${code}` : name;
}
