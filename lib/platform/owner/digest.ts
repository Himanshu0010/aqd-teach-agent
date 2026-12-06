// The deterministic digest of what each skill did (docs/platform/PERSONAL_LAYER.md, `digest.ts`). No model: `buildDigestFacts`
// reads counts and a few facts from the database, and `renderDigest` turns them into plain text for WhatsApp or email.
//
// What it never carries: a mail body, or a link that came from mail. A message appears only as its subject (cut to 80
// characters, links and secrets taken out) and the sender's domain, never their address. The reason a message was held is
// read through the same formatter the Activity tab uses, so the owner reads the same sentence in both places.
//
// Everything is scoped to one agent. The digest says whether it has anything to say (`quiet`): the schedule that sends it
// stays silent on a day with no activity and nothing waiting.
//
// The weekly view (PR C) adds to the same facts and the same text, on request (`buildDigestFacts(..., {weekly: true})`): the
// rules of the running version that decided nothing, the senders of the most "no rule matched" mail, a suggestion line that
// links to the skill, and how long each shadow skill has been shadowing, with how many decisions and what share was held. All
// of it is counted by the database and worded by code: no model writes any of it, and nothing here sends anything.
import * as v from "valibot";
import { describeReason, ruleName } from "../../../app/components/agent/format";
import { isUuid, KebabId, type ActivationMode, type DecisionAction } from "../contracts";
import type { Queryable } from "../db";
import { heldHeading } from "./held-heading";
import { cutText, scrub } from "./refusals";
import { formatLocalBrief, formatLocalDate, localParts, wallTimeToInstant } from "./time";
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

/** A rule of the manual that is running, as the weekly view names it: its id (kebab case, written by the research stage) and what it does. */
export type WeeklyRule = { id: string; action: DecisionAction };

/** A sender's domain (the same rule as `senderDomain`) and how many "no rule matched" messages came from it. */
export type NoRuleDomain = { domain: string; count: number };

/** What the weekly view says about one skill. A skill with nothing to say is left out. */
export type WeeklySkill = {
  id: string;
  title: string;
  /**
   * Rules of the version now running that decided no message in the period: never the deciding rule of a decision and never
   * named in a tie (a decision records only those; a rule that matched and lost on priority leaves no trace). Measured only when
   * the skill has run this version in this mode for the whole period and decided something in it, since a quiet week or a
   * skill that started on Wednesday would otherwise list every rule. Empty when not measured.
   */
  unusedRules: WeeklyRule[];
  /** How many rules the running version has, so "2 of 5" can be said. 0 when not measured. */
  ruleCount: number;
  /** Where the most "no rule matched" mail came from: at most three domains, most first. */
  noRuleDomains: NoRuleDomain[];
};

/** A line for the owner that points at one skill. Deterministic: the same counts always make the same line. */
export type DigestSuggestion = {
  skillId: string;
  title: string;
  /** `no_rule_domain`: one sender's mail keeps matching no rule. `no_rule`: mail matches no rule and no one sender stands out. */
  kind: "no_rule_domain" | "no_rule";
  /** How many messages the line is about. */
  count: number;
  /** The sender's domain for `no_rule_domain`, else null. */
  domain: string | null;
  /** The sentence, without the skill's name or link ("12 messages from newvendor.test matched no rule. Revise the manual?"). */
  text: string;
};

/** How long a shadow skill has been shadowing, and what it has decided since. Facts only: whether to go live is the owner's call. */
export type ShadowReadiness = {
  skillId: string;
  title: string;
  /** The approved version the skill shadows. */
  version: number;
  /** When the skill began shadowing this version (ISO). A change of mode or version starts it again; saving a setting does not. */
  since: string;
  /** Whole days from `since` to the end of the period. */
  days: number;
  /** Decisions made in shadow mode since then, and how many of them were held for review. */
  decisions: number;
  review: number;
  /** `review` over `decisions` (0 to 1), or null before any decision. */
  reviewShare: number | null;
};

