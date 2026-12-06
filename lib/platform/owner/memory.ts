// Long-term memory (docs/platform/PERSONAL_LAYER.md, PR B): what the agent remembers about its owner across skills, and the one
// door every write goes through. Preferences are how the owner likes the agent to work ("ask me questions on WhatsApp", "keep
// manuals short"); notes are durable facts about their work ("Finance is finance@acme.test", "payroll is HR-only").
//
// Memory is context for what the agent proposes and says, never an input of a mail decision (hard boundary 1), and it comes only
// from the owner's own words (hard boundary 2): the dashboard, where they type it, and their verified WhatsApp messages. A
// memory review reads what they said and proposes entries, and a model's proposal is only ever as good as the gates below:
//
//   1. A turn that began before the owner's last forget cannot write.
//   2. `refusalFor`: no secret, card number, hidden character or order to the agent.
//   3. Own words (a review or a WhatsApp write): an address, a link or a number the owner never wrote, or wording copied from
//      what the agent had shown them, is kept as PENDING. A pending entry is invisible to every model until the owner confirms it
//      on the dashboard, and a review cannot patch or remove one. A dashboard write is the owner typing, so it is active.
//   4. Duplicates: an add that says nothing new is a no-op ("Send weekly digests" is not a duplicate of "Do not send weekly
//      digests": only whole clauses count).
//   5. Limits: 1,500 characters of preferences and 3,000 of notes, 400 per entry, 40 active entries, 10 pending. Over a limit the
//      whole batch is refused, "consolidate first", with the current usage.
//
// A refusal names the rule and never repeats the text, which might be the secret. All the writes of one call happen in one
// transaction under a lock on the agent's row, so parallel writes (and a forget, which updates that row) cannot interleave.
import { randomUUID } from "node:crypto";
import { currentTraceId, log } from "../../log";
import { isUuid, type MemorySource, type MemoryState, type MemoryTarget } from "../contracts";
import { inTransaction, type Queryable } from "../db";
import { ownWordsChecker, type OwnWordsVerdict } from "./own-words";
import { cleanText, refusalFor } from "./refusals";

export const MEMORY_TARGETS: readonly MemoryTarget[] = ["preferences", "notes"];

export const MEMORY_LIMITS = Object.freeze({
  /** Characters of active entry text per target. */
  chars: Object.freeze({ preferences: 1500, notes: 3000 }) as Readonly<Record<MemoryTarget, number>>,
  /** One entry (what the column allows). */
  entry: 400,
  /** Active entries in all, both targets together. */
  entries: 40,
  /** Entries waiting for the owner's confirmation. */
  pending: 10,
  /** Operations in one call. */
  operations: 8,
});

/** How long a pending entry waits for the owner before the retention sweep removes it. */
export const PENDING_MEMORY_DAYS = 14;

