// HMAC request signing for the Email Worker -> app ingress and app -> Worker /send hops
// (docs/platform/ARCHITECTURE.md, "Email ingress protocol").
//
// workers/email-ingress/src/signing.ts runs this same algorithm, so this file is isomorphic on purpose: WebCrypto and
// TextEncoder only, no imports, no Node built-ins. Keep it that way, and keep the two copies identical.
//
//   x-aqd-key-id     the id of the shared secret that signed the request
//   x-aqd-timestamp  unix seconds
//   x-aqd-signature  lowercase hex HMAC-SHA256(secret, canonical)
//   canonical        `${METHOD}\n${pathname}\n${timestamp}\n${keyId}\n${sha256hex(rawBody)}`

export const SIGNING_HEADERS = {
  keyId: "x-aqd-key-id",
  timestamp: "x-aqd-timestamp",
  signature: "x-aqd-signature",
} as const;

const DEFAULT_MAX_SKEW_SECONDS = 300;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

const METHOD = /^[A-Za-z]{1,16}$/;
const PATHNAME = /^\/[^\s?#]*$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const TIMESTAMP = /^[0-9]{1,12}$/;
// A SHA-256 digest and an HMAC-SHA256 tag are both 32 bytes: 64 lowercase hex characters.
const HEX_256 = /^[0-9a-f]{64}$/;

export type CanonicalParts = {
  method: string;
  /** The URL path only: no query string and no fragment. */
  pathname: string;
  /** Unix seconds, or the decimal string carried in the timestamp header. */
  timestamp: string | number;
  keyId: string;
  /** Lowercase hex SHA-256 of the exact request body bytes. */
  bodySha256: string;
};

/**
 * The string that is signed. Every part is validated so that no value can contain the separator: two different
 * requests can never produce the same canonical string by shifting a newline between fields.
 */
export function canonicalString(parts: CanonicalParts): string {
  const { method, pathname, keyId, bodySha256 } = parts;
  const timestamp = String(parts.timestamp);
  if (!METHOD.test(method)) throw new TypeError("Signing needs an HTTP method made of letters.");
  if (!PATHNAME.test(pathname)) throw new TypeError("Signing needs a URL pathname starting with / and without a query or whitespace.");
  if (!TIMESTAMP.test(timestamp)) throw new TypeError("Signing needs a timestamp in whole unix seconds.");
  if (!KEY_ID.test(keyId)) throw new TypeError("Signing needs a key id of 1 to 64 letters, digits, dots, underscores, or hyphens.");
  if (!HEX_256.test(bodySha256)) throw new TypeError("Signing needs the body digest as 64 lowercase hex characters.");
  return `${method.toUpperCase()}\n${pathname}\n${timestamp}\n${keyId}\n${bodySha256}`;
}

export type SignRequestInput = {
  secret: string;
  keyId: string;
  method: string;
  pathname: string;
  body: string | Uint8Array;
  /** Unix seconds. Defaults to now. */
  timestamp?: number;
};

/** The three signing headers for a request. A string body is signed as its UTF-8 bytes. */
export async function signRequest(input: SignRequestInput): Promise<Record<string, string>> {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new TypeError("Signing needs a timestamp in whole unix seconds.");
  const canonical = canonicalString({
    method: input.method,
    pathname: input.pathname,
    timestamp: String(timestamp),
    keyId: input.keyId,
    bodySha256: await sha256Hex(toBytes(input.body)),
  });
  const key = await hmacKey(input.secret);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(canonical)));
  return {
    [SIGNING_HEADERS.keyId]: input.keyId,
    [SIGNING_HEADERS.timestamp]: String(timestamp),
    [SIGNING_HEADERS.signature]: toHex(signature),
  };
}

export type VerifyFailure = "missing_headers" | "unknown_key" | "stale" | "too_large" | "bad_signature";
export type VerifyResult = { ok: true; keyId: string } | { ok: false; reason: VerifyFailure };

export type VerifyRequestInput = {
  /** Accepted secrets by key id, so a secret can be rotated by listing the old and the new one. */
  keys: Readonly<Record<string, string>>;
  method: string;
  pathname: string;
  headers: Headers | Readonly<Record<string, string>>;
  body: string | Uint8Array;
  /** Unix seconds. Defaults to now. */
  nowSeconds?: number;
  maxSkewSeconds?: number;
  maxBodyBytes?: number;
};

/**
 * Checks a signed request, in this order: headers present, key id known, timestamp within the skew window, body within
 * the size cap, signature valid. The body is hashed only after the cheap checks pass, and the signature is compared
 * with `crypto.subtle.verify`, which compares in constant time. Call this before parsing the body.
 */
export async function verifyRequest(input: VerifyRequestInput): Promise<VerifyResult> {
  const { keys, headers, body } = input;
  const keyId = headerValue(headers, SIGNING_HEADERS.keyId);
  const timestamp = headerValue(headers, SIGNING_HEADERS.timestamp);
  const signature = headerValue(headers, SIGNING_HEADERS.signature);
  if (!keyId || !timestamp || !signature) return { ok: false, reason: "missing_headers" };

  const secret = KEY_ID.test(keyId) && Object.hasOwn(keys, keyId) ? keys[keyId] : undefined;
  if (typeof secret !== "string" || secret.length === 0) return { ok: false, reason: "unknown_key" };

  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkewSeconds = input.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS;
  // A timestamp that is not whole seconds cannot be inside any window, so it is stale rather than a separate failure.
  if (!TIMESTAMP.test(timestamp) || Math.abs(nowSeconds - Number(timestamp)) > maxSkewSeconds) return { ok: false, reason: "stale" };

  const maxBodyBytes = input.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  // UTF-8 never takes fewer bytes than the string has UTF-16 units, so an oversized string is refused before encoding.
  if (typeof body === "string" && body.length > maxBodyBytes) return { ok: false, reason: "too_large" };
  const bytes = toBytes(body);
  if (bytes.byteLength > maxBodyBytes) return { ok: false, reason: "too_large" };

  if (!HEX_256.test(signature)) return { ok: false, reason: "bad_signature" };
  const canonical = canonicalString({
    method: input.method,
    pathname: input.pathname,
    timestamp,
    keyId,
    bodySha256: await sha256Hex(bytes),
  });
  const valid = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromHex(signature), encoder.encode(canonical));
  return valid ? { ok: true, keyId } : { ok: false, reason: "bad_signature" };
}

// ---------------------------------------------------------------------------------------------------------------

const encoder = new TextEncoder();

function toBytes(body: string | Uint8Array): Uint8Array<ArrayBuffer> {
  return typeof body === "string" ? encoder.encode(body) : (body as Uint8Array<ArrayBuffer>);
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  if (secret.length === 0) throw new TypeError("Signing needs a non-empty secret.");
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Decodes a string already checked to be an even-length run of hex digits. */
function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

function headerValue(headers: Headers | Readonly<Record<string, string>>, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name)?.trim() || null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string") return value.trim() || null;
  }
  return null;
}