export type WeeklyFacts = {
  skills: WeeklySkill[];
  /** At most three, the ones about the most messages first. */
  suggestions: DigestSuggestion[];
  /** Every skill in shadow mode now, oldest first. */
  shadow: ShadowReadiness[];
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
  /** The weekly view's additions. Present only when `buildDigestFacts` was asked for them. */
  weekly?: WeeklyFacts;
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
 * and outbox effects; a held message appears as its subject and sender's domain only. With `weekly`, the facts also carry the
 * weekly view's additions (`facts.weekly`); without it they have none, and the facts are exactly what the daily digest reads.
 */
export async function buildDigestFacts(
  db: Queryable,
  agentId: string,
  period: { from: Date; to: Date },
  options: { weekly?: boolean } = {},
): Promise<DigestFacts> {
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
  const facts: DigestFacts = {
    zone,
    from: period.from.toISOString(),
    to: period.to.toISOString(),
    skills: digestSkills,
    waiting: skills.rows
      .filter((skill) => skill.authoring_state === "needs_answers" || skill.authoring_state === "ready_for_review")
      .map((skill) => ({ id: skill.id, title: cutTitle(skill.title), state: skill.authoring_state as "needs_answers" | "ready_for_review" })),
    paused: skills.rows.filter((skill) => skill.mode === "paused").map((skill) => ({ id: skill.id, title: cutTitle(skill.title) })),
  };
  if (options.weekly === true) facts.weekly = await buildWeeklyFacts(db, agentId, period, digestSkills);
  return facts;
}

// ---------------------------------------------------------------------------------------------------------------
// The weekly view's facts

/** The fewest "no rule matched" messages a suggestion is made for: a message or two is noise, not a gap in the manual. */
export const MIN_SUGGESTION_MESSAGES = 5;
/** The most suggestions a digest carries. */
export const MAX_SUGGESTIONS = 3;
/** The most domains named for a skill's "no rule matched" mail. */
export const MAX_NO_RULE_DOMAINS = 3;
const DAY_MS = 86_400_000;
const UNKNOWN_SENDER = "unknown sender";

/**
 * The stretch a skill has been running its current version in its current mode: when it began (a change of mode or version; a
 * changed daily limit or recipient list does not start it again) and the manual's rules. It is read from the audit trail of the
 * activation, which records every change with the mode and version before it; a skill whose trail is missing falls back to the
 * activation's own last change.
 */
const STRETCH_SQL = `
  stretch as (
    select a.skill_id, a.version_id, a.mode, s.title, s.created_at as skill_created_at, v.version as version_number, v.manual -> 'rules' as rules,
           coalesce(
             (select max(e.created_at) from audit_events e
              where e.agent_id = a.agent_id and e.operation = 'activation.set' and e.target = a.skill_id::text
                and e.detail ->> 'mode' = a.mode and e.detail ->> 'versionId' = a.version_id::text
                and (coalesce(jsonb_typeof(e.detail -> 'previous'), 'null') <> 'object'
                     or e.detail -> 'previous' ->> 'mode' is distinct from a.mode
                     or e.detail -> 'previous' ->> 'versionId' is distinct from a.version_id::text)),
             a.updated_at) as since
    from activations a
    join skills s on s.id = a.skill_id and s.agent_id = a.agent_id
    join skill_versions v on v.id = a.version_id and v.skill_id = a.skill_id and v.agent_id = a.agent_id
    where a.agent_id = $1 and s.kind = 'email_triage' and a.mode in ('shadow', 'live')
  )`;

type ReadinessRow = { skill_id: string; title: string; version_number: number; since: Date; decisions: number; review: number };

/**
 * Every skill of the agent that is in shadow mode now: how long it has been shadowing this version, how many decisions it has
 * made since, and how many of them were held for review. `at` is the end of the stretch to measure (now, or the end of the
 * digest's period). Counts only: this is what the owner reads before choosing to go live, and what a nudge to do so is based on.
 */
export async function shadowReadiness(db: Queryable, agentId: string, at: Date): Promise<ShadowReadiness[]> {
  const { rows } = await db.query<ReadinessRow>(
    `with ${STRETCH_SQL}
     select st.skill_id, st.title, st.version_number, st.since,
            count(d.id)::int as decisions, (count(d.id) filter (where d.action = 'review'))::int as review
     from stretch st
     left join decisions d on d.agent_id = $1 and d.skill_id = st.skill_id and d.version_id = st.version_id and d.mode = 'shadow'
                          and d.created_at >= st.since and d.created_at < $2::timestamptz
     where st.mode = 'shadow'
     group by st.skill_id, st.title, st.version_number, st.since, st.skill_created_at
     order by st.skill_created_at, st.skill_id`,
    [agentId, at],
  );
  return rows.map((row) => ({
    skillId: row.skill_id,
    title: cutTitle(row.title),
    version: row.version_number,
    since: row.since.toISOString(),
    days: Math.max(0, Math.floor((at.getTime() - row.since.getTime()) / DAY_MS)),
    decisions: row.decisions,
    review: row.review,
    reviewShare: row.decisions === 0 ? null : row.review / row.decisions,
  }));
}

type RulesRow = { skill_id: string; title: string; rules: unknown; whole_period: boolean; decisions: number; used_rules: string[] };
type DomainRow = { skill_id: string; domain: string; n: number };

/** The rules of a stored manual that can be named: a real id and a known action. Anything else is left out, never repaired. */
function rulesOf(raw: unknown): WeeklyRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: WeeklyRule[] = [];
  for (const item of raw) {
    const { id, action } = (item ?? {}) as { id?: unknown; action?: unknown };
    if (v.is(KebabId, id) && (action === "forward" || action === "review" || action === "skip")) rules.push({ id, action });
  }
  return rules;
}

