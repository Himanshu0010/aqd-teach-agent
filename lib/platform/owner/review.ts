// The memory review (docs/platform/PERSONAL_LAYER.md, PR B): after the owner tells their agent something (a goal, a batch of
// answers, a WhatsApp message) one cheap model call reads what they said and proposes what is worth remembering for later:
// preferences, durable facts, and profile values. "Nothing to save" is the usual answer.
//
// The model only proposes. Every proposal is written through the same gates as any memory write and is held to the owner's own
// words by code, not by the prompt:
//  - Memory goes through `applyMemory` (source `review`, with the turn). A turn that began before the owner's last forget cannot
//    write; a secret, a hidden character or an order to the agent is refused; an address, link or number the owner never wrote, or
//    wording copied from what the agent had shown them, is saved PENDING, invisible to every model until the owner confirms it.
//  - A profile value goes through `setProfileField` (source `review`) under the same gates, except that it is refused rather than
//    kept pending, because a profile value is used directly (to address the owner, to read their clock).
//  - A `remove` is never applied: a review adds and patches. The result schema has no remove; code drops one that arrives anyway.
//
// What it reads is the turn's own words (`ownerText`), what the agent had shown them at the time (`contextText`: the questions
// they were answering, labelled as not their words), the title of the skill, the active memory (pending entries are never shown to a
// model) and the profile. It never reads mail: an imported example or an inbound message is not an input of this stage, and the
// questions a manual asks can quote the history they came from, which is exactly why a proposal that only the questions held
// cannot become memory (the own-words check compares it with the owner's words, and with what they were shown).
//
// It runs in the worker, as the `memory.review` job that `afterOwnerTurn` queued. A failure is retried by the queue up to the job's
// attempts and then dropped: it never touches the owner's action. Logs hold ids and counts, never what was said or proposed.
import * as v from "valibot";
import { memoryReviewEnabled } from "../config";
import { isUuid, MemoryReviewResult, parseJobPayload, type MemoryTarget, type ProfileKey } from "../contracts";
import type { Queryable } from "../db";
import type { Job } from "../jobs";
import { clearJobStageResult } from "../retention";
import type { MemoryReviewInput, PlatformStages } from "../stage-io";
import { applyMemory, listMemory, MEMORY_LIMITS, MEMORY_TARGETS, MemoryError, type ApplyMemoryInput, type ApplyMemoryResult, type MemoryErrorCode, type MemoryOperation } from "./memory";
import { getProfileFields, ProfileError, setProfileField } from "./profile";
import { cutText } from "./refusals";
import { REVIEWED_KINDS } from "./turns";

/** What the review is given of the owner's words, and of what the agent had shown them (the stage's input bounds). */
const OWNER_TEXT_CHARS = 4000;
const CONTEXT_TEXT_CHARS = 2000;
/** A turn with less than this much of the owner's words (a "yes", an "ok") has nothing to remember, and is not worth a model call. */
export const MIN_REVIEW_CHARS = 4;

export type ReviewLogFields = Record<string, string | number | boolean | null>;

export type MemoryReviewDeps = {
  /** Only the memory review stage is used, so a test can pass a double and the worker the real runner. */
  stages: Pick<PlatformStages, "memoryReview">;
  /** Receives one structured event per review: ids and counts only, never what was said or proposed. */
  log?: (event: string, fields: ReviewLogFields) => void;
};

type TurnRow = {
  id: string;
  kind: string;
  owner_text: string;
  context_text: string | null;
  skill_id: string | null;
  skill_title: string | null;
  forgotten: boolean;
};

/** The turn, if it is this agent's. `forgotten` says it began before the owner's last forget. */
async function loadTurn(db: Queryable, agentId: string, turnId: string): Promise<TurnRow | null> {
  const { rows } = await db.query<TurnRow>(
    `select t.id, t.kind, t.owner_text, t.context_text, t.skill_id, s.title as skill_title,
            (a.forgot_at is not null and t.created_at <= a.forgot_at) as forgotten
     from owner_turns t
     join personal_agents a on a.id = t.agent_id
     left join skills s on s.id = t.skill_id and s.agent_id = t.agent_id
     where t.id = $1 and t.agent_id = $2`,
    [turnId, agentId],
  );
  return rows[0] ?? null;
}

/**
 * What the stage reads for one turn: the owner's words, what they were shown, the skill's title, the active memory and the
 * profile. Every string is cut to the bound the stage's input schema holds it to, so an unusual entry can never make the input
 * invalid. Pending entries are not read at all.
 */
