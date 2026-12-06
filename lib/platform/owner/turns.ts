// The owner conversation log (docs/platform/PERSONAL_LAYER.md, `turns.ts`): everything the owner told their agent, on the
// dashboard or WhatsApp, kept as a searchable record. `owner_text` is the owner's own words and nothing else; what the agent
// showed or asked them is `context_text`, and what it replied is `reply_text`, never own words. Approvals and activation
// changes are rendered by the system: they are kept for history and for the summary, and they are not own words.
//
// Recording is best-effort. The owner's action (creating a skill, answering questions, sending a WhatsApp message) has
// already happened or is about to, and a failure to log it must never undo or block it: `recordOwnerTurnSafely` swallows the
// failure and logs its class and code, never the text. Text is scrubbed before it is stored (a password or a card number the
// owner pasted becomes `[removed]`, so it never reaches a summary, a review or the dashboard) and cut to its column limit.
//
// Everything is scoped by `agent_id`, and a read sees only what came after the owner's last forget (`personal_agents.forgot_at`).
//
// Logs `owner.turn_recorded` (the turn id, kind, channel and a length bucket), `owner.turn_failed` and `owner.review_queue_failed`
// under the request's trace: never the owner's words, what they were shown, or the reply.
import pg from "pg";
import { currentTraceId, errorFields, lengthBucket, log } from "../../log";
import { ConfigError, memoryReviewEnabled } from "../config";
import { isUuid, type OwnerChannel, type OwnerTurnKind } from "../contracts";
import type { Queryable } from "../db";
import { enqueueJob } from "../jobs";
import { cutText, scrub } from "./refusals";
import { isCursorTimestamp } from "./time";

/** The kinds whose `owner_text` is the owner's own words: what they wrote, chose or said. Approvals and activations are rendered by the system. */
export const OWN_WORDS_KINDS: readonly OwnerTurnKind[] = ["goal", "answers", "message", "memory", "profile", "reminder"];

/** The kinds a memory review looks at after they are recorded (`afterOwnerTurn`). */
export const REVIEWED_KINDS: readonly OwnerTurnKind[] = ["goal", "answers", "message"];

const MAX_OWNER_TEXT = 8000;
const MAX_CONTEXT_TEXT = 8000;
const MAX_REPLY_TEXT = 4000;
const MAX_QUERY = 200;
const MAX_LIMIT = 200;

export type OwnerTurn = {
  id: string;
  agentId: string;
  channel: OwnerChannel;
  kind: OwnerTurnKind;
  skillId: string | null;
  /** The title of the skill the turn was about, when it still exists. */
  skillTitle: string | null;
  runId: string | null;
  ownerText: string;
  contextText: string | null;
  replyText: string | null;
  createdAt: Date;
  /** Pass as `before` to read the turns older than this one. */
  cursor: string;
};

export type RecordTurnInput = {
  agentId: string;
  channel: OwnerChannel;
  kind: OwnerTurnKind;
  /** The skill the turn is about. Ignored (stored as null) when it is not one of this agent's. */
  skillId?: string | null;
  /** The research run the turn is about. Ignored when it is not one of this agent's. */
  runId?: string | null;
  ownerText: string;
  contextText?: string | null;
  replyText?: string | null;
};

/** The owner's words came to nothing once they were made safe to store. */
export class OwnerTurnError extends Error {
  override name = "OwnerTurnError";
}

type TurnRow = {
  id: string;
  agent_id: string;
  channel: OwnerChannel;
  kind: OwnerTurnKind;
  skill_id: string | null;
  skill_title: string | null;
  run_id: string | null;
  owner_text: string;
  context_text: string | null;
  reply_text: string | null;
  created_at: Date;
  cursor: string;
};

