// Example mail the owner uploads: `.eml` files or one CSV (docs/platform/ARCHITECTURE.md, "Directory layout": sources/import.ts).
// Each call adds to the skill's open `import` evidence source (created on first use) and reports what was accepted
// and what was left out, and why. Nothing is fetched and nothing is trusted: messages go through the same bounded
// MIME parser as live mail, and CSV text goes through the same sanitizer.
import * as v from "valibot";
import { audit } from "../audit";
import { DecisionAction, isUuid, type ObservedOutcome } from "../contracts";
import { inTransaction, type Queryable } from "../db";
import { digestOf } from "../digest";
import {
  derivedExternalId,
  EVIDENCE_RETENTION_DAYS,
  excerptOf,
  insertEvidence,
  MAX_EVIDENCE_PER_SOURCE,
  normalizeSubject,
  parseAddresses,
  sanitizeLine,
  sanitizeText,
  UNKNOWN_OUTCOME,
  type EvidenceHeaders,
} from "../evidence";
import { parseMime } from "../mail/mime";
import { SkillNotFoundError } from "../skills";
import { parseMailCsv, type CsvMailRow } from "./csv";

/** The most examples one source holds. */
export const IMPORT_MAX_ITEMS = MAX_EVIDENCE_PER_SOURCE;
/** The most bytes one source accepts across all of its imports. */
export const IMPORT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
/** The largest single `.eml` that is read. */
export const EML_MAX_BYTES = 5 * 1024 * 1024;
/** The most files one call may carry. */
export const IMPORT_MAX_FILES_PER_CALL = 1000;
/** The longest CSV row (all of its text) that is read. */
export const CSV_MAX_ROW_CHARS = 500_000;

/** Why an item was left out. `limit` means the source already holds IMPORT_MAX_ITEMS items. */
export type ImportExclusionReason = "empty" | "oversize" | "duplicate" | "malformed" | "limit";
export type ImportExclusion = { name: string; reason: ImportExclusionReason; detail?: string };
export type ImportResult = { sourceId: string; accepted: number; excluded: ImportExclusion[] };

/** The request itself is not acceptable (nothing to import, or over a size limit). Nothing was stored. */
export class ImportError extends Error {
  override name = "ImportError";
  constructor(
    readonly code: "no_files" | "too_many_files" | "too_large",
    message: string,
  ) {
    super(message);
  }
}

export type ImportEmlInput = {
  agentId: string;
  skillId: string;
  files: readonly { name: string; bytes: Uint8Array }[];
  actor: string;
};

export type ImportCsvInput = { agentId: string; skillId: string; csv: string; actor: string };

type Candidate = {
  name: string;
  externalId: string;
  threadKey: string;
  receivedAt: Date;
  from: string;
  to: string[];
  subject: string;
  text: string;
  hasAttachments: boolean;
  headers: EvidenceHeaders;
  observed: ObservedOutcome;
  contentHash: string;
};

type Parsed = { candidate: Candidate } | { exclusion: ImportExclusion };

/**
 * Imports `.eml` files as evidence. Each file is parsed by the platform's MIME parser; a file that is blank, too large,
 * unreadable, undated, or already in the source is reported in `excluded` and the rest are kept. The observed outcome
 * is `unknown` unless the message is itself a forwarded copy: one carrying `X-AQD-Effect` (a copy this platform sent;
 * basis `sent_copy`) or with a `Fwd:`/`FW:` subject (basis `inferred`), whose destination is its first To address.
 * Throws ImportError when the request is over a limit, SkillNotFoundError when the skill is not the agent's email skill.
 */
export async function importEml(db: Queryable, input: ImportEmlInput): Promise<ImportResult> {
  if (input.files.length === 0) throw new ImportError("no_files", "Choose at least one .eml file to import.");
  if (input.files.length > IMPORT_MAX_FILES_PER_CALL) throw new ImportError("too_many_files", `Import at most ${IMPORT_MAX_FILES_PER_CALL} files at a time.`);
  const bytes = input.files.reduce((total, file) => total + file.bytes.byteLength, 0);
  if (bytes > IMPORT_MAX_TOTAL_BYTES) throw new ImportError("too_large", `The files add up to more than ${IMPORT_MAX_TOTAL_BYTES / (1024 * 1024)} MiB.`);

  // Parsing is CPU work that needs no connection, so it happens before the transaction opens.
  const parsed: Parsed[] = [];
  for (const file of input.files) parsed.push(await parseEmlFile(file.name, file.bytes));
  return store(db, input, "import.eml", parsed, bytes);
}

