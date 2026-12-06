// What each kind of schedule says when it runs (docs/platform/PERSONAL_LAYER.md, "The `schedule.run` handler", step 1). No model:
// every sentence is built in code from counts and a few facts the platform holds, so what the owner is told cannot be talked into
// anything by the mail it describes. A builder returns nothing when there is nothing worth saying, and the schedule then stays
// silent and records nothing.
//
// - daily digest and weekly review: the digest of owner/digest.ts (the weekly one over seven days with its weekly view, which adds the rules
//   that decided nothing, where the mail that matched no rule came from and a suggestion line, and only when there was activity);
// - review reminder: the messages the agent put to review in the last 24 hours that the morning digest did not already list
//   (those decided after it was made, or in the last day when no digest was sent), by subject, sender's domain and reason;
// - shadow check: a nudge for each skill that has run in shadow mode for three days with ten decisions and was not nudged in
//   the last three days, as a link to look at it, never an action. Which skills are ready is the digest's own `shadowReadiness`, the
//   facts the Today card and the weekly review show, so the card and the nudge never disagree;
// - reminder: "Reminder: {note}", the note being the owner's own words, kept as data.
//
// A message never carries a mail body, an address of a sender, or a link taken from mail. Links are the dashboard's own, and only
// when AQD_PUBLIC_URL is a secure URL.
import { describeReason } from "../../../app/components/agent/format";
import type { Queryable } from "../db";
import { dashboardHomeUrl } from "../whatsapp";
import { buildDigestFacts, DIGEST_LIMITS, renderDigest, shadowReadiness, skillLink, type DigestSkill } from "./digest";
import { cleanText, cutText, scrub } from "./refusals";
import { formatLocal, formatLocalDate, nextOccurrence, type Recurrence } from "./time";

export type ContentKind = "daily_digest" | "weekly_review" | "review_reminder" | "shadow_check" | "reminder";

export type ContentContext = {
  db: Queryable;
  agentId: string;
  /** The schedule being run, so a digest can leave out its own occurrence's notice when a run is repeated. */
  scheduleId?: string;
  kind: ContentKind;
  /** The note of a reminder. */
  note: string | null;
  /** The moment the schedule was due, which is what the digest period and a reminder's lateness count from. */
  occurrence: Date;
  now: Date;
  zone: string;
  /** The recurrence of the schedule, for the period of a digest (null for a one-off). */
  recurrence: Recurrence | null;
  channel: "whatsapp" | "email";
};

export type NoticeContent = {
  /** Added to the occurrence's dedupe key: empty when the occurrence says one thing, the skill id when it says one thing per skill. */
  suffix: string;
  subject: string;
  body: string;
};

const DAY_MS = 24 * 60 * 60_000;
/** A shadow skill is nudged after this long in shadow mode and this many decisions, and not again for this long. */
export const SHADOW_NUDGE_AFTER_DAYS = 3;
export const SHADOW_NUDGE_MIN_DECISIONS = 10;
/** The most skills one occurrence nudges about, so a deployment with many skills is not sent a wall of messages. */
const MAX_NUDGES_PER_RUN = 3;
/** A one-off reminder that comes this late says when it was due. */
const LATE_REMINDER_MS = 15 * 60_000;
const MAX_SKILL_TITLE = 80;

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;
const oneLine = (text: string, max: number): string => cutText(scrub(text).replace(/\s+/g, " ").trim(), max);
const hasActivity = (skill: DigestSkill): boolean => skill.total > 0 || skill.effects.sent + skill.effects.failed + skill.effects.unknown > 0;

/** The last time the recurrence fired before `before`, or null. Walks forward from a little over a week earlier. */
export function previousOccurrence(recurrence: Recurrence, before: Date, zone: string): Date | null {
  let cursor = new Date(before.getTime() - 9 * DAY_MS);
  let previous: Date | null = null;
  for (let step = 0; step < 12; step++) {
    const next = nextOccurrence(recurrence, cursor, zone);
    if (next.getTime() >= before.getTime()) break;
    previous = next;
    cursor = next;
  }
  return previous;
}

