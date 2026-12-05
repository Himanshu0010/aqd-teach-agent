// The deterministic digest of what each skill did (docs/platform/PERSONAL_LAYER.md, `digest.ts`). No model: `buildDigestFacts`
// reads counts and a few facts from the database, and `renderDigest` turns them into plain text for WhatsApp or email.
//
// What it never carries: a mail body, or a link that came from mail. A message appears only as its subject (cut to 80
// characters, links and secrets taken out) and the sender's domain, never their address. The reason a message was held is
// read through the same formatter the Activity tab uses, so the owner reads the same sentence in both places.
//
// Everything is scoped to one agent. The digest says whether it has anything to say (`quiet`): the schedule that sends it
// stays silent on a day with no activity and nothing waiting.
import { describeReason } from "../../../app/components/agent/format";
import type { ActivationMode } from "../contracts";
import type { Queryable } from "../db";
import { cutText, scrub } from "./refusals";
import { formatLocalBrief } from "./time";
import { ownerZone } from "./profile";

/** The most characters of a digest by channel. */
export const DIGEST_LIMITS = { whatsapp: 1500, email: 4000 } as const;
/** The most held messages the digest names for a skill. */
export const MAX_REVIEW_ITEMS = 5;
const MAX_SUBJECT_CHARS = 80;
const MAX_TITLE_CHARS = 80;

export type DecisionCounts = { forward: number; review: number; skip: number };

export type DigestReviewItem = {
  /** When the decision was made (ISO). */
  at: string;
  /** The owner's local time ("Tue 14:05"). */
  local: string;
  mode: ActivationMode;
  /** The subject, cut to 80 characters, with links and secrets taken out. */
  subject: string;
  /** The sender's domain, never their address. */
  senderDomain: string;
  /** The stable reason code the decision recorded (`no_rule`, `live_check:paused`, ...). */
  reason: string;
};

export type DigestSkill = {
  id: string;
  title: string;
  /** The activation's mode now, or null when the skill has never been started. */
  mode: ActivationMode | null;
  version: number | null;
  /** Decisions made in live mode in the period, by action. */
  live: DecisionCounts;
  /** Decisions made in shadow mode in the period: what it would have done. */
  shadow: DecisionCounts;
  /** Every decision in the period. */
  total: number;
  /** Decisions whose reason is that no rule matched (the default row of the manual). */
  noRule: number;
  /** Forwards the platform tried in the period, by what happened to them. */
  effects: { sent: number; failed: number; unknown: number };
  /** Every decision in the period that put a message to review, and up to five of the newest. */
  reviewCount: number;
  review: DigestReviewItem[];
};

export type DigestFacts = {
  /** The owner's zone: the local times are in it. */
  zone: string;
  from: string;
  to: string;
  /** Email skills that have been started (or had decisions in the period), oldest first. */
  skills: DigestSkill[];
  /** Skills waiting on the owner: questions to answer, or a manual to review. */
  waiting: { id: string; title: string; state: "needs_answers" | "ready_for_review" }[];
  /** Skills that are paused. */
  paused: { id: string; title: string }[];
};

type SkillRow = { id: string; title: string; authoring_state: string; mode: ActivationMode | null; version_number: number | null };
type DecisionRow = {
  skill_id: string;
  live_forward: number; live_review: number; live_skip: number;
  shadow_forward: number; shadow_review: number; shadow_skip: number;
  total: number; no_rule: number; review_count: number;
};
type EffectRow = { skill_id: string; sent: number; failed: number; unknown: number };
type ReviewRow = { skill_id: string; created_at: Date; mode: ActivationMode; reason: string; subject: string | null; sender: string | null };

const URL_LIKE = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?/gi;

