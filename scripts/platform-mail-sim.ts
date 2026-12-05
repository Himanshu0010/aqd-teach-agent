// The local stand-in for the Cloudflare Email Worker: signs and POSTs one message to a running app's ingress route, with a
// Cloudflare-style Authentication-Results header for the sender's domain. Use it to try the whole mail path (enrollment,
// shadow, live) without Cloudflare:
//
//   npm run platform:mail-sim -- --fixture invoice-vendor --enroll-code aqd-enroll-...      # the enrollment test message
//   npm run platform:mail-sim -- --fixture invoice-vendor --fresh-id                        # the next mail from that feed
//   npm run platform:mail-sim -- --file ./some.eml --from billing@vendor.example.com --auth fail
//   npm run platform:mail-sim -- --list                                                     # the built-in fixtures
//
// It reads AQD_EMAIL_INGRESS_SECRET, AQD_EMAIL_INGRESS_KEY_ID and AQD_AGENT_EMAIL_ADDRESS from the environment (.env), the
// same values the app and the real Worker use. The message is sent exactly as the Worker would send it: the first
// 512 KiB of the raw MIME, its SHA-256 and size, and the Authentication-Results value as a separate field.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INGRESS_MAX_HEAD_BYTES, INGRESS_MAX_RAW_BYTES, type IngressBody } from "../lib/platform/contracts";
import { INGRESS_PATH } from "../lib/platform/mail/ingress";
import { signRequest } from "../lib/platform/mail/signing";
import { newMailByName, NEW_MAIL } from "../test/fixtures/platform-inbox";

export const DEFAULT_URL = `http://127.0.0.1:4310${INGRESS_PATH}`;
const CLOUDFLARE_ISSUER = "mx.cloudflare.net";

/** The user gave the simulator something it cannot use. The message is meant to be read. */
export class SimUsageError extends Error {
  override name = "SimUsageError";
}

export type SimSource = { kind: "file"; path: string } | { kind: "fixture"; name: string } | { kind: "raw"; raw: string };

export type SimOptions = {
  url: string;
  source: SimSource;
  /** The shared agent address the message is delivered to (the SMTP envelope recipient). */
  to: string;
  /** The sender. Default: the message's own From address. It becomes the From header, the envelope sender, and the domain that authenticates. */
  from?: string;
  /** Whether the Authentication-Results report passing or failing checks. */
  auth: "pass" | "fail";
  /** Carry this enrollment code in the subject, as the owner's test message does. */
  enrollCode?: string;
  /** Add a List-Id header: the message arrives through this mailing list. */
  listId?: string;
  /** A relay that DKIM-signed the message (for example `googlegroups.com`). With it, only that domain authenticates, as for mail a group re-sent. */
  dkimDomain?: string;
  /** Replace the Message-ID with a fresh one, so the delivery is not recognised as a repeat. */
  freshId: boolean;
  subject?: string;
  keyId: string;
  secret: string;
  /** When the Worker received it. Default now. */
  receivedAt?: Date;
};

export type SimMessage = {
  /** The message as sent: Authentication-Results on top, CRLF line endings. */
  raw: string;
  envelope: { from: string; to: string };
  authResults: string;
};

export type SimResult = { status: number; body: unknown };

// ---------------------------------------------------------------------------------------------------------------
// Arguments

const USAGE = `Usage: npm run platform:mail-sim -- (--file <path.eml> | --fixture <name>) [options]

  --file <path>        a raw .eml file to send
  --fixture <name>     a built-in message (see --list)
  --from <address>     the sender: From header, envelope sender, and the authenticated domain (default: the message's own From)
  --to <address>       the shared agent address it is delivered to (default: AQD_AGENT_EMAIL_ADDRESS)
  --auth pass|fail     whether the Cloudflare Authentication-Results report passing or failing checks (default pass)
  --enroll-code <code> add the skill's enrollment code to the message body (the owner's test message)
  --list-id <id>       add a List-Id header (the message arrives through that mailing list)
  --dkim-domain <d>    the relay that signed it, for a message a group re-sent (with --list-id); only that domain authenticates
  --fresh-id           give the message a new Message-ID, so it is not a repeat of an earlier delivery
  --subject <text>     replace the subject
  --url <url>          the ingress URL (default ${DEFAULT_URL})
  --list               print the built-in fixtures and exit
  --help               print this text and exit`;