/** What the schedule says now, as one notice (or several for a shadow check), or nothing when there is nothing to say. */
export async function buildScheduleContent(context: ContentContext): Promise<NoticeContent[]> {
  switch (context.kind) {
    case "daily_digest":
      return dailyDigest(context);
    case "weekly_review":
      return weeklyReview(context);
    case "review_reminder":
      return reviewReminder(context);
    case "shadow_check":
      return shadowCheck(context);
    case "reminder":
      // A reminder whose words were taken out (the owner forgot, or cancelled it) has nothing to say.
      return context.note === null ? [] : [reminderContent(context)];
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Digests

/**
 * Where the previous daily digest's period ended: the moment it was made (a digest covers up to the moment it is built, which is also
 * when its notice is recorded). Only a digest that reached the owner or may have (not a suppressed or failed one, which said nothing to
 * them) and only a scheduled one: "send today's digest now" is the owner looking, not a period that was reported. Not this occurrence's
 * own notice, which a run that is repeated finds already recorded. Null when there is none within `floor`.
 */
async function lastDigestPeriodEnd(context: ContentContext, floor: Date): Promise<Date | null> {
  const own = context.scheduleId === undefined ? null : `${context.scheduleId}:${context.occurrence.toISOString()}`;
  const { rows } = await context.db.query<{ at: Date | null }>(
    `select max(created_at) as at from owner_notices
     where agent_id = $1 and kind = 'daily_digest' and not starts_with(dedupe_key, 'digest_now:') and status in ('sent', 'unknown', 'queued', 'sending')
       and created_at > $2 and created_at <= $3 and ($4::text is null or dedupe_key <> $4)`,
    [context.agentId, floor, context.now, own],
  );
  return rows[0]?.at ?? null;
}

async function dailyDigest(context: ContentContext): Promise<NoticeContent[]> {
  const { now, zone, occurrence } = context;
  const floor = new Date(now.getTime() - 8 * DAY_MS);
  // From where the digest before this one ended, so nothing it covered is counted again however late it was made (a worker that was down,
  // or an occurrence held until quiet hours end: its period ran to the moment it was made, not to the time it was due) and Monday's
  // covers the weekend. With none, from the previous occurrence of the series. Never further back than eight days.
  const ended = await lastDigestPeriodEnd(context, floor);
  const previous = context.recurrence === null ? null : previousOccurrence(context.recurrence, occurrence, zone);
  const from = new Date(Math.max(ended?.getTime() ?? previous?.getTime() ?? occurrence.getTime() - DAY_MS, floor.getTime()));
  const facts = await buildDigestFacts(context.db, context.agentId, { from, to: now });
  const rendered = renderDigest(facts, { channel: context.channel, localDate: formatLocalDate(now, zone), ...dashboard() });
  return rendered.quiet ? [] : [{ suffix: "", subject: rendered.subject, body: rendered.body }];
}

async function weeklyReview(context: ContentContext): Promise<NoticeContent[]> {
  const { now, zone } = context;
  // The weekly view, so that the review carries what the Today card's week shows: the rules that decided no message, the senders of the
  // mail that matched no rule, the suggestion that links to the skill, and how long each shadow skill has been shadowing.
  const facts = await buildDigestFacts(context.db, context.agentId, { from: new Date(now.getTime() - 7 * DAY_MS), to: now }, { weekly: true });
  // A week of nothing is not worth a message, even when a skill is waiting on the owner (the daily digest says that).
  if (!facts.skills.some(hasActivity)) return [];
  const week = `Week to ${formatLocalDate(now, zone)}`;
  const rendered = renderDigest(facts, { channel: context.channel, localDate: week, ...dashboard() });
  return [{ suffix: "", subject: `Your agent's week to ${formatLocalDate(now, zone)}`, body: rendered.body }];
}

const dashboard = (): { dashboardUrl?: string } => {
  const url = dashboardHomeUrl();
  return url === undefined ? {} : { dashboardUrl: url };
};

// ---------------------------------------------------------------------------------------------------------------
// Review reminder

/** When the last morning digest that reached (or may have reached) the owner was made, within the last day. */
async function lastDigestAt(db: Queryable, agentId: string, now: Date): Promise<Date | null> {
  const { rows } = await db.query<{ at: Date | null }>(
    `select max(created_at) as at from owner_notices
     where agent_id = $1 and kind = 'daily_digest' and status in ('sent', 'unknown', 'queued', 'sending') and created_at > $2 and created_at <= $3`,
    [agentId, new Date(now.getTime() - DAY_MS), now],
  );
  return rows[0]?.at ?? null;
}

async function reviewReminder(context: ContentContext): Promise<NoticeContent[]> {
  const { now } = context;
  // What the digest listed was decided before it was made, so only what came after (or the whole day, without one) is news.
  const from = (await lastDigestAt(context.db, context.agentId, now)) ?? new Date(now.getTime() - DAY_MS);
  const facts = await buildDigestFacts(context.db, context.agentId, { from, to: now });
  const held = facts.skills.filter((skill) => skill.reviewCount > 0);
  if (held.length === 0) return [];
  return [{ suffix: "", subject: "Mail is waiting for your review", body: reviewReminderText(held, context.channel) }];
}

/** The review reminder as plain text: how many, then each skill's newest few (subject, sender's domain, local time, the reason in words). Exported for tests. */
export function reviewReminderText(skills: readonly DigestSkill[], channel: "whatsapp" | "email"): string {
  const live = skills.reduce((sum, skill) => sum + skill.live.review, 0);
  const shadow = skills.reduce((sum, skill) => sum + skill.shadow.review, 0);
  const lines: string[] = [];
  if (live > 0) {
    lines.push(`${plural(live, "message")} held for your review since the last update.`);
    if (shadow > 0) lines.push(`${plural(shadow, "more message")} would have been held by skills in shadow mode (nothing was held).`);
  } else {
    lines.push(`Shadow mode: ${plural(shadow, "message")} would have been held for your review. Nothing was held.`);
  }
  for (const skill of skills) {
    lines.push("", `${oneLine(skill.title, MAX_SKILL_TITLE)}:`);
    for (const item of skill.review.slice(0, 3)) {
      lines.push(`- "${item.subject}" from ${item.senderDomain}, ${item.local}: ${describeReason(item.reason)}${item.mode === "live" ? "" : " (shadow)"}`);
    }
    const shown = Math.min(skill.review.length, 3);
    if (skill.reviewCount > shown) lines.push(`- and ${skill.reviewCount - shown} more in your dashboard.`);
  }
  const url = dashboardHomeUrl();
  if (url !== undefined) lines.push("", `Open your dashboard: ${url}`);
  return cutText(lines.join("\n"), DIGEST_LIMITS[channel]);
}

// ---------------------------------------------------------------------------------------------------------------
// Shadow check

async function shadowCheck(context: ContentContext): Promise<NoticeContent[]> {
  const { db, agentId, now } = context;
  // Which skills have shadowed long enough, and decided enough, is read by the digest's own `shadowReadiness` (the stretch since the
  // skill's mode or version last changed, and the shadow decisions of that version since), not by a query of this file's own: the
  // Today card and the weekly review show the same facts, and a nudge must never say "ready" about a skill they say is not.
  const ready = (await shadowReadiness(db, agentId, now))
    .filter((skill) => skill.days >= SHADOW_NUDGE_AFTER_DAYS && skill.decisions >= SHADOW_NUDGE_MIN_DECISIONS)
    // The skill with the most to look at first. The sort is stable, so equal counts keep the oldest skill first.
    .sort((a, b) => b.decisions - a.decisions);
  if (ready.length === 0) return [];
  // The ledger of nudges is the notices themselves: one per skill, keyed by the skill's id at the end of its dedupe key.
  const nudged = await db.query<{ skill_id: string }>(
    `select right(dedupe_key, 36) as skill_id from owner_notices
     where agent_id = $1 and kind = 'shadow_check' and status in ('queued', 'sending', 'sent', 'unknown') and created_at > $2`,
    [agentId, new Date(now.getTime() - SHADOW_NUDGE_AFTER_DAYS * DAY_MS)],
  );
  const recently = new Set(nudged.rows.map((row) => row.skill_id));
  return ready
    .filter((skill) => !recently.has(skill.skillId))
    .slice(0, MAX_NUDGES_PER_RUN)
    .map((skill) => {
      const share = Math.round((skill.reviewShare ?? 0) * 100);
      // The email skill's own page (`?email=`, which the home page opens), never a link taken from mail and never an action.
      const link = skillLink(dashboardHomeUrl() ?? null, skill.skillId) ?? dashboardHomeUrl();
      const body = [
        `${oneLine(skill.title, MAX_SKILL_TITLE)} has been in shadow mode for ${plural(skill.days, "day")} and has looked at ${plural(skill.decisions, "message")}. ${share}% of them would have been held for you.`,
        "In shadow mode it only logs what it would do and sends nothing. If you are happy with what it would have done, you can switch it to live yourself in your dashboard.",
        ...(link === undefined ? [] : [`Take a look: ${link}`]),
      ].join("\n");
      return { suffix: `:${skill.skillId}`, subject: `${oneLine(skill.title, MAX_SKILL_TITLE)} may be ready to go live`, body };
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Reminders

/** "Reminder: {note}". The note is the owner's own words, kept as data: scrubbed again, and one line. A one-off that comes much later than it was due says so. */
export function reminderContent(context: Pick<ContentContext, "note" | "occurrence" | "now" | "zone" | "recurrence">): NoticeContent {
  const note = oneLine(cleanText(context.note ?? ""), 500) || "(no note)";
  const late = context.recurrence === null && context.now.getTime() - context.occurrence.getTime() > LATE_REMINDER_MS;
  const when = late ? ` (it was due ${formatLocal(context.occurrence, context.zone)})` : "";
  return { suffix: "", subject: "A reminder from your agent", body: `Reminder: ${note}${when}` };
}
