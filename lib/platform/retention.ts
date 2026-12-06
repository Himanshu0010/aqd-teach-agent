// Retention (docs/platform/ARCHITECTURE.md, "Data model": `evidence_refs.expires_at`, `inbound_events.mail`). Mail content
// is kept only as long as it is needed:
//
// - Evidence the research stages read expires with its `expires_at` (seven days after storing; answering the manual's
//   questions extends it). An expired item is deleted, and the replay items that point at it first. Evidence of a run that is
//   waiting for its owner is kept for up to WAITING_RUN_GRACE_DAYS more.
// - The text of a message the platform received is kept for seven days. After that the stored mail keeps its metadata (who
//   sent it, when, the subject, the headers, the authentication verdicts, the sizes) and loses what a person wrote: the body
//   text, and the file names of its attachments. The row stays, so decisions, activity and the audit trail still read.
// - The copy of the original text inside a forward that was sent (or failed, or was suppressed) is cleared after the same
//   seven days (`outbox_effects.payload.text`). The row keeps its recipient, subject, status and `payload_hash`, which is the
//   digest of what was sent, so the audit trail still shows that exactly one message went out.
// - What the classifier wrote about a message (its observations and its reason, which can quote the text) is cleared from the
//   decision and from the stage attempt that produced it after seven days. The categories and the abstain flag stay.
// - The record of mail nobody owned (unassigned, contested, rejected) is deleted after thirty days: the shared address takes
//   mail from anyone, so without this those rows only grow.
// - The Flue journal, a SQLite file the stage runner leaves behind, is not touched here: it is rotated by flue-store.ts.
//
// This is system housekeeping: it runs for every agent at once and writes no audit event, since there is no actor and
// nothing in an audit detail may carry mail content. The worker calls it at most once an hour (lib/platform/worker.ts).
import { ownerTurnRetentionDays } from "./config";
import { inTransaction, type Queryable } from "./db";
import { expirePendingMemory } from "./owner/memory";

/** How long the text of a received message is kept. */
export const MAIL_RETENTION_DAYS = 7;

/** How long the agent's own messages to its owner (`owner_notices`) are kept. */
export const OWNER_NOTICE_RETENTION_DAYS = 90;

export type PurgeCounts = {
  /** Expired evidence items deleted. */
  evidenceRefs: number;
  /** Replay items deleted with them (a replay item points at its evidence item). */
  replayItems: number;
  /** Stored messages whose text and attachment names were cleared. */
  mailsCleared: number;
  /** Settled forwards whose copy of the original text was cleared. */
  payloadsCleared: number;
  /** Classifier outputs (decisions and stage attempts) whose free text was cleared. */
  classificationsCleared: number;
  /** Records of mail nobody owned (unassigned, contested, rejected) that were deleted after UNROUTED_RETENTION_DAYS. */
  unroutedDeleted: number;
};

/**
 * How long the bare record of mail that reached the shared address and matched no feed (who sent it, when, why it matched
 * nothing) is kept. Anyone can send mail to the address, so these rows would otherwise only ever grow. They carry no text
 * after seven days and belong to nobody's activity.
 */
export const UNROUTED_RETENTION_DAYS = 30;

/**
 * How long the evidence of a research run that is waiting for its owner (questions to answer, a manual to review) is kept past
 * its seven days, counted from the run's last activity. Answering is a human step that can take longer than a week, and a
 * manual written from evidence that had been purged would be approved with no examples behind it and no held-out check. After
 * this the evidence goes like any other, and answering fails with a clear message to start a new run.
 */
export const WAITING_RUN_GRACE_DAYS = 30;

/** Evidence (`e`) that is not held back for a run waiting on its owner. Takes `$1` as now and `$2` as the grace in days. */
const NOT_WAITING_FOR_OWNER = `not exists (
  select 1 from research_runs run
  where run.source_id = e.source_id and run.agent_id = e.agent_id
    and run.status in ('needs_answers', 'ready_for_review')
    and run.updated_at > $1::timestamptz - $2 * interval '1 day'
    and not exists (select 1 from skill_versions version where version.research_run_id = run.id)
)`;