const CURSOR_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** The parts of a cursor this module handed out (its time and its turn id), or null for anything else: a time that is not a real one fails in the query's cast. */
const cursorOf = (value: string): RegExpExecArray | null => {
  const match = CURSOR.exec(value);
  return match !== null && isCursorTimestamp(match[1]!) ? match : null;
};
/** True for a cursor this module handed out, so the route can refuse anything else before it reaches a query. */
export const isTurnCursor = (value: string): boolean => cursorOf(value) !== null;

const COLUMNS = `t.id, t.agent_id, t.channel, t.kind, t.skill_id, s.title as skill_title, t.run_id, t.owner_text, t.context_text, t.reply_text, t.created_at,
  to_char(t.created_at at time zone 'UTC', ${CURSOR_FORMAT}) || '|' || t.id::text as cursor`;
const FROM = "owner_turns t left join skills s on s.id = t.skill_id and s.agent_id = t.agent_id";

function toTurn(row: TurnRow): OwnerTurn {
  return {
    id: row.id,
    agentId: row.agent_id,
    channel: row.channel,
    kind: row.kind,
    skillId: row.skill_id,
    skillTitle: row.skill_title,
    runId: row.run_id,
    ownerText: row.owner_text,
    contextText: row.context_text,
    replyText: row.reply_text,
    createdAt: row.created_at,
    cursor: row.cursor,
  };
}

/** Text as it is stored: cut to its bound first (so the scrub never reads a megabyte), made safe, and cut again (a removed span can be longer than what it replaced). */
const stored = (text: string, max: number): string => cutText(scrub(cutText(text, max)), max).trim();

/** The owner's words as `recordOwnerTurn` would store them (scrubbed, cut to the column), to compare with what is already stored. */
export const storedOwnerText = (text: string): string => stored(text, MAX_OWNER_TEXT);

/** What the agent showed the owner as `recordOwnerTurn` would store it (scrubbed, cut to the column), to compare with what is already stored. */
export const storedContextText = (text: string): string => stored(text, MAX_CONTEXT_TEXT);

/**
 * Records one turn and returns it. The text is scrubbed and cut to its column limit. A skill or run that is not this
 * agent's is stored as null rather than refused, so a stale id can never fail the owner's action or link across agents.
 * Throws OwnerTurnError when nothing is left of `ownerText`, and the database's error when it cannot be written; callers that
 * must never fail use `recordOwnerTurnSafely`.
 */
export async function recordOwnerTurn(db: Queryable, input: RecordTurnInput): Promise<OwnerTurn> {
  const ownerText = stored(input.ownerText, MAX_OWNER_TEXT);
  if (ownerText === "") throw new OwnerTurnError("There was nothing to record.");
  const context = input.contextText === undefined || input.contextText === null ? null : stored(input.contextText, MAX_CONTEXT_TEXT) || null;
  const reply = input.replyText === undefined || input.replyText === null ? null : stored(input.replyText, MAX_REPLY_TEXT) || null;
  const { rows } = await db.query<{ id: string }>(
    `insert into owner_turns (agent_id, channel, kind, skill_id, run_id, owner_text, context_text, reply_text, trace_id)
     values ($1, $2, $3,
       (select id from skills where id = $4::uuid and agent_id = $1),
       (select id from research_runs where id = $5::uuid and agent_id = $1),
       $6, $7, $8, $9)
     returning id`,
    [
      input.agentId,
      input.channel,
      input.kind,
      input.skillId !== undefined && input.skillId !== null && isUuid(input.skillId) ? input.skillId : null,
      input.runId !== undefined && input.runId !== null && isUuid(input.runId) ? input.runId : null,
      ownerText,
      context,
      reply,
      currentTraceId(),
    ],
  );
  const turn = await getOwnerTurn(db, input.agentId, rows[0]!.id);
  log.info("owner.turn_recorded", {
    turnId: turn!.id,
    kind: input.kind,
    channel: input.channel,
    skillId: turn!.skillId,
    length: lengthBucket(ownerText.length),
    hasReply: reply !== null,
  });
  return turn!;
}

