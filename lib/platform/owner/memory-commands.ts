// The owner's WhatsApp handles on what their agent remembers (docs/platform/PERSONAL_LAYER.md, PR B), registered in the command
// registry (commands.ts) so that `whatsappServer.respond` answers them by code before any model is asked:
//
//   MEMORY        the active entries, numbered, preferences first and then notes. The numbering is kept for a day.
//   FORGET <n>    removes entry n of the list MEMORY last showed.
//   FORGET ALL    erases everything the agent remembers about them, after asking for the same message again within two minutes.
//
// Only active entries are listed. A suggestion that is waiting for the owner (pending) is counted, never quoted: it holds what a
// model proposed and the owner never wrote, and the reply is kept in their conversation log, which later work reads.
//
// A remembered preference never stops the agent answering the current message, and a command is the whole message: "forget about
// the Acme invoice" is a message for the model, not FORGET.
import { isUuid } from "../contracts";
import { inTransaction, type Queryable } from "../db";
import { dashboardHomeUrl } from "../whatsapp";
import { commandText, registerOwnerCommand, type OwnerCommand } from "./commands";
import { forgetEverything, type ForgetCounts } from "./forget";
import { deleteMemory, listMemory, type MemoryEntry } from "./memory";
import { cutText } from "./refusals";

/** How long the numbers MEMORY showed stay valid for FORGET <n>. */
export const LISTING_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a first FORGET ALL waits for the second. */
export const FORGET_ALL_WINDOW_MS = 2 * 60 * 1000;

const EMPTY = "I don't have anything saved about you yet.";
/** How the reply to a FORGET <n> that went ahead begins (`logAs` tells it from a refusal by it). */
const FORGOT_PREFIX = "Forgot: ";
/** Forgetting one entry does not rewrite the conversation, and the owner is told so. */
export const FORGET_ONE_NOTE = "Earlier messages and my summary of them may still mention it. Send FORGET ALL to clear everything.";
const FAILED_LIST = "Send MEMORY first, so I can show you the numbered list, then send FORGET and the number.";

type Listing = { shownAt: string; ids: string[] };

function parseListing(value: unknown): Listing | null {
  if (typeof value !== "object" || value === null) return null;
  const { shownAt, ids } = value as { shownAt?: unknown; ids?: unknown };
  if (typeof shownAt !== "string" || Number.isNaN(Date.parse(shownAt)) || !Array.isArray(ids) || !ids.every((id) => typeof id === "string" && isUuid(id))) return null;
  return { shownAt, ids: ids as string[] };
}

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Saves what MEMORY showed (the ids, in order) and when, by the database's clock: an entry's `updated_at` is the database's too, so
 * "rewritten since it was shown" compares two times of one clock. Creates the owner's settings row at its defaults when there is none.
 */
async function saveListing(db: Queryable, agentId: string, ids: readonly string[]): Promise<void> {
  await db.query(
    `insert into owner_settings (agent_id, memory_listing) values ($1, jsonb_build_object('shownAt', clock_timestamp(), 'ids', $2::jsonb))
     on conflict (agent_id) do update set memory_listing = excluded.memory_listing`,
    [agentId, JSON.stringify(ids)],
  );
}

async function readListing(db: Queryable, agentId: string): Promise<Listing | null> {
  const { rows } = await db.query<{ memory_listing: unknown }>("select memory_listing from owner_settings where agent_id = $1", [agentId]);
  return parseListing(rows[0]?.memory_listing);
}

const dashboardHint = (): string => {
  const url = dashboardHomeUrl();
  return url ? ` See and edit all of it in the Memory tab of your dashboard: ${url}` : " See and edit all of it in the Memory tab of your dashboard.";
};

/** The suggestions waiting for the owner, as a count: their text is never shown here. */
const waitingLine = (pending: number): string => (pending === 0 ? "" : `\n\n${plural(pending, "suggestion")} ${pending === 1 ? "is" : "are"} waiting for you to confirm on the dashboard.`);

export const memoryCommand: OwnerCommand = {
  name: "memory",
  match: (text) => text === "MEMORY",
  help: "MEMORY: show what I remember about you, numbered.",
  // The list is a view of the entries: the log keeps that it was shown, not a second copy of them that a later forget would leave behind.
  logAs: "[memory list shown]",
  async run({ db, agent }) {
    const all = await listMemory(db, agent.id);
    const entries = all.filter((entry) => entry.state === "active");
    const pending = all.length - entries.length;
    if (entries.length === 0) return `${EMPTY}${waitingLine(pending)}`;
    await saveListing(db, agent.id, entries.map((entry) => entry.id));
    const lines: string[] = ["This is what I remember about you:"];
    let number = 0;
    for (const [target, title] of [["preferences", "Preferences"], ["notes", "Notes"]] as const) {
      const of = entries.filter((entry) => entry.target === target);
      if (of.length === 0) continue;
      lines.push("", `${title}:`);
      for (const entry of of) lines.push(`${++number}. ${oneLine(entry.text)}`);
    }
    lines.push("", `Send FORGET and a number to remove one, or FORGET ALL to clear everything I know about you.${dashboardHint()}`);
    return lines.join("\n") + waitingLine(pending);
  },
};