/** The environment a command reads: the process's own, or a test's. */
export type Env = Readonly<Record<string, string | undefined>>;

export type ParsedArgs = { kind: "help" } | { kind: "list" } | { kind: "send"; options: SimOptions };

const FLAGS_WITH_VALUE = new Set(["--file", "--fixture", "--from", "--to", "--auth", "--enroll-code", "--list-id", "--dkim-domain", "--subject", "--url"]);

/** Reads the command line. Credentials come from the environment (`env`), never from flags, so they stay out of shell history. */
export function parseSimArgs(argv: readonly string[], env: Env = process.env): ParsedArgs {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    if (flag === "--help" || flag === "-h") return { kind: "help" };
    if (flag === "--list") return { kind: "list" };
    if (flag === "--fresh-id") {
      switches.add(flag);
      continue;
    }
    if (!FLAGS_WITH_VALUE.has(flag)) throw new SimUsageError(`Unknown option ${JSON.stringify(flag.slice(0, 40))}.\n\n${USAGE}`);
    const value = argv[++index];
    if (value === undefined || value.startsWith("--")) throw new SimUsageError(`${flag} needs a value.`);
    if (values.has(flag)) throw new SimUsageError(`${flag} was given twice.`);
    values.set(flag, value);
  }

  const file = values.get("--file");
  const fixture = values.get("--fixture");
  if ((file === undefined) === (fixture === undefined)) throw new SimUsageError(`Give exactly one of --file and --fixture.\n\n${USAGE}`);
  const auth = values.get("--auth") ?? "pass";
  if (auth !== "pass" && auth !== "fail") throw new SimUsageError("--auth must be pass or fail.");
  if (values.has("--dkim-domain") && !values.has("--list-id")) throw new SimUsageError("--dkim-domain describes a relay, so it goes with --list-id.");

  const to = values.get("--to") ?? env.AQD_AGENT_EMAIL_ADDRESS?.trim().toLowerCase();
  if (to === undefined || to === "") throw new SimUsageError("Say where to deliver it with --to, or set AQD_AGENT_EMAIL_ADDRESS.");
  const secret = env.AQD_EMAIL_INGRESS_SECRET;
  const keyId = env.AQD_EMAIL_INGRESS_KEY_ID;
  if (secret === undefined || secret === "") throw new SimUsageError("AQD_EMAIL_INGRESS_SECRET is not set.");
  if (keyId === undefined || keyId === "") throw new SimUsageError("AQD_EMAIL_INGRESS_KEY_ID is not set.");

  const code = values.get("--enroll-code");
  if (code !== undefined && !/^aqd-enroll-[0-9a-f]{24}$/i.test(code)) throw new SimUsageError("--enroll-code must look like aqd-enroll- followed by 24 hex characters.");
  const options: SimOptions = {
    url: values.get("--url") ?? DEFAULT_URL,
    source: file !== undefined ? { kind: "file", path: file } : { kind: "fixture", name: fixture! },
    to,
    auth,
    freshId: switches.has("--fresh-id"),
    keyId,
    secret,
    ...(values.has("--from") ? { from: values.get("--from")! } : {}),
    ...(code === undefined ? {} : { enrollCode: code.toLowerCase() }),
    ...(values.has("--list-id") ? { listId: values.get("--list-id")! } : {}),
    ...(values.has("--dkim-domain") ? { dkimDomain: values.get("--dkim-domain")! } : {}),
    ...(values.has("--subject") ? { subject: values.get("--subject")! } : {}),
  };
  assertUrl(options.url);
  return { kind: "send", options };
}

function assertUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SimUsageError("--url must be an http or https URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new SimUsageError("--url must be an http or https URL.");
}

/** The built-in fixtures, one per line, for `--list`. */
export function describeFixtures(): string {
  return NEW_MAIL.map((mail) => `${mail.name.padEnd(24)} agent ${mail.feed.toUpperCase()}  expected: ${mail.expect.action}${mail.expect.ruleId ? ` (${mail.expect.ruleId})` : ` (${mail.expect.reason})`}`).join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Building the message

const CRLF = "\r\n";

/** The message with CRLF line endings throughout. */
const withCrlf = (raw: string) => raw.replace(/\r\n|\r|\n/g, CRLF);

/** Where the header section ends: the index of the blank line's first character, or the end of the text when there is no body. */
function headerEnd(raw: string): number {
  const index = raw.indexOf(`${CRLF}${CRLF}`);
  return index === -1 ? raw.length : index;
}

/** The unfolded value of the first header called `name` in the header section, or null. */
export function headerValue(raw: string, name: string): string | null {
  const wanted = name.toLowerCase();
  const lines = raw.slice(0, headerEnd(raw)).split(CRLF);
  for (let index = 0; index < lines.length; index++) {
    const colon = lines[index]!.indexOf(":");
    if (colon <= 0 || /^[ \t]/.test(lines[index]!) || lines[index]!.slice(0, colon).toLowerCase() !== wanted) continue;
    let value = lines[index]!.slice(colon + 1);
    while (/^[ \t]/.test(lines[index + 1] ?? "")) value += ` ${lines[++index]!.trim()}`;
    return value.trim();
  }
  return null;
}

/** Replaces the first header called `name` (and its folded lines) with `value`, or adds it at the end of the header section. */
export function withHeader(raw: string, name: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new SimUsageError(`A header value cannot contain a line break (${name}).`);
  const end = headerEnd(raw);
  const lines = raw.slice(0, end).split(CRLF);
  const wanted = name.toLowerCase();
  const result: string[] = [];
  let replaced = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const colon = line.indexOf(":");
    if (!replaced && colon > 0 && !/^[ \t]/.test(line) && line.slice(0, colon).toLowerCase() === wanted) {
      result.push(`${name}: ${value}`);
      while (/^[ \t]/.test(lines[index + 1] ?? "")) index++;
      replaced = true;
    } else result.push(line);
  }
  if (!replaced) result.push(`${name}: ${value}`);
  return result.join(CRLF) + raw.slice(end);
}

/**
 * Adds a line to the end of the body of a single-part message. The enrollment code goes in the body, never the Subject:
 * a signature covers the body, while anyone holding a signed message can put another Subject above the signed one.
 * A multipart or base64 body cannot take a plain line safely, so the caller has to put the code there by hand.
 */
export function withBodyLine(raw: string, line: string): string {
  if (/[\r\n]/.test(line)) throw new SimUsageError("A body line cannot contain a line break.");
  const type = (headerValue(raw, "Content-Type") ?? "text/plain").toLowerCase();
  const encoding = (headerValue(raw, "Content-Transfer-Encoding") ?? "7bit").toLowerCase();
  if (type.startsWith("multipart/") || encoding === "base64") {
    throw new SimUsageError("The enrollment code goes in the message body. This file's body is multipart or base64, so add the code to its text yourself.");
  }
  const end = headerEnd(raw);
  const head = raw.slice(0, end);
  const body = end >= raw.length ? "" : raw.slice(end + 2 * CRLF.length);
  const text = type.startsWith("text/html") ? `<p>${line}</p>` : line;
  const separator = body === "" || body.endsWith(CRLF) ? "" : CRLF;
  return `${head}${CRLF}${CRLF}${body}${separator}${text}${CRLF}`;
}

