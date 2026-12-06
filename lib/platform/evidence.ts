// Stored evidence: the bounded, sanitized message summaries a research run learns from, and how they are kept apart.
// Every thread of an evidence source is either `train` (what the research stages may see) or `holdout` (what only
// replay may see). Whole threads go to one side, and the newest threads are held out, so a reply can never leak the
// answer to a message that is being tested. Every query is constrained by agent_id.
import { addressParser } from "postal-mime";
import * as v from "valibot";
import { EmailAddress, isUuid, MailHeaderName, ObservedOutcome, type EvidenceCohort, type NormalizedMail } from "./contracts";
import { inTransaction, type Queryable } from "./db";
import { sha256Hex } from "./digest";
import { htmlToText } from "./mail/mime";
import type { EvidencePacketItem } from "./stage-io";

/** How long evidence is meant to be kept, from the moment it is stored (retention is enforced by whatever purges `expires_at`). */
export const EVIDENCE_RETENTION_DAYS = 7;
/** The longest excerpt kept per message, in characters (also the bound of the stage packet and the schema). */
export const EXCERPT_MAX_CHARS = 2000;
/** The most evidence one source may hold. */
export const MAX_EVIDENCE_PER_SOURCE = 500;
/** The most items one research batch carries (the bound of `EvidenceBatchInput`). */
export const MAX_BATCH_SIZE = 25;
export const DEFAULT_BATCH_SIZE = 25;
/** Fewer threads than this are all `train`: a holdout of one thread would measure nothing. */
export const MIN_THREADS_FOR_HOLDOUT = 5;
const HOLDOUT_FRACTION = 0.2;

export class EvidenceSourceNotFoundError extends Error {
  override name = "EvidenceSourceNotFoundError";
  constructor() {
    super("Evidence source not found.");
  }
}

