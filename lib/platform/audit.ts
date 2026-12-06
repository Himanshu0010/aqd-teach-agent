// audit_events writer. Audit details are owner-visible history, so mail content never goes in. Each event records the trace id
// of the request or job that made it (docs/platform/ARCHITECTURE.md, "Logs and traces").
import { currentTraceId } from "../log";
import { MAIL_CONTENT_KEYS } from "../redact";
import type { Queryable } from "./db";

export type AuditEntry = {
  /** Null for platform-wide operations that belong to no agent. */
  agentId: string | null;
  /** Who did it, for example `owner:<AuthUser.id>`, `worker`, or `operator`. */
  actor: string;
  /** A dotted verb, for example `skill.approve`. */
  operation: string;
  /** The id of what was changed. */
  target?: string | null;
  detail?: Record<string, unknown>;
};

/** A copy of detail without any property named text, body, excerpt, or raw, at any depth and in any letter case. */
export function redact(detail: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(detail)
      .filter(([key]) => !MAIL_CONTENT_KEYS.has(key.toLowerCase()))
      .map(([key, value]) => [key, redactValue(value)]),
  );
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (isPlainObject(value)) return redact(value);
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Records one audit event. The detail is redacted before it is stored. Pass the caller's transaction to make it atomic with the change. */
export async function audit(db: Queryable, entry: AuditEntry): Promise<void> {
  if (!entry.actor.trim()) throw new Error("An audit event needs an actor.");
  if (!entry.operation.trim()) throw new Error("An audit event needs an operation.");
  await db.query(
    "insert into audit_events (agent_id, actor, operation, target, detail, trace_id) values ($1, $2, $3, $4, $5::jsonb, $6)",
    [entry.agentId, entry.actor, entry.operation, entry.target ?? null, JSON.stringify(redact(entry.detail ?? {})), currentTraceId()],
  );
}
