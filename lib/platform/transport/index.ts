// Chooses the mail transport from the environment (AQD_MAIL_TRANSPORT) and re-exports the transport pieces.
import {
  cloudflareEmailCredentials,
  emailSendKeyId,
  emailSendSecret,
  emailSendUrl,
  mailTransportKind,
  type MailTransportKind,
} from "../config";
import { CloudflareRestTransport } from "./cloudflare-rest";
import { CloudflareWorkerTransport } from "./cloudflare-worker";
import { FakeTransport } from "./fake";
import type { MailTransport } from "./types";

export { CloudflareRestTransport, type CloudflareRestTransportOptions } from "./cloudflare-rest";
export { CloudflareWorkerTransport, type CloudflareWorkerTransportOptions } from "./cloudflare-worker";
export { FakeTransport, type FakeBehavior, type RecordedSend } from "./fake";
export type { MailMessage, MailTransport, MailTransportKind, SendOutcome } from "./types";

export type CreateTransportOptions = {
  /** Overrides AQD_MAIL_TRANSPORT. */
  kind?: MailTransportKind;
  /** For tests: the fetch the HTTP transports use. */
  fetch?: typeof fetch;
};

/**
 * Builds the configured transport. `fake` (the default) records sends in memory and delivers nothing. The other kinds
 * read their credentials from the environment and throw, naming the variable, when one is missing or malformed.
 */
export function createTransport(options: CreateTransportOptions = {}): MailTransport {
  const kind = options.kind ?? mailTransportKind();
  switch (kind) {
    case "fake":
      return new FakeTransport();
    case "cloudflare-worker":
      return new CloudflareWorkerTransport({ url: emailSendUrl(), keyId: emailSendKeyId(), secret: emailSendSecret(), fetch: options.fetch });
    case "cloudflare-rest":
      return new CloudflareRestTransport({ ...cloudflareEmailCredentials(), fetch: options.fetch });
  }
}
