// Read-only Gmail as a source of evidence (docs/platform/ARCHITECTURE.md, "Directory layout": sources/gmail.ts).
//
// GmailEvidenceSource is the seam: ComposioGmailSource reads through Composio Connect (IDs-only pagination, then fetch by
// id), FakeGmailSource serves tests, and acquireFromGmail turns one into stored evidence with reconciled counts. A
// Composio Connect key serves a single Gmail user, so at most one `composio_connect` connection may be active across all
// agents, and only that connection's agent may read through it.
import * as v from "valibot";
import { audit } from "../audit";
import { getConnection, type Connection } from "../connections";
import { MailHeaderName, type ObservedOutcome } from "../contracts";
import { inTransaction, type Queryable } from "../db";
import { digestOf } from "../digest";
import {
  clipText,
  insertEvidence,
  MAX_EVIDENCE_PER_SOURCE,
  parseAddresses,
  sanitizeLine,
  sanitizeText,
  UNKNOWN_OUTCOME,
  type EvidenceHeaders,
} from "../evidence";
import { htmlToText } from "../mail/mime";
import { ComposioError, type GmailToolExecutor, type GmailToolSlug } from "./composio-connect";

/** The most messages one acquisition reads (the same bound as an import). */
export const GMAIL_MAX_MESSAGES = MAX_EVIDENCE_PER_SOURCE;
export const GMAIL_DEFAULT_PAGE_SIZE = 100;
export const GMAIL_DEFAULT_MAX_PAGES = 20;
const FETCH_CONCURRENCY = 4;
const MAX_TEXT_CHARS = 20_000;
const FORWARD_SUBJECT = /^\s*(?:fwd?|fw)\s*:/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------------------------------------------
// Errors

/** The Gmail account is not reachable: Composio has no active connection for it, or it is not the approved mailbox. Not retryable. */
export class GmailAccessError extends Error {
  override name = "GmailAccessError";
}

/** A listed message no longer exists when it is fetched. It is counted as skipped. */
export class GmailMessageNotFoundError extends Error {
  override name = "GmailMessageNotFoundError";
  constructor(readonly messageId: string) {
    super("The message is gone.");
  }
}

export type GmailConnectionProblem = "not_found" | "wrong_vendor" | "not_active" | "revoked" | "no_mailbox" | "single_user_key" | "mailbox_claimed";

/** A connection cannot be read through: it is missing, someone else's, not active, revoked, has no approved mailbox, or the key is shared. */
export class GmailConnectionError extends Error {
  override name = "GmailConnectionError";
  constructor(
    readonly code: GmailConnectionProblem,
    message: string,
  ) {
    super(message);
  }
}

/** An acquisition stopped. `retryable` says whether trying again could work; `changed` that the run was cancelled or superseded meanwhile. */
export class GmailAcquireError extends Error {
  override name = "GmailAcquireError";
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly changed = false,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The source seam

export type GmailMessageRef = { id: string; threadId: string };

export type GmailListInput = {
  query: string;
  /** `YYYY-MM-DD`, inclusive. */
  after?: string;
  /** `YYYY-MM-DD`, exclusive. */
  before?: string;
  pageToken?: string;
  maxResults: number;
};

/** A message reduced to what evidence needs. `text` is bounded; `receivedAt` is ISO or null when Gmail gave no usable date. */
export type FetchedGmailMessage = {
  id: string;
  threadId: string;
  receivedAt: string | null;
  /** The sender's address, lowercased; empty when none could be read. */
  from: string;
  to: string[];
  subject: string;
  text: string;
  labelIds: string[];
  hasAttachments: boolean;
  headers: EvidenceHeaders;
};

export interface GmailEvidenceSource {
  profile(): Promise<{ emailAddress: string }>;
  /** One page of message ids and thread ids, newest first. `nextPageToken` is null on the last page. */
  listMessageIds(input: GmailListInput): Promise<{ ids: GmailMessageRef[]; nextPageToken: string | null }>;
  /** Throws GmailMessageNotFoundError when the message is gone and GmailAccessError when the account is not reachable. */
  fetchMessage(id: string): Promise<FetchedGmailMessage>;
}

// ---------------------------------------------------------------------------------------------------------------
// Composio

/** `YYYY-MM-DD` as Gmail search syntax (`2026/03/02`). Anything else is refused, so a bound cannot carry search operators. */
function gmailDate(value: string): string {
  if (!ISO_DATE.test(value)) throw new RangeError("Gmail dates must be YYYY-MM-DD.");
  return value.replaceAll("-", "/");
}

/** Gmail through Composio Connect's allowlisted read tools. */
export class ComposioGmailSource implements GmailEvidenceSource {
  constructor(private readonly tools: GmailToolExecutor) {}

