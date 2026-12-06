// Environment parsing for the personal agent platform. Every function reads process.env when called,
// so tests and processes can change the environment freely. Errors name the variable, never its value.
import path from "node:path";
import { canonicalizePhone } from "../auth";
import { canonicalZone, isEtcOffsetZone } from "./owner/zone";
import { RUNS_DIR } from "../store";

export type MailTransportKind = "fake" | "cloudflare-worker" | "cloudflare-rest";

const MAIL_TRANSPORT_KINDS: readonly MailTransportKind[] = ["fake", "cloudflare-worker", "cloudflare-rest"];
const DEFAULT_MODEL = "anthropic/claude-sonnet-5-5";
const MIN_SECRET_BYTES = 32;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const EMAIL_ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const DOMAIN_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A setting the operator made that cannot be used. Its message names the variable and never its value, so it carries nothing of the
 * owner's and is safe to log whole: a log that said only "Error" left the operator to guess which variable stopped the retention sweep.
 */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** The trimmed value of an environment variable, or undefined when it is unset or blank. */
function optional(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function required(name: string): string {
  const value = optional(name);
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

/** HMAC secrets are used byte for byte (never trimmed) so the app and the Email Worker sign identically. */
function hmacSecret(name: string): string {
  const secret = process.env[name];
  if (!secret?.trim()) throw new Error(`${name} is not set.`);
  const bytes = Buffer.byteLength(secret, "utf8");
  if (bytes < MIN_SECRET_BYTES) throw new Error(`${name} must be at least ${MIN_SECRET_BYTES} bytes; it is ${bytes}.`);
  return secret;
}

function keyId(name: string): string {
  const id = process.env[name];
  if (!id) throw new Error(`${name} is not set.`);
  if (!KEY_ID.test(id)) throw new Error(`${name} must be 1 to 64 characters from A-Z, a-z, 0-9, dot, underscore, or hyphen.`);
  return id;
}

/** PostgreSQL connection string for all platform state; undefined means the platform is not configured. */
export function platformDatabaseUrl(): string | undefined {
  return optional("AQD_PLATFORM_DATABASE_URL");
}

/** Flue SQLite path for the platform worker. `:memory:` is passed through unchanged. */
export function platformFlueDb(): string {
  const configured = optional("PLATFORM_FLUE_DB");
  if (!configured) return path.join(RUNS_DIR, "platform-flue.db");
  return configured === ":memory:" ? configured : path.resolve(configured);
}

export function platformModels(): { default: string; synth: string; classify: string; memory: string; summary: string } {
  const fallback = optional("PLATFORM_MODEL") ?? DEFAULT_MODEL;
  return {
    default: fallback,
    synth: optional("PLATFORM_SYNTH_MODEL") ?? fallback,
    classify: optional("PLATFORM_CLASSIFY_MODEL") ?? fallback,
    memory: optional("PLATFORM_MEMORY_MODEL") ?? fallback,
    summary: optional("PLATFORM_SUMMARY_MODEL") ?? fallback,
  };
}

/** The zone of an owner whose profile names none (docs/platform/PERSONAL_LAYER.md, "Module layout"). */
export const FALLBACK_TIMEZONE = "Asia/Dubai";

/**
 * AQD_DEFAULT_TIMEZONE: an IANA zone name (a city or region, never an offset, which ignores daylight saving). Unset means
 * Asia/Dubai. Throws, naming the variable and never its value, when it is not a zone this runtime knows.
 */
export function defaultTimezone(): string {
  const configured = optional("AQD_DEFAULT_TIMEZONE");
  if (configured === undefined) return FALLBACK_TIMEZONE;
  // A city or region name, with its capitals put right; a bare offset (GMT+4) is not a zone and is refused.
  const zone = canonicalZone(configured);
  if (zone === null) {
    throw new ConfigError(
      isEtcOffsetZone(configured)
        ? "AQD_DEFAULT_TIMEZONE must be a city zone such as Asia/Dubai, not an Etc/GMT offset: its sign is the reverse of what people expect and it ignores daylight saving."
        : "AQD_DEFAULT_TIMEZONE must be an IANA time zone name such as Asia/Dubai.",
    );
  }
  return zone;
}

/** How long the owner conversation log is kept, from AQD_OWNER_TURN_RETENTION_DAYS (default 180). The summary keeps the gist. */
export function ownerTurnRetentionDays(): number {
  const configured = optional("AQD_OWNER_TURN_RETENTION_DAYS");
  if (configured === undefined) return 180;
  const days = Number(configured);
  if (!/^\d{1,4}$/.test(configured) || days < 1 || days > 3650) throw new ConfigError("AQD_OWNER_TURN_RETENTION_DAYS must be a whole number of days from 1 to 3650.");
  return days;
}

/** The post-turn memory review is on unless AQD_MEMORY_REVIEW is 0 (or false). */
export function memoryReviewEnabled(): boolean {
  const value = optional("AQD_MEMORY_REVIEW");
  if (value === undefined || value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new ConfigError("AQD_MEMORY_REVIEW must be 1 or 0.");
}

/** The shared agent address, lowercased; undefined when unset. */
export function agentEmailAddress(): string | undefined {
  const address = optional("AQD_AGENT_EMAIL_ADDRESS");
  if (address === undefined) return undefined;
  if (!EMAIL_ADDRESS.test(address)) throw new Error("AQD_AGENT_EMAIL_ADDRESS must be an email address.");
  return address.toLowerCase();
}

/**
 * Domains of the list servers or mail relays (for example `googlegroups.com`) whose DKIM signature is trusted to cover the
 * `List-Id` header, from AQD_TRUSTED_LIST_RELAY_DOMAINS (comma separated). Lowercased and de-duplicated; empty when unset,
 * which offers no `list:` identity at all (docs/platform/ARCHITECTURE.md, "Source identity"). Throws, naming the variable
 * and never its value, when an entry is not a domain name.
 */
export function trustedListRelayDomains(): string[] {
  const configured = optional("AQD_TRUSTED_LIST_RELAY_DOMAINS");
  if (configured === undefined) return [];
  const domains: string[] = [];
  for (const entry of configured.split(",")) {
    const domain = entry.trim().toLowerCase().replace(/\.$/, "");
    if (domain === "") continue;
    if (!DOMAIN_NAME.test(domain)) throw new Error("AQD_TRUSTED_LIST_RELAY_DOMAINS must be a comma-separated list of domain names.");
    if (!domains.includes(domain)) domains.push(domain);
  }
  return domains;
}

/** Composio key from COMPOSIO_API_KEY or its accepted alias COMPOSION_API_KEY. */
export function composioApiKey(): string | undefined {
  const primary = optional("COMPOSIO_API_KEY");
  const alias = optional("COMPOSION_API_KEY");
  if (primary && alias && primary !== alias) {
    throw new Error("COMPOSIO_API_KEY and COMPOSION_API_KEY are both set with different values. Set only one; COMPOSION_API_KEY is an accepted alias.");
  }
  return primary ?? alias;
}

/**
 * Phone numbers (international format, comma separated) of the people who may flip the global outbound stop, from
 * AQD_PLATFORM_OPERATOR_PHONES. Canonicalized the way sign-in does, so they compare equal to `AuthUser.phone`. Unset or
 * blank means nobody is an operator. A malformed entry throws instead of being skipped, so a typo cannot silently drop
 * (or widen) the list; the error names the variable, never its value.
 */
export function platformOperatorPhones(): string[] {
  return phoneList("AQD_PLATFORM_OPERATOR_PHONES");
}

/**
 * Phone numbers of the people who may connect Gmail, from AQD_GMAIL_OWNER_PHONES (same format and rules as the operator
 * list). Unset or blank means nobody: Gmail is off. The one Composio key serves one Gmail account for the whole deployment
 * and nothing in the platform proves that the person who finishes the link owns that account, so the operator names who
 * may bind it. Combined with the one-active-connection rule and the per-mailbox claim, only a named person can ever read
 * that mailbox, and only the first of them to connect it.
 */
export function gmailOwnerPhones(): string[] {
  return phoneList("AQD_GMAIL_OWNER_PHONES");
}

/** The shortest AQD_OPS_TOKEN that turns the ops HTTP routes on. */
export const MIN_OPS_TOKEN_LENGTH = 32;

/**
 * The bearer token of the read-only ops HTTP routes (`/api/ops/**`), from AQD_OPS_TOKEN, or undefined when they are off: unset, blank, or
 * shorter than 32 characters (a short token is treated as no token, so a placeholder can never open them). Never logged.
 */
export function opsToken(): string | undefined {
  const value = optional("AQD_OPS_TOKEN");
  return value !== undefined && value.length >= MIN_OPS_TOKEN_LENGTH ? value : undefined;
}

function phoneList(name: string): string[] {
  const configured = optional(name);
  if (configured === undefined) return [];
  const phones: string[] = [];
  for (const entry of configured.split(",")) {
    if (entry.trim() === "") continue;
    const phone = canonicalizePhone(entry);
    if (phone === null) throw new Error(`${name} must be a comma-separated list of phone numbers in international format, for example +12025550100.`);
    if (!phones.includes(phone)) phones.push(phone);
  }
  return phones;
}

export function mailTransportKind(): MailTransportKind {
  const value = optional("AQD_MAIL_TRANSPORT");
  if (value === undefined) return "fake";
  const kind = MAIL_TRANSPORT_KINDS.find((candidate) => candidate === value);
  if (!kind) throw new Error(`AQD_MAIL_TRANSPORT must be one of ${MAIL_TRANSPORT_KINDS.join(", ")}.`);
  return kind;
}

/** Global outbound stop from the environment (the database control is checked separately). */
export function outboundDisabledByEnv(): boolean {
  const value = optional("AQD_OUTBOUND_DISABLED");
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error("AQD_OUTBOUND_DISABLED must be 1 or 0.");
}

/** HMAC secret for Email Worker to app ingress. Throws unless set and at least 32 bytes. */
export function emailIngressSecret(): string {
  return hmacSecret("AQD_EMAIL_INGRESS_SECRET");
}

export function emailIngressKeyId(): string {
  return keyId("AQD_EMAIL_INGRESS_KEY_ID");
}

/** URL of the Email Worker `/send` endpoint. */
export function emailSendUrl(): string {
  const value = required("AQD_EMAIL_SEND_URL");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("AQD_EMAIL_SEND_URL must be an http or https URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("AQD_EMAIL_SEND_URL must be an http or https URL.");
  return value;
}

/** HMAC secret for app to Email Worker `/send`, separate from the ingress secret. */
export function emailSendSecret(): string {
  return hmacSecret("AQD_EMAIL_SEND_SECRET");
}

export function emailSendKeyId(): string {
  return keyId("AQD_EMAIL_SEND_KEY_ID");
}

/** Credentials for the Cloudflare Email Sending REST transport. */
export function cloudflareEmailCredentials(): { apiToken: string; accountId: string } {
  return { apiToken: required("CLOUDFLARE_EMAIL_API_TOKEN"), accountId: required("CLOUDFLARE_ACCOUNT_ID") };
}
