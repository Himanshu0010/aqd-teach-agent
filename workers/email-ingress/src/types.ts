// The shapes the Email Worker's handlers depend on. They are declared here, not imported from the Workers runtime, so
// the handlers run unchanged under Node in tests with fakes. src/index.ts adapts the real runtime objects to them.

/** The Worker's configuration. Plain vars live in wrangler.jsonc; the two secrets are set with `wrangler secret put`. */
export interface Env {
  /** App ingress endpoint the Worker POSTs admitted mail to, for example https://app.example.com/api/platform/ingress/email. */
  INGRESS_URL: string;
  INGRESS_KEY_ID: string;
  /** HMAC secret for Worker -> app (secret). */
  INGRESS_SECRET: string;
  /** Key id the app uses to sign `POST /send`. */
  SEND_KEY_ID: string;
  /** HMAC secret for app -> Worker (secret). Separate from INGRESS_SECRET. */
  SEND_SECRET: string;
  /** The one address mail may be sent from, for example agent@agents.example.com. */
  AGENT_ADDRESS: string;
  /** The `send_email` binding. */
  SEND_EMAIL: { send(message: unknown): Promise<unknown> };
}

/** The part of Cloudflare's ForwardableEmailMessage the Worker uses. */
export interface EmailMessageLike {
  /** Envelope sender (MAIL FROM); empty for a bounce. */
  readonly from: string;
  /** Envelope recipient (RCPT TO). */
  readonly to: string;
  /** The raw MIME message. A single-use stream. */
  readonly raw: ReadableStream<Uint8Array>;
  /** Refuses the message with a permanent SMTP error. */
  setReject(reason: string): void;
}

/** An incremental SHA-256, so a message larger than the cap can be hashed without being held in memory. */
export interface Sha256Stream {
  write(chunk: Uint8Array): Promise<void>;
  /** Closes the stream and returns the lowercase hex digest. */
  finish(): Promise<string>;
}

/** Everything the handlers take from the runtime, injected so tests can fake it. */
export interface Deps {
  fetch(input: string, init: RequestInit): Promise<Response>;
  /** Cloudflare's `EmailMessage` class from `cloudflare:email`. */
  EmailMessage: new (from: string, to: string, raw: string) => unknown;
  randomUUID(): string;
  newSha256(): Sha256Stream;
  now?(): Date;
}

/** The body of `POST /send` (docs/platform/ARCHITECTURE.md, "Email ingress protocol"). */
export type SendBody = {
  v: 1;
  effectKey: string;
  from: string;
  to: string;
  subject: string;
  text: string;
};