export async function buildReviewInput(db: Queryable, agentId: string, jobId: string, turn: Pick<TurnRow, "id" | "kind" | "owner_text" | "context_text" | "skill_id" | "skill_title">): Promise<MemoryReviewInput> {
  const [entries, profile] = await Promise.all([listMemory(db, agentId, { state: "active" }), getProfileFields(db, agentId)]);
  const of = (target: MemoryTarget) => entries.filter((entry) => entry.target === target).slice(0, MEMORY_LIMITS.entries).map((entry) => ({ id: entry.id, text: cutText(entry.text, MEMORY_LIMITS.entry) }));
  return {
    scope: { agentId, jobId, ...(turn.skill_id === null ? {} : { skillId: turn.skill_id }) },
    turn: {
      id: turn.id,
      kind: turn.kind as MemoryReviewInput["turn"]["kind"],
      ownerText: cutText(turn.owner_text, OWNER_TEXT_CHARS),
      ...(turn.context_text === null || turn.context_text === "" ? {} : { contextText: cutText(turn.context_text, CONTEXT_TEXT_CHARS) }),
      ...(turn.skill_title === null ? {} : { skillTitle: cutText(turn.skill_title, 200) }),
    },
    memory: { preferences: of("preferences"), notes: of("notes") },
    profile: profile.map((field) => ({ key: field.key, value: cutText(field.value, 120) })),
  };
}

/** The operations of one target as the store takes them: adds and patches only (anything else is dropped, never applied), at most one batch. */
function operationsOf(result: MemoryReviewResult, target: MemoryTarget): MemoryOperation[] {
  return result[target]
    .filter((op) => (op.action as string) === "add" || (op.action as string) === "patch")
    .slice(0, MEMORY_LIMITS.operations)
    .map((op) => ({ action: op.action, content: op.content, ...(op.old_text === undefined ? {} : { old_text: op.old_text }) }));
}

type Counts = { proposed: number; saved: number; pending: number; refused: number; profileSaved: number; profileRefused: number };

/** Whether the turn is still this owner's and began after their last forget: what the store checks first, read again to tell a bad operation from a bad turn. */
async function turnCanWrite(db: Queryable, agentId: string, turnId: string | undefined): Promise<boolean> {
  const turn = turnId === undefined || !isUuid(turnId) ? null : await loadTurn(db, agentId, turnId);
  return turn !== null && !turn.forgotten;
}

/**
 * The refusals that are about what one operation says (a quote that matches no entry, a secret, an address the owner never wrote).
 * A batch that one of these refuses is tried again an operation at a time, so one bad operation of a model that proposed three does
 * not cost the owner the two that were fine. The others (a forget, a limit, the review's own `remove`) hold for every operation, so
 * trying each alone would only repeat them.
 */
const OF_ONE_OPERATION: ReadonlySet<MemoryErrorCode> = new Set<MemoryErrorCode>(["invalid", "too_long", "refused", "not_own_words", "no_match", "ambiguous", "duplicate"]);

/**
 * Writes one target's operations as one batch (all or nothing, in order) and, when the batch is refused for something one of its
 * operations said, again one operation at a time in the same order (each still all or nothing, and each sees what the one before it
 * saved). Counts what was saved, left waiting and refused; a database error is thrown for the queue's retry.
 */
async function writeTarget(db: Queryable, agentId: string, base: Omit<ApplyMemoryInput, "operations">, operations: readonly MemoryOperation[], counts: Counts, log?: (code: string) => void): Promise<void> {
  const tally = (applied: ApplyMemoryResult) => {
    for (const change of applied.changes) {
      if (change.outcome === "added" || change.outcome === "patched" || change.outcome === "confirmed") counts.saved++;
      else if (change.outcome === "pending") counts.pending++;
    }
  };
  try {
    tally(await applyMemory(db, agentId, { ...base, operations }));
    return;
  } catch (error) {
    if (!(error instanceof MemoryError)) throw error;
    // `not_own_words` is also what the store says when the turn itself is gone (a forget, retention): that holds for every operation.
    const ofOne = OF_ONE_OPERATION.has(error.code) && (error.code !== "not_own_words" || (await turnCanWrite(db, agentId, base.turnId)));
    if (operations.length === 1 || !ofOne) {
      counts.refused += operations.length;
      log?.(error.code);
      return;
    }
  }
  for (const operation of operations) {
    try {
      tally(await applyMemory(db, agentId, { ...base, operations: [operation] }));
    } catch (error) {
      if (!(error instanceof MemoryError)) throw error;
      counts.refused++;
      log?.(error.code);
    }
  }
}

/**
 * Writes what a review proposed. Each target is its own batch (a batch that a rule refuses does not drop the other, and an operation
 * that one refuses does not drop its neighbours: see `writeTarget`), and each profile value its own write. Returns counts only. A
 * database error is thrown for the queue's retry.
 */
