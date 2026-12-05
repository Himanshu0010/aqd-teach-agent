// Forgetting everything (docs/platform/PERSONAL_LAYER.md, PR B): the owner's "forget everything" on the dashboard and `FORGET ALL`
// on WhatsApp. Both end up here, so they have one effect.
//
// What goes: the agent's memory (every state), its profile fields, the rolling summaries, the recalls of its skills (they hold the
// owner's answers), the whole conversation log, what the memory review and the summary stages kept of the owner's words in their
// attempts (`clearOwnerStageResults`), the memory reviews and summaries still queued, the numbering `MEMORY` showed, and the text of
// the owner's reminders (they are cancelled). What stays: skills, versions, activations, bindings, mail, decisions and the audit
// trail. Those are not what the agent remembers about the owner; they are what it does for them.
//
// `personal_agents.forgot_at` is set, and every write that comes from a turn that began before it is refused: a memory review
// whose model call was in flight when the owner forgot cannot save what it learned from words they have just asked to be forgotten
// (`applyMemory`, `setProfileField`), and no read after it sees an older turn or summary. The whole thing is one transaction under
// the lock every memory writer takes, so a write in flight either lands first and is cleared with the rest, or waits and is refused.
import { audit } from "../audit";
import { inTransaction, type Queryable } from "../db";
import { cancelJobs } from "../jobs";
import { clearOwnerStageResults } from "../retention";

export type ForgetCounts = {
  /** Memory entries, active and pending. */
  memories: number;
  profileFields: number;
  summaries: number;
  recalls: number;
  turns: number;
  /** Results of memory-review and summary attempts that were cleared. */
  stageResults: number;
  /** Reminders the owner had asked for that were cancelled. */
  reminders: number;
  /** Memory reviews and summaries that were still queued, and are cancelled. */
  jobs: number;
};

/**
 * Forgets what the agent remembers about its owner, in one transaction, and returns what it cleared. Running it again clears
 * nothing more (and moves `forgot_at` on). `actor` is who asked (`owner:<id>`, for the audit trail, which records counts only).
 */
export async function forgetEverything(db: Queryable, agentId: string, actor: string): Promise<ForgetCounts> {
  return inTransaction(db, async (tx) => {
    // The lock every writer of this agent's memory takes (and the one the update below takes anyway): a write in flight finishes first.
    await tx.query("select 1 from personal_agents where id = $1 for no key update", [agentId]);

    const memories = await tx.query("delete from agent_memories where agent_id = $1", [agentId]);
    const profile = await tx.query("delete from owner_profile_fields where agent_id = $1", [agentId]);
    const summaries = await tx.query("delete from owner_summaries where agent_id = $1", [agentId]);
    const recalls = await tx.query("delete from skill_recalls where agent_id = $1", [agentId]);
    const turns = await tx.query("delete from owner_turns where agent_id = $1", [agentId]);
    const stageResults = await clearOwnerStageResults(tx, { agentId });
    // Queued work that would only learn from, or summarise, what was just forgotten.
    const jobs = (await cancelJobs(tx, { kind: "memory.review", agentId })).length + (await cancelJobs(tx, { kind: "summary.roll", agentId })).length;
    // The numbering MEMORY showed, and a FORGET ALL that was waiting for its second message.
    await tx.query("update owner_settings set memory_listing = null, forget_requested_at = null where agent_id = $1", [agentId]);
    const reminders = await cancelRemindersOf(tx, agentId);

    // Last, and by the clock rather than the transaction's start: a turn that began before this instant (and is still being
    // written) is older than the forget, whichever commits first.
    await tx.query("update personal_agents set forgot_at = clock_timestamp() where id = $1", [agentId]);

    const counts: ForgetCounts = {
      memories: memories.rowCount ?? 0,
      profileFields: profile.rowCount ?? 0,
      summaries: summaries.rowCount ?? 0,
      recalls: recalls.rowCount ?? 0,
      turns: turns.rowCount ?? 0,
      stageResults,
      reminders,
      jobs,
    };
    // Counts only: nothing the owner said goes in an audit detail.
    await audit(tx, { agentId, actor, operation: "owner.forget", target: agentId, detail: { ...counts } });
    return counts;
  });
}

/**
 * Cancels the reminders the owner asked for and clears their text. Returns how many were still scheduled.
 *
 * TODO(PR D, schedules): `cancelOwnerReminders(db, agentId)` in `owner/reminders.ts` is the one place that knows how reminders are
 * kept. Once it exists, call it from here and delete this. Until then the rows are updated directly: the table is
 * `agent_schedules` (migration 004), the reminders are the rows of kind `reminder` made by the owner, and the note is the owner's
 * words, so it is cleared, not just the schedule stopped. A row is not deleted: a reminder that already fired has notices
 * that reference it.
 */
async function cancelRemindersOf(tx: Queryable, agentId: string): Promise<number> {
  const scheduled = await tx.query(
    `update agent_schedules set status = 'cancelled', next_run_at = null, note = null, source_turn_id = null, updated_at = now()
     where agent_id = $1 and created_by = 'owner' and kind = 'reminder' and status in ('active', 'paused')`,
    [agentId],
  );
  await tx.query("update agent_schedules set note = null where agent_id = $1 and created_by = 'owner' and kind = 'reminder' and note is not null", [agentId]);
  return scheduled.rowCount ?? 0;
}