/** The weekly view's facts for `[from, to)`. `skills` are the daily facts' skills, whose "no rule matched" counts the suggestions read. */
async function buildWeeklyFacts(db: Queryable, agentId: string, period: { from: Date; to: Date }, skills: readonly DigestSkill[]): Promise<WeeklyFacts> {
  const [stretches, domains, shadow] = await Promise.all([
    // The rules that did decide something: a decision's deciding rule, and every rule a tie named (`conflict:a,b`).
    db.query<RulesRow>(
      `with ${STRETCH_SQL}
       select st.skill_id, st.title, st.rules, (st.since <= $2::timestamptz) as whole_period,
              (select count(*)::int from decisions d
               where d.agent_id = $1 and d.skill_id = st.skill_id and d.version_id = st.version_id and d.created_at >= $2::timestamptz and d.created_at < $3::timestamptz) as decisions,
              coalesce((
                select array_agg(distinct used.rule_id) from (
                  select d.rule_id from decisions d
                  where d.agent_id = $1 and d.skill_id = st.skill_id and d.version_id = st.version_id and d.created_at >= $2::timestamptz and d.created_at < $3::timestamptz
                    and d.rule_id is not null
                  union
                  select unnest(string_to_array(substring(d.reason from '^conflict:(.*)$'), ',')) from decisions d
                  where d.agent_id = $1 and d.skill_id = st.skill_id and d.version_id = st.version_id and d.created_at >= $2::timestamptz and d.created_at < $3::timestamptz
                    and d.reason like 'conflict:%'
                ) used
              ), '{}'::text[]) as used_rules
       from stretch st
       order by st.skill_created_at, st.skill_id`,
      [agentId, period.from, period.to],
    ),
    // The sender's domain by the same rule as `senderDomain`: the text after the last "@", and only when it is a plausible host name.
    db.query<DomainRow>(
      `select skill_id, domain, n from (
         select d.skill_id, x.domain, count(*)::int as n,
                row_number() over (partition by d.skill_id order by count(*) desc, x.domain) as position
         from decisions d
         join inbound_events e on e.id = d.event_id and e.agent_id = d.agent_id
         cross join lateral (select lower(btrim(substring(e.mail -> 'from' ->> 'address' from '@([^@]*)$'))) as raw) r
         cross join lateral (select case when r.raw ~ '^[a-z0-9]([a-z0-9.-]{0,98}[a-z0-9])?$' then r.raw else '${UNKNOWN_SENDER}' end as domain) x
         where d.agent_id = $1 and d.reason = 'no_rule' and d.created_at >= $2::timestamptz and d.created_at < $3::timestamptz
         group by d.skill_id, x.domain
       ) ranked
       where position <= $4
       order by skill_id, position`,
      [agentId, period.from, period.to, MAX_NO_RULE_DOMAINS],
    ),
    shadowReadiness(db, agentId, period.to),
  ]);

  const unused = new Map<string, { title: string; rules: WeeklyRule[]; ruleCount: number }>();
  for (const row of stretches.rows) {
    if (!row.whole_period || row.decisions === 0) continue;
    const rules = rulesOf(row.rules);
    const used = new Set(row.used_rules);
    unused.set(row.skill_id, { title: cutTitle(row.title), rules: rules.filter((rule) => !used.has(rule.id)), ruleCount: rules.length });
  }
  const domainsOf = new Map<string, NoRuleDomain[]>();
  for (const row of domains.rows) domainsOf.set(row.skill_id, [...(domainsOf.get(row.skill_id) ?? []), { domain: row.domain, count: row.n }]);

  const titleOf = new Map([...skills.map((skill) => [skill.id, skill.title] as const), ...[...unused].map(([id, entry]) => [id, entry.title] as const)]);
  // The daily facts' order (oldest skill first), then any skill that only the weekly view knows.
  const ids = [...new Set([...skills.map((skill) => skill.id), ...unused.keys(), ...domainsOf.keys()])];
  const weeklySkills: WeeklySkill[] = [];
  for (const id of ids) {
    const measured = unused.get(id);
    const entry: WeeklySkill = {
      id,
      title: titleOf.get(id) ?? "",
      unusedRules: measured?.rules ?? [],
      ruleCount: measured?.ruleCount ?? 0,
      noRuleDomains: domainsOf.get(id) ?? [],
    };
    if (entry.unusedRules.length > 0 || entry.noRuleDomains.length > 0) weeklySkills.push(entry);
  }
  return { skills: weeklySkills, suggestions: suggestionsFor(skills, weeklySkills), shadow };
}