/** What stands in for a classifier's reason after retention: the schema wants at least one character. */
export const CLEARED_REASON = "(cleared)";

/** Effect statuses after which the payload is never read again: the send is over. `pending`, `authorized` and `unknown` still need it. */
const FINISHED_EFFECTS = ["sent", "failed", "suppressed", "cancelled"];

/**
 * Deletes the evidence that has expired as of `now`, and the replay items that depend on it, and clears the text of
 * messages received more than MAIL_RETENTION_DAYS before `now`. Returns what it removed. Running it again changes nothing.
 *
 * A message that still has a queued or leased `mail.decide` job is left alone, so a long backlog cannot have its text
 * removed before it is decided. Everything happens in one transaction.
 */
export async function purgeExpiredEvidence(db: Queryable, now: Date = new Date()): Promise<PurgeCounts> {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError("purgeExpiredEvidence needs a valid date.");
  return inTransaction(db, async (tx) => {
    // The replay items first: they reference the evidence by a foreign key.
    const replay = await tx.query(
      `delete from replay_items r
       using evidence_refs e
       where r.evidence_id = e.id and r.agent_id = e.agent_id and e.expires_at <= $1 and ${NOT_WAITING_FOR_OWNER}`,
      [now, WAITING_RUN_GRACE_DAYS],
    );
    const evidence = await tx.query(`delete from evidence_refs e where e.expires_at <= $1 and ${NOT_WAITING_FOR_OWNER}`, [now, WAITING_RUN_GRACE_DAYS]);
    const mails = await tx.query(
      `update inbound_events e
       set mail = jsonb_set(
         jsonb_set(e.mail, '{text}', '""'::jsonb),
         '{attachments}',
         case when jsonb_typeof(e.mail -> 'attachments') = 'array'
              then coalesce((select jsonb_agg(a || '{"filename": null}'::jsonb) from jsonb_array_elements(e.mail -> 'attachments') as a), '[]'::jsonb)
              else e.mail -> 'attachments' end
       )
       where e.mail is not null
         and e.received_at <= $1::timestamptz - $2 * interval '1 day'
         and (
           coalesce(e.mail ->> 'text', '') <> ''
           or (jsonb_typeof(e.mail -> 'attachments') = 'array'
               and exists (select 1 from jsonb_array_elements(e.mail -> 'attachments') as a where a ->> 'filename' is not null))
         )
         and not exists (
           select 1 from jobs j where j.kind = 'mail.decide' and j.ref_id = e.id::text and j.status in ('queued', 'leased')
         )`,
      [now, MAIL_RETENTION_DAYS],
    );
    // The forwarded copy of the text. The hash stays: it is the audit proof of what was sent.
    const payloads = await tx.query(
      `update outbox_effects
       set payload = jsonb_set(payload, '{text}', '""'::jsonb)
       where status = any($3::text[])
         and updated_at <= $1::timestamptz - $2 * interval '1 day'
         and coalesce(payload ->> 'text', '') <> ''`,
      [now, MAIL_RETENTION_DAYS, FINISHED_EFFECTS],
    );
    // What the model wrote about a message. Only free text goes; categories, abstain and the decision itself stay.
    const decisions = await tx.query(
      `update decisions
       set classification = jsonb_set(jsonb_set(classification, '{observations}', '[]'::jsonb), '{reason}', to_jsonb($3::text))
       where classification is not null
         and created_at <= $1::timestamp with time zone - $2 * interval '1 day'
         and (jsonb_array_length(coalesce(classification -> 'observations', '[]'::jsonb)) > 0 or classification ->> 'reason' is distinct from $3::text)`,
      [now, MAIL_RETENTION_DAYS, CLEARED_REASON],
    );
    const attempts = await tx.query(
      `update stage_attempts
       set result = jsonb_set(jsonb_set(result, '{observations}', '[]'::jsonb), '{reason}', to_jsonb($3::text))
       where stage = 'classify' and status = 'settled' and result is not null
         and updated_at <= $1::timestamptz - $2 * interval '1 day'
         and (jsonb_array_length(coalesce(result -> 'observations', '[]'::jsonb)) > 0 or result ->> 'reason' is distinct from $3::text)`,
      [now, MAIL_RETENTION_DAYS, CLEARED_REASON],
    );
    // Mail nobody owned: only its metadata is left after seven days, and after thirty not even that.
    const unrouted = await tx.query(
      `delete from inbound_events
       where agent_id is null and status in ('unassigned', 'contested', 'rejected')
         and received_at <= $1::timestamptz - $2 * interval '1 day'`,
      [now, UNROUTED_RETENTION_DAYS],
    );
    return {
      unroutedDeleted: unrouted.rowCount ?? 0,
      evidenceRefs: evidence.rowCount ?? 0,
      replayItems: replay.rowCount ?? 0,
      mailsCleared: mails.rowCount ?? 0,
      payloadsCleared: payloads.rowCount ?? 0,
      classificationsCleared: (decisions.rowCount ?? 0) + (attempts.rowCount ?? 0),
    };
  });
}

