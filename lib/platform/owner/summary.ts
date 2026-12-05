// The rolling summary of the owner's conversation (docs/platform/PERSONAL_LAYER.md, PR C). Once the owner has stopped talking
// to their agent for a while, the turns since the last summary are folded into a new one, so the agent can pick the
// conversation up later (on WhatsApp it is part of the owner context) without reading the whole log. The newest row of
// `owner_summaries` is current; it already holds the earlier ones.
//
// Two pieces:
// - `enqueueIdleSummaries`, the worker's sweep: one `summary.roll` job per resting point (an agent's last turn that is not a command, once it is more
//   than 30 minutes old and no summary reaches it). The job's `ref_id` is `<agent>:<last turn>`, so the queue itself makes a
//   resting point at most one job, however many times the sweep looks, and none is queued while the owner is mid-conversation.
// - `handleSummaryRoll`, the job: reads the previous summary and the owner's turns after it, asks the `owner_summary` stage for
//   the new text, makes it safe and stores it. A failure or a refusal changes nothing: the previous summary stays.
//
// What this module guarantees (hard boundaries 2, 3 and 5):
// - The input is this agent's own turns that came after its last forget, and nothing else. A WhatsApp command (`command` turn: MEMORY,
//   PROFILE, REMINDERS, FORGET 2) is left out: its reply is a view of what the agent stored, kept in the log as a marker only, and
//   nothing the owner said belongs in a summary because they asked to see it. A forget that lands while the model
//   is writing discards what it wrote: the commit re-reads `forgot_at` under the lock a forget has to wait for.
// - What the model wrote is scrubbed (a secret becomes `[removed]`), freed of lone surrogates and cut to the column before it is
//   stored, whatever the prompt asked of it. An email address, link or phone number in it that the owner never wrote is taken out
//   too (the questions the agent showed them are made from mail, and the model may copy from them): the summary is shown to a
//   model again as what the owner told the agent (hard boundary 2).
// - The summary is data for the agent's own replies. It is never an input of the classify stage or of `evaluate()`.
//
// Nothing here logs a turn or a summary: ids, counts and a reason code only.
import { parseJobPayload, type OwnerChannel, type OwnerTurnKind } from "../contracts";
import { enqueueJob, type Job } from "../jobs";
import { platformModels } from "../config";
import { inTransaction, type Queryable } from "../db";
import { CLEARED_OWNER_STAGE_RESULTS } from "../retention";
import type { OwnerSummaryInput, OwnerSummaryOutput, PlatformStages, StageResult } from "../stage-io";
import { buildReference, removeForeignHandles } from "./own-words";
import { cutText, scrub } from "./refusals";
import { OWN_WORDS_KINDS } from "./turns";

/** How long the owner must have been quiet before the conversation is summarised. */
export const SUMMARY_IDLE_MS = 30 * 60_000;
/** How often the worker looks for agents at a resting point. */
export const SUMMARY_SWEEP_INTERVAL_MS = 60_000;
/** The most agents one sweep queues: the rest wait for the next minute, oldest resting point first. */
export const MAX_SUMMARIES_PER_SWEEP = 50;
/** The most turns, and the most characters of them, that go into one request. Older turns are not dropped: they go into the next one. */
export const MAX_SUMMARY_TURNS = 100;
export const MAX_SUMMARY_INPUT_CHARS = 120_000;
/** Each text of a turn is cut here before it is sent. */
export const SUMMARY_TURN_CHARS = 3_000;
/** A stored summary is cut here, whatever the model wrote (the prompt asks for about 900 words). */
export const MAX_SUMMARY_CHARS = 8_000;
/** The newest summaries kept per agent. The newest already folds in the rest, so older rows only grow the table. */
export const KEPT_SUMMARIES = 5;
/** Requests one job makes when a long gap left more turns than one request takes; any that remain are left to its next attempt. */
const MAX_REQUESTS_PER_JOB = 3;
/** A request is a few attempts at most: a model that cannot summarise this time may be able to in a minute, not in an hour. */
const SUMMARY_JOB_ATTEMPTS = 3;
/** What a turn costs beyond its texts in a request (its labels and the JSON around it), for the character budget. */
const TURN_OVERHEAD_CHARS = 200;

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `text` without any lone UTF-16 surrogate: a model API refuses a body that holds one, and a stored one is a broken character. */
export const stripLoneSurrogates = (text: string): string => text.replace(LONE_SURROGATE, "");