/**
 * One suggestion per skill at most, for a skill whose mail keeps matching no rule: the sender it mostly comes from when one
 * sender accounts for enough of it, else the plain count. The ones about the most messages come first, at most three.
 */
export function suggestionsFor(skills: readonly Pick<DigestSkill, "id" | "title" | "noRule">[], weekly: readonly WeeklySkill[]): DigestSuggestion[] {
  const domainsOf = new Map(weekly.map((entry) => [entry.id, entry.noRuleDomains] as const));
  const suggestions: DigestSuggestion[] = [];
  for (const skill of skills) {
    const top = (domainsOf.get(skill.id) ?? []).find((entry) => entry.domain !== UNKNOWN_SENDER);
    if (top !== undefined && top.count >= MIN_SUGGESTION_MESSAGES) {
      suggestions.push({
        skillId: skill.id,
        title: skill.title,
        kind: "no_rule_domain",
        count: top.count,
        domain: top.domain,
        text: `${plural(top.count, "message")} from ${top.domain} matched no rule. Revise the manual?`,
      });
    } else if (skill.noRule >= MIN_SUGGESTION_MESSAGES) {
      suggestions.push({
        skillId: skill.id,
        title: skill.title,
        kind: "no_rule",
        count: skill.noRule,
        domain: null,
        text: `${plural(skill.noRule, "message")} matched no rule. Revise the manual?`,
      });
    }
  }
  // Array.prototype.sort is stable: skills with the same count keep the daily facts' order.
  return suggestions.sort((a, b) => b.count - a.count).slice(0, MAX_SUGGESTIONS);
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
    // What is held for the owner is the live holds; the shadow ones are what shadow mode would have held (a period can have both).
    lines.push(`${heldHeading({ live: skill.live.review, shadow: skill.shadow.review })}:`);
    for (const item of skill.review.slice(0, maxItems)) {
      lines.push(`- "${item.subject}" from ${item.senderDomain}, ${item.local}: ${describeReason(item.reason)}${item.mode === "live" ? "" : " (shadow)"}`);
    }
    if (skill.reviewCount > Math.min(skill.review.length, maxItems)) lines.push(`- and ${skill.reviewCount - Math.min(skill.review.length, maxItems)} more in your dashboard.`);
  }
  return lines;
}

const WAITING_WORDS = { needs_answers: "needs your answers", ready_for_review: "is ready for your review" } as const;
/** The most skills the "waiting on you" list and the "paused" list name each; the rest are counted ("and 4 more in your dashboard"). */
export const MAX_LISTED_SKILLS = 8;

/** A list of skills, at most `MAX_LISTED_SKILLS` of them, and how many more there are. */
function listLines<T>(heading: string, items: readonly T[], line: (item: T) => string): string[] {
  const lines = [heading, ...items.slice(0, MAX_LISTED_SKILLS).map(line)];
  if (items.length > MAX_LISTED_SKILLS) lines.push(`- and ${items.length - MAX_LISTED_SKILLS} more in your dashboard.`);
  return lines;
}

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
 * The dashboard's link to one email skill (`?email=<id>`, which the home page opens), built from a dashboard URL that already
 * passed `safeDashboardUrl`. Null without a dashboard URL or for an id that is not a uuid: the link is only ever our own page
 * and a skill id, never anything that came from mail.
 */