export type OwnerPurgeCounts = {
  /** Conversation turns older than AQD_OWNER_TURN_RETENTION_DAYS. */
  ownerTurns: number;
  /** Notices to the owner older than OWNER_NOTICE_RETENTION_DAYS. */
  ownerNotices: number;
  /** Email verification challenges past their expiry. */
  emailChallenges: number;
  /** Results of finished memory-review and summary stages older than MAIL_RETENTION_DAYS, whose text was cleared. */
  ownerStageResults: number;
  /** Memory suggestions that waited more than PENDING_MEMORY_DAYS for the owner to confirm them. */
  pendingMemory: number;
};

/**
 * What stands in for the result of a memory-review or owner-summary stage once it is cleared: a value its schema accepts that
 * says nothing (no memory to keep; a summary that is only "(cleared)"). The row cannot go: a settled attempt must have a result.
 */
export const CLEARED_OWNER_STAGE_RESULTS = Object.freeze({
  memory_review: Object.freeze({ preferences: [], notes: [], profile: [] }),
  owner_summary: Object.freeze({ text: "(cleared)" }),
});

/**
 * Clears the result of settled `memory_review` and `owner_summary` attempts. Those results are what the model wrote from the
 * owner's own words: the memory it proposed, the whole rolling summary. The summary and the memory are kept (and forgotten) in
 * their own tables, but the attempt row keeps a second copy of the text for as long as the row exists, past the retention of
 * the turns and past a forget, so it has to be cleared too.
 *
 * - `agentId`: only this agent's attempts (a forget). Without it, every agent's (the retention sweep).
 * - `finishedBefore`: only attempts last touched before this moment whose job is over (done, failed or cancelled), so a result a
 *   job may still read back is never cleared under it. Without it, every settled attempt (a forget does not wait).
 * - `jobId`: only the attempts of this one job. A job that finds the owner forgot while its model was running uses it to clear its own
 *   attempt: the forget cleared only what had settled by then, so this one landed after it and would keep the model's rewording of
 *   the forgotten words until the sweep.
 *
 * Returns how many attempts it cleared; running it again clears nothing.
 */
export async function clearOwnerStageResults(db: Queryable, options: { agentId?: string; finishedBefore?: Date; jobId?: string } = {}): Promise<number> {
  const { rowCount } = await db.query(
    `update stage_attempts a
     set result = case a.stage when 'memory_review' then $1::jsonb else $2::jsonb end
     where a.stage in ('memory_review', 'owner_summary') and a.status = 'settled' and a.result is not null
       and a.result is distinct from (case a.stage when 'memory_review' then $1::jsonb else $2::jsonb end)
       and ($3::uuid is null or a.agent_id = $3::uuid)
       and ($5::uuid is null or a.job_id = $5::uuid)
       and ($4::timestamptz is null or (
         a.updated_at <= $4::timestamptz
         and exists (select 1 from jobs j where j.id = a.job_id and j.agent_id = a.agent_id and j.status in ('done', 'failed', 'cancelled'))
       ))`,
    [JSON.stringify(CLEARED_OWNER_STAGE_RESULTS.memory_review), JSON.stringify(CLEARED_OWNER_STAGE_RESULTS.owner_summary), options.agentId ?? null, options.finishedBefore ?? null, options.jobId ?? null],
  );
  return rowCount ?? 0;
}