/**
 * A failure as log fields: its class and database code, never its message (a database error can quote the text it refused). A
 * setting that cannot be used is named by its variable, which the operator needs to fix it (never its value).
 */
export function failureFields(error: unknown): Record<string, string | number> {
  if (error instanceof ConfigError) {
    const variable = /\b([A-Z][A-Z0-9_]{2,60})\b/.exec(error.message)?.[1];
    return { errorName: "ConfigError", ...(variable === undefined ? {} : { variable }) };
  }
  return errorFields(error);
}

/** One turn of the agent, or null when it is not this agent's. */
export async function getOwnerTurn(db: Queryable, agentId: string, turnId: string): Promise<OwnerTurn | null> {
  if (!isUuid(turnId)) return null;
  const { rows } = await db.query<TurnRow>(`select ${COLUMNS} from ${FROM} where t.id = $1 and t.agent_id = $2`, [turnId, agentId]);
  return rows[0] ? toTurn(rows[0]) : null;
}

/** The class and database code of a failure, never its message: a database error can quote the text it refused. */
export function describeError(error: unknown): string {
  // A setting that cannot be used: its message names the variable and never its value, and the operator needs the name to fix it.
  if (error instanceof ConfigError) return error.message.slice(0, 200);
  const name = error instanceof Error ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? `${name} ${code}` : name;
}

/**
 * Records a turn without ever failing the caller: a failure is logged by class and code and returns null. Given a client in
 * a transaction it works inside a savepoint, so a failed insert does not abort the owner's own transaction.
 *
 * After a `goal`, `answers` or `message` turn it calls `afterOwnerTurn` (also best-effort), unless `review` is false: a
 * WhatsApp command (HELP, PROFILE) is kept in the history but is nothing for the memory review to read.
 */
export async function recordOwnerTurnSafely(db: Queryable, input: RecordTurnInput, options: { review?: boolean } = {}): Promise<OwnerTurn | null> {
  try {
    // A client may be inside the owner's transaction (the insert then runs in a savepoint, so its failure leaves the
    // transaction usable) or on its own (a client that never began one has no savepoint to take, and needs none).
    let savepoint = false;
    if (!(db instanceof pg.Pool)) {
      try {
        await db.query("savepoint owner_turn");
        savepoint = true;
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== "25P01") throw error;
      }
    }
    let turn: OwnerTurn;
    try {
      turn = await recordOwnerTurn(db, input);
    } catch (error) {
      if (savepoint) await db.query("rollback to savepoint owner_turn").catch(() => undefined);
      throw error;
    }
    if (savepoint) await db.query("release savepoint owner_turn");
    if (options.review !== false && REVIEWED_KINDS.includes(turn.kind)) {
      try {
        await afterOwnerTurn(db, turn);
      } catch (error) {
        log.warn("owner.review_queue_failed", { turnId: turn.id, ...failureFields(error) });
      }
    }
    return turn;
  } catch (error) {
    log.warn("owner.turn_failed", { kind: input.kind, channel: input.channel, ...failureFields(error) });
    return null;
  }
}

/** The most times the queue tries a memory review: it is housekeeping on the owner's words, so a model that keeps failing is not paid for five times. */
export const MEMORY_REVIEW_ATTEMPTS = 3;

/**
 * Called after a `goal`, `answers` or `message` turn is recorded: queues `memory.review {turnId}` (one job per turn, `ref_id`
 * the turn's id, so calling it twice is one review), unless AQD_MEMORY_REVIEW is 0. The worker does the review; this only
 * writes the job, so the owner's action never waits for a model.
 *
 * It runs after the turn's own savepoint is released, so when it is given a client inside the owner's transaction it takes a
 * savepoint of its own: a failed enqueue must not leave that transaction aborted. It never needs to be caught for the owner's
 * sake (`recordOwnerTurnSafely` does), and callers do not rely on it.
 */