/**
 * Imports one CSV of examples (see CSV_TEMPLATE for the columns). A row that is blank, oversized, undated, without a
 * usable sender, or with an `outcome_action` other than forward, review or skip is reported in `excluded` as
 * `row <line>`. A labelled row carries its outcome with basis `labelled`; a row without one has no known outcome.
 * Throws CsvFormatError when the file as a whole cannot be read (bad header, quotes that never close, too large),
 * ImportError when it is over a limit, SkillNotFoundError when the skill is not the agent's email skill.
 */
export async function importCsv(db: Queryable, input: ImportCsvInput): Promise<ImportResult> {
  const records = parseMailCsv(input.csv);
  if (records.length === 0) throw new ImportError("no_files", "The CSV has a header but no rows.");
  const parsed = records.map((record): Parsed => {
    if (!record.ok) return { exclusion: { name: `row ${record.line}`, reason: "malformed", detail: record.problem } };
    return candidateFromCsvRow(record.row);
  });
  return store(db, input, "import.csv", parsed, Buffer.byteLength(input.csv, "utf8"));
}

// ---------------------------------------------------------------------------------------------------------------
// Storing

async function store(
  db: Queryable,
  input: { agentId: string; skillId: string; actor: string },
  operation: "import.eml" | "import.csv",
  parsed: readonly Parsed[],
  bytes: number,
): Promise<ImportResult> {
  const { agentId, skillId } = input;
  if (!isUuid(skillId)) throw new SkillNotFoundError();
  return inTransaction(db, async (tx) => {
    const skill = await tx.query("select 1 from skills where id = $1 and agent_id = $2 and kind = 'email_triage'", [skillId, agentId]);
    if (skill.rowCount !== 1) throw new SkillNotFoundError();

    // At most one open import source per skill (a unique index); concurrent first uploads share it.
    await tx.query(
      `insert into evidence_sources (agent_id, skill_id, kind, status) values ($1, $2, 'import', 'pending')
       on conflict (skill_id) where kind = 'import' and status = 'pending' do nothing`,
      [agentId, skillId],
    );
    const sources = await tx.query<{ id: string; counters: Record<string, unknown> }>(
      "select id, counters from evidence_sources where agent_id = $1 and skill_id = $2 and kind = 'import' and status = 'pending' for update",
      [agentId, skillId],
    );
    const source = sources.rows[0]!;
    const counters = source.counters;
    const priorBytes = numberOf(counters.importedBytes);
    if (priorBytes + bytes > IMPORT_MAX_TOTAL_BYTES) {
      throw new ImportError("too_large", `This source would hold more than ${IMPORT_MAX_TOTAL_BYTES / (1024 * 1024)} MiB of examples.`);
    }

    const held = await tx.query<{ n: number }>("select count(*)::int as n from evidence_refs where source_id = $1 and agent_id = $2", [source.id, agentId]);
    let room = IMPORT_MAX_ITEMS - held.rows[0]!.n;
    let accepted = 0;
    const excluded: ImportExclusion[] = [];
    for (const item of parsed) {
      if ("exclusion" in item) {
        excluded.push(item.exclusion);
        continue;
      }
      const { candidate } = item;
      if (room <= 0) {
        excluded.push({ name: candidate.name, reason: "limit", detail: `A source holds at most ${IMPORT_MAX_ITEMS} examples.` });
        continue;
      }
      const inserted = await insertEvidence(tx, { agentId, sourceId: source.id, ...candidate });
      if (inserted) {
        accepted++;
        room--;
      } else {
        excluded.push({ name: candidate.name, reason: "duplicate" });
      }
    }

    const reasons = { ...(isRecord(counters.excludedBy) ? counters.excludedBy : {}) } as Record<string, number>;
    for (const entry of excluded) reasons[entry.reason] = numberOf(reasons[entry.reason]) + 1;
    await tx.query("update evidence_sources set counters = $3::jsonb, updated_at = now() where id = $1 and agent_id = $2", [
      source.id,
      agentId,
      JSON.stringify({
        ...counters,
        listed: numberOf(counters.listed) + parsed.length,
        accepted: numberOf(counters.accepted) + accepted,
        excluded: numberOf(counters.excluded) + excluded.length,
        excludedBy: reasons,
        importedBytes: priorBytes + bytes,
      }),
    ]);
    await audit(tx, {
      agentId,
      actor: input.actor,
      operation,
      target: source.id,
      detail: { skillId, items: parsed.length, accepted, excluded: excluded.length, reasons: countBy(excluded) },
    });
    return { sourceId: source.id, accepted, excluded };
  });
}