const addressOf = (value: string | null): string | null => {
  const bracketed = value === null ? null : /<([^<>]*)>/.exec(value);
  const address = (bracketed ? bracketed[1]! : (value ?? "")).trim();
  return /^[^\s@<>]+@[^\s@<>]+$/.test(address) ? address.toLowerCase() : null;
};

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

/** An Authentication-Results value in the shape Cloudflare Email Routing writes it. */
export function authResultsFor(input: { fromDomain: string; envelopeFrom: string; pass: boolean; relayDomain?: string }): string {
  const verdict = input.pass ? "pass" : "fail";
  const clauses = [CLOUDFLARE_ISSUER];
  if (input.relayDomain !== undefined) {
    // A list server's re-signed copy: its signature covers the headers it set, and nothing here vouches for the From domain.
    clauses.push(`dkim=${verdict} header.d=${input.relayDomain} header.s=sim header.b=SimRelay1`);
    return clauses.join("; ");
  }
  clauses.push(`dkim=${verdict} header.d=${input.fromDomain} header.s=sim header.b=SimSig001`);
  if (input.envelopeFrom !== "") {
    clauses.push(`spf=${verdict} (${CLOUDFLARE_ISSUER}: domain of ${input.envelopeFrom} ${input.pass ? "designates" : "does not designate"} 192.0.2.10 as permitted sender) smtp.mailfrom=${input.envelopeFrom}`);
  }
  clauses.push(`dmarc=${verdict} header.from=${input.fromDomain} policy.dmarc=none`);
  return clauses.join("; ");
}

function sourceText(source: SimSource): string {
  switch (source.kind) {
    case "raw":
      return source.raw;
    case "fixture":
      try {
        return newMailByName(source.name).raw;
      } catch (error) {
        throw new SimUsageError((error as Error).message);
      }
    case "file":
      try {
        return readFileSync(source.path, "utf8");
      } catch {
        throw new SimUsageError(`Cannot read ${JSON.stringify(path.basename(source.path))}.`);
      }
  }
}

/**
 * The message the Worker would hand over: the source with its edits applied (sender, subject, list, a fresh id, the
 * enrollment code), an Authentication-Results header on top, and the SMTP envelope. The envelope sender is the null sender
 * when the message's Return-Path is `<>` (a bounce), and otherwise the From address.
 */
export function buildSimMessage(options: Pick<SimOptions, "source" | "to" | "from" | "auth" | "enrollCode" | "listId" | "dkimDomain" | "freshId" | "subject">): SimMessage {
  let raw = withCrlf(sourceText(options.source));
  // An Authentication-Results header already in the file belongs to some earlier hop. Only Cloudflare's, on top, counts.
  const original = addressOf(headerValue(raw, "From"));
  const returnPath = headerValue(raw, "Return-Path");
  const from = options.from === undefined ? original : addressOf(options.from);
  if (from === null) throw new SimUsageError(options.from === undefined ? "The message has no usable From address; give one with --from." : "--from must be an email address.");
  if (options.from !== undefined && from !== original) raw = withHeader(raw, "From", from);

  const bounce = options.from === undefined && returnPath?.trim() === "<>";
  const envelopeFrom = bounce ? "" : from;
  if (options.listId !== undefined) {
    if (!/^[A-Za-z0-9._-]+(?:\.[A-Za-z0-9-]+)+$/.test(options.listId)) throw new SimUsageError("--list-id must look like a list identifier such as invoices.example.org.");
    raw = withHeader(raw, "List-Id", `<${options.listId}>`);
  }
  if (options.dkimDomain !== undefined && !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(options.dkimDomain)) throw new SimUsageError("--dkim-domain must be a domain name.");
  if (options.subject !== undefined) raw = withHeader(raw, "Subject", options.subject.replace(/[\r\n]+/g, " "));
  if (options.enrollCode !== undefined && !raw.slice(headerEnd(raw)).toLowerCase().includes(options.enrollCode)) {
    raw = withBodyLine(raw, `Enrollment code: ${options.enrollCode}`);
  }
  if (options.freshId) {
    const id = addressOf(headerValue(raw, "Message-ID")?.replace(/[<>]/g, "") ?? null);
    raw = withHeader(raw, "Message-ID", `<sim-${randomBytes(8).toString("hex")}@${id === null ? "sim.example.com" : domainOf(id)}>`);
  }

  const authResults = authResultsFor({
    fromDomain: domainOf(from),
    envelopeFrom,
    pass: options.auth === "pass",
    ...(options.dkimDomain === undefined ? {} : { relayDomain: options.dkimDomain.toLowerCase() }),
  });
  return { raw: `Authentication-Results: ${authResults}${CRLF}${raw}`, envelope: { from: envelopeFrom, to: options.to }, authResults };
}

