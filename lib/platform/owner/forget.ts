// Forgetting everything (docs/platform/PERSONAL_LAYER.md, PR B): the owner's "forget everything" on the dashboard and `FORGET ALL`
// on WhatsApp. Both end up here, so they have one effect.
//
// What goes: the agent's memory (every state), its profile fields, the rolling summaries, the recalls of its skills (they hold the
// owner's answers), the whole conversation log, what the memory review and the summary stages kept of the owner's words in their
// attempts (`clearOwnerStageResults`), the memory reviews and summaries still queued, the numbering `MEMORY` showed, and the text of
// the owner's reminders (they are cancelled), and the messages the agent had made for the owner but not yet delivered (stopped, so
// a reminder or digest that was queued before the forget does not arrive after it). What stays: skills, versions, activations,
// bindings, mail, decisions and the audit trail. Those are not what the agent remembers about the owner; they are what it does for them.
//
// `personal_agents.forgot_at` is set, and every write that comes from a turn that began before it is refused: a memory review
// whose model call was in flight when the owner forgot cannot save what it learned from words they have just asked to be forgotten
// (`applyMemory`, `setProfileField`), and no read after it sees an older turn or summary. The whole thing is one transaction under
// the lock every memory writer takes, so a write in flight either lands first and is cleared with the rest, or waits and is refused.
import { log } from "../../log";
import { audit } from "../audit";
import { inTransaction, type Queryable } from "../db";
import { cancelJobs } from "../jobs";
import { clearOwnerStageResults } from "../retention";
import { CODE_REMOVED } from "./notices";
import { ownerZone, retimeIfZoneChanged } from "./profile";
import { cancelOwnerReminders, FORGOTTEN_REMINDER_BODY } from "./reminders";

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
  /** Notices that were queued or being sent, and are stopped. */
  notices: number;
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

    const zoneBefore = await ownerZone(tx, agentId);
    const memories = await tx.query("delete from agent_memories where agent_id = $1", [agentId]);
    const profile = await tx.query("delete from owner_profile_fields where agent_id = $1", [agentId]);
    // The profile held the owner's zone; without it they are read in the deployment's default, and the schedules follow (profile.ts).
    await retimeIfZoneChanged(tx, agentId, zoneBefore);
    const summaries = await tx.query("delete from owner_summaries where agent_id = $1", [agentId]);
    const recalls = await tx.query("delete from skill_recalls where agent_id = $1", [agentId]);
    const turns = await tx.query("delete from owner_turns where agent_id = $1", [agentId]);
    const stageResults = await clearOwnerStageResults(tx, { agentId });
    // Queued work that would only learn from, or summarise, what was just forgotten.
    const jobs = (await cancelJobs(tx, { kind: "memory.review", agentId })).length + (await cancelJobs(tx, { kind: "summary.roll", agentId })).length;
    // The numbering MEMORY showed, and a FORGET ALL that was waiting for its second message.
    await tx.query("update owner_settings set memory_listing = null, forget_requested_at = null where agent_id = $1", [agentId]);
    // The notices first, so that a reminder that was already made and not yet said is stopped as `forgotten` (and not as a cancelled
    // reminder), and then the reminders themselves: cancelOwnerReminders owns how a reminder is kept, stopped and cleared.
    const notices = await stopOwnerNotices(tx, agentId);
    const reminders = await cancelOwnerReminders(tx, agentId);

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
      notices,
      jobs,
    };
    // Counts only: nothing the owner said goes in an audit detail, or in the log line (the counts per table of what was cleared).
    await audit(tx, { agentId, actor, operation: "owner.forget", target: agentId, detail: { ...counts } });
    log.info("owner.forgot", { agentId, via: actor.split(":", 1)[0], ...counts });
    return counts;
  });
}

/**
 * Stops what the agent was about to say to the owner and takes the owner's words out of what it already said. The notice ledger keeps
 * 90 days, and a reminder notice is the owner's own note: a forget must not leave it there.
 *
 * - A notice that is `queued` (a bot that is not running, an email held by the outbound stop) or `sending` (claimed, not yet answered)
 *   becomes `suppressed` with the reason `forgotten`, so it is not delivered after the forget. A `sending` one is only as stopped as the
 *   claim allows: the bot that holds it may still send it, and its answer is then refused; the ledger no longer says what it was. A
 *   verification code goes with it (a code is never kept once its message is no longer waiting).
 * - Every reminder notice of the agent, whatever its status, has its body replaced by a marker. The body must stay non-empty (a
 *   check constraint), and it says nothing the owner wrote.
 *
 * Returns how many notices were stopped.
 */
async function stopOwnerNotices(tx: Queryable, agentId: string): Promise<number> {
  const stopped = await tx.query(
    `update owner_notices
     set status = 'suppressed', last_error = 'forgotten', lease_until = null,
         body = case when kind = 'email_code' then $2 when kind = 'reminder' then $3 else body end,
         updated_at = clock_timestamp()
     where agent_id = $1 and status in ('queued', 'sending')`,
    [agentId, CODE_REMOVED, FORGOTTEN_REMINDER_BODY],
  );
  await tx.query("update owner_notices set body = $2 where agent_id = $1 and kind = 'reminder' and body <> $2", [agentId, FORGOTTEN_REMINDER_BODY]);
  return stopped.rowCount ?? 0;
}