/**
 * Brings the skill's earlier imported examples along with the open import source a run is about to take. Each source is
 * closed once a run takes it, so examples the owner adds later go to a new source; without this a rerun would learn from
 * the new examples alone and orphan the rest. Evidence is copied (new ids, a fresh retention, no cohort, so the whole
 * set is split again), the source's own examples win over a copy with the same external id, and the source never grows
 * past IMPORT_MAX_ITEMS: the most recently stored sources, then the most recently received messages, are copied first.
 * Examples past their retention are not brought back. The source must be the skill's own open import source.
 * Returns how many examples were copied; the count is also kept in the source's `counters.carried`.
 */
export async function carryOverImports(db: Queryable, agentId: string, skillId: string, sourceId: string): Promise<number> {
  if (!isUuid(skillId) || !isUuid(sourceId)) return 0;
  return inTransaction(db, async (tx) => {
    // The lock keeps a concurrent upload from landing between the count and the copy.
    const source = await tx.query<{ counters: Record<string, unknown> }>(
      "select counters from evidence_sources where id = $1 and agent_id = $2 and skill_id = $3 and kind = 'import' and status = 'pending' for update",
      [sourceId, agentId, skillId],
    );
    if (!source.rows[0]) return 0;
    const held = await tx.query<{ n: number }>("select count(*)::int as n from evidence_refs where source_id = $1 and agent_id = $2", [sourceId, agentId]);
    const room = IMPORT_MAX_ITEMS - held.rows[0]!.n;
    if (room <= 0) return 0;

    const copied = await tx.query(
      `insert into evidence_refs
         (agent_id, source_id, external_id, thread_key, received_at, from_addr, to_addrs, subject, excerpt, has_attachments,
          headers, observed, content_hash, expires_at)
       select carried.agent_id, $3::uuid, carried.external_id, carried.thread_key, carried.received_at, carried.from_addr, carried.to_addrs,
              carried.subject, carried.excerpt, carried.has_attachments, carried.headers, carried.observed, carried.content_hash,
              now() + $5::int * interval '1 day'
       from (
         select distinct on (e.external_id) e.*, s.created_at as source_created_at
         from evidence_refs e
         join evidence_sources s on s.id = e.source_id and s.agent_id = e.agent_id
         where e.agent_id = $1 and s.skill_id = $2 and s.kind = 'import' and s.status = 'acquired' and e.expires_at > now()
           and not exists (select 1 from evidence_refs own where own.source_id = $3 and own.agent_id = $1 and own.external_id = e.external_id)
         order by e.external_id, s.created_at desc
       ) carried
       order by carried.source_created_at desc, carried.received_at desc, carried.external_id
       limit $4::int
       on conflict (source_id, external_id) do nothing`,
      [agentId, skillId, sourceId, room, EVIDENCE_RETENTION_DAYS],
    );
    const carried = copied.rowCount ?? 0;
    if (carried > 0) {
      const counters = { ...source.rows[0].counters, carried: numberOf(source.rows[0].counters.carried) + carried };
      await tx.query("update evidence_sources set counters = $3::jsonb, updated_at = now() where id = $1 and agent_id = $2", [sourceId, agentId, JSON.stringify(counters)]);
    }
    return carried;
  });
}

const numberOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function countBy(excluded: readonly ImportExclusion[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of excluded) counts[entry.reason] = (counts[entry.reason] ?? 0) + 1;
  return counts;
}

// ---------------------------------------------------------------------------------------------------------------
// .eml

const FORWARD_SUBJECT = /^\s*(?:fwd?|fw)\s*:/i;

async function parseEmlFile(name: string, bytes: Uint8Array): Promise<Parsed> {
  const exclude = (reason: ImportExclusionReason, detail?: string): Parsed => ({ exclusion: { name, reason, ...(detail === undefined ? {} : { detail }) } });
  if (isBlank(bytes)) return exclude("empty");
  if (bytes.byteLength > EML_MAX_BYTES) return exclude("oversize", `A message may be at most ${EML_MAX_BYTES / (1024 * 1024)} MiB.`);

  const mail = await parseMime(bytes);
  if (mail.malformed || mail.from.address === "") return exclude("malformed", "The file is not a readable message with a single sender.");
  if (mail.date === null) return exclude("malformed", "The message has no usable Date header.");
  if (mail.text.trim() === "" && mail.subject === "" && mail.attachments.length === 0) return exclude("empty");

  const receivedAt = new Date(mail.date);
  const threadKey = emlThreadKey(mail.headers, mail.messageId, mail.subject);
  return {
    candidate: {
      name,
      externalId: mail.messageId ?? derivedExternalId({ from: mail.from.address, date: mail.date, subject: mail.subject, text: mail.text }),
      threadKey,
      receivedAt,
      from: mail.from.address,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      hasAttachments: mail.attachments.length > 0,
      headers: mail.headers,
      observed: observedFromHeaders(mail.headers, mail.subject, mail.to),
      contentHash: mail.rawSha256,
    },
  };
}

