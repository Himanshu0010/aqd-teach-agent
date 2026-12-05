// Canonical JSON and SHA-256 helpers for approval digests, content hashes, and effect keys.
import { createHash } from "node:crypto";

/**
 * Serializes a JSON-compatible value deterministically: object keys sorted by UTF-16 code unit,
 * no whitespace, array order preserved, and properties whose value is `undefined` omitted.
 * Anything that is not plain JSON data (undefined at the root or in an array, non-finite numbers,
 * bigint, functions, symbols, class instances, cycles) throws instead of hashing something ambiguous.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, "$", new Set());
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Digest of a value's canonical JSON form. Equal data always yields an equal digest. */
export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

function serialize(value: unknown, at: string, ancestors: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`Cannot canonicalize non-finite number at ${at}.`);
      return JSON.stringify(value);
    case "object":
      return serializeObject(value, at, ancestors);
    default:
      throw new TypeError(`Cannot canonicalize ${typeof value} at ${at}.`);
  }
}

function serializeObject(value: object, at: string, ancestors: Set<object>): string {
  if (ancestors.has(value)) throw new TypeError(`Cannot canonicalize a circular structure at ${at}.`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item, index) => serialize(item, `${at}[${index}]`, ancestors)).join(",")}]`;
    }
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) throw new TypeError(`Cannot canonicalize an invalid Date at ${at}.`);
      return JSON.stringify(value.toISOString());
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`Cannot canonicalize a ${prototype.constructor?.name ?? "non-plain"} object at ${at}.`);
    }
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${serialize(record[key], `${at}.${key}`, ancestors)}`);
    return `{${members.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}
