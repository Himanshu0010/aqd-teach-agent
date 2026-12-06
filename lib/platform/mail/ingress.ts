// Signed email ingress: verifies what the Email Worker sends, parses the message, and records exactly one inbound event
// for it in a single transaction, together with the `mail.decide` job when the mail is routed to a running skill
// (docs/platform/ARCHITECTURE.md, "Email ingress protocol" and "Source identity").
//
// Order of work, each step before the next: signature (on the raw bytes, before any parsing), JSON and schema, raw
// message digest and size, envelope recipient, MIME parsing, source candidates, then the admission transaction. A
// request that fails one of the first three is refused and nothing is stored. Everything that gets past them is recorded
// (even mail nobody owns), so a retry of the same delivery is a no-op and the Worker can be told 200 after the commit.
//
// Each step logs one line under the request's trace (docs/platform/ARCHITECTURE.md, "Logs and traces"): `mail.ingress.received` (the
// body's size and the key id), then `mail.ingress.verified` or `mail.ingress.signature_rejected` (a reason code). A rejected request's
// lines stay under the request's own trace; for a good signature the caller may switch to the trace the Email Worker named
// (`verified`), and every line from `received` on is logged under it: `mail.ingress.malformed`, `mail.ingress.routed` (the binding, agent, skill,
// version and mode it matched, or why it matched none), `mail.ingress.stored` (the event id and status) and the `job.enqueued` of
// its `mail.decide` job. Ids, counts, sizes and codes only: never an address, a subject, a header or the text.
import * as v from "valibot";
import { currentTraceId, log } from "../../log";
import { getActivation, resolveBinding } from "../activations";
import { agentEmailAddress, emailIngressKeyId, emailIngressSecret } from "../config";
import { IngressBody, INGRESS_MAX_HEAD_BYTES, INGRESS_MAX_RAW_BYTES, type ActivationMode, type InboundStatus, type NormalizedMail } from "../contracts";
import { inTransaction, type Queryable } from "../db";
import { sha256Hex } from "../digest";
import { enqueueJob } from "../jobs";
import { carriesEnrollmentCode } from "./enrollment-capture";
import { parseMime } from "./mime";
import { SIGNING_HEADERS, verifyRequest, type VerifyFailure, type VerifyResult } from "./signing";
import { authenticationIsInconclusive, contentHash, deliveryKey, sourceCandidates, type SourceOptions } from "./source";

/** The path the Email Worker posts to; the signature covers it. */
export const INGRESS_PATH = "/api/platform/ingress/email";
/** The largest request body the endpoint reads (the Worker caps raw MIME at 512 KiB, which is a little over 680 KiB as base64 JSON). */
export const MAX_INGRESS_BODY_BYTES = 1024 * 1024;

/** Stands in for the source in the delivery key of mail that authenticated as nothing. */
const UNVERIFIED_SOURCE = "unverified";
const MAX_STORE_ATTEMPTS = 3;

/**
 * A message could not be attributed because a DKIM, SPF or DMARC check ended in a transient error (`temperror`). Nothing
 * was stored. The caller must answer with a temporary failure, so the sender redelivers once the check can complete,
 * instead of the message being acknowledged as unassigned and lost.
 */
export class InconclusiveAuthenticationError extends Error {
  override name = "InconclusiveAuthenticationError";
}

/** The credentials or the shared address the ingress needs are not configured, so the platform cannot take mail. */
export class IngressNotConfiguredError extends Error {
  override name = "IngressNotConfiguredError";
}

export type IngressRequest = {
  /** The request body exactly as received. */
  rawBody: string;
  headers: Headers | Readonly<Record<string, string>>;
  method: string;
  /** The URL path the request was made to, without query string. */
  pathname: string;
  /** For the timestamp window. Defaults to the current time. */
  now?: Date;
};

export type AdmissionStatus = InboundStatus | "duplicate";

export type MalformedReason = "invalid_json" | "invalid_body" | "raw_too_large" | "raw_digest_mismatch";

/** What admission did. `ok: false` means nothing was stored. */
export type AdmitOutcome =
  | { ok: true; status: AdmissionStatus; eventId: string }
  /** The body is not an ingress body, or the raw message does not match its digest. */
  | { ok: false; error: "malformed"; reason: MalformedReason };

export type IngressOutcome =
  | AdmitOutcome
  /** The signature, key, or timestamp did not check out. */
  | { ok: false; error: "unauthorized"; reason: VerifyFailure }
  | { ok: false; error: "too_large" };