/**
 * Clears the settled owner-stage attempt of one job, for a job that finds the owner forgot while its model was running (the review
 * and the summary both do). Best effort and never throws: nothing may fail the job over it, and when it fails the sweep clears the
 * attempt once its job is over.
 */
export async function clearJobStageResult(db: Queryable, job: { id: string; agentId: string }): Promise<void> {
  try {
    await clearOwnerStageResults(db, { agentId: job.agentId, jobId: job.id });
  } catch {
    // The sweep's `clearOwnerStageResults` clears it later.
  }
}

/**
 * Retention for the personal layer (docs/platform/PERSONAL_LAYER.md, "Retention"), in the same hourly sweep as
 * `purgeExpiredEvidence`:
 *
 * - `owner_turns` older than `AQD_OWNER_TURN_RETENTION_DAYS` (default 180) are deleted. The rolling summary keeps the gist, and
 *   what was learned from a turn (memory, profile values, schedules) stays with its pointer to the turn cleared.
 * - `owner_notices` older than 90 days are deleted.
 * - `email_challenges` past their expiry are deleted: a code that can no longer be used is not kept.
 * - The results of finished `memory_review` and `owner_summary` stage attempts are cleared after MAIL_RETENTION_DAYS, like what a
 *   classifier wrote about a message: they hold the owner's words as the model reworded them (see `clearOwnerStageResults`).
 * - Memory entries that were only suggested (state `pending`: an address, link or number the owner never wrote) and that the
 *   owner has not confirmed within PENDING_MEMORY_DAYS (14) are deleted. Confirmed memory is the owner's to keep or forget.
 *
 * Runs for every agent at once and writes no audit event: nothing here has an actor, and a turn's words never go in an audit
 * detail. Running it again changes nothing.
 */
export async function purgeExpiredOwnerData(db: Queryable, now: Date = new Date()): Promise<OwnerPurgeCounts> {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError("purgeExpiredOwnerData needs a valid date.");
  // A setting that cannot be used must not stop what does not depend on it: with a bad AQD_OWNER_TURN_RETENTION_DAYS the notices, the
  // spent codes, the stage results that hold the owner's reworded words and the unconfirmed suggestions are still purged, and the
  // error (which names the variable) is thrown once they are, for the sweep to log.
  let turnDays: number | null = null;
  let misconfigured: unknown;
  try {
    turnDays = ownerTurnRetentionDays();
  } catch (error) {
    misconfigured = error;
  }
  const counts = await inTransaction(db, async (tx) => {
    const turns = turnDays === null ? null : await tx.query("delete from owner_turns where created_at <= $1::timestamptz - $2 * interval '1 day'", [now, turnDays]);
    const notices = await tx.query("delete from owner_notices where created_at <= $1::timestamptz - $2 * interval '1 day'", [now, OWNER_NOTICE_RETENTION_DAYS]);
    const challenges = await tx.query("delete from email_challenges where expires_at <= $1", [now]);
    const results = await clearOwnerStageResults(tx, { finishedBefore: new Date(now.getTime() - MAIL_RETENTION_DAYS * 86_400_000) });
    const pendingMemory = await expirePendingMemory(tx, now);
    return { ownerTurns: turns?.rowCount ?? 0, ownerNotices: notices.rowCount ?? 0, emailChallenges: challenges.rowCount ?? 0, ownerStageResults: results, pendingMemory };
  });
  if (misconfigured !== undefined) throw misconfigured;
  return counts;
}
