// The Email Worker's two jobs, as plain functions with injected dependencies (docs/platform/ARCHITECTURE.md,
// "Email ingress protocol"):
//   handleEmail  inbound SMTP -> signed POST to the app's ingress endpoint
//   handleFetch  signed `POST /send` from the app -> mail out through the `send_email` binding, and `GET /health`
// Nothing here imports the Workers runtime, so the tests run these functions under Node with fakes.
import { signRequest, verifyRequest } from "./signing";
import { buildRawMessage, firstAuthenticationResults, isAddress, toBase64, validateSendBody } from "./message";
import type { Deps, EmailMessageLike, Env } from "./types";

/** The most raw MIME the Worker sends to the app; a larger message goes as `raw: null, truncated: true`. */
export const MAX_RAW_BYTES = 512 * 1024;
/** The most the Worker will read from one message's stream before refusing it. Cloudflare's own limit is 25 MiB. */
export const MAX_DRAIN_BYTES = 64 * 1024 * 1024;
/** How much of the start of a message is kept to read headers from, even when the message is truncated. */
const HEAD_BYTES = 64 * 1024;
/** The app's verifier refuses bodies over 1 MiB, so the Worker refuses them before verifying anything. */
export const MAX_SEND_BODY_BYTES = 1024 * 1024;
const INGRESS_TIMEOUT_MS = 25_000;
/** The header the app reads a trace id from (lib/log.ts TRACE_HEADER). */
export const TRACE_HEADER = "x-aqd-trace-id";

// ---------------------------------------------------------------------------------------------------------------
// Inbound mail

export type EmailResult =
  /** The app answered 2xx; Cloudflare acknowledges the message. */
  | "delivered"
  /** `setReject` was called: a permanent SMTP failure the sending server should not retry. */
  | "rejected";

/**
 * Hands one inbound message to the app. The raw MIME is read once from its single-use stream: at most 512 KiB is sent
 * (base64), a larger message goes as `raw: null, truncated: true` with the digest and size of the whole message, and
 * the rest of the stream is still drained so the digest covers every byte.
 *
 *   2xx                   delivered
 *   a message over the    refused with a short reason (`setReject`, a permanent failure); the only permanent
 *   drain limit           rejection, because the sender caused it
 *   anything else, or     this throws, so Cloudflare answers the sender with a temporary SMTP failure and the sender
 *   a network error       retries; the app deduplicates redeliveries. That includes 400 and 401, which can only mean
 *                         the Worker and the app disagree (secret, key id, clock, version), never a fault of the sender.
 */
export async function handleEmail(message: EmailMessageLike, env: Env, deps: Deps): Promise<EmailResult> {
  const ingress = ingressTarget(env);
  const raw = await readRaw(message.raw, deps);
  if (raw === "too_large") {
    message.setReject("The message is too large.");
    return "rejected";
  }

  const now = deps.now?.() ?? new Date();
  const body = JSON.stringify({
    v: 1,
    envelope: { from: message.from, to: message.to },
    receivedAt: now.toISOString(),
    rawSize: raw.size,
    rawSha256: raw.sha256,
    raw: raw.bytes === null ? null : toBase64(raw.bytes),
    truncated: raw.bytes === null,
    // The first Authentication-Results field, read in order from the raw headers. Null means the message had none.
    cfAuthenticationResults: firstAuthenticationResults(raw.head),
  });
  const headers = await signRequest({ secret: env.INGRESS_SECRET, keyId: env.INGRESS_KEY_ID, method: "POST", pathname: ingress.pathname, body, timestamp: seconds(now) });
  // The delivery's trace starts here (docs/platform/ARCHITECTURE.md, "Logs and traces"): the app adopts it, so the event, its decision
  // and its send carry it. It is outside the signature on purpose: the app accepts only the shape of a trace id, which proves nothing.
  const traceId = deps.randomUUID().replaceAll("-", "");
  const response = await deps.fetch(ingress.href, {
    method: "POST",
    headers: { "content-type": "application/json", [TRACE_HEADER]: traceId, ...headers },
    body,
    // workerd does not implement "error"; "manual" returns a 3xx as-is, and any non-2xx answer is handled below.
    redirect: "manual",
    signal: AbortSignal.timeout(INGRESS_TIMEOUT_MS),
  });
  await response.body?.cancel().catch(() => undefined); // Release the connection; the answer is in the status.

  if (response.status >= 200 && response.status < 300) return "delivered";
  // A 400 or a 401 can only come from this Worker's own request: a secret or key id that differs from the app's, a clock
  // that drifted past the replay window, or a body the app's schema refuses after a one-sided deploy. The sender had no
  // part in it, so a permanent rejection would bounce real mail (and a mailing list may drop a member that bounces)
  // over an operator mistake. Temp-failing lets the sender's server retry for days while the configuration is fixed.
  throw new Error(`The ingress endpoint answered ${response.status}; asking the sender to retry.`);
}