/** A subject as the digest shows it: one line, secrets removed, no link of any kind (a bare domain is a link to WhatsApp), at most 80 characters. */
export function plainSubject(subject: string | null | undefined): string {
  // A subject is at most 500 characters in a stored message; the bound keeps the passes below cheap for any input.
  const text = scrub((subject ?? "").slice(0, 500))
    .replace(URL_LIKE, "[link]")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(text);
  return chars.length > MAX_SUBJECT_CHARS ? `${chars.slice(0, MAX_SUBJECT_CHARS - 1).join("").trimEnd()}…` : text || "(no subject)";
}

/** The domain of a sender's address and nothing else; "unknown sender" when it has none. */
export function senderDomain(address: string | null | undefined): string {
  const text = address ?? "";
  const at = text.lastIndexOf("@");
  const domain = at < 0 ? "" : text.slice(at + 1).trim().toLowerCase();
  return /^[a-z0-9]([a-z0-9.-]{0,98}[a-z0-9])?$/.test(domain) ? domain : "unknown sender";
}

const cutTitle = (title: string): string => {
  const text = scrub(title).replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  return chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS - 1).join("").trimEnd()}…` : text;
};

/**
 * What each email skill of the agent did in `[from, to)`, and what is waiting on the owner now. Counts come from decisions
 * and outbox effects; a held message appears as its subject and sender's domain only.
 */
export async function buildDigestFacts(db: Queryable, agentId: string, period: { from: Date; to: Date }): Promise<DigestFacts> {
  const zone = await ownerZone(db, agentId);
  const [skills, decisions, effects, reviews] = await Promise.all([
    db.query<SkillRow>(
      `select s.id, s.title, s.authoring_state, a.mode, v.version as version_number
       from skills s
       left join activations a on a.skill_id = s.id and a.agent_id = s.agent_id
       left join skill_versions v on v.id = a.version_id and v.skill_id = s.id and v.agent_id = s.agent_id
       where s.agent_id = $1 and s.kind = 'email_triage'
       order by s.created_at, s.id`,
      [agentId],
    ),
    db.query<DecisionRow>(
      `select skill_id,
              count(*) filter (where mode = 'live' and action = 'forward')::int as live_forward,
              count(*) filter (where mode = 'live' and action = 'review')::int as live_review,
              count(*) filter (where mode = 'live' and action = 'skip')::int as live_skip,
              count(*) filter (where mode <> 'live' and action = 'forward')::int as shadow_forward,
              count(*) filter (where mode <> 'live' and action = 'review')::int as shadow_review,
              count(*) filter (where mode <> 'live' and action = 'skip')::int as shadow_skip,
              count(*)::int as total,
              count(*) filter (where reason = 'no_rule')::int as no_rule,
              count(*) filter (where action = 'review')::int as review_count
       from decisions where agent_id = $1 and created_at >= $2 and created_at < $3
       group by skill_id`,
      [agentId, period.from, period.to],
    ),
    db.query<EffectRow>(
      `select skill_id,
              count(*) filter (where status = 'sent')::int as sent,
              count(*) filter (where status = 'failed')::int as failed,
              count(*) filter (where status = 'unknown')::int as unknown
       from outbox_effects where agent_id = $1 and created_at >= $2 and created_at < $3
       group by skill_id`,
      [agentId, period.from, period.to],
    ),
    db.query<ReviewRow>(
      `select r.skill_id, r.created_at, r.mode, r.reason, e.mail ->> 'subject' as subject, e.mail -> 'from' ->> 'address' as sender
       from (
         select d.*, row_number() over (partition by d.skill_id order by d.created_at desc, d.id desc) as position
         from decisions d where d.agent_id = $1 and d.action = 'review' and d.created_at >= $2 and d.created_at < $3
       ) r
       join inbound_events e on e.id = r.event_id and e.agent_id = r.agent_id
       where r.position <= $4
       order by r.skill_id, r.created_at desc, r.id desc`,
      [agentId, period.from, period.to, MAX_REVIEW_ITEMS],
    ),
  ]);
  const decisionsOf = new Map(decisions.rows.map((row) => [row.skill_id, row] as const));
  const effectsOf = new Map(effects.rows.map((row) => [row.skill_id, row] as const));
  const reviewsOf = new Map<string, ReviewRow[]>();
  for (const row of reviews.rows) reviewsOf.set(row.skill_id, [...(reviewsOf.get(row.skill_id) ?? []), row]);

  const digestSkills: DigestSkill[] = [];
  for (const skill of skills.rows) {
    const d = decisionsOf.get(skill.id);
    const e = effectsOf.get(skill.id);
    // A skill that was never started and decided nothing has nothing to report.
    if (skill.mode === null && d === undefined && e === undefined) continue;
    digestSkills.push({
      id: skill.id,
      title: cutTitle(skill.title),
      mode: skill.mode,
      version: skill.version_number,
      live: { forward: d?.live_forward ?? 0, review: d?.live_review ?? 0, skip: d?.live_skip ?? 0 },
      shadow: { forward: d?.shadow_forward ?? 0, review: d?.shadow_review ?? 0, skip: d?.shadow_skip ?? 0 },
      total: d?.total ?? 0,
      noRule: d?.no_rule ?? 0,
      effects: { sent: e?.sent ?? 0, failed: e?.failed ?? 0, unknown: e?.unknown ?? 0 },
      reviewCount: d?.review_count ?? 0,
      review: (reviewsOf.get(skill.id) ?? []).map((row) => ({
        at: row.created_at.toISOString(),
        local: formatLocalBrief(row.created_at, zone),
        mode: row.mode,
        subject: plainSubject(row.subject),
        senderDomain: senderDomain(row.sender),
        reason: row.reason,
      })),
    });
  }
  return {
    zone,
    from: period.from.toISOString(),
    to: period.to.toISOString(),
    skills: digestSkills,
    waiting: skills.rows
      .filter((skill) => skill.authoring_state === "needs_answers" || skill.authoring_state === "ready_for_review")
      .map((skill) => ({ id: skill.id, title: cutTitle(skill.title), state: skill.authoring_state as "needs_answers" | "ready_for_review" })),
    paused: skills.rows.filter((skill) => skill.mode === "paused").map((skill) => ({ id: skill.id, title: cutTitle(skill.title) })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Rendering

export type RenderDigestOptions = {
  channel: "whatsapp" | "email";
  /** The owner's local day, as they read it ("Tue 10 Nov 2026"). */
  localDate: string;
  /** Where to open the dashboard. Only an https URL is used. */
  dashboardUrl?: string;
};

export type RenderedDigest = {
  subject: string;
  /** Plain text: no markup, no mail body, no link taken from mail. At most 1,500 characters for WhatsApp and 4,000 for email. */
  body: string;
  /** Nothing happened and nothing is waiting: the schedule that sends digests stays silent. */
  quiet: boolean;
};

const MODE_WORDS: Record<ActivationMode, string> = { live: "live", shadow: "shadow mode", paused: "paused" };
const LIVE_WORDS = { forward: "forwarded", review: "flagged for review", skip: "skipped" } as const;
const SHADOW_WORDS = { forward: "would be forwarded", review: "would be flagged for review", skip: "would be skipped" } as const;
const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

function countsLine(label: string, counts: DecisionCounts, words: Record<keyof DecisionCounts, string>): string | null {
  const parts = (["forward", "review", "skip"] as const).filter((action) => counts[action] > 0).map((action) => `${counts[action]} ${words[action]}`);
  return parts.length === 0 ? null : `${label}${parts.join(", ")}.`;
}

function skillLines(skill: DigestSkill, maxItems: number): string[] {
  const mode = skill.mode === null ? "not started" : MODE_WORDS[skill.mode];
  const lines = [`${skill.title} (${mode}${skill.version === null ? "" : `, version ${skill.version}`})`];
  const live = countsLine("Live: ", skill.live, LIVE_WORDS);
  const shadow = countsLine("Shadow mode, nothing was sent: ", skill.shadow, SHADOW_WORDS);
  if (live) lines.push(live);
  if (shadow) lines.push(shadow);
  if (skill.total === 0) lines.push("No mail was decided.");
  const { sent, failed, unknown } = skill.effects;
  if (sent + failed + unknown > 0) lines.push(`Forwards: ${sent} sent, ${failed} failed, ${unknown} outcome unknown.`);
  if (skill.noRule > 0) lines.push(`${skill.noRule} matched no rule.`);
  if (maxItems > 0 && skill.review.length > 0) {
    const live = skill.live.review > 0;
    lines.push(live ? `Held for you (${skill.reviewCount}):` : `Would have been held for you (${skill.reviewCount}):`);
    for (const item of skill.review.slice(0, maxItems)) {
      lines.push(`- "${item.subject}" from ${item.senderDomain}, ${item.local}: ${describeReason(item.reason)}${item.mode === "live" ? "" : " (shadow)"}`);
    }
    if (skill.reviewCount > Math.min(skill.review.length, maxItems)) lines.push(`- and ${skill.reviewCount - Math.min(skill.review.length, maxItems)} more in your dashboard.`);
  }
  return lines;
}

const WAITING_WORDS = { needs_answers: "needs your answers", ready_for_review: "is ready for your review" } as const;

/** Only an https URL without credentials: a digest never carries any other kind of link. */
function safeDashboardUrl(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : null;
  } catch {
    return null;
  }
}

const hasActivity = (skill: DigestSkill): boolean => skill.total > 0 || skill.effects.sent + skill.effects.failed + skill.effects.unknown > 0;

/**
 * The digest as plain text for a channel: what each skill did, what is held for the owner (a few subjects, with the sender's
 * domain and the local time), what waits on them and what is paused. `quiet` is true when no skill did anything and nothing
 * waits on the owner, so the schedule can stay silent. The text is cut to the channel's limit by dropping detail first (the
 * held messages, then skills), never by cutting a sentence in two unless nothing else is left.
 */
export function renderDigest(facts: DigestFacts, options: RenderDigestOptions): RenderedDigest {
  const limit = DIGEST_LIMITS[options.channel];
  const active = facts.skills.filter(hasActivity);
  const quiet = active.length === 0 && facts.waiting.length === 0;
  const subject = `Your agent's update for ${options.localDate}`;
  const url = safeDashboardUrl(options.dashboardUrl);

  const build = (maxItems: number, skillCount: number): string => {
    const blocks: string[][] = [[options.localDate]];
    if (quiet) blocks.push(["Nothing happened and nothing is waiting for you."]);
    for (const skill of active.slice(0, skillCount)) blocks.push(skillLines(skill, maxItems));
    if (active.length > skillCount) blocks.push([`And ${plural(active.length - skillCount, "more skill")} in your dashboard.`]);
    if (facts.waiting.length > 0) blocks.push(["Waiting on you:", ...facts.waiting.map((skill) => `- ${skill.title} ${WAITING_WORDS[skill.state]}.`)]);
    if (facts.paused.length > 0 && !quiet) blocks.push(["Paused:", ...facts.paused.map((skill) => `- ${skill.title}`)]);
    if (url !== null) blocks.push([`Open your dashboard: ${url}`]);
    return blocks.map((lines) => lines.join("\n")).join("\n\n");
  };

  let body = "";
  search: for (const skillCount of [active.length, ...(active.length > 3 ? [3, 1] : active.length > 1 ? [1] : [])]) {
    for (const maxItems of [MAX_REVIEW_ITEMS, 3, 1, 0]) {
      body = build(maxItems, skillCount);
      if (body.length <= limit) break search;
    }
  }
  // cutText never ends in half an emoji: a lone surrogate in a message to the owner is a broken character on their phone.
  if (body.length > limit) body = cutText(body, limit);
  return { subject, body, quiet };
}