/**
 * The wire body for a message, as the Worker builds it: base64 raw MIME with its size and digest, or, past 512 KiB, no raw
 * message, `truncated`, and the header section so the app can still route it.
 */
export function buildIngressBody(message: SimMessage, receivedAt: Date = new Date()): IngressBody {
  const bytes = Buffer.from(message.raw, "utf8");
  const common = {
    v: 1 as const,
    envelope: message.envelope,
    receivedAt: receivedAt.toISOString(),
    rawSize: bytes.byteLength,
    rawSha256: createHash("sha256").update(bytes).digest("hex"),
    cfAuthenticationResults: message.authResults,
  };
  if (bytes.byteLength <= INGRESS_MAX_RAW_BYTES) return { ...common, raw: bytes.toString("base64"), truncated: false };
  const end = message.raw.indexOf(`${CRLF}${CRLF}`);
  const head = end === -1 ? null : Buffer.from(message.raw.slice(0, end + 4), "utf8");
  return { ...common, raw: null, truncated: true, head: head !== null && head.byteLength <= INGRESS_MAX_HEAD_BYTES ? head.toString("base64") : null };
}

// ---------------------------------------------------------------------------------------------------------------
// Sending

/** Signs the body with the ingress credential, the way the Worker does, and returns the request headers. */
export async function signedHeaders(options: Pick<SimOptions, "url" | "keyId" | "secret">, rawBody: string): Promise<Record<string, string>> {
  const signature = await signRequest({ secret: options.secret, keyId: options.keyId, method: "POST", pathname: new URL(options.url).pathname, body: rawBody });
  return { "content-type": "application/json", ...signature };
}

/** Builds, signs, and POSTs the message. `fetchImpl` lets a test post to a route handler in process. */
export async function sendSimulated(options: SimOptions, fetchImpl: typeof fetch = fetch): Promise<SimResult> {
  const message = buildSimMessage(options);
  const rawBody = JSON.stringify(buildIngressBody(message, options.receivedAt));
  const response = await fetchImpl(options.url, { method: "POST", headers: await signedHeaders(options, rawBody), body: rawBody });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: report the text as it is.
  }
  return { status: response.status, body };
}

// ---------------------------------------------------------------------------------------------------------------
// Command line

/** Runs the simulator. Returns the process exit code: 0 when the app answered 200. */
export async function main(argv: readonly string[], env: Env = process.env, write: (line: string) => void = console.log): Promise<number> {
  try {
    const parsed = parseSimArgs(argv, env);
    if (parsed.kind === "help") {
      write(USAGE);
      return 0;
    }
    if (parsed.kind === "list") {
      write(describeFixtures());
      return 0;
    }
    const result = await sendSimulated(parsed.options);
    write(`${result.status} ${JSON.stringify(result.body)}`);
    return result.status === 200 ? 0 : 1;
  } catch (error) {
    if (error instanceof SimUsageError) {
      write(error.message);
      return 2;
    }
    write(`The message could not be sent: ${error instanceof Error ? error.message : "unknown error"}`);
    return 1;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