  async profile(): Promise<{ emailAddress: string }> {
    const response = await this.run("GMAIL_GET_PROFILE", {});
    const profile = isRecord(response.profile) ? response.profile : response;
    const address = text(profile.emailAddress ?? profile.email_address ?? profile.email).toLowerCase();
    if (!address.includes("@")) throw new GmailAccessError("Gmail did not report the account's address.");
    return { emailAddress: address };
  }

  async listMessageIds(input: GmailListInput): Promise<{ ids: GmailMessageRef[]; nextPageToken: string | null }> {
    const terms = [input.query.trim()];
    if (input.after !== undefined) terms.push(`after:${gmailDate(input.after)}`);
    if (input.before !== undefined) terms.push(`before:${gmailDate(input.before)}`);
    const response = await this.run("GMAIL_FETCH_EMAILS", {
      query: terms.filter(Boolean).join(" "),
      max_results: input.maxResults,
      ...(input.pageToken === undefined ? {} : { page_token: input.pageToken }),
      ids_only: true,
      include_payload: false,
      include_spam_trash: false,
      verbose: false,
    });
    const list = [response.messages, response.emails, response.message_ids].find(Array.isArray) as unknown[] | undefined;
    const ids: GmailMessageRef[] = [];
    for (const entry of list ?? []) {
      const record = isRecord(entry) ? entry : { id: entry };
      const id = text(record.messageId ?? record.message_id ?? record.id);
      if (id !== "") ids.push({ id, threadId: text(record.threadId ?? record.thread_id) || id });
    }
    return { ids, nextPageToken: text(response.nextPageToken ?? response.next_page_token) || null };
  }

  async fetchMessage(id: string): Promise<FetchedGmailMessage> {
    const response = await this.run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" });
    return parseGmailMessage(response, id);
  }

  private async run(slug: GmailToolSlug, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      return await this.tools.executeGmail(slug, args);
    } catch (error) {
      if (error instanceof ComposioError && error.code === "no_connection") throw new GmailAccessError(error.message);
      if (error instanceof ComposioError && error.code === "tool" && /not found|404|no such|does not exist/i.test(error.message) && slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
        throw new GmailMessageNotFoundError(String(args.message_id ?? ""));
      }
      throw error;
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "");

const ALLOWED_HEADERS: ReadonlySet<string> = new Set(MailHeaderName.options);

/**
 * Reads what a fetch-by-id response says about a message. Composio's field names vary between toolkit versions
 * (`messageText`/`message_text`, `sender`/`from`, `messageTimestamp`/`internalDate`/`date`), and a full-format response
 * also carries Gmail's own `payload`, so each value is looked for in every place it may be.
 */
export function parseGmailMessage(raw: Record<string, unknown>, fallbackId: string): FetchedGmailMessage {
  const root = isRecord(raw.message) ? raw.message : raw;
  const payload = isRecord(root.payload) ? root.payload : null;
  const headers = headerMap(payload?.headers ?? root.headers);
  const id = text(root.messageId ?? root.message_id ?? root.id) || fallbackId;

  const headerValues: EvidenceHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (ALLOWED_HEADERS.has(name)) headerValues[name as MailHeaderName] = clipText(sanitizeLine(value), 2000);
  }

  const to = root.to ?? headers.to;
  const bodyText = text(root.messageText ?? root.message_text ?? root.body ?? root.text) || textOfPayload(payload) || text(root.snippet) || text(root.preview);
  const attachments = [root.attachmentList, root.attachment_list, root.attachments].find(Array.isArray) as unknown[] | undefined;