export async function afterOwnerTurn(db: Queryable, turn: OwnerTurn): Promise<void> {
  if (!REVIEWED_KINDS.includes(turn.kind) || !memoryReviewEnabled()) return;
  let savepoint = false;
  if (!(db instanceof pg.Pool)) {
    try {
      await db.query("savepoint owner_review");
      savepoint = true;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== "25P01") throw error;
    }
  }
  try {
    await enqueueJob(db, { kind: "memory.review", agentId: turn.agentId, refId: turn.id, payload: { turnId: turn.id }, maxAttempts: MEMORY_REVIEW_ATTEMPTS });
  } catch (error) {
    if (savepoint) await db.query("rollback to savepoint owner_review").catch(() => undefined);
    throw error;
  }
  if (savepoint) await db.query("release savepoint owner_review");
}

/** Sets what the agent replied, once it is known (a WhatsApp turn is recorded before the model answers). Best-effort: false when it could not. */
export async function setTurnReply(db: Queryable, agentId: string, turnId: string, reply: string): Promise<boolean> {
  try {
    const text = stored(reply, MAX_REPLY_TEXT);
    if (text === "" || !isUuid(turnId)) return false;
    const { rowCount } = await db.query("update owner_turns set reply_text = $3 where id = $1 and agent_id = $2", [turnId, agentId, text]);
    return rowCount === 1;
  } catch (error) {
    log.warn("owner.turn_reply_failed", { turnId, ...failureFields(error) });
    return false;
  }
}

export type ListTurnsOptions = {
  /** The `cursor` of the last turn of the previous page. */
  before?: string;
  /** At most 200. */
  limit: number;
  kind?: OwnerTurnKind;
  /** Only turns whose words or reply match (see `searchOwnerTurns`). */
  query?: string;
};

const escapeLike = (text: string) => text.replace(/[\\%_]/g, (character) => `\\${character}`);

/**
 * The owner's turns, newest first, only those after their last forget. A query matches the owner's words and the reply: words
 * in any order with `websearch_to_tsquery` (so Arabic and other scripts search as words), and, when the query has no word the
 * search can use (punctuation, a lone symbol), the text as a plain substring.
 */
export async function listOwnerTurns(db: Queryable, agentId: string, options: ListTurnsOptions): Promise<OwnerTurn[]> {
  const limit = Math.min(Math.max(Math.trunc(options.limit), 1), MAX_LIMIT);
  const cursor = options.before === undefined ? null : cursorOf(options.before);
  if (options.before !== undefined && cursor === null) throw new RangeError("The cursor is not one this log handed out.");
  const query = options.query?.trim().slice(0, MAX_QUERY) || null;
  const { rows } = await db.query<TurnRow>(
    `select ${COLUMNS}
     from ${FROM} join personal_agents a on a.id = t.agent_id
     where t.agent_id = $1
       and (a.forgot_at is null or t.created_at > a.forgot_at)
       and ($2::text is null or t.kind = $2)
       and ($3::timestamptz is null or (t.created_at, t.id) < ($3::timestamptz, $4::uuid))
       and ($5::text is null or case
             when numnode(websearch_to_tsquery('simple', $5)) > 0 then t.search @@ websearch_to_tsquery('simple', $5)
             else t.owner_text ilike $6 escape '\\' or coalesce(t.reply_text, '') ilike $6 escape '\\'
           end)
     order by t.created_at desc, t.id desc
     limit $7`,
    [agentId, options.kind ?? null, cursor?.[1] ?? null, cursor?.[2] ?? null, query, query === null ? null : `%${escapeLike(query)}%`, limit],
  );
  return rows.map(toTurn);
}

/** Turns that match a query, newest first (see `listOwnerTurns`). */
export function searchOwnerTurns(db: Queryable, agentId: string, query: string, options: { limit: number }): Promise<OwnerTurn[]> {
  return listOwnerTurns(db, agentId, { query, limit: options.limit });
}