const seconds = (date: Date): number => Math.floor(date.getTime() / 1000);

function ingressTarget(env: Env): URL {
  if (!env.INGRESS_URL || !env.INGRESS_KEY_ID || !env.INGRESS_SECRET) throw new Error("The Worker is missing INGRESS_URL, INGRESS_KEY_ID, or INGRESS_SECRET.");
  return new URL(env.INGRESS_URL);
}

type RawMessage = {
  /** The whole message, or null when it is over the cap. */
  bytes: Uint8Array | null;
  /** The start of the message, for reading headers. */
  head: Uint8Array;
  /** Bytes in the whole message. */
  size: number;
  /** SHA-256 of the whole message, as lowercase hex. */
  sha256: string;
};

/** Reads the stream once: hashes every byte, keeps the first 512 KiB, and refuses a message past the drain limit. */
async function readRaw(stream: ReadableStream<Uint8Array>, deps: Deps): Promise<RawMessage | "too_large"> {
  const reader = stream.getReader();
  const hash = deps.newSha256();
  let kept: Uint8Array[] | null = [];
  let keptBytes = 0;
  let size = 0;
  let head: Uint8Array | null = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > MAX_DRAIN_BYTES) {
        await reader.cancel();
        return "too_large";
      }
      if (kept) {
        kept.push(value);
        keptBytes += value.byteLength;
        if (keptBytes > MAX_RAW_BYTES) {
          head = concat(kept, HEAD_BYTES);
          kept = null; // Over the cap: stop keeping bytes, keep hashing and counting.
        }
      }
      await hash.write(value);
    }
  } finally {
    reader.releaseLock();
  }
  const sha256 = await hash.finish();
  if (kept === null) return { bytes: null, head: head!, size, sha256 };
  const bytes = concat(kept, Infinity);
  return { bytes, head: bytes.subarray(0, HEAD_BYTES), size, sha256 };
}

function concat(chunks: readonly Uint8Array[], limit: number): Uint8Array {
  const total = Math.min(limit, chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= total) break;
    const piece = chunk.subarray(0, total - offset);
    out.set(piece, offset);
    offset += piece.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP: /send and /health

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const refuse = (status: number, error: string): Response => json(status, { accepted: false, error });

/**
 * `POST /send` sends one message for the app. The signature is verified before the body is parsed.
 * `GET /health` answers 200. Everything else is 404.
 */
export async function handleFetch(request: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") return json(200, { ok: true });
  if (request.method === "POST" && url.pathname === "/send") return handleSend(request, url, env, deps);
  return json(404, { error: "not_found" });
}

async function handleSend(request: Request, url: URL, env: Env, deps: Deps): Promise<Response> {
  if (!env.SEND_KEY_ID || !env.SEND_SECRET || !isAddress(env.AGENT_ADDRESS)) return refuse(500, "The Worker is not configured to send.");

  const bytes = await readBounded(request, MAX_SEND_BODY_BYTES);
  if (bytes === null) return refuse(413, "The request body is too large.");

  const verified = await verifyRequest({
    keys: { [env.SEND_KEY_ID]: env.SEND_SECRET },
    method: request.method,
    pathname: url.pathname,
    headers: request.headers,
    body: bytes,
    nowSeconds: seconds(deps.now?.() ?? new Date()),
    maxBodyBytes: MAX_SEND_BODY_BYTES,
  });
  if (!verified.ok) return refuse(401, "Unauthorized.");

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return refuse(400, "The body is not valid JSON.");
  }
  const send = validateSendBody(parsed, env.AGENT_ADDRESS);
  if (!send.ok) return refuse(400, send.error);

  const domain = send.body.from.slice(send.body.from.indexOf("@") + 1);
  const fallbackMessageId = `<${deps.randomUUID()}@${domain}>`;
  const raw = buildRawMessage({ body: send.body, messageId: fallbackMessageId, date: deps.now?.() ?? new Date() });
  try {
    const result = await env.SEND_EMAIL.send(new deps.EmailMessage(send.body.from, send.body.to, raw));
    // The binding may report the provider's own message id; otherwise the Message-ID written into the message is it.
    const reported = typeof (result as { messageId?: unknown } | undefined)?.messageId === "string" ? (result as { messageId: string }).messageId : null;
    return json(200, { accepted: true, messageId: reported ?? fallbackMessageId });
  } catch (error) {
    // The binding failed after the request was valid. Whether anything was handed to Cloudflare is not known, so this
    // is a 502 and the app records the outcome as unknown instead of retrying.
    return refuse(502, `The send failed: ${error instanceof Error ? error.message : String(error)}`.replace(/\s+/g, " ").slice(0, 200));
  }
}

/** Reads a request body up to a limit; null when it is larger. Reads nothing when Content-Length already says so. */
async function readBounded(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return concat(chunks, Infinity);
}
