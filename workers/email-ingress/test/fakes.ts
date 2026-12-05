// Fakes for the Worker's handler tests: the environment, the runtime dependencies, an inbound message, and requests.
import { createHash, randomUUID } from "node:crypto";
import { signRequest } from "../src/signing";
import type { Deps, EmailMessageLike, Env, Sha256Stream } from "../src/types";

export const INGRESS_SECRET = "ingress-test-secret-0123456789abcdef0123";
export const SEND_SECRET = "send-test-secret-0123456789abcdef012345";
export const AGENT = "agent@agents.example.com";
export const INGRESS_URL = "https://app.example.com/api/platform/ingress/email";
export const NOW = new Date("2026-12-05T10:00:00.000Z");
export const EFFECT_KEY = "a".repeat(64);

export class FakeEmailMessage {
  constructor(
    readonly from: string,
    readonly to: string,
    readonly raw: string,
  ) {}
}

export type FakeEnv = Env & { sent: FakeEmailMessage[] };

export function makeEnv(overrides: Partial<Env> = {}): FakeEnv {
  const sent: FakeEmailMessage[] = [];
  return {
    INGRESS_URL,
    INGRESS_KEY_ID: "ingress-test",
    INGRESS_SECRET,
    SEND_KEY_ID: "send-test",
    SEND_SECRET,
    AGENT_ADDRESS: AGENT,
    SEND_EMAIL: {
      async send(message: unknown) {
        sent.push(message as FakeEmailMessage);
        return undefined;
      },
    },
    ...overrides,
    sent,
  };
}

export type FetchCall = { url: string; init: RequestInit };

/** Deps with a fetch that records its calls and answers from `answer` (a Response, a status, or an Error to throw). */
export function makeDeps(answer: Response | number | Error = 200): { deps: Deps; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const deps: Deps = {
    async fetch(url, init) {
      calls.push({ url, init });
      if (answer instanceof Error) throw answer;
      return typeof answer === "number" ? new Response("{}", { status: answer }) : answer.clone();
    },
    EmailMessage: FakeEmailMessage,
    randomUUID,
    newSha256: nodeSha256,
    now: () => NOW,
  };
  return { deps, calls };
}

/** An incremental SHA-256 for Node, standing in for the Workers runtime's DigestStream. */
export function nodeSha256(): Sha256Stream {
  const hash = createHash("sha256");
  return {
    async write(chunk) {
      hash.update(chunk);
    },
    async finish() {
      return hash.digest("hex");
    },
  };
}

export const sha256Hex = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** A stream that yields the given chunks. `onRead` counts how many chunks were pulled. */
export function streamOf(chunks: Iterable<Uint8Array | string>, onRead: () => void = () => undefined, onCancel: () => void = () => undefined): ReadableStream<Uint8Array> {
  const iterator = chunks[Symbol.iterator]();
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = iterator.next();
      if (next.done) {
        controller.close();
        return;
      }
      onRead();
      controller.enqueue(typeof next.value === "string" ? encoder.encode(next.value) : next.value);
    },
    cancel: onCancel,
  });
}

export type FakeInbound = EmailMessageLike & { rejections: string[]; reads: number; cancelled: boolean };

export function inbound(raw: Uint8Array | string | Iterable<Uint8Array | string>, envelope: { from?: string; to?: string } = {}): FakeInbound {
  const message = { rejections: [] as string[], reads: 0, cancelled: false } as FakeInbound;
  const chunks = typeof raw === "string" || raw instanceof Uint8Array ? [raw] : raw;
  const stream = streamOf(
    chunks,
    () => {
      message.reads++;
    },
    () => {
      message.cancelled = true;
    },
  );
  Object.assign(message, {
    from: envelope.from ?? "alice@example.com",
    to: envelope.to ?? AGENT,
    raw: stream,
    setReject(reason: string) {
      message.rejections.push(reason);
    },
  });
  return message;
}

/** A raw message with Cloudflare's Authentication-Results first, as Email Routing prepends it. */
export function rawMail(options: { auth?: string | null; extraHeaders?: string[]; body?: string } = {}): string {
  const auth = options.auth === undefined ? "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass" : options.auth;
  return [
    ...(auth === null ? [] : [`Authentication-Results: ${auth}`]),
    "From: Alice <alice@example.com>",
    `To: ${AGENT}`,
    "Subject: Invoice 42",
    "Message-ID: <invoice-42@example.com>",
    ...(options.extraHeaders ?? []),
    "",
    options.body ?? "Please find the invoice attached.",
    "",
  ].join("\r\n");
}

export type SignedRequestOptions = {
  secret?: string;
  keyId?: string;
  timestamp?: number;
  /** Sign this body but send another, to model tampering. */
  sendBody?: string;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  /** Sign a different path than the request goes to. */
  signedPath?: string;
};

/** A request to the Worker, signed the way the app signs it. */
export async function signedRequest(body: string, options: SignedRequestOptions = {}): Promise<Request> {
  const path = options.path ?? "/send";
  const signature = await signRequest({
    secret: options.secret ?? SEND_SECRET,
    keyId: options.keyId ?? "send-test",
    method: "POST",
    pathname: options.signedPath ?? path,
    body,
    timestamp: options.timestamp ?? Math.floor(NOW.getTime() / 1000),
  });
  return new Request(`https://worker.example.workers.dev${path}`, {
    method: options.method ?? "POST",
    headers: { "content-type": "application/json", ...signature, ...options.headers },
    body: options.sendBody ?? body,
  });
}

export const sendBody = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  effectKey: EFFECT_KEY,
  from: AGENT,
  to: "finance@example.com",
  subject: "Fwd: Invoice 42",
  text: "Please find the invoice.",
  ...overrides,
});