function isBlank(bytes: Uint8Array): boolean {
  for (const byte of bytes) if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) return false;
  return true;
}

/** Message ids in a header value, each in `<id>` form. */
function messageIds(value: string | null | undefined): string[] {
  if (!value) return [];
  const bracketed = value.match(/<[^<>\s]+>/g);
  if (bracketed) return bracketed;
  const bare = value.trim();
  return bare !== "" && !/\s/.test(bare) ? [`<${bare}>`] : [];
}

/**
 * The conversation a message belongs to: the first id of `References` (the root), else `In-Reply-To`, else the message's
 * own id (the root of any replies that point at it), else the normalized subject.
 */
function emlThreadKey(headers: EvidenceHeaders, ownId: string | null, subject: string): string {
  const root = messageIds(headers.references)[0] ?? messageIds(headers["in-reply-to"])[0] ?? messageIds(ownId)[0];
  return root ?? `subject:${normalizeSubject(subject)}`;
}

function observedFromHeaders(headers: EvidenceHeaders, subject: string, to: readonly string[]): ObservedOutcome {
  const destination = to[0] ?? null;
  if (headers["x-aqd-effect"] !== undefined) return { action: "forward", destination, basis: "sent_copy" };
  if (FORWARD_SUBJECT.test(subject)) return { action: "forward", destination, basis: "inferred" };
  return UNKNOWN_OUTCOME;
}

// ---------------------------------------------------------------------------------------------------------------
// CSV

const MIN_YEAR = 1990;

function candidateFromCsvRow(row: CsvMailRow): Parsed {
  const name = `row ${row.line}`;
  const exclude = (reason: ImportExclusionReason, detail?: string): Parsed => ({ exclusion: { name, reason, ...(detail === undefined ? {} : { detail }) } });

  const size = row.body.length + row.subject.length + row.from.length + row.to.length;
  if (size > CSV_MAX_ROW_CHARS) return exclude("oversize", `A row may hold at most ${CSV_MAX_ROW_CHARS} characters.`);
  const body = sanitizeText(row.body);
  const subject = sanitizeLine(row.subject);
  if (body === "" && subject === "") return exclude("empty");

  const sender = parseAddresses(row.from)[0];
  if (sender === undefined) return exclude("malformed", "The from column has no valid email address.");
  const receivedAt = parseDate(row.date);
  if (receivedAt === null) return exclude("malformed", "The date column is missing or is not a date.");

  const outcome = outcomeOf(row);
  if (typeof outcome === "string") return exclude("malformed", outcome);

  const to = parseAddresses(row.to);
  const dateIso = receivedAt.toISOString();
  // The ids are text the owner typed, so they get the same hygiene as every other column: a control character (a NUL
  // above all, which the database refuses) must not abort the whole import. An id that is nothing but such characters
  // counts as absent.
  const messageId = sanitizeLine(row.messageId);
  const threadId = sanitizeLine(row.threadId);
  return {
    candidate: {
      name,
      externalId: messageId !== "" ? messageId : derivedExternalId({ from: sender, date: dateIso, subject, text: body }),
      threadKey: threadId !== "" ? threadId : `subject:${normalizeSubject(subject)}`,
      receivedAt,
      from: sender,
      to,
      subject,
      text: body,
      hasAttachments: false,
      headers: {},
      observed: outcome,
      contentHash: digestOf({ from: sender, to, date: dateIso, subject, body: excerptOf(body) }),
    },
  };
}

/** The outcome a row labels, or a problem to report when its action or destination cannot be used. */
function outcomeOf(row: CsvMailRow): ObservedOutcome | string {
  if (row.outcomeAction === "") return UNKNOWN_OUTCOME;
  const action = v.safeParse(DecisionAction, row.outcomeAction.toLowerCase());
  if (!action.success) return "outcome_action must be forward, review, skip, or empty.";
  if (action.output !== "forward") return { action: action.output, destination: null, basis: "labelled" };
  if (row.outcomeDestination === "") return { action: "forward", destination: null, basis: "labelled" };
  const destination = parseAddresses(row.outcomeDestination)[0];
  return destination === undefined ? "outcome_destination is not a valid email address." : { action: "forward", destination, basis: "labelled" };
}

function parseDate(value: string): Date | null {
  if (value === "") return null;
  const time = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(time)) return null;
  const date = new Date(time);
  return date.getUTCFullYear() >= MIN_YEAR && date.getUTCFullYear() <= new Date().getUTCFullYear() + 1 ? date : null;
}