/**
 * What the model wrote, as it may be stored: every secret-shaped span is replaced by `[removed]`, hidden characters and lone
 * surrogates are dropped, the ends are trimmed, and it is cut to the column (never in the middle of an emoji). An empty result
 * means nothing usable came out.
 */
export function cleanSummary(text: string): string {
  // Scrub the whole text first and cut after: cutting first could split a secret in two and let both halves through.
  return cutText(stripLoneSurrogates(scrub(text)).trim(), MAX_SUMMARY_CHARS).trim();
}

/** One text of a turn as the model is shown it: made safe again (it is already scrubbed in the log), cut and free of lone surrogates. */
const clip = (text: string): string => stripLoneSurrogates(cutText(scrub(cutText(text, SUMMARY_TURN_CHARS)), SUMMARY_TURN_CHARS));

// ---------------------------------------------------------------------------------------------------------------
// The sweep

type RestingPoint = { agent_id: string; last_turn_id: string };

/**
 * Queues a `summary.roll` for every agent that has stopped talking: its newest turn (after its last forget) is more than
 * `idleMs` old and no summary reaches it yet. Returns how many resting points it queued a job for (when two sweeps race, both
 * count it, and the queue still holds one job).
 *
 * A resting point that already has a job, in any state, is not looked at again, so a summary that failed for good is not
 * retried every minute: the next turn the owner sends is a new resting point whose job covers everything since the last summary.
 * An agent whose turns all came before its last forget has none after it and is never picked.
 */
export async function enqueueIdleSummaries(
  db: Queryable,
  now: Date,
  options: { idleMs?: number; limit?: number } = {},
): Promise<number> {
  const { rows } = await db.query<RestingPoint>(
    `select a.id as agent_id, last.id as last_turn_id
     from personal_agents a
     cross join lateral (
       select t.id, t.created_at from owner_turns t
       where t.agent_id = a.id and (a.forgot_at is null or t.created_at > a.forgot_at) and t.kind <> 'command'
       order by t.created_at desc, t.id desc
       limit 1
     ) last
     where last.created_at < $1::timestamptz - $2::float8 * interval '1 millisecond'
       and not exists (select 1 from owner_summaries s where s.agent_id = a.id and s.upto_turn_id = last.id)
       and not exists (select 1 from jobs j where j.kind = 'summary.roll' and j.ref_id = a.id::text || ':' || last.id::text)
     order by last.created_at, a.id
     limit $3`,
    [now, options.idleMs ?? SUMMARY_IDLE_MS, options.limit ?? MAX_SUMMARIES_PER_SWEEP],
  );
  let queued = 0;
  for (const row of rows) {
    // The (kind, ref_id) key makes a second sweep, or a second worker, find this job instead of making another.
    await enqueueJob(db, {
      kind: "summary.roll",
      agentId: row.agent_id,
      refId: `${row.agent_id}:${row.last_turn_id}`,
      payload: { uptoTurnId: row.last_turn_id },
      maxAttempts: SUMMARY_JOB_ATTEMPTS,
    });
    queued++;
  }
  return queued;
}

// ---------------------------------------------------------------------------------------------------------------
// The job

export type SummaryDeps = {
  stages: Pick<PlatformStages, "ownerSummary">;
  /** Aborts when the worker no longer owns the job's lease. */
  signal?: AbortSignal;
  /** Receives events with ids, counts and codes only. */
  log?: (event: string, fields: Record<string, string | number | boolean | null>) => void;
};