  return {
    id,
    threadId: text(root.threadId ?? root.thread_id) || id,
    receivedAt: dateOf(root.messageTimestamp ?? root.message_timestamp ?? root.internalDate ?? root.internal_date ?? root.date ?? headers.date),
    from: parseAddresses(text(root.sender ?? root.from ?? headers.from))[0] ?? "",
    to: parseAddresses(Array.isArray(to) ? to.map(text).join(", ") : text(to)),
    subject: clipText(sanitizeLine(text(root.subject ?? headers.subject)), 500),
    text: clipText(sanitizeText(bodyText), MAX_TEXT_CHARS),
    labelIds: (Array.isArray(root.labelIds) ? root.labelIds : Array.isArray(root.label_ids) ? root.label_ids : []).map(text).filter(Boolean),
    hasAttachments: (attachments?.length ?? 0) > 0 || partsOf(payload).some((part) => text(part.filename) !== ""),
    headers: headerValues,
  };
}

function headerMap(value: unknown): Record<string, string> {
  const map: Record<string, string> = {};
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (isRecord(entry) && typeof entry.name === "string" && typeof entry.value === "string" && !(entry.name.toLowerCase() in map)) map[entry.name.toLowerCase()] = entry.value;
    }
  } else if (isRecord(value)) {
    for (const [name, entry] of Object.entries(value)) if (typeof entry === "string") map[name.toLowerCase()] = entry;
  }
  return map;
}

function partsOf(payload: Record<string, unknown> | null): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const visit = (part: unknown, depth: number) => {
    if (!isRecord(part) || depth > 8 || found.length > 200) return;
    found.push(part);
    if (Array.isArray(part.parts)) for (const child of part.parts) visit(child, depth + 1);
  };
  visit(payload, 0);
  return found;
}

