// Sends mail through the Email Worker's signed `POST /send` endpoint (workers/email-ingress). The Worker owns the
// Cloudflare `send_email` binding, so the app holds only a narrow HMAC credential instead of an account token.
//
//   200 { accepted: true, messageId }   accepted
//   4xx { accepted: false, error }      rejected, permanently: the Worker refused the request and sent nothing
//   timeout, network error, 5xx, or     unknown: the Worker may have handed the message to Cloudflare before failing
//   anything else
import * as v from "valibot";
import { SendBody } from "../contracts";
import { signRequest } from "../mail/signing";
import {
  deadline,
  describeError,
  describeRequestFailure,
  logTransportResponse,
  MAX_ERROR_LENGTH,
  parseJson,
  readResponseText,
  requestFailureCode,
  type MailMessage,
  type MailTransport,
  type SendOutcome,
} from "./types";

const DEFAULT_TIMEOUT_MS = 30_000;

export type CloudflareWorkerTransportOptions = {
  /** The Worker's `/send` URL. The signature covers its pathname. */
  url: string;
  keyId: string;
  secret: string;
  /** How long to wait for the Worker's answer. Default 30 s. */
  timeoutMs?: number;
  /** For tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
};

const Accepted = v.object({ accepted: v.literal(true), messageId: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(998)))) });
const Rejected = v.object({ accepted: v.literal(false), error: v.optional(v.string()) });

export class CloudflareWorkerTransport implements MailTransport {
  readonly kind = "cloudflare-worker" as const;
  private readonly url: URL;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: CloudflareWorkerTransportOptions) {
    this.url = new URL(options.url);
    if (this.url.protocol !== "https:" && this.url.protocol !== "http:") throw new TypeError("The Email Worker URL must be http or https.");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async send(message: MailMessage, signal: AbortSignal): Promise<SendOutcome> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const body = v.safeParse(SendBody, { v: 1, ...message });
    // A message the Worker would refuse anyway is refused here, before any request leaves.
    if (!body.success) {
      logTransportResponse(this.kind, { outcome: "rejected", failure: "invalid_body", durationMs: elapsed() });
      return { status: "rejected", permanent: true, error: `the message is not a valid send body: ${body.issues.map((issue) => v.getDotPath(issue) ?? "body").join(", ")}` };
    }
    const payload = JSON.stringify(body.output);

    const timeout = deadline(this.timeoutMs);
    let response: Response;
    let text: string;
    try {
      const headers = await signRequest({ secret: this.options.secret, keyId: this.options.keyId, method: "POST", pathname: this.url.pathname, body: payload });
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: payload,
        redirect: "error",
        signal: AbortSignal.any([signal, timeout.signal]),
      });
      text = await readResponseText(response);
    } catch (error) {
      logTransportResponse(this.kind, { outcome: "unknown", failure: requestFailureCode(timeout.signal, signal), durationMs: elapsed() });
      return { status: "unknown", error: describeRequestFailure(error, timeout.signal, signal) };
    } finally {
      timeout.clear();
    }
    const outcome = interpret(response.status, text);
    logTransportResponse(this.kind, { outcome: outcome.status, httpStatus: response.status, durationMs: elapsed() });
    return outcome;
  }
}

function interpret(status: number, text: string): SendOutcome {
  const json = parseJson(text);
  if (status === 200) {
    const accepted = v.safeParse(Accepted, json);
    return accepted.success
      ? { status: "accepted", providerMessageId: accepted.output.messageId ?? null }
      : { status: "unknown", error: "the Email Worker answered 200 without an acceptance" };
  }
  if (status >= 400 && status < 500) {
    const rejected = v.safeParse(Rejected, json);
    if (rejected.success) return { status: "rejected", permanent: true, error: `the Email Worker refused the send (${status}): ${rejected.output.error ?? "no reason given"}`.slice(0, MAX_ERROR_LENGTH) };
  }
  // The Worker's own error text carries no mail content, so an operator can see why it failed.
  const detail = v.safeParse(v.object({ error: v.string() }), json);
  return { status: "unknown", error: `the Email Worker answered ${status}${detail.success ? `: ${describeError(detail.output.error)}` : ""}`.slice(0, MAX_ERROR_LENGTH) };
}