type StepResult =
  /** Nothing to do: the resting point is gone, forgotten, or already covered. */
  | { status: "nothing" }
  /** No new summary came out; the previous one stays. `retry` says whether another attempt may do better. */
  | { status: "kept"; reason: string; retry: boolean }
  | { status: "stored"; turns: number; reached: boolean };

/** Stage failures that another attempt can outlast: the wait ran out, the model errored, or the attempt was cancelled or superseded. */
const RETRYABLE_REASONS: ReadonlySet<string> = new Set(["timeout", "model_error", "cancelled", "superseded"]);

/**
 * Handles one `summary.roll` job: folds the owner's turns up to `uptoTurnId` into the summary. Returns `done` when there is
 * nothing more to do (a summary was stored, or none can be made: the turn is gone or forgotten, a later summary already
 * covers it, or the model produced nothing usable, in which case the previous summary stays) and `retry` when another attempt
 * may do better (the model timed out or failed, or a long gap left more turns than one job takes). Database errors are thrown
 * for the worker's retry and backoff.
 */
export async function handleSummaryRoll(db: Queryable, job: Pick<Job, "id" | "agentId" | "payload">, deps: SummaryDeps): Promise<"done" | "retry"> {
  const { uptoTurnId } = parseJobPayload("summary.roll", job.payload);
  for (let request = 0; request < MAX_REQUESTS_PER_JOB; request++) {
    if (deps.signal?.aborted) return "retry";
    const step = await rollOnce(db, job, uptoTurnId, deps);
    if (step.status === "nothing") return "done";
    if (step.status === "kept") {
      deps.log?.("summary.kept", { agentId: job.agentId, jobId: job.id, reason: step.reason });
      return step.retry ? "retry" : "done";
    }
    deps.log?.("summary.stored", { agentId: job.agentId, jobId: job.id, turns: step.turns });
    if (step.reached) return "done";
  }
  // More turns than three requests take: the next attempt continues from the summary just stored.
  return "retry";
}

/**
 * When the owner last asked to be forgotten, as text with every microsecond. A `Date` holds milliseconds, so a `forgot_at` read
 * into one and compared with the database's own would never be equal, and a turn made in the last millisecond before the forget
 * could look like one after it. The token is only ever compared with another token or used inside the database.
 */