/** The text of a Gmail `payload` tree: the first text/plain part, else the first text/html part converted to text. */
function textOfPayload(payload: Record<string, unknown> | null): string {
  const decode = (part: Record<string, unknown> | undefined): string => {
    const data = isRecord(part?.body) ? text(part.body.data) : "";
    return data === "" ? "" : Buffer.from(data.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8");
  };
  const parts = partsOf(payload);
  const plain = parts.find((part) => text(part.mimeType).toLowerCase() === "text/plain" && decode(part) !== "");
  if (plain) return decode(plain);
  const html = parts.find((part) => text(part.mimeType).toLowerCase() === "text/html" && decode(part) !== "");
  return html ? htmlToText(decode(html)) : "";
}

/** ISO time from an ISO or RFC 2822 string, or epoch milliseconds (a number or numeric string); null when unusable. */
function dateOf(value: unknown): string | null {
  const raw = typeof value === "number" ? value : text(value);
  if (raw === "") return null;
  const time = typeof raw === "number" ? raw : /^\d{10,13}$/.test(raw) ? Number(raw) : Date.parse(raw);
  const date = new Date(time);
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1990 ? null : date.toISOString();
}

// ---------------------------------------------------------------------------------------------------------------
// A fake for tests

export type FakeGmailOptions = {
  emailAddress?: string;
  messages: readonly FetchedGmailMessage[];
  /** The most ids one page returns, whatever `maxResults` asks for. Default GMAIL_DEFAULT_PAGE_SIZE. */
  pageSize?: number;
  /** Ids whose fetch fails with a generic error. */
  failFetch?: Iterable<string>;
  /** Ids that are listed but gone when fetched. */
  vanished?: Iterable<string>;
  /** After this many fetches every call throws GmailAccessError, as if the grant were revoked. */
  accessLostAfterFetches?: number;
  /** Serve the last page's token forever, to exercise the page cap. */
  endlessPages?: boolean;
};

/**
 * Gmail in memory. Listing is newest first, honors `after` (inclusive) and `before` (exclusive) on the received time,
 * pages by offset, and ignores `query` text. Every call is recorded for assertions.
 */
export class FakeGmailSource implements GmailEvidenceSource {
  readonly listCalls: GmailListInput[] = [];
  readonly fetchCalls: string[] = [];
  profileCalls = 0;
  private readonly messages: FetchedGmailMessage[];
  private readonly failing: Set<string>;
  private readonly vanished: Set<string>;

  constructor(private readonly options: FakeGmailOptions) {
    this.messages = [...options.messages];
    this.failing = new Set(options.failFetch ?? []);
    this.vanished = new Set(options.vanished ?? []);
  }

  async profile(): Promise<{ emailAddress: string }> {
    this.profileCalls++;
    return { emailAddress: this.options.emailAddress ?? "owner@example.com" };
  }

  async listMessageIds(input: GmailListInput): Promise<{ ids: GmailMessageRef[]; nextPageToken: string | null }> {
    this.listCalls.push({ ...input });
    const after = input.after === undefined ? -Infinity : Date.parse(`${input.after}T00:00:00Z`);
    const before = input.before === undefined ? Infinity : Date.parse(`${input.before}T00:00:00Z`);
    const matching = this.messages
      .filter((message) => {
        const time = message.receivedAt === null ? NaN : Date.parse(message.receivedAt);
        return Number.isNaN(time) || (time >= after && time < before);
      })
      .sort((a, b) => (b.receivedAt ?? "").localeCompare(a.receivedAt ?? "") || a.id.localeCompare(b.id));
    const offset = input.pageToken === undefined ? 0 : Number(input.pageToken);
    const size = Math.min(input.maxResults, this.options.pageSize ?? GMAIL_DEFAULT_PAGE_SIZE);
    const page = matching.slice(offset, offset + size);
    const more = offset + size < matching.length;
    return {
      ids: page.map((message) => ({ id: message.id, threadId: message.threadId })),
      nextPageToken: this.options.endlessPages ? String(offset + size) : more ? String(offset + size) : null,
    };
  }

  async fetchMessage(id: string): Promise<FetchedGmailMessage> {
    this.fetchCalls.push(id);
    const limit = this.options.accessLostAfterFetches;
    if (limit !== undefined && this.fetchCalls.length > limit) throw new GmailAccessError("No active connection found for toolkit(s) gmail");
    if (this.vanished.has(id)) throw new GmailMessageNotFoundError(id);
    if (this.failing.has(id)) throw new Error(`Gmail failed to return ${id}.`);
    const message = this.messages.find((candidate) => candidate.id === id);
    if (!message) throw new GmailMessageNotFoundError(id);
    return message;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The connection binding rule

/**
 * The connection to read Gmail through, checked as the single-user rule requires. Returns it only when it is the
 * agent's own, a `composio_connect` connection, `active`, with an approved mailbox on record, and the only active one of
 * its kind across all agents (the Composio key serves one Gmail user, so a second active connection would let two
 * agents read one mailbox). A connection with no recorded mailbox is refused: the key can still hold another agent's
 * grant after that agent's connection is revoked, and without a mailbox to compare against there is nothing that
 * pins this connection to its own account. The check of other agents' connections returns a count only. Throws
 * GmailConnectionError with a message fit to show the owner.
 */
export async function resolveGmailConnection(db: Queryable, agentId: string, connectionId: string): Promise<Connection> {
  const connection = await getConnection(db, agentId, connectionId);
  if (connection === null) throw new GmailConnectionError("not_found", "That Gmail connection was not found.");
  if (connection.vendor !== "composio_connect") throw new GmailConnectionError("wrong_vendor", "That connection is not a Gmail connection.");
  if (connection.status === "revoked") throw new GmailConnectionError("revoked", "This Gmail connection was revoked. Connect the account again to read mail.");
  if (connection.status !== "active") throw new GmailConnectionError("not_active", "This Gmail connection is not active yet. Finish connecting the account first.");
  if (connection.mailbox === null) {
    throw new GmailConnectionError("no_mailbox", "This Gmail connection has no approved mailbox on record. Finish connecting the account so the platform knows which mailbox it may read.");
  }
  await assertSingleActive(db, connection.id);
  return connection;
}

/**
 * Before activating a Gmail connection: refuses when another `composio_connect` connection, of any agent, is already
 * active. `exceptConnectionId` is the connection about to be activated. The API calls this ahead of activateConnection.
 */
export async function assertGmailBindable(db: Queryable, exceptConnectionId?: string): Promise<void> {
  await assertSingleActive(db, exceptConnectionId ?? null);
}

/**
 * Before activating a Gmail connection for `agentId` with the mailbox Composio reports: refuses when a connection of any
 * other agent, revoked or not, already holds that mailbox. The one Composio key keeps its grant after a connection is
 * revoked, so without this a second person could take over the account the first one connected, simply by finishing a
 * link while the key still points at it. The first agent to connect a mailbox keeps the claim until an operator clears
 * it (by removing the mailbox from the old connection row). The same agent may connect it again. Call it under the same
 * lock as assertGmailBindable. Only a count comes back, so nothing about the other agent is revealed.
 */
export async function assertMailboxUnclaimed(db: Queryable, agentId: string, mailbox: string): Promise<void> {
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from connections where vendor = 'composio_connect' and mailbox = $1 and agent_id <> $2",
    [mailbox.trim().toLowerCase(), agentId],
  );
  if (rows[0]!.n > 0) {
    throw new GmailConnectionError(
      "mailbox_claimed",
      "This Gmail account was already connected by someone else on this deployment. Ask the operator to release it before connecting it again.",
    );
  }
}

async function assertSingleActive(db: Queryable, exceptConnectionId: string | null): Promise<void> {
  // Deliberately not scoped to one agent: this is the platform-wide rule. Only a count comes back.
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from connections where vendor = 'composio_connect' and status = 'active' and ($1::uuid is null or id <> $1)",
    [exceptConnectionId],
  );
  if (rows[0]!.n > 0) {
    throw new GmailConnectionError(
      "single_user_key",
      "Gmail reading is limited to one connected account at a time on this deployment, and another connection is already active.",
    );
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Acquisition

export type GmailBounds = {
  query: string;
  /** `YYYY-MM-DD`, inclusive. */
  after: string;
  /** `YYYY-MM-DD`, exclusive. */
  before: string;
  /** At most GMAIL_MAX_MESSAGES. */
  maxMessages: number;
};

export type GmailLimits = { pageSize: number; maxPages: number };

/** `listed = fetched + skipped + errored` and `fetched = accepted + excluded`, always. */
export type GmailCounters = { listed: number; fetched: number; accepted: number; skipped: number; errored: number; excluded: number };

export type AcquireFromGmailInput = {
  agentId: string;
  runId: string;
  sourceId: string;
  gmail: GmailEvidenceSource;
  bounds: GmailBounds;
  limits?: Partial<GmailLimits>;
};

export type GmailAcquisition = {
  counters: GmailCounters;
  pages: number;
  /** Why listing stopped: no more pages, `maxMessages` reached with more available, or the page cap. */
  stoppedBy: "exhausted" | "max_messages" | "page_cap";
};

type RunRow = { status: string; source_id: string | null };
type SourceRow = { kind: string; connection_id: string | null; status: string };

/**
 * Reads a bounded set of messages from Gmail into the run's evidence source.
 *
 * It checks first that the run is `acquiring` this source, that the source is a Gmail source of this agent, and that its
 * connection may be read (see resolveGmailConnection, which also requires an approved mailbox on record); then that the
 * mailbox Gmail reports is the one the connection was approved for. Listing pages through ids only, up to `maxMessages` ids and a page cap, and every message is fetched by id
 * (a few at a time). Messages the mailbox owner wrote are not evidence; a `Fwd:` or `FW:` among them marks the earlier
 * messages of its thread as forwarded to its first To address, with basis `sent_copy`, and everything else has an
 * unknown outcome. The connection and the run are re-checked between pages and fetch rounds, so revoking the connection
 * or cancelling the run stops the read. Evidence this source already holds is replaced, so a retry starts clean.
 *
 * Throws GmailConnectionError (the connection may not be read), GmailAccessError (the account is unreachable), or
 * GmailAcquireError (the run changed, or too many fetches failed); the source is marked `failed` unless retrying may help.
 */
export async function acquireFromGmail(db: Queryable, input: AcquireFromGmailInput): Promise<GmailAcquisition> {
  const { agentId, runId, sourceId, gmail } = input;
  const bounds = validateBounds(input.bounds);
  const pageSize = clampInt(input.limits?.pageSize ?? GMAIL_DEFAULT_PAGE_SIZE, 1, 500);
  const maxPages = clampInt(input.limits?.maxPages ?? GMAIL_DEFAULT_MAX_PAGES, 1, 1000);

  const connectionId = await readableSource(db, agentId, runId, sourceId);
  const checkReadable = async () => {
    await resolveGmailConnection(db, agentId, connectionId);
    await readableSource(db, agentId, runId, sourceId);
  };

  try {
    const connection = await resolveGmailConnection(db, agentId, connectionId);
    const profile = await gmail.profile();
    // resolveGmailConnection refuses a connection with no mailbox; the check stays closed here too.
    if (connection.mailbox === null || connection.mailbox.toLowerCase() !== profile.emailAddress.toLowerCase()) {
      throw new GmailAccessError("The Gmail account that is connected is not the mailbox that was approved for this connection.");
    }

    // 1. List ids.
    const listed = new Map<string, string>();
    let pageToken: string | undefined;
    let pages = 0;
    let stoppedBy: GmailAcquisition["stoppedBy"] = "exhausted";
    for (;;) {
      if (pages >= maxPages) {
        stoppedBy = "page_cap";
        break;
      }
      await checkReadable();
      const page = await gmail.listMessageIds({
        query: bounds.query,
        after: bounds.after,
        before: bounds.before,
        ...(pageToken === undefined ? {} : { pageToken }),
        maxResults: Math.min(pageSize, bounds.maxMessages - listed.size),
      });
      pages++;
      for (const ref of page.ids) {
        if (listed.size >= bounds.maxMessages) break;
        if (!listed.has(ref.id)) listed.set(ref.id, ref.threadId);
      }
      if (listed.size >= bounds.maxMessages) {
        stoppedBy = page.nextPageToken === null ? "exhausted" : "max_messages";
        break;
      }
      if (page.nextPageToken === null) break;
      if (page.nextPageToken === pageToken) {
        stoppedBy = "page_cap"; // The same token twice would loop forever.
        break;
      }
      pageToken = page.nextPageToken;
    }

    // 2. Fetch each message by id.
    const fetched: FetchedGmailMessage[] = [];
    let skipped = 0;
    let errored = 0;
    const errorBudget = Math.max(10, Math.floor(listed.size / 4));
    const ids = [...listed.keys()];
    for (let start = 0; start < ids.length; start += FETCH_CONCURRENCY) {
      await checkReadable();
      const round = ids.slice(start, start + FETCH_CONCURRENCY);
      const results = await Promise.allSettled(round.map((id) => gmail.fetchMessage(id)));
      for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") {
          // The id that was listed names the message. The thread is the message's own, or the listing's when the message gave none.
          const id = round[index]!;
          const own = result.value.threadId !== result.value.id ? result.value.threadId : null;
          fetched.push({ ...result.value, id, threadId: own ?? listed.get(id) ?? result.value.threadId });
        } else if (result.reason instanceof GmailAccessError) {
          throw result.reason;
        } else if (result.reason instanceof GmailMessageNotFoundError) {
          skipped++;
        } else {
          errored++;
        }
      }
      if (errored > errorBudget) throw new GmailAcquireError(`Gmail failed to return ${errored} of ${listed.size} messages; try again later or narrow the search.`, true);
    }

    // 3. Store what is evidence, with outcomes from the owner's forwards.
    const counters = await store(db, { agentId, runId, sourceId, fetched, listed: listed.size, skipped, errored });
    return { counters, pages, stoppedBy };
  } catch (error) {
    // A failure that no retry can cure leaves the source unusable; say so.
    if (!mayRetry(error)) await markFailed(db, agentId, sourceId);
    throw error;
  }
}

/** Whether trying the whole acquisition again could succeed. Unknown failures (a dropped database connection, say) may. */
export function mayRetry(error: unknown): boolean {
  if (error instanceof GmailAcquireError || error instanceof ComposioError) return error.retryable;
  return !(error instanceof GmailAccessError || error instanceof GmailConnectionError || error instanceof RangeError);
}

async function markFailed(db: Queryable, agentId: string, sourceId: string): Promise<void> {
  await db.query("update evidence_sources set status = 'failed', updated_at = now() where id = $1 and agent_id = $2 and status = 'pending'", [sourceId, agentId]).catch(() => undefined);
}

function validateBounds(bounds: GmailBounds): GmailBounds {
  const query = bounds.query.trim();
  if (query === "" || query.length > 500) throw new RangeError("The Gmail search must be 1 to 500 characters.");
  if (!ISO_DATE.test(bounds.after) || !ISO_DATE.test(bounds.before) || bounds.after >= bounds.before) {
    throw new RangeError("The Gmail window must be two YYYY-MM-DD dates, the first before the second.");
  }
  if (!Number.isInteger(bounds.maxMessages) || bounds.maxMessages < 1 || bounds.maxMessages > GMAIL_MAX_MESSAGES) {
    throw new RangeError(`maxMessages must be an integer from 1 to ${GMAIL_MAX_MESSAGES}.`);
  }
  return { ...bounds, query };
}

const clampInt = (value: number, min: number, max: number): number => {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`Expected an integer from ${min} to ${max}.`);
  return value;
};

