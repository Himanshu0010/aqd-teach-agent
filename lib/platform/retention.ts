// Retention (docs/platform/ARCHITECTURE.md, "Data model": `evidence_refs.expires_at`, `inbound_events.mail`). Mail content
// is kept only as long as it is needed:
//
// - Evidence the research stages read expires with its `expires_at` (seven days after storing; answering the manual's
//   questions extends it). An expired item is deleted, and the replay items that point at it first.
// - The text of a message the platform received is kept for seven days. After that the stored mail keeps its metadata (who
//   sent it, when, the subject, the headers, the authentication verdicts, the sizes) and loses what a person wrote: the body
//   text, and the file names of its attachments. The row stays, so decisions, activity and the audit trail still read.
//
// This is system housekeeping: it runs for every agent at once and writes no audit event, since there is no actor and
// nothing in an audit detail may carry mail content. The worker calls it at most once an hour (lib/platform/worker.ts).
import { inTransaction, type Queryable } from "./db";

/** How long the text of a received message is kept. */
export const MAIL_RETENTION_DAYS = 7;

export type PurgeCounts = {
  /** Expired evidence items deleted. */
  evidenceRefs: number;
  /** Replay items deleted with them (a replay item points at its evidence item). */
  replayItems: number;
  /** Stored messages whose text and attachment names were cleared. */
  mailsCleared: number;
};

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
       where r.evidence_id = e.id and r.agent_id = e.agent_id and e.expires_at <= $1`,
      [now],
    );
    const evidence = await tx.query("delete from evidence_refs where expires_at <= $1", [now]);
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
    return { evidenceRefs: evidence.rowCount ?? 0, replayItems: replay.rowCount ?? 0, mailsCleared: mails.rowCount ?? 0 };
  });
}