export type AdmitOptions = {
  /** Which relays and authentication issuers to believe (see sourceCandidates). Defaults to Cloudflare as issuer and no relays. */
  source?: SourceOptions;
  /** The shared agent address. Defaults to AQD_AGENT_EMAIL_ADDRESS. */
  sharedAddress?: string;
};

export type AdmitInboundOptions = AdmitOptions & {
  /**
   * Runs everything that follows a good signature (its log lines included). The ingress route passes `note.adoptTrace`, so the trace
   * id the request names is believed only once the request is known to come from the Email Worker: until then it is an outsider's.
   */
  verified?: <T>(fn: () => Promise<T>) => Promise<T>;
};

/**
 * Verifies the signature of an ingress request, then admits the message it carries. Throws IngressNotConfiguredError
 * when the credentials or the shared address are not set, and lets database errors through, both of which the caller
 * must answer with a temporary failure so the Worker retries.
 */
export async function admitInbound(db: Queryable, request: IngressRequest, options: AdmitInboundOptions = {}): Promise<IngressOutcome> {
  const verdict = await verifyIngress(request);
  const bytes = Buffer.byteLength(request.rawBody);
  if (!verdict.ok) {
    // The key id it claims, when it has the shape of one: logged although the signature says it is not ours, to tell a stale key from noise.
    log.info("mail.ingress.received", { bytes, keyId: claimedKeyId(request.headers) });
    log.warn("mail.ingress.signature_rejected", { reason: verdict.reason });
    return verdict.reason === "too_large" ? { ok: false, error: "too_large" } : { ok: false, error: "unauthorized", reason: verdict.reason };
  }
  const { verified = (fn) => fn(), ...admitOptions } = options;
  return verified(async (): Promise<IngressOutcome> => {
    log.info("mail.ingress.received", { bytes, keyId: verdict.keyId });
    log.info("mail.ingress.verified", { keyId: verdict.keyId });
    const parsed = parseIngressBody(request.rawBody);
    if (!parsed.ok) {
      log.warn("mail.ingress.malformed", { reason: parsed.reason });
      return { ok: false, error: "malformed", reason: parsed.reason };
    }
    return admit(db, parsed.body, admitOptions);
  });
}

const KEY_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/** The key id a request claims in its signing header, when it has the shape of one; null otherwise. */
export function claimedKeyId(headers: IngressRequest["headers"]): string | null {
  let value: string | null | undefined;
  if (typeof Headers !== "undefined" && headers instanceof Headers) value = headers.get(SIGNING_HEADERS.keyId);
  else {
    const bag = headers as Readonly<Record<string, string>>;
    const name = Object.keys(bag).find((key) => key.toLowerCase() === SIGNING_HEADERS.keyId.toLowerCase());
    value = name === undefined ? undefined : bag[name];
  }
  return typeof value === "string" && KEY_ID.test(value) ? value : null;
}

/** Checks the HMAC signature, key id, timestamp window, and size of a request. Run this before parsing the body. */
export async function verifyIngress(request: IngressRequest): Promise<VerifyResult> {
  return verifyRequest({
    keys: ingressKeys(),
    method: request.method,
    pathname: request.pathname,
    headers: request.headers,
    body: request.rawBody,
    nowSeconds: Math.floor((request.now ?? new Date()).getTime() / 1000),
    maxBodyBytes: MAX_INGRESS_BODY_BYTES,
  });
}

/** Parses a verified body against the wire contract. The reason names what failed and never repeats any of the content. */
export function parseIngressBody(rawBody: string): { ok: true; body: IngressBody } | { ok: false; reason: "invalid_json" | "invalid_body" } {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  const result = v.safeParse(IngressBody, json);
  return result.success ? { ok: true, body: result.output } : { ok: false, reason: "invalid_body" };
}

/**
 * Records one verified delivery. The raw message must match its digest and size. A message addressed to anything but the
 * shared agent address is stored as `rejected` and goes nowhere. Otherwise its source is authenticated and one of these
 * happens, in a single transaction:
 *
 * - One enabled binding matches. The event is pinned to that binding's skill, its activation's version, generation, and
 *   mode, and keeps the bounded mail. A shadow or live activation gets a `mail.decide` job; a paused one gets none.
 *   Truncated and malformed mail is admitted like any other and reviewed by the decision path. A truncated message
 *   carries no raw message, so it is read from the header section the Worker sent with it (`head`) when there is one.
 *   Without one only its SMTP envelope sender can identify it, so it reaches a feed enrolled by that sender and no feed
 *   enrolled by From. A binding whose skill has no activation yet cannot pin a version or generation, so its mail is
 *   stored as `unassigned` (`no_activation`) with no text.
 * - More than one binding matches: `contested`, no text, no owner.
 * - None matches: `unassigned`. If the mail carries the enrollment code of a skill that exists it is a captured test
 *   message, so its mail is kept and the best authenticated identity is recorded for `enrollBinding`. Otherwise (no
 *   code, or a code of the right shape that is nobody's) only metadata is kept. A test message that failed authentication
 *   is kept too, with no identity: it cannot be enrolled, but the owner can be told why.
 *
 * A repeat of the same delivery (same delivery key, same content) returns `duplicate` with the first event's id. The same
 * key with different content is stored as `duplicate_conflict` under `sha256(key + "\n" + content hash)`, so a retry of
 * that copy dedups the same way; it creates no job.
 */