/** Checks the run still reads this source and returns the source's connection id; throws when it does not. */
async function readableSource(db: Queryable, agentId: string, runId: string, sourceId: string): Promise<string> {
  const run = await db.query<RunRow>("select status, source_id from research_runs where id = $1 and agent_id = $2", [runId, agentId]);
  if (!run.rows[0]) throw new GmailAcquireError("The research run was not found.", false, true);
  if (run.rows[0].source_id !== sourceId) throw new GmailAcquireError("The research run does not read this source.", false, true);
  if (run.rows[0].status !== "acquiring") throw new GmailAcquireError(`The research run is ${run.rows[0].status}, not acquiring.`, false, true);
  const source = await db.query<SourceRow>("select kind, connection_id, status from evidence_sources where id = $1 and agent_id = $2", [sourceId, agentId]);
  const row = source.rows[0];
  if (!row || row.kind !== "gmail" || row.connection_id === null) throw new GmailAcquireError("The evidence source is not a Gmail source of this agent.", false);
  return row.connection_id;
}

async function store(
  db: Queryable,
  input: { agentId: string; runId: string; sourceId: string; fetched: readonly FetchedGmailMessage[]; listed: number; skipped: number; errored: number },
): Promise<GmailCounters> {
  const { agentId, sourceId, fetched } = input;
  // Only Gmail's own SENT label says a message was sent by the owner. A From header equal to the owner's address proves
  // nothing: anyone can write it, and a forged "Fwd:" with a From of the owner's address and a To of the attacker's would
  // otherwise make that address look like a destination the owner has used.
  const ownerSent = (message: FetchedGmailMessage) => message.labelIds.includes("SENT");

  // The owner's forwards by thread, earliest first.
  const forwards = new Map<string, { at: number; destination: string | null }[]>();
  for (const message of fetched) {
    if (!ownerSent(message) || !FORWARD_SUBJECT.test(message.subject) || message.receivedAt === null) continue;
    const list = forwards.get(message.threadId) ?? [];
    list.push({ at: Date.parse(message.receivedAt), destination: message.to[0] ?? null });
    forwards.set(message.threadId, list);
  }
  for (const list of forwards.values()) list.sort((a, b) => a.at - b.at);

  return inTransaction(db, async (tx) => {
    // Re-check under the transaction, then replace anything an earlier attempt stored.
    await readableSource(tx, agentId, input.runId, sourceId);
    await tx.query("delete from evidence_refs where agent_id = $1 and source_id = $2", [agentId, sourceId]);

    let accepted = 0;
    let excluded = 0;
    for (const message of fetched) {
      const receivedAt = message.receivedAt === null ? null : new Date(message.receivedAt);
      const empty = message.text.trim() === "" && message.subject === "" && !message.hasAttachments;
      if (ownerSent(message) || receivedAt === null || message.from === "" || empty) {
        excluded++;
        continue;
      }
      const forward = forwards.get(message.threadId)?.find((entry) => entry.at >= receivedAt.getTime());
      const observed: ObservedOutcome =
        forward === undefined ? UNKNOWN_OUTCOME : { action: "forward", destination: forward.destination, basis: "sent_copy" };
      const inserted = await insertEvidence(tx, {
        agentId,
        sourceId,
        externalId: message.id,
        threadKey: message.threadId,
        receivedAt,
        from: message.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        hasAttachments: message.hasAttachments,
        headers: message.headers,
        observed,
        contentHash: digestOf({ from: message.from, to: message.to, date: message.receivedAt, subject: message.subject, text: message.text }),
      });
      if (inserted) accepted++;
      else excluded++;
    }

    const counters: GmailCounters = {
      listed: input.listed,
      fetched: fetched.length,
      accepted,
      skipped: input.skipped,
      errored: input.errored,
      excluded,
    };
    if (counters.listed !== counters.fetched + counters.skipped + counters.errored || counters.fetched !== counters.accepted + counters.excluded) {
      throw new Error(`Gmail acquisition counts do not reconcile: ${JSON.stringify(counters)}.`);
    }
    await tx.query("update evidence_sources set counters = $3::jsonb, status = 'acquired', updated_at = now() where id = $1 and agent_id = $2", [
      sourceId,
      agentId,
      JSON.stringify(counters),
    ]);
    await audit(tx, { agentId, actor: "worker", operation: "source.acquire", target: sourceId, detail: { runId: input.runId, ...counters } });
    return counters;
  });
}

export const GmailBoundsSchema = v.object({
  query: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500)),
  after: v.pipe(v.string(), v.isoDate()),
  before: v.pipe(v.string(), v.isoDate()),
  max_messages: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(GMAIL_MAX_MESSAGES)),
});
/** The bounds as stored in `evidence_sources.query`. */
export type StoredGmailBounds = v.InferOutput<typeof GmailBoundsSchema>;
