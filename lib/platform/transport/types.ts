// The seam between the outbox and whatever actually delivers mail. A transport reports one of three outcomes, and the
// difference between them is what lets the outbox send at most once:
//   accepted  the provider took the message (a queued receipt counts; delivery and bounces are tracked separately).
//   rejected  the provider refused it before accepting anything. `permanent` says whether retrying can ever help.
//   unknown   the transport cannot tell (a timeout, a dropped connection, a 5xx). The message may or may not be out.
// A transport returns `rejected` only when it can prove nothing was accepted. Anything doubtful is `unknown`. The one
// exception is a rejection with `acceptedByProvider: true`: the provider took the request and then reported this
// recipient as bounced or suppressed. That outcome is always permanent, and the outbox keeps the daily-cap unit for it.
import { log } from "../../log";
import type { MailTransportKind } from "../config";

export type { MailTransportKind };

/**
 * One `mail.transport.response` line per provider call (docs/platform/ARCHITECTURE.md, "Logs and traces"): the transport, the outcome,
 * the HTTP status or why there was none (`timeout`, `aborted`, `network`, `invalid_body`), a provider's numeric error code, and how long
 * it took. Never the recipient, the message, or the provider's error text (it can quote the request).
 */
export type TransportLogFields = {
  outcome: SendOutcome["status"];
  httpStatus?: number;
  failure?: "timeout" | "aborted" | "network" | "invalid_body";
  providerErrorCode?: number;
  durationMs: number;
};

export function logTransportResponse(transport: MailTransportKind, fields: TransportLogFields): void {
  const line = { transport, ...fields };
  if (fields.outcome === "accepted") log.info("mail.transport.response", line);
  else log.warn("mail.transport.response", line);
}

/** Why a request ended without an answer, as a code for the log line (see describeRequestFailure for the stored text). */
export function requestFailureCode(timeoutSignal: AbortSignal, callerSignal: AbortSignal): "timeout" | "aborted" | "network" {
  if (timeoutSignal.aborted) return "timeout";
  if (callerSignal.aborted) return "aborted";
  return "network";
}

/** One outbound message. The effect key correlates it with the outbox row and travels as the `X-AQD-Effect` header. */
export type MailMessage = {
  effectKey: string;
  from: string;
  to: string;
  subject: string;
  text: string;
};

export type SendOutcome =
  | { status: "accepted"; providerMessageId: string | null }
  | {
      status: "rejected";
      permanent: boolean;
      error: string;
      /**
       * True only when the provider accepted the request and then reported the recipient as bounced or suppressed. The
       * outbox keeps the reserved cap unit then. Left out, a rejection means nothing was accepted, and the unit is returned.
       */
      acceptedByProvider?: boolean;
    }
  | { status: "unknown"; error: string };

export interface MailTransport {
  readonly kind: MailTransportKind;
  /**
   * Sends one message, once. Never retries by itself. `signal` is the caller's deadline: when it aborts, the transport
   * stops waiting and reports `unknown`. Implementations resolve with an outcome rather than throwing; the outbox
   * treats a throw as `unknown` too.
   */
  send(message: MailMessage, signal: AbortSignal): Promise<SendOutcome>;
}

/** The longest error text kept from a transport or provider. Errors never carry mail content. */
export const MAX_ERROR_LENGTH = 300;

/** A short, single-line description of a thrown value, safe to store and audit. */
export function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_LENGTH) || "Unknown error";
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers shared by the transports and the outbox

/**
 * A signal that aborts after `ms`. Unlike `AbortSignal.timeout`, its timer keeps the process alive while a send is
 * pending, so a hung request still reaches its deadline. Call `clear` when the work is over so the timer does not linger.
 */
export function deadline(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${ms} ms.`)), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** Why a request ended without an answer: the transport's own timeout, the caller's deadline, or the network. */
export function describeRequestFailure(error: unknown, timeoutSignal: AbortSignal, callerSignal: AbortSignal): string {
  if (timeoutSignal.aborted) return "the request timed out";
  if (callerSignal.aborted) return "the request was aborted by the caller";
  return `network error: ${describeError(error)}`;
}

const MAX_RESPONSE_CHARS = 64 * 1024;

/** The response body as text, cut at 64 KiB so a misbehaving endpoint cannot flood memory or logs. */
export async function readResponseText(response: Response): Promise<string> {
  return (await response.text()).slice(0, MAX_RESPONSE_CHARS);
}

/** Parses JSON, returning undefined instead of throwing. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