export async function admit(db: Queryable, body: IngressBody, options: AdmitOptions = {}): Promise<AdmitOutcome> {
  const sharedAddress = (options.sharedAddress ?? configuredSharedAddress()).trim().toLowerCase();
  const raw = decodeRaw(body);
  if (!raw.ok) {
    log.warn("mail.ingress.malformed", { reason: raw.reason, rawBytes: body.rawSize, truncated: body.truncated });
    return { ok: false, error: "malformed", reason: raw.reason };
  }

  const deliveredTo = body.envelope.to.trim().toLowerCase();
  if (deliveredTo !== sharedAddress) {
    // Nothing about the message is parsed or kept: its digest identifies it, so a retry is a duplicate.
    const rejected = unrouted(
      sha256Hex(`rejected\n${deliveredTo}\n${body.rawSha256}`),
      "rejected",
      { sharedAddress: deliveredTo, messageId: null, contentHash: body.rawSha256, receivedAt: body.receivedAt },
    );
    log.info("mail.ingress.routed", { outcome: "rejected", reason: "wrong_recipient" });
    const stored = await storeEvent(db, { ...rejected, reviewReason: "wrong_recipient" });
    logStored(stored, { reviewReason: "wrong_recipient", rawBytes: body.rawSize, truncated: body.truncated });
    return { ok: true, status: stored.status, eventId: stored.eventId };
  }

  const mail = await parseMime(raw.bytes, {
    cfAuthenticationResults: body.cfAuthenticationResults,
    truncated: body.truncated,
    rawSha256: body.rawSha256,
    rawSize: body.rawSize,
  });
  const candidates = sourceCandidates(mail, body.envelope, options.source);
  const inconclusive = authenticationIsInconclusive(mail, options.source);
  const stored = await inTransaction(db, (tx) => routeAndStore(tx, { sharedAddress, mail, candidates, receivedAt: body.receivedAt, inconclusive }));
  logStored(stored, {
    reviewReason: stored.reviewReason,
    rawBytes: body.rawSize,
    truncated: mail.truncated,
    malformed: mail.malformed,
    attachments: mail.attachments.length,
    textLength: mail.text.length,
  });
  return { ok: true, status: stored.status, eventId: stored.eventId };
}

/** `mail.ingress.stored`, once the transaction committed: the event, what became of it, and the message's sizes. */
function logStored(stored: Stored, fields: Record<string, string | number | boolean | null | undefined>): void {
  log.info("mail.ingress.stored", { eventId: stored.eventId, status: stored.status, created: stored.created, ...fields });
}

/** The kind of a source identity (`list`, `sender`), never the identity itself: that is an address. */
const identityKind = (identity: string | null | undefined): string | null => identity?.split(":", 1)[0] ?? null;

// ---------------------------------------------------------------------------------------------------------------
// Configuration

function ingressKeys(): Record<string, string> {
  try {
    return { [emailIngressKeyId()]: emailIngressSecret() };
  } catch (error) {
    throw new IngressNotConfiguredError((error as Error).message, { cause: error });
  }
}

function configuredSharedAddress(): string {
  let address: string | undefined;
  try {
    address = agentEmailAddress();
  } catch (error) {
    throw new IngressNotConfiguredError((error as Error).message, { cause: error });
  }
  if (address === undefined) throw new IngressNotConfiguredError("AQD_AGENT_EMAIL_ADDRESS is not set.");
  return address;
}

// ---------------------------------------------------------------------------------------------------------------
// The raw message

type DecodedRaw = { ok: true; bytes: Uint8Array } | { ok: false; reason: "raw_too_large" | "raw_digest_mismatch" };

const NO_BYTES = new Uint8Array(0);

/**
 * A truncated delivery carries no raw message, only the header section its Worker chose to send (see headerSection).
 * Otherwise the bytes must be within the cap and match the size and digest the Worker computed.
 */