export type MemoryEntry = {
  id: string;
  agentId: string;
  target: MemoryTarget;
  text: string;
  state: MemoryState;
  source: MemorySource;
  /** The owner turn it was learned from, until retention deletes the turn. */
  sourceTurnId: string | null;
  /** The skill that turn was about. */
  skillId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type MemoryOperation = {
  action: "add" | "patch" | "remove";
  /** patch and remove: a span that is in exactly one active entry of the target. */
  old_text?: string;
  /** add: the new entry. patch: the text that replaces `old_text`. */
  content?: string;
};

export type MemoryErrorCode =
  | "invalid"
  | "too_long"
  | "refused"
  | "forgotten"
  | "not_own_words"
  | "no_match"
  | "ambiguous"
  | "duplicate"
  | "not_allowed"
  | "too_many_operations"
  | "full";

/** A memory write that was refused. The message says which rule applied, in words for the owner, and never repeats the text. */
export class MemoryError extends Error {
  override name = "MemoryError";
  constructor(
    readonly code: MemoryErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** The batch would pass a limit: a state the owner can fix (shorten or delete an entry), so the API answers 409. */
export class MemoryLimitError extends MemoryError {
  override name = "MemoryLimitError";
  constructor(message: string) {
    super("full", message);
  }
}

/** The entry is not this agent's, or is not there (any more). The two look the same. */
export class MemoryNotFoundError extends Error {
  override name = "MemoryNotFoundError";
  constructor() {
    super("Memory entry not found.");
  }
}

type Row = {
  id: string;
  agent_id: string;
  target: MemoryTarget;
  text: string;
  state: MemoryState;
  source: MemorySource;
  source_turn_id: string | null;
  skill_id: string | null;
  created_at: Date;
  updated_at: Date;
};

const COLUMNS = "id, agent_id, target, text, state, source, source_turn_id, skill_id, created_at, updated_at";

const toEntry = (row: Row): MemoryEntry => ({
  id: row.id,
  agentId: row.agent_id,
  target: row.target,
  text: row.text,
  state: row.state,
  source: row.source,
  sourceTurnId: row.source_turn_id,
  skillId: row.skill_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const characters = (text: string): number => Array.from(text).length;

/** Preferences first, then notes, each in the order it was first written: the order MEMORY numbers them in and the dashboard lists them in. */
export const inListOrder = <T extends Pick<MemoryEntry, "target">>(entries: readonly T[]): T[] => MEMORY_TARGETS.flatMap((target) => entries.filter((entry) => entry.target === target));

// ---------------------------------------------------------------------------------------------------------------
// Reading

/** The agent's entries (every state unless `state` says one), preferences first and then notes, oldest first. */
export async function listMemory(db: Queryable, agentId: string, options: { state?: MemoryState } = {}): Promise<MemoryEntry[]> {
  const { rows } = await db.query<Row>(
    `select ${COLUMNS} from agent_memories where agent_id = $1 and ($2::text is null or state = $2) order by created_at, id`,
    [agentId, options.state ?? null],
  );
  return inListOrder(rows.map(toEntry));
}

/** One entry of the agent, or null when it is not this agent's. */
export async function getMemoryEntry(db: Queryable, agentId: string, id: string): Promise<MemoryEntry | null> {
  if (!isUuid(id)) return null;
  const { rows } = await db.query<Row>(`select ${COLUMNS} from agent_memories where id = $1 and agent_id = $2`, [id, agentId]);
  return rows[0] ? toEntry(rows[0]) : null;
}

const active = (entries: readonly MemoryEntry[], target?: MemoryTarget) => entries.filter((entry) => entry.state === "active" && (target === undefined || entry.target === target));
const pendingOf = (entries: readonly MemoryEntry[]) => entries.filter((entry) => entry.state === "pending");
const charsUsed = (entries: readonly MemoryEntry[], target: MemoryTarget): number => active(entries, target).reduce((sum, entry) => sum + characters(entry.text), 0);

/** Characters of active text per target, for the dashboard and for the limit message. */
export function memoryUsage(entries: readonly MemoryEntry[]): Record<MemoryTarget, { used: number; limit: number }> {
  return {
    preferences: { used: charsUsed(entries, "preferences"), limit: MEMORY_LIMITS.chars.preferences },
    notes: { used: charsUsed(entries, "notes"), limit: MEMORY_LIMITS.chars.notes },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Duplicates

/** Two texts compared without regard to case or spacing. */
const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The clauses of a text: its sentences (cut at . ; ! ?), lower case. "Prefers short answers. Reply by email." is two. */
export const clausesOf = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[.;!?]+(?:\s|$)/)
    .map((clause) => clause.trim())
    .filter(Boolean);

/**
 * Whether `text` says nothing an entry does not already say: every clause of it is a WHOLE clause of that one entry. Whole
 * clauses only, never part of one, so "Send reminders on weekends." is not covered by "Do not send reminders on weekends.",
 * which says the opposite. A text with no clause at all is covered by nothing.
 */
export function covers(entry: Pick<MemoryEntry, "text">, text: string): boolean {
  const wanted = clausesOf(text);
  if (wanted.length === 0) return false;
  const have = clausesOf(entry.text);
  return wanted.every((clause) => have.includes(clause));
}

// ---------------------------------------------------------------------------------------------------------------
// Writing

export type ApplyMemoryInput = {
  target: MemoryTarget;
  /** 1 to 8, applied in order and all or nothing. */
  operations: readonly MemoryOperation[];
  source: MemorySource;
  /**
   * The owner turn the words come from. Required for `review` and `whatsapp`: it is what the own-words check compares with, and
   * a turn that began before the owner's last forget cannot write. A dashboard write may name the `memory` turn it recorded.
   */
  turnId?: string;
  /** The skill the turn was about. Stored as null when it is not one of this agent's. */
  skillId?: string;
};

export type MemoryChange = {
  /** `added` and `confirmed` are in force; `pending` waits for the owner; `duplicate` and `already_pending` changed nothing. */
  outcome: "added" | "pending" | "patched" | "removed" | "confirmed" | "duplicate" | "already_pending" | "unchanged";
  entry: MemoryEntry;
};

export type ApplyMemoryResult = {
  /** One per operation, in order. */
  changes: MemoryChange[];
  /** What the agent holds of this target afterwards, every state. */
  entries: MemoryEntry[];
};

/** The lock every writer of an agent's memory takes. It is `no key update` (not `update`) so a turn insert, which only needs a key share, is not held up. */
async function lockAgent(tx: Queryable, agentId: string): Promise<{ forgotAt: Date | null }> {
  const { rows } = await tx.query<{ forgot_at: Date | null }>("select forgot_at from personal_agents where id = $1 for no key update", [agentId]);
  if (!rows[0]) throw new MemoryError("not_own_words", "There is no agent to remember this for.");
  return { forgotAt: rows[0].forgot_at };
}

/** Gate 1: the turn must be one of this owner's, and must not have begun before their last forget. */
async function checkTurn(tx: Queryable, agentId: string, turnId: string): Promise<void> {
  const { rows } = await tx.query<{ stale: boolean }>(
    `select (a.forgot_at is not null and t.created_at <= a.forgot_at) as stale
     from owner_turns t join personal_agents a on a.id = t.agent_id where t.id = $1 and t.agent_id = $2`,
    [turnId, agentId],
  );
  if (!rows[0]) throw new MemoryError("not_own_words", "Memory from a turn needs a turn of this owner.");
  if (rows[0].stale) throw new MemoryError("forgotten", "That was said before the owner asked to be forgotten, so it is not kept.");
}

/** An entry's text, checked: one clean line, within the entry bound, with nothing that must never be kept (gate 2). */
function checkedText(raw: string | undefined, what: string): string {
  const text = cleanText(raw ?? "");
  if (text === "") throw new MemoryError("invalid", `${what} needs some text.`);
  if (characters(text) > MEMORY_LIMITS.entry) {
    throw new MemoryError("too_long", `A memory entry is at most ${MEMORY_LIMITS.entry} characters (this one is ${characters(text)}). Shorten it, or split it into two entries.`);
  }
  const refusal = refusalFor(text);
  if (refusal) throw new MemoryError("refused", `Memory: ${refusal.message}`);
  return text;
}

const NOT_THEIRS = "has an address, link or number, or wording, that the owner did not write themselves";

/** What the limits say about a state of the agent's memory, or null when it fits (gate 5). Names usage in numbers, never an entry. */
function limitProblem(before: readonly MemoryEntry[], after: readonly MemoryEntry[], target: MemoryTarget): string | null {
  const used = charsUsed(after, target);
  const limit = MEMORY_LIMITS.chars[target];
  if (used > limit) {
    return `Your ${target} are full: consolidate first. This would use ${used}/${limit} characters (${used - limit} over) and nothing was saved. They hold ${charsUsed(before, target)}/${limit} now. Shorten or delete an entry, then try again.`;
  }
  if (active(after).length > MEMORY_LIMITS.entries) {
    return `Memory holds at most ${MEMORY_LIMITS.entries} entries in all (${active(before).length} now): consolidate first. Nothing was saved. Merge or delete an entry, then try again.`;
  }
  if (pendingOf(after).length > MEMORY_LIMITS.pending) {
    return `${MEMORY_LIMITS.pending} suggestions are already waiting for the owner to confirm: nothing was saved. Confirm or dismiss some first.`;
  }
  return null;
}

type Plan = { inserted: Set<string>; changed: Set<string>; removed: Set<string> };

/**
 * Applies one batch of operations to one target of the agent's memory, all or nothing: it returns what changed or throws a
 * MemoryError and writes nothing. See the gates in the header. An `add` of a text the owner has already left waiting as a
 * pending entry confirms that entry (they have now said it in words the check accepts); a `patch` or a `remove` only ever
 * names active entries, so a review cannot touch a pending one, and a review cannot `remove` at all.
 *
 * Logs `memory.applied` (the target, the source, how many operations, and what each came to as `outcome:count`) or `memory.refused`
 * (the refusal's code): never the text of an entry.
 */
export async function applyMemory(db: Queryable, agentId: string, input: ApplyMemoryInput): Promise<ApplyMemoryResult> {
  const about = { target: input.target, source: input.source, operations: input.operations.length, turnId: input.turnId ?? null };
  try {
    const result = await applyMemoryBatch(db, agentId, input);
    const outcomes = new Map<string, number>();
    for (const change of result.changes) outcomes.set(change.outcome, (outcomes.get(change.outcome) ?? 0) + 1);
    log.info("memory.applied", { ...about, outcomes: [...outcomes].map(([outcome, n]) => `${outcome}:${n}`).join(",") });
    return result;
  } catch (error) {
    if (error instanceof MemoryError) log.info("memory.refused", { ...about, reason: error.code });
    throw error;
  }
}

async function applyMemoryBatch(db: Queryable, agentId: string, input: ApplyMemoryInput): Promise<ApplyMemoryResult> {
  const operations = input.operations;
  if (operations.length === 0) throw new MemoryError("invalid", "There was nothing to change.");
  if (operations.length > MEMORY_LIMITS.operations) throw new MemoryError("too_many_operations", `At most ${MEMORY_LIMITS.operations} changes at a time.`);
  const { target, source } = input;
  const fromWords = source !== "dashboard";
  if (fromWords && (input.turnId === undefined || !isUuid(input.turnId))) throw new MemoryError("not_own_words", "Memory learned from a message needs the turn it came from.");
  const turnId = input.turnId !== undefined && isUuid(input.turnId) ? input.turnId : null;

  return inTransaction(db, async (tx) => {
    await lockAgent(tx, agentId);
    if (turnId !== null) await checkTurn(tx, agentId, turnId);
    const skillId = input.skillId !== undefined && isUuid(input.skillId) && (await tx.query("select 1 from skills where id = $1 and agent_id = $2", [input.skillId, agentId])).rowCount === 1 ? input.skillId : null;

    const before = (await tx.query<Row>(`select ${COLUMNS} from agent_memories where agent_id = $1 order by created_at, id`, [agentId])).rows.map(toEntry);
    // Each entry is copied: the batch works on its own copy, so a refusal halfway leaves nothing changed.
    let entries = before.map((entry) => ({ ...entry }));
    const plan: Plan = { inserted: new Set(), changed: new Set(), removed: new Set() };
    const changes: MemoryChange[] = [];
    const now = new Date();
    // The owner's turns are read at most once, when the first text that needs them is checked.
    const ownWords = fromWords ? ownWordsChecker(tx, agentId, { ...(turnId === null ? {} : { turnId }) }) : async (): Promise<OwnWordsVerdict> => "ok";

    const matchOf = (op: MemoryOperation, action: string): MemoryEntry => {
      const needle = cleanText(op.old_text ?? "");
      if (needle === "") throw new MemoryError("invalid", `${action} needs old_text: a span of exactly one saved entry of your ${target}.`);
      // Active entries only: a pending one is not in any model's sight, so a review has nothing it could be naming.
      const matches = active(entries, target).filter((entry) => entry.text.includes(needle));
      if (matches.length === 0) throw new MemoryError("no_match", `old_text is in no saved entry of your ${target}.`);
      if (matches.length > 1) {
        // The whole text of one entry is also part of a longer one: quoting it whole names the first.
        const whole = matches.filter((entry) => entry.text === needle);
        if (whole.length === 1) return whole[0]!;
        throw new MemoryError("ambiguous", `old_text is in ${matches.length} entries of your ${target}. Quote a longer, unique part of one entry.`);
      }
      return matches[0]!;
    };

    for (const op of operations) {
      if (op.action === "add") {
        const text = checkedText(op.content, "An entry");
        const verdict = await ownWords(text);
        const held = entries.find((entry) => entry.target === target && entry.state === "active" && (sameText(entry.text, text) || covers(entry, text)));
        if (held) {
          changes.push({ outcome: "duplicate", entry: { ...held } });
          continue;
        }
        // A suggestion that is waiting says no more than this text: the owner has now said all of it, in words the check accepts
        // (what they say covers every clause of the suggestion), so it is theirs. It becomes the owner's wording, which may say more.
        const waiting = entries.find((entry) => entry.target === target && entry.state === "pending" && (sameText(entry.text, text) || covers({ text }, entry.text)));
        if (waiting !== undefined && verdict === "ok") {
          const same = clausesOf(waiting.text).join("\n") === clausesOf(text).join("\n");
          Object.assign(waiting, { text: same ? waiting.text : text, state: "active" as const, source, sourceTurnId: turnId, skillId, updatedAt: now });
          plan.changed.add(waiting.id);
          changes.push({ outcome: "confirmed", entry: { ...waiting } });
          continue;
        }
        // Still waiting, whole or inside a longer suggestion: nothing new to keep.
        const inside = waiting ?? entries.find((entry) => entry.target === target && entry.state === "pending" && covers(entry, text));
        if (inside !== undefined) {
          changes.push({ outcome: "already_pending", entry: { ...inside } });
          continue;
        }
        const entry: MemoryEntry = {
          id: randomUUID(),
          agentId,
          target,
          text,
          state: verdict === "ok" ? "active" : "pending",
          source,
          sourceTurnId: turnId,
          skillId,
          createdAt: now,
          updatedAt: now,
        };
        entries.push(entry);
        plan.inserted.add(entry.id);
        changes.push({ outcome: entry.state === "active" ? "added" : "pending", entry: { ...entry } });
      } else if (op.action === "remove") {
        if (source === "review") throw new MemoryError("not_allowed", "A review can add and patch entries. It cannot remove one.");
        const entry = matchOf(op, "remove");
        entries = entries.filter((candidate) => candidate.id !== entry.id);
        if (plan.inserted.has(entry.id)) plan.inserted.delete(entry.id);
        else plan.removed.add(entry.id);
        plan.changed.delete(entry.id);
        changes.push({ outcome: "removed", entry: { ...entry } });
      } else {
        const entry = matchOf(op, "patch");
        const needle = cleanText(op.old_text ?? "");
        if (entry.text.split(needle).length !== 2) throw new MemoryError("ambiguous", "old_text occurs more than once in that entry. Quote a longer, unique part of it.");
        const replacement = cleanText(op.content ?? "");
        if (replacement === "") throw new MemoryError("invalid", "A patch needs the text that replaces old_text.");
        const text = checkedText(entry.text.replace(needle, () => replacement), "The changed entry");
        // What the patch brings in is checked, not what the entry already held. A patch cannot be kept pending: the old wording
        // would stay active beside it, so a patch the owner did not write is refused.
        if ((await ownWords(replacement)) !== "ok") throw new MemoryError("not_own_words", `The change ${NOT_THEIRS}, so it is not kept.`);
        if (text === entry.text) {
          changes.push({ outcome: "unchanged", entry: { ...entry } });
          continue;
        }
        const twin = entries.find((candidate) => candidate.id !== entry.id && candidate.target === target && candidate.state === "active" && sameText(candidate.text, text));
        if (twin) throw new MemoryError("duplicate", "That change would make this entry the same as another one. Delete one of them instead.");
        Object.assign(entry, { text, source, sourceTurnId: turnId, skillId: skillId ?? entry.skillId, updatedAt: now });
        if (!plan.inserted.has(entry.id)) plan.changed.add(entry.id);
        changes.push({ outcome: "patched", entry: { ...entry } });
      }
    }

    const touched = plan.inserted.size + plan.changed.size + plan.removed.size > 0;
    if (touched) {
      const problem = limitProblem(before, entries, target);
      if (problem !== null) throw new MemoryLimitError(problem);
      for (const entry of entries) {
        if (plan.inserted.has(entry.id)) {
          // `clock_timestamp()`, not one time for the batch: entries are listed (and numbered by MEMORY) in the order they were written.
          await tx.query(
            `insert into agent_memories (id, agent_id, target, text, state, source, source_turn_id, skill_id, created_at, updated_at, trace_id)
             values ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp(), clock_timestamp(), $9)`,
            [entry.id, agentId, entry.target, entry.text, entry.state, entry.source, entry.sourceTurnId, entry.skillId, currentTraceId()],
          );
        } else if (plan.changed.has(entry.id)) {
          await tx.query(
            "update agent_memories set text = $3, state = $4, source = $5, source_turn_id = $6, skill_id = $7, updated_at = clock_timestamp() where id = $1 and agent_id = $2",
            [entry.id, agentId, entry.text, entry.state, entry.source, entry.sourceTurnId, entry.skillId],
          );
        }
      }
      for (const id of plan.removed) await tx.query("delete from agent_memories where id = $1 and agent_id = $2", [id, agentId]);
    }
    return { changes, entries: inListOrder(entries.filter((entry) => entry.target === target)) };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// What the owner does with entries on the dashboard

/**
 * The owner confirms an entry that was waiting (state `pending` to `active`), checked against the limits again: there may be
 * no room now. Confirming something that is already in force, or is gone, is a not-found: the dashboard reads again.
 */
export async function confirmMemory(db: Queryable, agentId: string, id: string): Promise<MemoryEntry> {
  if (!isUuid(id)) throw new MemoryNotFoundError();
  return inTransaction(db, async (tx) => {
    await lockAgent(tx, agentId);
    const all = (await tx.query<Row>(`select ${COLUMNS} from agent_memories where agent_id = $1 order by created_at, id`, [agentId])).rows.map(toEntry);
    const entry = all.find((candidate) => candidate.id === id && candidate.state === "pending");
    if (!entry) throw new MemoryNotFoundError();
    // Pending text was gated when it was proposed, and is gated again: confirming never keeps what must not be kept.
    const refusal = refusalFor(entry.text);
    if (refusal) throw new MemoryError("refused", `Memory: ${refusal.message}`);
    const twin = active(all, entry.target).find((candidate) => sameText(candidate.text, entry.text) || covers(candidate, entry.text));
    if (twin) {
      // The owner already holds this: the suggestion adds nothing, so it is cleared rather than kept twice.
      await tx.query("delete from agent_memories where id = $1 and agent_id = $2", [entry.id, agentId]);
      return twin;
    }
    const after = all.map((candidate) => (candidate.id === entry.id ? { ...candidate, state: "active" as const } : candidate));
    const problem = limitProblem(all, after, entry.target);
    if (problem !== null) throw new MemoryLimitError(problem);
    const { rows } = await tx.query<Row>(
      `update agent_memories set state = 'active', updated_at = clock_timestamp() where id = $1 and agent_id = $2 returning ${COLUMNS}`,
      [entry.id, agentId],
    );
    // The owner deleting (dismissing) an entry takes no lock, so it can land between the read above and this update.
    if (!rows[0]) throw new MemoryNotFoundError();
    return toEntry(rows[0]);
  });
}

/**
 * The owner deletes an entry, active or pending (dismissing a suggestion is deleting it). False when it was not there, so
 * deleting twice is not an error.
 */
export async function deleteMemory(db: Queryable, agentId: string, id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const { rowCount } = await db.query("delete from agent_memories where id = $1 and agent_id = $2", [id, agentId]);
  return rowCount === 1;
}

/**
 * The owner rewrites one entry on the dashboard. What they type is their own word, so the entry becomes active (editing a
 * suggestion confirms it) and is attributed to the dashboard. It passes the same text rules and limits as a new entry.
 */
export async function editMemory(db: Queryable, agentId: string, id: string, raw: string, options: { turnId?: string } = {}): Promise<MemoryEntry> {
  if (!isUuid(id)) throw new MemoryNotFoundError();
  return inTransaction(db, async (tx) => {
    await lockAgent(tx, agentId);
    const turnId = options.turnId !== undefined && isUuid(options.turnId) ? options.turnId : null;
    if (turnId !== null) await checkTurn(tx, agentId, turnId);
    const all = (await tx.query<Row>(`select ${COLUMNS} from agent_memories where agent_id = $1 order by created_at, id`, [agentId])).rows.map(toEntry);
    const entry = all.find((candidate) => candidate.id === id);
    if (!entry) throw new MemoryNotFoundError();
    const text = checkedText(raw, "An entry");
    const twin = active(all, entry.target).find((candidate) => candidate.id !== entry.id && sameText(candidate.text, text));
    if (twin) throw new MemoryError("duplicate", "Another entry already says that. Delete one of them instead.");
    const after = all.map((candidate) => (candidate.id === entry.id ? { ...candidate, text, state: "active" as const } : candidate));
    const problem = limitProblem(all, after, entry.target);
    if (problem !== null) throw new MemoryLimitError(problem);
    const { rows } = await tx.query<Row>(
      `update agent_memories set text = $3, state = 'active', source = 'dashboard', source_turn_id = $4, updated_at = clock_timestamp()
       where id = $1 and agent_id = $2 returning ${COLUMNS}`,
      [id, agentId, text, turnId],
    );
    // Deleting takes no lock, so it can land between the read above and this update (see confirmMemory).
    if (!rows[0]) throw new MemoryNotFoundError();
    return toEntry(rows[0]);
  });
}

/** The owner adds an entry on the dashboard: a single `add` from the owner's own typing (active), then the entry it made or matched. */
export async function addMemoryFromDashboard(db: Queryable, agentId: string, target: MemoryTarget, text: string, options: { turnId?: string } = {}): Promise<MemoryChange> {
  const result = await applyMemory(db, agentId, { target, operations: [{ action: "add", content: text }], source: "dashboard", ...(options.turnId === undefined ? {} : { turnId: options.turnId }) });
  return result.changes[0]!;
}

// ---------------------------------------------------------------------------------------------------------------
// Retention

/** Removes the suggestions that waited more than PENDING_MEMORY_DAYS for the owner. Returns how many went. Run by the retention sweep. */
export async function expirePendingMemory(db: Queryable, now: Date = new Date()): Promise<number> {
  const { rowCount } = await db.query("delete from agent_memories where state = 'pending' and created_at <= $1::timestamptz - $2 * interval '1 day'", [now, PENDING_MEMORY_DAYS]);
  return rowCount ?? 0;
}
