// Sends mail through the Cloudflare Email Sending REST API:
//   POST https://api.cloudflare.com/client/v4/accounts/{account_id}/email/sending/send
//   Authorization: Bearer <API token>, JSON body { from, to, subject, text, headers }
// (https://developers.cloudflare.com/email-service/api/send-emails/rest-api/, checked against the page and its error table.)
//
// The effect key travels as the custom header `X-AQD-Effect`, which Cloudflare allows because it starts with `X-`. The
// response carries `result.message_id`, which is stored as the provider message id.
//
//   200 success                 accepted (delivered or queued); a hard bounce or a suppressed recipient is a permanent
//                               rejection that Cloudflare did accept first (`acceptedByProvider`)
//   400, 401, 403, 404, ...     rejected, permanently: the request was refused and nothing was sent
//   409 (sending not ready)     rejected, not permanently: Cloudflare says nothing was sent, so retry after setup
//   429 (throttled)             rejected, not permanently: refused before sending
//   timeout, network, 5xx, ...  unknown
import * as v from "valibot";
import {
  deadline,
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
const PERMANENT_REFUSALS = new Set([400, 401, 403, 404, 413, 422]);
const RETRYABLE_REFUSALS = new Set([409, 429]);

export type CloudflareRestTransportOptions = {
  apiToken: string;
  accountId: string;
  /** How long to wait for Cloudflare's answer. Default 30 s. */
  timeoutMs?: number;
  /** For tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** For tests. Defaults to https://api.cloudflare.com/client/v4. */
  baseUrl?: string;
};

const ADDRESS_LIST = v.optional(v.array(v.string()));
const SuccessEnvelope = v.object({
  success: v.literal(true),
  result: v.object({
    message_id: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(998)))),
    delivered: ADDRESS_LIST,
    queued: ADDRESS_LIST,
    permanent_bounces: ADDRESS_LIST,
    suppressed_recipients: ADDRESS_LIST,
  }),
});
const ErrorEnvelope = v.object({ errors: v.optional(v.array(v.object({ code: v.optional(v.number()), message: v.optional(v.string()) }))) });

export class CloudflareRestTransport implements MailTransport {
  readonly kind = "cloudflare-rest" as const;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: CloudflareRestTransportOptions) {
    if (!/^[A-Za-z0-9]{1,64}$/.test(options.accountId)) throw new TypeError("The Cloudflare account id must be letters and digits only.");
    if (!options.apiToken.trim()) throw new TypeError("The Cloudflare API token is empty.");
    this.url = `${(options.baseUrl ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "")}/accounts/${options.accountId}/email/sending/send`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async send(message: MailMessage, signal: AbortSignal): Promise<SendOutcome> {
    const body = JSON.stringify({
      from: message.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      headers: { "X-AQD-Effect": message.effectKey },
    });
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const timeout = deadline(this.timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { authorization: `Bearer ${this.options.apiToken}`, "content-type": "application/json" },
        body,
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
    const outcome = interpret(response.status, text, message.to);
    const providerErrorCode = providerCode(text);
    logTransportResponse(this.kind, {
      outcome: outcome.status,
      httpStatus: response.status,
      ...(providerErrorCode === undefined ? {} : { providerErrorCode }),
      durationMs: elapsed(),
    });
    return outcome;
  }
}

/** Cloudflare's numeric error code (`10204`), the one part of its error list a log line may carry. */
function providerCode(text: string): number | undefined {
  const parsed = v.safeParse(ErrorEnvelope, parseJson(text));
  return parsed.success ? parsed.output.errors?.[0]?.code : undefined;
}

function interpret(status: number, text: string, recipient: string): SendOutcome {
  const json = parseJson(text);
  if (status === 200) {
    const success = v.safeParse(SuccessEnvelope, json);
    if (!success.success) return { status: "unknown", error: "Cloudflare answered 200 without a success result" };
    const { result } = success.output;
    const has = (list: string[] | undefined) => list?.some((address) => address.toLowerCase() === recipient.toLowerCase()) ?? false;
    if (has(result.permanent_bounces)) return { status: "rejected", permanent: true, acceptedByProvider: true, error: "Cloudflare reported a permanent bounce for the recipient" };
    if (has(result.suppressed_recipients)) return { status: "rejected", permanent: true, acceptedByProvider: true, error: "Cloudflare dropped the recipient as suppressed" };
    return { status: "accepted", providerMessageId: result.message_id ?? null };
  }
  if (PERMANENT_REFUSALS.has(status)) return { status: "rejected", permanent: true, error: refusal(status, json) };
  if (RETRYABLE_REFUSALS.has(status)) return { status: "rejected", permanent: false, error: refusal(status, json) };
  return { status: "unknown", error: refusal(status, json) };
}

/** `Cloudflare answered 403: 10204 email.sending.error.email.sender_not_configured`, from the API's own error list. */
function refusal(status: number, json: unknown): string {
  const parsed = v.safeParse(ErrorEnvelope, json);
  const first = parsed.success ? parsed.output.errors?.[0] : undefined;
  const detail = first ? `: ${[first.code, first.message].filter((part) => part !== undefined).join(" ")}` : "";
  return `Cloudflare answered ${status}${detail}`.replace(/\s+/g, " ").slice(0, MAX_ERROR_LENGTH);
}