function decodeRaw(body: IngressBody): DecodedRaw {
  if (body.raw === null) return { ok: true, bytes: headerSection(body.head) };
  const bytes = Buffer.from(body.raw, "base64");
  if (bytes.byteLength > INGRESS_MAX_RAW_BYTES) return { ok: false, reason: "raw_too_large" };
  if (bytes.byteLength !== body.rawSize || sha256Hex(bytes) !== body.rawSha256) return { ok: false, reason: "raw_digest_mismatch" };
  return { ok: true, bytes };
}

/**
 * The header section of a truncated message, from the Worker's `head`: the bytes up to and including the first blank
 * line, and nothing after it, so no body text gets in this way. Without a blank line the block may have been cut in the
 * middle of the headers, where a second From header could be the part that is missing, so it counts as no block at all.
 * It cannot be checked against `rawSha256` as a whole message can; it carries the trust of the signed request it came in.
 */
function headerSection(head: string | null | undefined): Uint8Array {
  if (head === undefined || head === null) return NO_BYTES;
  const bytes = Buffer.from(head, "base64");
  if (bytes.byteLength > INGRESS_MAX_HEAD_BYTES) return NO_BYTES;
  const crlf = bytes.indexOf("\r\n\r\n");
  const lf = bytes.indexOf("\n\n");
  const ends = [crlf === -1 ? -1 : crlf + 4, lf === -1 ? -1 : lf + 2].filter((end) => end !== -1);
  return ends.length === 0 ? NO_BYTES : bytes.subarray(0, Math.min(...ends));
}

// ---------------------------------------------------------------------------------------------------------------
// Routing

type RouteInput = { sharedAddress: string; mail: NormalizedMail; candidates: string[]; receivedAt: string; inconclusive: boolean };