export function skillLink(dashboardUrl: string | null, skillId: string): string | null {
  if (dashboardUrl === null || !isUuid(skillId)) return null;
  const link = new URL(dashboardUrl);
  link.search = "";
  link.hash = "";
  link.searchParams.set("email", skillId);
  return link.href;
}

/** The most rule names a weekly line spells out before it says "and N more". */
const MAX_RULE_NAMES = 5;

/**
 * The weekly view's blocks of text. `detail` 2 is everything; 1 is the suggestions alone (what the owner can act on), which is
 * what is left when the text has to be shortened for its channel. Every sentence comes from counts: nothing here is a model's.
 */
function weeklyBlocks(facts: DigestFacts, weekly: WeeklyFacts, detail: 1 | 2, link: (skillId: string) => string | null): string[][] {
  const blocks: string[][] = [];
  if (weekly.suggestions.length > 0) {
    const lines = ["Suggestions:"];
    for (const suggestion of weekly.suggestions) {
      lines.push(`- ${suggestion.title}: ${suggestion.text}`);
      const href = link(suggestion.skillId);
      if (href !== null) lines.push(`  ${href}`);
    }
    blocks.push(lines);
  }
  if (detail < 2) return blocks;
  if (weekly.shadow.length > 0) {
    blocks.push([
      "In shadow mode so far (nothing is sent):",
      ...weekly.shadow.map((skill) => {
        const time = skill.days === 0 ? "less than a day" : plural(skill.days, "day");
        const decided = skill.reviewShare === null ? "no decisions yet" : `${plural(skill.decisions, "decision")}, ${Math.round(skill.reviewShare * 100)}% flagged for review`;
        return `- ${skill.title}: ${time}, ${decided}.`;
      }),
    ]);
  }
  const withDomains = weekly.skills.filter((skill) => skill.noRuleDomains.length > 0);
  if (withDomains.length > 0) {
    blocks.push(["Mail that matched no rule:", ...withDomains.map((skill) => `- ${skill.title}: ${skill.noRuleDomains.map((entry) => `${entry.domain} (${entry.count})`).join(", ")}`)]);
  }
  const withUnused = weekly.skills.filter((skill) => skill.unusedRules.length > 0);
  if (withUnused.length > 0) {
    const days = Math.max(1, Math.round((Date.parse(facts.to) - Date.parse(facts.from)) / DAY_MS));
    blocks.push([
      `Rules that decided no message in ${plural(days, "day")}:`,
      ...withUnused.map((skill) => {
        const shown = skill.unusedRules.slice(0, MAX_RULE_NAMES).map((rule) => ruleName(rule.id));
        const more = skill.unusedRules.length - shown.length;
        return `- ${skill.title} (${skill.unusedRules.length} of ${plural(skill.ruleCount, "rule")}): ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
      }),
    ]);
  }
  return blocks;
}

/**
 * The digest as plain text for a channel: what each skill did, what is held for the owner (a few subjects, with the sender's
 * domain and the local time), what waits on them and what is paused. `quiet` is true when no skill did anything and nothing
 * waits on the owner, so the schedule can stay silent. The text is cut to the channel's limit by dropping detail first (the
 * held messages, then the weekly view's detail down to its suggestions, then skills), never by cutting a sentence in two unless
 * nothing else is left. Facts built with `weekly` add the weekly view's blocks to a digest that is not quiet. The lists of waiting and
 * paused skills name at most eight each, and when the text still has to be cut the dashboard link is kept and the text before it is
 * what is cut: it is the one thing the owner can act on.
 */
export function renderDigest(facts: DigestFacts, options: RenderDigestOptions): RenderedDigest {
  const limit = DIGEST_LIMITS[options.channel];
  const active = facts.skills.filter(hasActivity);
  const quiet = active.length === 0 && facts.waiting.length === 0;
  const subject = `Your agent's update for ${options.localDate}`;
  const url = safeDashboardUrl(options.dashboardUrl);
  const weekly = quiet ? undefined : facts.weekly;

  const link = url === null ? null : `Open your dashboard: ${url}`;
  const join = (main: string): string => (link === null ? main : `${main}\n\n${link}`);
  const build = (maxItems: number, skillCount: number, weeklyDetail: 0 | 1 | 2): string => {
    const blocks: string[][] = [[options.localDate]];
    if (quiet) blocks.push(["Nothing happened and nothing is waiting for you."]);
    for (const skill of active.slice(0, skillCount)) blocks.push(skillLines(skill, maxItems));
    if (active.length > skillCount) blocks.push([`And ${plural(active.length - skillCount, "more skill")} in your dashboard.`]);
    if (facts.waiting.length > 0) blocks.push(listLines("Waiting on you:", facts.waiting, (skill) => `- ${skill.title} ${WAITING_WORDS[skill.state]}.`));
    if (facts.paused.length > 0 && !quiet) blocks.push(listLines("Paused:", facts.paused, (skill) => `- ${skill.title}`));
    if (weekly !== undefined && weeklyDetail !== 0) blocks.push(...weeklyBlocks(facts, weekly, weeklyDetail, (skillId) => skillLink(url, skillId)));
    // The link is added by `join`: it is the last thing in the text, and the one thing that is never cut.
    return blocks.map((lines) => lines.join("\n")).join("\n\n");
  };

  let main = "";
  const weeklyDetails: readonly (0 | 1 | 2)[] = weekly === undefined ? [0] : [2, 1, 0];
  search: for (const skillCount of [active.length, ...(active.length > 3 ? [3, 1] : active.length > 1 ? [1] : [])]) {
    for (const weeklyDetail of weeklyDetails) {
      for (const maxItems of [MAX_REVIEW_ITEMS, 3, 1, 0]) {
        main = build(maxItems, skillCount, weeklyDetail);
        if (join(main).length <= limit) break search;
      }
    }
  }
  // Still too long (a few long titles in the lists): the text before the link is cut, and the link stays. cutText never ends in half an
  // emoji: a lone surrogate in a message to the owner is a broken character on their phone.
  if (join(main).length > limit && link !== null && link.length + 2 < limit) main = cutText(main, limit - link.length - 2).trimEnd();
  let body = join(main);
  if (body.length > limit) body = cutText(body, limit);
  return { subject, body, quiet };
}

// ---------------------------------------------------------------------------------------------------------------
// The period behind the dashboard's "Today" card

/** What the dashboard asks for: the owner's local day so far, or the last seven days. */
export type DigestPeriod = "day" | "week";

/**
 * The period a digest covers, ending at `now`. `day` starts at local midnight in the owner's zone (so it is the day so far,
 * 23 or 25 hours long on the night the clocks change); `week` is the seven days before `now`.
 */
export function digestPeriod(period: DigestPeriod, now: Date, zone: string): { from: Date; to: Date } {
  if (period === "week") return { from: new Date(now.getTime() - 7 * DAY_MS), to: now };
  const today = localParts(now, zone);
  return { from: wallTimeToInstant({ year: today.year, month: today.month, day: today.day, hour: 0, minute: 0 }, zone), to: now };
}

/** The answer of `GET /api/agent/digest`: the facts the digest is made of, and whether the digest would have nothing to say. */
export type DigestView = {
  period: DigestPeriod;
  /** The owner's local day, as they read it ("Tue 10 Nov 2026"). */
  localDate: string;
  from: string;
  to: string;
  /** No skill decided anything or had a forward in the period, and nothing waits on the owner. */
  quiet: boolean;
  /** For `week`, with the weekly view's additions (`facts.weekly`). */
  facts: DigestFacts;
};

/**
 * The deterministic digest for the dashboard: the facts for the owner's day so far or the last seven days. The `quiet` flag is
 * the rendered digest's own, so the card and a message sent on WhatsApp or email never disagree about whether there is news.
 */
export async function buildDigestView(db: Queryable, agentId: string, period: DigestPeriod, now: Date = new Date()): Promise<DigestView> {
  const zone = await ownerZone(db, agentId);
  const range = digestPeriod(period, now, zone);
  const facts = await buildDigestFacts(db, agentId, range, { weekly: period === "week" });
  const localDate = formatLocalDate(now, zone);
  return {
    period,
    localDate,
    from: facts.from,
    to: facts.to,
    quiet: renderDigest(facts, { channel: "whatsapp", localDate }).quiet,
    facts,
  };
}