export async function applyReview(db: Queryable, agentId: string, turn: { id: string; skillId: string | null }, result: MemoryReviewResult, log?: (code: string) => void): Promise<Counts> {
  const counts: Counts = { proposed: 0, saved: 0, pending: 0, refused: 0, profileSaved: 0, profileRefused: 0 };
  for (const target of MEMORY_TARGETS) {
    const operations = operationsOf(result, target);
    if (operations.length === 0) continue;
    counts.proposed += operations.length;
    await writeTarget(db, agentId, { target, source: "review", turnId: turn.id, ...(turn.skillId === null ? {} : { skillId: turn.skillId }) }, operations, counts, log);
  }
  // One value per key: when the model names a key twice, the later one is what the owner meant.
  const values = new Map<ProfileKey, string>();
  for (const field of result.profile) values.set(field.key, field.value);
  for (const [key, value] of values) {
    try {
      await setProfileField(db, { agentId, key, value, source: "review", turnId: turn.id });
      counts.profileSaved++;
    } catch (error) {
      if (!(error instanceof ProfileError)) throw error;
      counts.profileRefused++;
      log?.(error.code);
    }
  }
  return counts;
}

/**
 * The `memory.review` job: reads one turn of the owner and saves what is worth remembering from it. Returns `done` when there
 * is nothing (more) to do, including when the review is off, the turn is gone or was said before a forget, and when the stage
 * failed on the job's last attempt (the review is dropped); `retry` while the stage fails and attempts remain.
 */
export async function handleMemoryReview(
  db: Queryable,
  job: Pick<Job, "id" | "agentId" | "payload" | "attempts" | "maxAttempts">,
  deps: MemoryReviewDeps,
  context: { signal?: AbortSignal } = {},
): Promise<"done" | "retry"> {
  const { turnId } = parseJobPayload("memory.review", job.payload);
  const skipped = (reason: string) => {
    deps.log?.("memory.review_skipped", { jobId: job.id, agentId: job.agentId, turnId, reason });
    return "done" as const;
  };
  if (!isUuid(turnId)) return skipped("invalid_turn");
  if (!memoryReviewEnabled()) return skipped("review_off");
  const turn = await loadTurn(db, job.agentId, turnId);
  // Gone (retention, a forget) or said before a forget: nothing of it may be kept. Not a kind that is reviewed: nothing to read.
  if (turn === null) return skipped("turn_gone");
  if (turn.forgotten) return skipped("forgotten");
  if (!(REVIEWED_KINDS as readonly string[]).includes(turn.kind)) return skipped("not_reviewed_kind");
  if (turn.owner_text.trim().length < MIN_REVIEW_CHARS) return skipped("too_short");
  if (context.signal?.aborted) return "done"; // The lease is gone: no model call for a job another worker may hold.

  const input = await buildReviewInput(db, job.agentId, job.id, turn);
  const staged = await deps.stages.memoryReview(input);
  if (!staged.ok) {
    const last = job.attempts >= job.maxAttempts;
    deps.log?.("memory.review_failed", { jobId: job.id, agentId: job.agentId, turnId, reason: staged.reason, attempt: job.attempts, dropped: last });
    return last ? "done" : "retry";
  }
  // A settled result parsed once already; it is parsed again here because it is the only thing the writer trusts about its shape.
  const result = v.safeParse(MemoryReviewResult, staged.value);
  if (!result.success) {
    deps.log?.("memory.review_invalid", { jobId: job.id, agentId: job.agentId, turnId });
    return "done";
  }
  if (context.signal?.aborted) return "done";

  // The owner may have forgotten while the model was running. A forget clears only the attempts that had settled when it ran, and the
  // worker finds the lost lease only at its next heartbeat, so this attempt can settle after it, holding the model's rewording of the
  // words just forgotten. The writes refuse it (the turn began before the forget, or is gone), but the attempt row would keep the text
  // until the retention sweep: so the job clears its own attempt when the turn can no longer write, even when the writes threw.
  const clearIfForgotten = async () => {
    if (!(await turnCanWrite(db, job.agentId, turnId))) await clearJobStageResult(db, job);
  };
  const refusals: Record<string, number> = {};
  let counts: Counts;
  try {
    counts = await applyReview(db, job.agentId, { id: turn.id, skillId: turn.skill_id }, result.output, (code) => {
      refusals[code] = (refusals[code] ?? 0) + 1;
    });
  } catch (error) {
    await clearIfForgotten().catch(() => undefined);
    throw error;
  }
  await clearIfForgotten();
  const proposed = counts.proposed + result.output.profile.length;
  // "Nothing to save" is the usual answer: one line that says so, with nothing else to count.
  if (proposed === 0) deps.log?.("memory.review_done", { jobId: job.id, agentId: job.agentId, turnId, proposed: 0 });
  if (proposed > 0) {
    deps.log?.("memory.review_done", {
      jobId: job.id,
      agentId: job.agentId,
      turnId,
      proposed: counts.proposed,
      saved: counts.saved,
      pending: counts.pending,
      refused: counts.refused,
      profileSaved: counts.profileSaved,
      profileRefused: counts.profileRefused,
      // The rules that refused, as codes with counts (never a text).
      refusedBy: Object.entries(refusals).map(([code, n]) => `${code}:${n}`).join(",") || null,
    });
  }
  return "done";
}