/** Whether the list the owner was shown differs from what is saved now by something other than what they removed from it. */
function listChanged(listing: Listing, current: readonly MemoryEntry[]): boolean {
  const shown = new Set(listing.ids);
  const shownAt = Date.parse(listing.shownAt);
  return current.some((entry) => !shown.has(entry.id) || entry.updatedAt.getTime() > shownAt);
}

export const forgetOneCommand: OwnerCommand = {
  name: "forget-one",
  match: (text) => /^FORGET \d{1,3}$/.test(text),
  help: "FORGET <number>: remove one thing I remember (the numbers are in MEMORY).",
  // The reply quotes the entry that was removed; the log says which entry went, never what it said. A refusal quotes nothing and is kept as it is.
  logAs: ({ text, reply }) => (reply.startsWith(FORGOT_PREFIX) ? `[forgot entry ${Number(/^FORGET (\d+)$/.exec(commandText(text))?.[1])}]` : undefined),
  async run({ db, agent, text, now }) {
    const number = Number(/^FORGET (\d+)$/.exec(commandText(text))?.[1]);
    return inTransaction(db, async (tx) => {
      // Serialised with the writers of this agent's memory, so the entry cannot be rewritten between the check and the delete.
      await tx.query("select 1 from personal_agents where id = $1 for no key update", [agent.id]);
      const listing = await readListing(tx, agent.id);
      if (listing === null || now.getTime() - Date.parse(listing.shownAt) > LISTING_TTL_MS) return FAILED_LIST;
      if (!Number.isInteger(number) || number < 1 || number > listing.ids.length) return `There is no entry ${Number.isInteger(number) ? number : "like that"} in the list I showed you. Send MEMORY to see it again.`;
      const current = await listMemory(tx, agent.id, { state: "active" });
      const entry = current.find((candidate) => candidate.id === listing.ids[number - 1]);
      // Gone, or rewritten since it was shown: the number no longer means what the owner saw, so nothing is removed.
      if (!entry || entry.updatedAt.getTime() > Date.parse(listing.shownAt)) return "That entry has changed since I showed you the list, so I did not remove anything. Send MEMORY to see the list as it is now.";
      await deleteMemory(tx, agent.id, entry.id);
      const left = current.filter((candidate) => candidate.id !== entry.id);
      const changed = listChanged(listing, left);
      return [
        `${FORGOT_PREFIX}${cutText(oneLine(entry.text), 160)}`,
        changed ? "The list has changed since I showed it, so send MEMORY again before you forget another." : left.length === 0 ? "I have nothing saved about you now." : `${plural(left.length, "entry", "entries")} left.`,
        // The conversation is left as it is (the clerk's choice too): what was said before still stands in the history and in the summary of it.
        FORGET_ONE_NOTE,
      ].join("\n");
    });
  },
};

/** What was cleared, in a sentence the owner can read. Only the parts that were not empty. */
export function forgetReply(counts: ForgetCounts): string {
  const parts = [
    counts.memories > 0 && `${plural(counts.memories, "thing")} I had saved`,
    counts.profileFields > 0 && `${plural(counts.profileFields, "detail")} about you`,
    counts.summaries > 0 && `${plural(counts.summaries, "summary", "summaries")} of our conversations`,
    counts.turns > 0 && `${plural(counts.turns, "message")} of our history`,
    counts.reminders > 0 && `${plural(counts.reminders, "reminder")} (cancelled)`,
    counts.notices > 0 && `${plural(counts.notices, "message")} I had ready to send you (stopped)`,
  ].filter((part): part is string => part !== false);
  const cleared = parts.length === 0 ? "I had nothing saved about you." : `I cleared ${parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`}.`;
  return `Done. ${cleared} From here I remember only what you tell me next. Your skills, approvals and activity record are untouched.`;
}

export const forgetAllCommand: OwnerCommand = {
  name: "forget-all",
  match: (text) => text === "FORGET ALL",
  help: "FORGET ALL: erase everything I remember about you (I ask you to send it twice).",
  async run({ db, agent, now }) {
    // The second message within the window claims the first one's request, once: two copies cannot both go ahead.
    const claimed = await db.query(
      `update owner_settings set forget_requested_at = null
       where agent_id = $1 and forget_requested_at is not null
         and forget_requested_at <= $2::timestamptz and forget_requested_at >= $2::timestamptz - $3 * interval '1 millisecond'`,
      [agent.id, now, FORGET_ALL_WINDOW_MS],
    );
    if (claimed.rowCount === 1) return forgetReply(await forgetEverything(db, agent.id, `whatsapp:${agent.ownerId}`));
    await db.query(
      `insert into owner_settings (agent_id, forget_requested_at) values ($1, $2)
       on conflict (agent_id) do update set forget_requested_at = excluded.forget_requested_at`,
      [agent.id, now],
    );
    return "This erases everything I remember about you: what I have saved, your profile details, my summaries and our message history. Your skills, approvals and activity record stay. To go ahead, send FORGET ALL again within 2 minutes.";
  },
};

registerOwnerCommand(memoryCommand);
registerOwnerCommand(forgetOneCommand);
registerOwnerCommand(forgetAllCommand);