const FORGOT_TOKEN = `to_char(forgot_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;

type AgentRow = { forgot_token: string | null };
type PreviousRow = { id: string; text: string; upto_at: Date; covers: boolean };
type TurnRow = { id: string; channel: OwnerChannel; kind: OwnerTurnKind; owner_text: string; context_text: string | null; reply_text: string | null; created_at: Date };

async function rollOnce(db: Queryable, job: Pick<Job, "id" | "agentId">, uptoTurnId: string, deps: SummaryDeps): Promise<StepResult> {
  const agentId = job.agentId;
  const agent = await db.query<AgentRow>(`select ${FORGOT_TOKEN} as forgot_token from personal_agents where id = $1`, [agentId]);
  if (agent.rowCount !== 1) return { status: "nothing" };
  const forgotToken = agent.rows[0]!.forgot_token;

  // The resting point is one of this agent's turns, and came after the owner last asked to be forgotten. A turn the retention
  // sweep or a forget removed has nothing to summarise.
  const point = await db.query<{ forgotten: boolean }>(
    `select (a.forgot_at is not null and t.created_at <= a.forgot_at) as forgotten
     from owner_turns t join personal_agents a on a.id = t.agent_id where t.id = $1 and t.agent_id = $2`,
    [uptoTurnId, agentId],
  );
  if (point.rowCount !== 1 || point.rows[0]!.forgotten) return { status: "nothing" };

  // The summary to fold in is read the way the owner context reads it: written after the forget and made of turns after it. One
  // that already reaches this resting point (a later job, or this one on an earlier attempt) leaves nothing to do.
  const previous = (
    await db.query<PreviousRow>(
      `select s.id, s.text, s.upto_at,
              (s.upto_at, s.upto_turn_id) >= (select r.created_at, r.id from owner_turns r where r.id = $2 and r.agent_id = $1) as covers
       from owner_summaries s join personal_agents a on a.id = s.agent_id
       where s.agent_id = $1 and (a.forgot_at is null or (s.created_at > a.forgot_at and s.upto_at > a.forgot_at))
       order by s.created_at desc, s.id desc
       limit 1`,
      [agentId, uptoTurnId],
    )
  ).rows[0];
  if (previous?.covers) return { status: "nothing" };

  // Turns are compared as rows `(created_at, id)` inside the database and never through a JavaScript Date, which would round
  // the microseconds off and let the last summarised turn count as "after" itself.
  const { rows } = await db.query<TurnRow>(
    `select t.id, t.channel, t.kind, t.owner_text, t.context_text, t.reply_text, t.created_at
     from owner_turns t
     where t.agent_id = $1 and t.kind <> 'command'
       and t.created_at > coalesce((select a.forgot_at from personal_agents a where a.id = $1), '-infinity'::timestamptz)
       and ($2::uuid is null or (t.created_at, t.id) > (select s.upto_at, s.upto_turn_id from owner_summaries s where s.id = $2 and s.agent_id = $1))
       and (t.created_at, t.id) <= (select r.created_at, r.id from owner_turns r where r.id = $3 and r.agent_id = $1)
     order by t.created_at, t.id
     limit $4`,
    [agentId, previous?.id ?? null, uptoTurnId, MAX_SUMMARY_TURNS],
  );
  const turns = fit(rows.map(toSummaryTurn));
  if (turns.length === 0) return { status: "nothing" };
  const last = rows[turns.length - 1]!;

  const input: OwnerSummaryInput = {
    scope: { agentId, jobId: job.id },
    previous: previous === undefined ? null : { text: previous.text, uptoAt: previous.upto_at.toISOString() },
    turns: turns.map((turn) => turn.turn),
  };
  let result: StageResult<OwnerSummaryOutput>;
  try {
    result = await deps.stages.ownerSummary(input);
  } catch (error) {
    // A stage that throws (rather than answering "failed") is a failed attempt like any other: nothing is stored.
    return { status: "kept", reason: errorClass(error), retry: true };
  }
  if (!result.ok) return { status: "kept", reason: result.reason, retry: RETRYABLE_REASONS.has(result.reason) };

  // A handle stays only when the owner wrote it in a turn this request carries, or the summary it folds in held it (that one passed
  // the same rule). Their words are `owner_text` of the kinds that are theirs: an approval or an activation was written by the
  // platform, and what the agent showed or said (`context_text`, `reply_text`) is never theirs.
  const own = buildReference({
    ownWords: [
      ...rows.slice(0, turns.length).filter((row) => OWN_WORDS_KINDS.includes(row.kind)).map((row) => row.owner_text),
      ...(previous === undefined ? [] : [previous.text]),
    ],
  });
  // Handles go before the cut: a marker is longer than a short address, and the text must still fit its column.
  const text = cleanSummary(removeForeignHandles(own, result.value.text));
  if (text === "") return { status: "kept", reason: "empty", retry: false };

  const stored = await store(db, { agentId, uptoTurnId: last.id, text, forgotToken });
  if (stored === "forgotten") {
    // The attempt settled before the forget could clear it (a forget clears the attempts that are settled when it runs), so it
    // would keep the model's rewording of the words the owner just asked to be forgotten until the retention sweep.
    await clearAttemptResult(db, job.id, agentId);
    return { status: "kept", reason: "forgotten", retry: false };
  }
  if (stored === "stale") return { status: "nothing" };
  return { status: "stored", turns: turns.length, reached: last.id === uptoTurnId };
}

type SummaryTurn = { turn: OwnerSummaryInput["turns"][number]; size: number };

function toSummaryTurn(row: TurnRow): SummaryTurn {
  const said = clip(row.owner_text);
  const context = row.context_text === null ? "" : clip(row.context_text);
  const replied = row.reply_text === null ? "" : clip(row.reply_text);
  return {
    turn: {
      at: row.created_at.toISOString(),
      channel: row.channel,
      kind: row.kind,
      said,
      ...(context === "" ? {} : { context }),
      ...(replied === "" ? {} : { replied }),
    },
    size: said.length + context.length + replied.length + TURN_OVERHEAD_CHARS,
  };
}

/** The oldest turns that fit the request, at least one: the rest are summarised by the request after it, from the summary this one stores. */
function fit(turns: SummaryTurn[]): SummaryTurn[] {
  const kept: SummaryTurn[] = [];
  let chars = 0;
  for (const turn of turns) {
    if (kept.length >= MAX_SUMMARY_TURNS || (kept.length > 0 && chars + turn.size > MAX_SUMMARY_INPUT_CHARS)) break;
    kept.push(turn);
    chars += turn.size;
  }
  return kept;
}

/**
 * Stores the summary, unless the owner asked to be forgotten while it was being written or a summary that reaches further has
 * been stored since. The check and the write are one transaction under a lock on the agent's row, which a forget updates: a
 * forget waits for a write that is under way (it then lands before the forget and is cleared with the rest), and a write that
 * begins after it reads the new `forgot_at` and is refused. Without the lock, a summary written from turns the owner had just
 * asked the agent to forget could be stored after the forget cleared everything.
 *
 * The row's `upto_at` is copied from the turn inside the database (never through a Date, which would drop microseconds).
 */
async function store(db: Queryable, input: { agentId: string; uptoTurnId: string; text: string; forgotToken: string | null }): Promise<"stored" | "forgotten" | "stale"> {
  return inTransaction(db, async (tx) => {
    const locked = await tx.query<AgentRow>(`select ${FORGOT_TOKEN} as forgot_token from personal_agents where id = $1 for no key update`, [input.agentId]);
    if (locked.rowCount !== 1) return "stale";
    if (locked.rows[0]!.forgot_token !== input.forgotToken) return "forgotten";
    const inserted = await tx.query(
      `insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model)
       select $1::uuid, t.id, t.created_at, $3::text, $4::text from owner_turns t
       where t.id = $2 and t.agent_id = $1
         and not exists (
           select 1 from owner_summaries s where s.agent_id = $1 and (s.upto_at, s.upto_turn_id) >= (t.created_at, t.id)
         )
       on conflict (agent_id, upto_turn_id) do nothing
       returning id`,
      [input.agentId, input.uptoTurnId, input.text, platformModels().summary],
    );
    if (inserted.rowCount !== 1) return "stale";
    await tx.query(
      `delete from owner_summaries
       where agent_id = $1 and id not in (select id from owner_summaries where agent_id = $1 order by created_at desc, id desc limit $2)`,
      [input.agentId, KEPT_SUMMARIES],
    );
    return "stored";
  });
}

/**
 * Replaces the result of this job's settled `owner_summary` attempts with the empty one the schema accepts (the way a forget and
 * the retention sweep clear them). Best effort: when it fails, the retention sweep clears the attempt once its job is over.
 */
async function clearAttemptResult(db: Queryable, jobId: string, agentId: string): Promise<void> {
  const cleared = JSON.stringify(CLEARED_OWNER_STAGE_RESULTS.owner_summary);
  try {
    await db.query(
      `update stage_attempts set result = $3::jsonb
       where job_id = $1 and agent_id = $2 and stage = 'owner_summary' and status = 'settled' and result is distinct from $3::jsonb`,
      [jobId, agentId, cleared],
    );
  } catch {
    // Nothing more to do here, and nothing of it may fail the job: the sweep's `clearOwnerStageResults` clears it later.
  }
}

/** The class of an error and nothing else: a message can quote what was being summarised. */
function errorClass(error: unknown): string {
  return error instanceof Error ? error.name.slice(0, 60) : "Error";
}