/** Evidence was read before its threads were split into cohorts, which could expose held-out messages to research. */
export class CohortsNotAssignedError extends Error {
  override name = "CohortsNotAssignedError";
  constructor() {
    super("This evidence source has messages that are not assigned to a cohort yet.");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Text hygiene shared by the importers

// Control characters, and characters that render as nothing or reorder text (zero-width, invisible operators, bidirectional overrides, the
// Unicode tag block that can smuggle invisible ASCII to a model). The same set lib/platform/mail/mime.ts removes.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const INVISIBLE_CHARS = /[\u{AD}\u{200B}\u{2060}-\u{2064}\u{206A}-\u{206F}\u{17B4}\u{17B5}\u{FEFF}\u{202A}-\u{202E}\u{2066}-\u{2069}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E007F}]/gu;
const LOOKS_LIKE_HTML = /<\s*(?:!doctype|html|head|body|div|p|br|table|span|a|img|style|script)\b/i;

/** Cuts to `max` UTF-16 units without leaving half of a surrogate pair at the end. */
export function clipText(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Multi-line text: LF line ends, no control or invisible characters, trailing spaces trimmed, at most one blank line in a row. */
export function sanitizeText(value: string): string {
  return value
    .replace(/\r\n|[\r\u{85}\u{2028}\u{2029}]/gu, "\n")
    .replace(CONTROL_CHARS, "")
    .replace(INVISIBLE_CHARS, "")
    .replace(/[\t\u{A0}\u{2007}\u{202F}]/gu, " ")
    .split("\n")
    .map((line) => line.replace(/ +$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Single-line text such as a subject. */
export function sanitizeLine(value: string): string {
  return sanitizeText(value).replace(/\s+/g, " ");
}

/**
 * The excerpt stored for a message body: HTML is converted to text, the text is sanitized, quoted reply lines (starting
 * with `>`) are dropped because they repeat an earlier message, and the result is cut to EXCERPT_MAX_CHARS.
 */
export function excerptOf(body: string): string {
  const text = LOOKS_LIKE_HTML.test(body) ? htmlToText(body) : body;
  const unquoted = sanitizeText(text)
    .split("\n")
    .filter((line) => !line.startsWith(">"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return clipText(unquoted, EXCERPT_MAX_CHARS);
}

/** Distinct valid, lowercased addresses in a From/To style value (commas or semicolons between mailboxes), in order. */
export function parseAddresses(value: string): string[] {
  if (value.trim() === "") return [];
  const found = new Set<string>();
  for (const entry of addressParser(value.replace(/;/g, ","))) {
    for (const mailbox of entry.group ?? [entry]) {
      const parsed = v.safeParse(EmailAddress, sanitizeLine(mailbox.address ?? ""));
      if (parsed.success) found.add(parsed.output);
    }
  }
  return [...found];
}

const SUBJECT_PREFIX = /^(?:(?:re|fwd?|aw|wg|sv|vs|antw|rv|tr)\s*(?:\[\d+\])?\s*:\s*|\[[^\]]{1,60}\]\s*)/i;

/**
 * A subject with reply and forward prefixes and leading `[list tags]` removed, lowercased, whitespace collapsed: the
 * same value for a message and its replies, which is what groups a conversation when no thread id exists.
 */
export function normalizeSubject(subject: string): string {
  let result = sanitizeLine(subject);
  for (let guard = 0; guard < 10; guard++) {
    const next = result.replace(SUBJECT_PREFIX, "");
    if (next === result) break;
    result = next;
  }
  const normalized = clipText(result.trim().toLowerCase(), 150);
  return normalized === "" ? "(no subject)" : normalized;
}

// ---------------------------------------------------------------------------------------------------------------
// Rows

export type EvidenceHeaders = Partial<Record<MailHeaderName, string>>;

export type EvidenceRef = {
  id: string;
  agentId: string;
  sourceId: string;
  externalId: string;
  threadKey: string;
  receivedAt: Date;
  from: string;
  to: string[];
  subject: string;
  excerpt: string;
  hasAttachments: boolean;
  headers: EvidenceHeaders;
  observed: ObservedOutcome;
  cohort: EvidenceCohort | null;
  contentHash: string;
  expiresAt: Date;
};

type EvidenceRow = {
  id: string;
  agent_id: string;
  source_id: string;
  external_id: string;
  thread_key: string;
  received_at: Date;
  from_addr: string;
  to_addrs: string[];
  subject: string;
  excerpt: string;
  has_attachments: boolean;
  headers: EvidenceHeaders;
  observed: ObservedOutcome;
  cohort: EvidenceCohort | null;
  content_hash: string;
  expires_at: Date;
};

const toEvidenceRef = (row: EvidenceRow): EvidenceRef => ({
  id: row.id,
  agentId: row.agent_id,
  sourceId: row.source_id,
  externalId: row.external_id,
  threadKey: row.thread_key,
  receivedAt: row.received_at,
  from: row.from_addr,
  to: row.to_addrs,
  subject: row.subject,
  excerpt: row.excerpt,
  hasAttachments: row.has_attachments,
  headers: row.headers,
  observed: row.observed,
  cohort: row.cohort,
  contentHash: row.content_hash,
  expiresAt: row.expires_at,
});

export const UNKNOWN_OUTCOME: ObservedOutcome = { action: null, destination: null, basis: "unknown" };

export type NewEvidence = {
  agentId: string;
  sourceId: string;
  /** Unique within the source: the Message-ID, the Gmail id, or a derived hash. Sanitized to one line here. */
  externalId: string;
  threadKey: string;
  receivedAt: Date;
  from: string;
  to: readonly string[];
  subject: string;
  /** The message text. It is sanitized and bounded here. */
  text: string;
  hasAttachments: boolean;
  headers?: EvidenceHeaders;
  observed?: ObservedOutcome;
  contentHash: string;
};

/**
 * Stores one evidence item. Returns false when the source already holds an item with this external id (nothing is
 * changed then). The caller guarantees that the source belongs to `agentId`: the composite foreign key rejects a
 * source of another agent.
 */
export async function insertEvidence(db: Queryable, item: NewEvidence): Promise<boolean> {
  const observed = v.parse(ObservedOutcome, item.observed ?? UNKNOWN_OUTCOME);
  // The ids come from a file or a vendor API. A control character in one (a NUL, which the database refuses) must not
  // abort the caller's transaction, and an id that is nothing but such characters falls back to the content hash.
  const externalId = clipText(sanitizeLine(item.externalId), 998) || `hash:${item.contentHash}`;
  const threadKey = clipText(sanitizeLine(item.threadKey), 998) || clipText(`message:${externalId}`, 998);
  const { rowCount } = await db.query(
    `insert into evidence_refs
       (agent_id, source_id, external_id, thread_key, received_at, from_addr, to_addrs, subject, excerpt, has_attachments,
        headers, observed, content_hash, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, $11::jsonb, $12::jsonb, $13, now() + $14 * interval '1 day')
     on conflict (source_id, external_id) do nothing`,
    [
      item.agentId,
      item.sourceId,
      externalId,
      threadKey,
      item.receivedAt,
      clipText(sanitizeLine(item.from), 320),
      item.to.map((address) => clipText(sanitizeLine(address), 320)),
      clipText(sanitizeLine(item.subject), 500),
      excerptOf(item.text),
      item.hasAttachments,
      JSON.stringify(item.headers ?? {}),
      JSON.stringify(observed),
      item.contentHash,
      EVIDENCE_RETENTION_DAYS,
    ],
  );
  return rowCount === 1;
}

/** A message-shaped hash used as an external id when a message has no id of its own. */
export function derivedExternalId(parts: { from: string; date: string; subject: string; text: string }): string {
  return `hash:${sha256Hex([parts.from.toLowerCase(), parts.date, parts.subject, parts.text.slice(0, 4096)].join("\n"))}`;
}

/** Pushes the retention of a source's evidence out to at least `days` from now. Returns how many items changed. */
export async function retainEvidence(db: Queryable, agentId: string, sourceId: string, days = EVIDENCE_RETENTION_DAYS): Promise<number> {
  if (!isUuid(sourceId)) return 0;
  const { rowCount } = await db.query(
    "update evidence_refs set expires_at = now() + $3 * interval '1 day' where agent_id = $1 and source_id = $2 and expires_at < now() + $3 * interval '1 day'",
    [agentId, sourceId, days],
  );
  return rowCount ?? 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Scope: a source, or the run that reads one

/** Names the evidence to read: a source directly, or the source a research run reads. */
export type EvidenceScope = { sourceId: string } | { runId: string };

/** The source id of a scope, or null when it is not the agent's (or a run has no source yet). */
export async function resolveSourceId(db: Queryable, agentId: string, scope: EvidenceScope): Promise<string | null> {
  if ("sourceId" in scope) {
    if (!isUuid(scope.sourceId)) return null;
    const { rows } = await db.query<{ id: string }>("select id from evidence_sources where id = $1 and agent_id = $2", [scope.sourceId, agentId]);
    return rows[0]?.id ?? null;
  }
  if (!isUuid(scope.runId)) return null;
  const { rows } = await db.query<{ source_id: string | null }>("select source_id from research_runs where id = $1 and agent_id = $2", [scope.runId, agentId]);
  return rows[0]?.source_id ?? null;
}

async function requireSourceId(db: Queryable, agentId: string, scope: EvidenceScope): Promise<string> {
  const sourceId = await resolveSourceId(db, agentId, scope);
  if (sourceId === null) throw new EvidenceSourceNotFoundError();
  return sourceId;
}

/** Evidence of a source in the given cohort, thread by thread (oldest thread first), each thread in time order. */
async function loadCohort(db: Queryable, agentId: string, sourceId: string, cohort: EvidenceCohort): Promise<EvidenceRef[]> {
  if (await hasUnassigned(db, agentId, sourceId)) throw new CohortsNotAssignedError();
  const { rows } = await db.query<EvidenceRow>(
    `select r.* from (
       select e.*, min(e.received_at) over (partition by e.thread_key) as thread_first
       from evidence_refs e where e.source_id = $1 and e.agent_id = $2 and e.cohort = $3
     ) r
     order by r.thread_first, r.thread_key, r.received_at, r.id`,
    [sourceId, agentId, cohort],
  );
  return rows.map(toEvidenceRef);
}

async function hasUnassigned(db: Queryable, agentId: string, sourceId: string): Promise<boolean> {
  const { rowCount } = await db.query("select 1 from evidence_refs where source_id = $1 and agent_id = $2 and cohort is null limit 1", [sourceId, agentId]);
  return rowCount === 1;
}

/** Counts of a source's evidence by cohort. `unassigned` is non-zero until assignCohorts has run. */
export async function evidenceCounts(db: Queryable, agentId: string, sourceId: string): Promise<{ total: number; train: number; holdout: number; unassigned: number }> {
  const { rows } = await db.query<{ total: number; train: number; holdout: number; unassigned: number }>(
    `select count(*)::int as total,
            count(*) filter (where cohort = 'train')::int as train,
            count(*) filter (where cohort = 'holdout')::int as holdout,
            count(*) filter (where cohort is null)::int as unassigned
     from evidence_refs where source_id = $1 and agent_id = $2`,
    [sourceId, agentId],
  );
  return rows[0]!;
}

// ---------------------------------------------------------------------------------------------------------------
// Cohorts

export type CohortAssignment = { threads: number; holdoutThreads: number; train: number; holdout: number };

/** How many of `threads` threads are held out: about a fifth, at least one from five threads on, none below that. */
export function holdoutThreadCount(threads: number): number {
  return threads < MIN_THREADS_FOR_HOLDOUT ? 0 : Math.max(1, Math.round(threads * HOLDOUT_FRACTION));
}

/**
 * Splits a source's evidence by thread: threads are ordered by the time of their first message and the newest ones
 * (see holdoutThreadCount) become `holdout`, the rest `train`. Whole threads move together. Deterministic for a given
 * set of evidence, so running it again over the same items changes nothing; run it when acquisition is complete and
 * before any stage reads the evidence.
 */
export async function assignCohorts(db: Queryable, agentId: string, sourceId: string): Promise<CohortAssignment> {
  if (!isUuid(sourceId)) throw new EvidenceSourceNotFoundError();
  return inTransaction(db, async (tx) => {
    // The row lock serializes two assignments of one source.
    const source = await tx.query("select 1 from evidence_sources where id = $1 and agent_id = $2 for update", [sourceId, agentId]);
    if (source.rowCount !== 1) throw new EvidenceSourceNotFoundError();
    const threads = await tx.query<{ thread_key: string }>(
      `select thread_key from evidence_refs where source_id = $1 and agent_id = $2
       group by thread_key order by min(received_at), thread_key`,
      [sourceId, agentId],
    );
    const holdoutKeys = threads.rows.slice(threads.rows.length - holdoutThreadCount(threads.rows.length)).map((row) => row.thread_key);
    await tx.query(
      `update evidence_refs set cohort = case when thread_key = any($3::text[]) then 'holdout' else 'train' end
       where source_id = $1 and agent_id = $2 and cohort is distinct from (case when thread_key = any($3::text[]) then 'holdout' else 'train' end)`,
      [sourceId, agentId, holdoutKeys],
    );
    const counts = await evidenceCounts(tx, agentId, sourceId);
    return { threads: threads.rows.length, holdoutThreads: holdoutKeys.length, train: counts.train, holdout: counts.holdout };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Reading evidence for stages and for replay

/** What the research stage sees of one message: bounded, sanitized, with the observed outcome. */
export function toPacketItem(ref: EvidenceRef): EvidencePacketItem {
  return {
    id: ref.id,
    threadKey: clipText(ref.threadKey, 200),
    receivedAt: ref.receivedAt.toISOString(),
    from: ref.from,
    to: ref.to.slice(0, 20),
    subject: ref.subject,
    excerpt: clipText(ref.excerpt, EXCERPT_MAX_CHARS),
    hasAttachments: ref.hasAttachments,
    observed: ref.observed,
  };
}

/**
 * The training evidence of a source as batches of packet items, threads kept together where they fit in one batch.
 * Only `train` items are returned; the holdout never leaves this module toward a research stage. Throws
 * CohortsNotAssignedError when the source has not been split yet.
 */
export async function trainBatches(db: Queryable, agentId: string, scope: EvidenceScope, size: number = DEFAULT_BATCH_SIZE): Promise<EvidencePacketItem[][]> {
  if (!Number.isInteger(size) || size < 1 || size > MAX_BATCH_SIZE) throw new RangeError(`Batch size must be an integer from 1 to ${MAX_BATCH_SIZE}.`);
  const sourceId = await requireSourceId(db, agentId, scope);
  const refs = await loadCohort(db, agentId, sourceId, "train");
  const threads: EvidenceRef[][] = [];
  for (const ref of refs) {
    const last = threads[threads.length - 1];
    if (last !== undefined && last[0]!.threadKey === ref.threadKey) last.push(ref);
    else threads.push([ref]);
  }
  const batches: EvidenceRef[][] = [];
  let current: EvidenceRef[] = [];
  for (const thread of threads) {
    // Start a new batch rather than split a thread that fits in one.
    if (current.length > 0 && current.length + thread.length > size && thread.length <= size) {
      batches.push(current);
      current = [];
    }
    for (const ref of thread) {
      if (current.length === size) {
        batches.push(current);
        current = [];
      }
      current.push(ref);
    }
  }
  if (current.length > 0) batches.push(current);
  return batches.map((batch) => batch.map(toPacketItem));
}

/** Training evidence by id, for the batch a job froze. Ids outside the source, or not `train`, are not returned. */
export async function trainItemsById(db: Queryable, agentId: string, scope: EvidenceScope, ids: readonly string[]): Promise<EvidencePacketItem[]> {
  const sourceId = await resolveSourceId(db, agentId, scope);
  const valid = ids.filter(isUuid);
  if (sourceId === null || valid.length === 0) return [];
  const { rows } = await db.query<EvidenceRow>(
    "select * from evidence_refs where source_id = $1 and agent_id = $2 and cohort = 'train' and id = any($3::uuid[])",
    [sourceId, agentId, valid],
  );
  const byId = new Map(rows.map((row) => [row.id, toEvidenceRef(row)]));
  // Keep the order the batch froze, and omit anything that is no longer there.
  return valid.flatMap((id) => (byId.has(id) ? [toPacketItem(byId.get(id)!)] : []));
}

export type EvidenceIndexEntry = { id: string; subject: string; from: string; observed: ObservedOutcome };

/** Every training item the synthesis may cite, with just enough to label it. Train only. */
export async function evidenceIndex(db: Queryable, agentId: string, scope: EvidenceScope): Promise<EvidenceIndexEntry[]> {
  const sourceId = await requireSourceId(db, agentId, scope);
  const refs = await loadCohort(db, agentId, sourceId, "train");
  return refs.map((ref) => ({ id: ref.id, subject: ref.subject, from: ref.from, observed: ref.observed }));
}

/** The stored rows of one cohort of a source, oldest thread first. Throws CohortsNotAssignedError before the source is split. */
export async function evidenceRefs(db: Queryable, agentId: string, scope: EvidenceScope, cohort: EvidenceCohort): Promise<EvidenceRef[]> {
  const sourceId = await requireSourceId(db, agentId, scope);
  return loadCohort(db, agentId, sourceId, cohort);
}

/** The held-out evidence, for replay only. Throws CohortsNotAssignedError when the source has not been split yet. */
export function holdoutItems(db: Queryable, agentId: string, scope: EvidenceScope): Promise<EvidenceRef[]> {
  return evidenceRefs(db, agentId, scope, "holdout");
}

/**
 * The stored fields as a minimal NormalizedMail, so policy can evaluate a historical message like a new one. Fields the
 * evidence does not keep take neutral values: no authentication results, the excerpt as the text, and one nameless
 * attachment placeholder when the message had attachments.
 */
export function toNormalizedMail(ref: EvidenceRef): NormalizedMail {
  const text = ref.excerpt;
  return {
    messageId: null,
    from: { address: ref.from, name: "" },
    to: ref.to.slice(0, 100),
    cc: [],
    replyTo: null,
    subject: clipText(ref.subject, 500),
    date: ref.receivedAt.toISOString(),
    text: clipText(text, 20_000),
    attachments: ref.hasAttachments ? [{ filename: null, mimeType: "application/octet-stream", size: 0 }] : [],
    headers: { ...ref.headers },
    authResults: null,
    rawSha256: /^[0-9a-f]{64}$/.test(ref.contentHash) ? ref.contentHash : sha256Hex(ref.contentHash),
    rawSize: Buffer.byteLength(text, "utf8"),
    truncated: false,
    malformed: false,
  };
}