async function routeAndStore(tx: Queryable, input: RouteInput): Promise<Stored> {
  const { sharedAddress, mail, candidates, receivedAt, inconclusive } = input;
  const base: EventBase = { sharedAddress, messageId: mail.messageId, contentHash: contentHash(mail), receivedAt };
  const resolution = await resolveBinding(tx, sharedAddress, candidates);

  if (resolution.status === "matched") {
    const { binding } = resolution;
    const key = deliveryKey(binding.sourceIdentity, mail);
    const activation = await getActivation(tx, binding.agentId, binding.skillId);
    const matched = { bindingId: binding.id, agentId: binding.agentId, skillId: binding.skillId, sourceKind: identityKind(binding.sourceIdentity), candidates: candidates.length };
    if (activation === null) {
      log.info("mail.ingress.routed", { outcome: "unassigned", reason: "no_activation", ...matched });
      return storeEvent(tx, { ...unrouted(key, "unassigned", base), sourceIdentity: binding.sourceIdentity, reviewReason: "no_activation" });
    }
    log.info("mail.ingress.routed", { outcome: "matched", ...matched, versionId: activation.versionId, generation: activation.generation, mode: activation.mode });
    const pins: Pins = {
      bindingId: binding.id,
      agentId: binding.agentId,
      skillId: binding.skillId,
      versionId: activation.versionId,
      generation: activation.generation,
      mode: activation.mode,
    };
    const stored = await storeEvent(tx, {
      ...base,
      deliveryKey: key,
      status: "admitted",
      sourceIdentity: binding.sourceIdentity,
      pins,
      mail,
      reviewReason: mail.malformed ? "malformed" : mail.truncated ? "truncated" : null,
    });
    // The job commits with the event or not at all. Only a new, running event gets one; a paused skill gets none.
    if (stored.created && stored.status === "admitted" && pins.mode !== "paused") {
      await enqueueJob(tx, { kind: "mail.decide", agentId: pins.agentId, refId: stored.eventId, payload: { eventId: stored.eventId } });
    }
    return stored;
  }

  // No feed claimed the message. When a check ended in a transient error, a feed it belongs to may be the very thing the
  // missing verdict would have shown, so ask the sender to try again. Storing it as unassigned would lose it for good.
  if (inconclusive) {
    log.warn("mail.ingress.routed", { outcome: "retry_later", reason: "temperror", candidates: candidates.length });
    throw new InconclusiveAuthenticationError("A DKIM, SPF, or DMARC check ended in a transient error.");
  }
  const identity = candidates[0] ?? null;
  const key = deliveryKey(identity ?? UNVERIFIED_SOURCE, mail);
  if (resolution.status === "contested") {
    log.warn("mail.ingress.routed", { outcome: "contested", reason: "contested", sourceKind: identityKind(identity), candidates: candidates.length });
    return storeEvent(tx, { ...unrouted(key, "contested", base), sourceIdentity: identity, reviewReason: "contested" });
  }
  // No binding. A message that carries the enrollment code of a real skill is a captured test message and keeps its mail
  // so the owner can enroll its feed; anything else, including a made-up code, keeps metadata only.
  // Only the body counts: a DKIM body hash covers the text, while a Subject can be placed above the signed one by anyone
  // holding a genuine signed message from that sender.
  const captured = await carriesEnrollmentCode(tx, mail.text);
  log.info("mail.ingress.routed", {
    outcome: "unassigned",
    reason: captured ? "enrollment_test" : "no_binding",
    sourceKind: identityKind(identity),
    candidates: candidates.length,
  });
  return storeEvent(tx, {
    ...unrouted(key, "unassigned", base),
    sourceIdentity: identity,
    mail: captured ? mail : null,
    reviewReason: captured ? "enrollment_test" : "no_binding",
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Storing, with deduplication

type Pins = {
  bindingId: string;
  agentId: string;
  skillId: string;
  versionId: string;
  generation: number;
  mode: ActivationMode;
};

/** What every stored event records about the delivery itself. */
type EventBase = { sharedAddress: string; messageId: string | null; contentHash: string; receivedAt: string };

type EventRow = EventBase & {
  deliveryKey: string;
  sourceIdentity: string | null;
  /** All of the owner pins or none: the database requires it. */
  pins: Pins | null;
  status: InboundStatus;
  mail: NormalizedMail | null;
  reviewReason: string | null;
};

type Stored = {
  status: AdmissionStatus;
  eventId: string;
  /** True when this call wrote the event. */
  created: boolean;
  /** The review reason of the row this call wrote or tried to write (a code: `truncated`, `no_binding`, ...). */
  reviewReason: string | null;
};

/** A row for mail that no owner has: no pins and no mail. Callers add what they keep. */
function unrouted(key: string, status: "unassigned" | "contested" | "rejected", base: EventBase): EventRow {
  return { ...base, deliveryKey: key, sourceIdentity: null, pins: null, status, mail: null, reviewReason: null };
}

/**
 * Inserts the event, or reports why it did not. `insert ... on conflict do nothing` waits for a concurrent insert of the
 * same key to commit or roll back, so two simultaneous deliveries of one message produce one event. When the key is
 * taken, equal content is a duplicate and different content is stored once more under a key derived from both.
 */
async function storeEvent(db: Queryable, first: EventRow): Promise<Stored> {
  let row = first;
  for (let attempt = 0; attempt < MAX_STORE_ATTEMPTS; attempt++) {
    const inserted = await insertEvent(db, row);
    if (inserted !== null) return { status: row.status, eventId: inserted, created: true, reviewReason: row.reviewReason };
    const { rows } = await db.query<{ id: string; content_hash: string }>("select id, content_hash from inbound_events where delivery_key = $1", [row.deliveryKey]);
    const existing = rows[0];
    if (existing === undefined) continue; // The row that held the key is gone; try the insert again.
    if (existing.content_hash === row.contentHash) return { status: "duplicate", eventId: existing.id, created: false, reviewReason: row.reviewReason };
    row = conflictCopy(row);
  }
  throw new Error("Could not record the inbound event.");
}

/** The same delivery stored as a conflict: a reused key with different content. Unowned mail keeps no text. */
function conflictCopy(row: EventRow): EventRow {
  return {
    ...row,
    deliveryKey: sha256Hex(`${row.deliveryKey}\n${row.contentHash}`),
    status: "duplicate_conflict",
    mail: row.pins === null ? null : row.mail,
    reviewReason: "message_id_reused",
  };
}

async function insertEvent(db: Queryable, row: EventRow): Promise<string | null> {
  const { pins } = row;
  const { rows } = await db.query<{ id: string }>(
    `insert into inbound_events
       (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode,
        status, message_id, content_hash, mail, review_reason, received_at, trace_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15::timestamptz, $16)
     on conflict (delivery_key) do nothing
     returning id`,
    [
      row.deliveryKey,
      row.sharedAddress,
      row.sourceIdentity,
      pins?.bindingId ?? null,
      pins?.agentId ?? null,
      pins?.skillId ?? null,
      pins?.versionId ?? null,
      pins?.generation ?? null,
      pins?.mode ?? null,
      row.status,
      row.messageId,
      row.contentHash,
      row.mail === null ? null : JSON.stringify(row.mail),
      row.reviewReason,
      row.receivedAt,
      // The ingress request's trace: the decision, the send and every row after it carry the same one.
      currentTraceId(),
    ],
  );
  return rows[0]?.id ?? null;
}
