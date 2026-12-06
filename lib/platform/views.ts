// Owner-facing view models for the personal agent dashboard (docs/platform/ARCHITECTURE.md, "Owner APIs"). Every type
// here is plain JSON (times are ISO strings), so the dashboard imports them as the shape of an API response, and every
// builder reads through agent-scoped queries: an id that is missing or belongs to another agent simply finds nothing.
//
// What the owner never receives: mail text, evidence excerpts, raw MIME, secrets, or another agent's rows. Decisions
// carry the sender and subject of the message they judged, and research carries the manual's own text (written by the
// stages from evidence, reviewed by the owner); nothing else about a message is exposed.
//
// Response shapes by route (all JSON, `Cache-Control: no-store`):
//   GET    /api/agent                                  AgentView
//   GET    /api/agent/skills                           SkillListResponse
//   POST   /api/agent/skills                           EmailSkillDetail (201; research already started)
//   GET    /api/agent/skills/[id]                      EmailSkillDetail
//   PATCH  /api/agent/skills/[id]                      EmailSkillDetail
//   POST   /api/agent/skills/[id]/narration            NarrationResponse
//   POST   /api/agent/skills/[id]/imports              ImportResultView
//   POST   /api/agent/skills/[id]/research             ResearchView
//   POST   /api/agent/skills/[id]/answers              ResearchView
//   POST   /api/agent/skills/[id]/approve              VersionView (201)
//   POST   /api/agent/skills/[id]/activation           ActivationView
//   GET    /api/agent/skills/[id]/bindings             BindingView
//   POST   /api/agent/skills/[id]/bindings             BindingItem (201)
//   DELETE /api/agent/skills/[id]/bindings             BindingItem (the retired binding)
//   GET    /api/agent/subagents                        SubagentsResponse
//   POST   /api/agent/subagents                        SubagentView (201)
//   PATCH  /api/agent/subagents/[id]                   SubagentView
//   DELETE /api/agent/subagents/[id]                   { ok: true }
//   GET    /api/agent/connections                      ConnectionsResponse
//   POST   /api/agent/connections                      ConnectionStartResponse (201)
//   GET    /api/agent/connections/[id]                 ConnectionRefreshResponse
//   DELETE /api/agent/connections/[id]                 ConnectionRevokeResponse
//   GET    /api/agent/activity                         ActivityResponse
//   GET    /api/agent/profile                          ProfileView
//   PATCH  /api/agent/profile                          ProfileView
//   GET    /api/agent/turns                            TurnsResponse
//   GET    /api/agent/memory                           MemoryView
//   POST   /api/agent/memory                           MemoryAddResponse (201)
//   PATCH  /api/agent/memory/[id]                      MemoryView
//   DELETE /api/agent/memory/[id]                      MemoryView
//   POST   /api/agent/memory/[id]/confirm              MemoryView
//   POST   /api/agent/forget                           ForgetResponse
//   POST   /api/agent/effects/[id]                     EffectView
//   POST   /api/agent/controls/outbound                { outboundDisabled: boolean }
// Errors are `{ error: string, code: string }` with the status the table in lib/platform/api.ts gives.
import * as v from "valibot";
import {
  enrollmentCode,
  getActivation,
  listBindings,
  type Activation,
  type TriggerBinding,
} from "./activations";
import { countHeldMail, countLiveReviews, listActivity, type DecisionActivity, type HeldActivity, type HeldReason, type ResearchActivity } from "./activity";
import type { PersonalAgent } from "./agents";
import { agentEmailAddress, composioApiKey, trustedListRelayDomains } from "./config";
import type { Connection } from "./connections";
import {
  isUuid,
  ManualProposal,
  SkillRecall,
  SourceIdentity,
  type ActivationMode,
  type AuthoringState,
  type ConnectionStatus,
  type ConnectionVendor,
  type DecisionAction,
  type EffectStatus,
  type EvidenceCohort,
  type EvidenceSourceKind,
  type EvidenceFindings,
  type GoalBrief,
  type MemorySource,
  type MemoryState,
  type MemoryTarget,
  type NotifyChannel,
  type ObservedOutcome,
  type OwnerChannel,
  type OwnerTurnKind,
  type ProfileKey,
  type ProfileSource,
  type Question,
  type Recipient,
  type ResearchStatus,
  type Rule,
  type SkillKind,
  type SourceKind,
  type SubagentStageName,
  type Weekday,
} from "./contracts";
import type { Queryable } from "./db";
import { isOutboundDisabled } from "./controls";
import { ownerContext } from "./owner/context";
import type { ForgetCounts } from "./owner/forget";
import { MEMORY_LIMITS, PENDING_MEMORY_DAYS } from "./owner/memory";
import { getOwnerSettings, getProfileFields, MAX_DAILY_CAP, PROFILE_LIMITS } from "./owner/profile";
import { zoneFor } from "./owner/time";
import { OWN_WORDS_KINDS, type OwnerTurn } from "./owner/turns";
import { EVALUATOR_VERSION } from "./policy";
import { askedQuestionsOf, latestResearchRun, type ResearchRun, type StoredReplayMetrics } from "./research";
import { getSkill, listVersions, proposalDigest, SkillNotFoundError, type Skill, type SkillVersion } from "./skills";
import type { SubagentAttachment, SubagentTemplate } from "./subagents";

const iso = (date: Date): string => date.toISOString();

// ---------------------------------------------------------------------------------------------------------------
// Agent

/** What the deployment can do, so the dashboard can say what is unavailable instead of failing on click. */
export type PlatformStatus = {
  /** AQD_PLATFORM_DATABASE_URL is set. When false the other fields are the best answer without a database. */
  configured: boolean;
  /** The one address everybody adds to their mailing group; null when AQD_AGENT_EMAIL_ADDRESS is unset. */
  sharedAddress: string | null;
  /** The global outbound stop (environment or database control) is on. Unreadable counts as on. */
  outboundDisabled: boolean;
  /** A Composio key is set, so Gmail can be connected. Without it, examples come from an import. */
  gmailAvailable: boolean;
  /** An OpenAI key is set, so narration can be transcribed. Without it, the owner types. */
  narrationAvailable: boolean;
  /** The signed-in person may flip the global outbound stop. */
  isOperator: boolean;
};

export type AgentCounts = {
  /** Taught browser procedures the owner can open (the existing flow). */
  browserSkills: number;
  emailSkills: number;
  shadowSkills: number;
  liveSkills: number;
  /** Email skills waiting on the owner: questions to answer or a manual to review. */
  awaitingOwner: number;
  /** Sends whose outcome is unknown and need the owner to say whether the mail went out. */
  unknownEffects: number;
  /** Messages kept without a decision in the last 7 days: they arrived while a skill was paused, or reused a message ID. */
  heldMail: number;
  /** Live messages sent to the owner for review in the last 7 days. */
  reviewMail: number;
  /** Enabled subagent attachments. */
  subagents: number;
  /** Active data connections. */
  connections: number;
};

export type AgentView = {
  id: string;
  displayName: string;
  /** Bumps on every subagent attachment or capability change. */
  revision: number;
  platform: PlatformStatus;
  counts: AgentCounts;
  createdAt: string;
};

/** The body of every response that fails because the platform database is not configured (HTTP 503). */
export type PlatformUnavailable = { error: string; code: "platform_not_configured"; platform: PlatformStatus };

/** Reads the deployment's switches. Never throws: a broken setting reads as unavailable (and the outbound stop as on). */
export async function platformStatus(db: Queryable | null, options: { isOperator: boolean; isGmailOwner?: boolean }): Promise<PlatformStatus> {
  let sharedAddress: string | null = null;
  try {
    sharedAddress = agentEmailAddress() ?? null;
  } catch {
    sharedAddress = null;
  }
  let gmailAvailable = false;
  try {
    // A key alone is not enough: the operator must also have approved this person (the key serves one Gmail account).
    gmailAvailable = composioApiKey() !== undefined && options.isGmailOwner === true;
  } catch {
    gmailAvailable = false;
  }
  let outboundDisabled = false;
  if (db !== null) {
    try {
      outboundDisabled = await isOutboundDisabled(db);
    } catch {
      outboundDisabled = true;
    }
  }
  return {
    configured: db !== null,
    sharedAddress,
    outboundDisabled,
    gmailAvailable,
    narrationAvailable: Boolean(process.env.OPENAI_API_KEY?.trim()),
    isOperator: options.isOperator,
  };
}

type CountRow = {
  browser: number;
  email: number;
  shadow: number;
  live: number;
  awaiting: number;
  unknown_effects: number;
  subagents: number;
  connections: number;
};

/**
 * The profile and catalog summary. `browserProcedureIds` are the taught procedures the caller verified the owner holds:
 * a mirrored browser skill whose procedure is gone from disk is not counted.
 */
export async function agentView(
  db: Queryable,
  agent: PersonalAgent,
  options: { isOperator: boolean; isGmailOwner?: boolean; browserProcedureIds: readonly string[] },
): Promise<AgentView> {
  const { rows } = await db.query<CountRow>(
    `select
       (select count(*)::int from skills where agent_id = $1 and kind = 'browser_legacy' and legacy_procedure_id = any($2::text[])) as browser,
       (select count(*)::int from skills where agent_id = $1 and kind = 'email_triage') as email,
       (select count(*)::int from activations where agent_id = $1 and mode = 'shadow') as shadow,
       (select count(*)::int from activations where agent_id = $1 and mode = 'live') as live,
       (select count(*)::int from skills where agent_id = $1 and kind = 'email_triage' and authoring_state in ('needs_answers', 'ready_for_review')) as awaiting,
       (select count(*)::int from outbox_effects where agent_id = $1 and status = 'unknown') as unknown_effects,
       (select count(*)::int from subagent_attachments where agent_id = $1 and removed_at is null and enabled) as subagents,
       (select count(*)::int from connections where agent_id = $1 and status = 'active') as connections`,
    [agent.id, [...options.browserProcedureIds]],
  );
  const counts = rows[0]!;
  const [heldMail, reviewMail] = await Promise.all([countHeldMail(db, agent.id), countLiveReviews(db, agent.id)]);
  return {
    id: agent.id,
    displayName: agent.displayName,
    revision: agent.revision,
    platform: await platformStatus(db, { isOperator: options.isOperator, isGmailOwner: options.isGmailOwner === true }),
    counts: {
      browserSkills: counts.browser,
      emailSkills: counts.email,
      shadowSkills: counts.shadow,
      liveSkills: counts.live,
      awaitingOwner: counts.awaiting,
      unknownEffects: counts.unknown_effects,
      heldMail,
      reviewMail,
      subagents: counts.subagents,
      connections: counts.connections,
    },
    createdAt: iso(agent.createdAt),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Skills: the catalog

/**
 * Where an email skill is in its life, for the dashboard's stepper. Research stages follow the newest research run; once
 * a run's manual is approved the skill is `ready_to_start` until it is activated, then `shadow`, `live`, or `paused`.
 * A skill that is already running keeps showing how it runs while a failed or cancelled rerun is behind it.
 */
export type SkillStage =
  | "not_started"
  | "interpreting"
  | "choose_examples"
  | "researching"
  | "answer_questions"
  | "review"
  | "failed"
  | "cancelled"
  | "ready_to_start"
  | "shadow"
  | "live"
  | "paused";

export function skillStage(input: {
  kind: SkillKind;
  runStatus: ResearchStatus | null;
  /** The newest run has produced a version. */
  runApproved: boolean;
  mode: ActivationMode | null;
  versions: number;
}): SkillStage | null {
  if (input.kind !== "email_triage") return null;
  const running = input.mode ?? (input.versions > 0 ? "ready_to_start" : null);
  switch (input.runStatus) {
    case null:
      return running ?? "not_started";
    case "queued":
    case "interpreting":
      return "interpreting";
    case "awaiting_scope":
      return "choose_examples";
    case "acquiring":
    case "researching":
    case "synthesizing":
      return "researching";
    case "needs_answers":
      return "answer_questions";
    case "ready_for_review":
      return input.runApproved ? (input.mode ?? "ready_to_start") : "review";
    case "failed":
    case "cancelled":
      return running ?? input.runStatus;
  }
}

export type SkillListItem = {
  id: string;
  kind: SkillKind;
  title: string;
  goal: string;
  createdAt: string;
  updatedAt: string;
  /** Browser skills: the taught procedure this entry mirrors. Null for email skills. */
  procedureId: string | null;
  /** Browser skills: where the existing browser flow opens it. Null for email skills. */
  href: string | null;
  /** Email skills only (null for browser skills). */
  authoringState: AuthoringState | null;
  stage: SkillStage | null;
  activation: { mode: ActivationMode; generation: number; version: number } | null;
  latestRun: { id: string; status: ResearchStatus; revision: number; updatedAt: string } | null;
  /** Approved versions. */
  versions: number;
};

export type SkillListResponse = { skills: SkillListItem[] };

/** When a procedure was taught (milliseconds, from its session file), or `fallback` when the file gave none that makes a date. */
function taughtAt(milliseconds: number, fallback: Date): string {
  const date = new Date(milliseconds);
  return milliseconds > 0 && !Number.isNaN(date.getTime()) ? date.toISOString() : iso(fallback);
}

type SkillListRow = {
  id: string;
  kind: SkillKind;
  title: string;
  goal: string;
  authoring_state: AuthoringState;
  legacy_procedure_id: string | null;
  created_at: Date;
  updated_at: Date;
  mode: ActivationMode | null;
  generation: number | null;
  active_version: number | null;
  versions: number;
  run_id: string | null;
  run_status: ResearchStatus | null;
  run_revision: number | null;
  run_updated_at: Date | null;
  run_approved: boolean | null;
};

/**
 * Every skill of the agent, newest first: email skills, and the browser skills of `browserProcedures` (the taught
 * procedures the caller verified the owner holds, with when each was taught). A mirrored browser skill whose procedure
 * is no longer there is left out; the mirror is never deleted, only not shown.
 */
export async function skillList(
  db: Queryable,
  agentId: string,
  browserProcedures: ReadonlyMap<string, { createdAt: number }>,
): Promise<SkillListItem[]> {
  const { rows } = await db.query<SkillListRow>(
    `select s.id, s.kind, s.title, s.goal, s.authoring_state, s.legacy_procedure_id, s.created_at, s.updated_at,
            a.mode, a.generation, av.version as active_version,
            (select count(*)::int from skill_versions sv where sv.skill_id = s.id and sv.agent_id = s.agent_id) as versions,
            r.id as run_id, r.status as run_status, r.revision as run_revision, r.updated_at as run_updated_at,
            exists (select 1 from skill_versions sv where sv.research_run_id = r.id and sv.agent_id = s.agent_id) as run_approved
     from skills s
     left join activations a on a.skill_id = s.id and a.agent_id = s.agent_id
     left join skill_versions av on av.id = a.version_id and av.agent_id = s.agent_id
     left join lateral (
       select rr.id, rr.status, rr.revision, rr.updated_at from research_runs rr
       where rr.skill_id = s.id and rr.agent_id = s.agent_id order by rr.created_at desc, rr.id desc limit 1
     ) r on true
     where s.agent_id = $1
     order by s.created_at desc, s.id`,
    [agentId],
  );
  const items: SkillListItem[] = [];
  for (const row of rows) {
    if (row.kind === "browser_legacy") {
      const procedure = row.legacy_procedure_id === null ? undefined : browserProcedures.get(row.legacy_procedure_id);
      if (row.legacy_procedure_id === null || procedure === undefined) continue;
      items.push({
        id: row.id,
        kind: "browser_legacy",
        title: row.title,
        goal: row.goal,
        // A mirrored row is created when it is first seen; the moment the owner taught it is the better date.
        createdAt: taughtAt(procedure.createdAt, row.created_at),
        updatedAt: iso(row.updated_at),
        procedureId: row.legacy_procedure_id,
        href: `/?skill=${encodeURIComponent(row.legacy_procedure_id)}`,
        authoringState: null,
        stage: null,
        activation: null,
        latestRun: null,
        versions: 0,
      });
      continue;
    }
    items.push({
      id: row.id,
      kind: "email_triage",
      title: row.title,
      goal: row.goal,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      procedureId: null,
      href: null,
      authoringState: row.authoring_state,
      stage: skillStage({ kind: row.kind, runStatus: row.run_status, runApproved: row.run_approved === true, mode: row.mode, versions: row.versions }),
      activation: row.mode === null ? null : { mode: row.mode, generation: row.generation!, version: row.active_version! },
      latestRun:
        row.run_id === null ? null : { id: row.run_id, status: row.run_status!, revision: row.run_revision!, updatedAt: iso(row.run_updated_at!) },
      versions: row.versions,
    });
  }
  return items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id.localeCompare(b.id)));
}

// ---------------------------------------------------------------------------------------------------------------
// Skills: detail

export type SkillView = {
  id: string;
  title: string;
  goal: string;
  authoringState: AuthoringState;
  /** What the owner said when they created the skill: the typed description and the reviewed narration, if any. */
  intent: { text?: string; narration?: string };
  createdAt: string;
  updatedAt: string;
};

export function skillView(skill: Skill): SkillView {
  return {
    id: skill.id,
    title: skill.title,
    goal: skill.goal,
    authoringState: skill.authoringState,
    intent: { ...(skill.intent.text === undefined ? {} : { text: skill.intent.text }), ...(skill.intent.narration === undefined ? {} : { narration: skill.intent.narration }) },
    createdAt: iso(skill.createdAt),
    updatedAt: iso(skill.updatedAt),
  };
}

/** One historical message a rule or category cites, or a replay disagreement points at: who, what subject, what was done. Never its text. */
export type EvidenceView = {
  id: string;
  subject: string;
  from: string;
  receivedAt: string;
  cohort: EvidenceCohort | null;
  observed: ObservedOutcome;
};

/** One thing the research found: a pattern, an exception, or a gap, with up to three messages that show it. */
export type FindingView = { id: string; description: string; support: number; evidenceIds: string[] };

/** What the research found across all its batches, for the owner to read before the manual: patterns, exceptions, gaps, and caveats about the outcomes. */
export type FindingsView = {
  patterns: FindingView[];
  exceptions: FindingView[];
  gaps: FindingView[];
  /** Notes on how far the history can be trusted, such as "most forwards here are inferred". */
  outcomeNotes: string[];
};

/** How a proposed manual differs from the version that is running: what the owner is about to change by approving it. */
export type ManualChanges = {
  /** The version it is compared with. */
  fromVersion: number;
  rulesAdded: string[];
  rulesRemoved: string[];
  rulesChanged: { id: string; what: string[] }[];
  destinationsAdded: string[];
  destinationsRemoved: string[];
  destinationsChanged: string[];
  /** Nothing differs. */
  unchanged: boolean;
};

const MAX_FINDINGS = { patterns: 20, exceptions: 12, gaps: 12, outcomeNotes: 8 } as const;
const MAX_CITED_PER_FINDING = 3;

/** The findings of every batch merged into one list per kind, strongest first and bounded, with their caveats once each. Pure. */
export function findingsView(batches: readonly EvidenceFindings[]): FindingsView | null {
  if (batches.length === 0) return null;
  const merge = (pick: (batch: EvidenceFindings) => EvidenceFindings["patterns"], limit: number): FindingView[] => {
    const seen = new Set<string>();
    const merged: FindingView[] = [];
    for (const finding of batches.flatMap(pick)) {
      const key = `${finding.id}\n${finding.description}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ id: finding.id, description: finding.description, support: finding.support, evidenceIds: finding.evidenceIds.slice(0, MAX_CITED_PER_FINDING) });
    }
    return merged.sort((a, b) => b.support - a.support).slice(0, limit);
  };
  return {
    patterns: merge((batch) => batch.patterns, MAX_FINDINGS.patterns),
    exceptions: merge((batch) => batch.exceptions, MAX_FINDINGS.exceptions),
    gaps: merge((batch) => batch.gaps, MAX_FINDINGS.gaps),
    outcomeNotes: [...new Set(batches.flatMap((batch) => batch.outcomeNotes))].slice(0, MAX_FINDINGS.outcomeNotes),
  };
}

type ManualSide = { rules: readonly Rule[]; recipients: readonly Recipient[] };

/** What changes between the running manual and a proposed one: rules by id (priority, action, destination, conditions) and destinations by id. Pure. */
export function diffManuals(current: ManualSide & { version: number }, proposed: ManualSide): ManualChanges {
  const before = new Map(current.rules.map((rule) => [rule.id, rule] as const));
  const after = new Map(proposed.rules.map((rule) => [rule.id, rule] as const));
  const addressOf = (side: ManualSide, id: string | undefined) => (id === undefined ? null : (side.recipients.find((recipient) => recipient.id === id)?.address ?? id));
  const rulesChanged: ManualChanges["rulesChanged"] = [];
  for (const [id, next] of after) {
    const previous = before.get(id);
    if (previous === undefined) continue;
    const what: string[] = [];
    if (previous.priority !== next.priority) what.push("priority");
    if (previous.action !== next.action) what.push("action");
    if (addressOf(current, previous.recipientId) !== addressOf(proposed, next.recipientId)) what.push("destination");
    if (JSON.stringify(previous.all) !== JSON.stringify(next.all)) what.push("conditions");
    if (what.length > 0) rulesChanged.push({ id, what });
  }
  const label = (recipient: Recipient) => `${recipient.label} <${recipient.address}>`;
  const oldRecipients = new Map(current.recipients.map((recipient) => [recipient.id, recipient] as const));
  const newRecipients = new Map(proposed.recipients.map((recipient) => [recipient.id, recipient] as const));
  const changes: ManualChanges = {
    fromVersion: current.version,
    rulesAdded: [...after.keys()].filter((id) => !before.has(id)),
    rulesRemoved: [...before.keys()].filter((id) => !after.has(id)),
    rulesChanged,
    destinationsAdded: [...newRecipients.values()].filter((recipient) => !oldRecipients.has(recipient.id)).map(label),
    destinationsRemoved: [...oldRecipients.values()].filter((recipient) => !newRecipients.has(recipient.id)).map(label),
    destinationsChanged: [...newRecipients.values()].filter((recipient) => oldRecipients.has(recipient.id) && oldRecipients.get(recipient.id)!.address !== recipient.address).map(label),
    unchanged: false,
  };
  changes.unchanged = [changes.rulesAdded, changes.rulesRemoved, changes.rulesChanged, changes.destinationsAdded, changes.destinationsRemoved, changes.destinationsChanged].every((list) => list.length === 0);
  return changes;
}

/** What the run is reading, with the platform's own counts (never the stage's). */
export type ResearchSourceView = {
  kind: EvidenceSourceKind;
  status: string;
  /** listed, fetched, accepted, skipped, errored, excluded, carried, importedBytes: whichever the source kept. */
  counters: Record<string, number>;
  excludedBy: Record<string, number>;
};

export type ResearchView = {
  id: string;
  /** The proposal revision the owner is looking at. Echo it with the digest when approving. */
  revision: number;
  status: ResearchStatus;
  /** The run is still being worked on by the platform (or waiting for the scope). */
  inFlight: boolean;
  /** A readable reason, when the run failed. */
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /** Evidence batches researched so far, or null before they are planned. */
  progress: { batches: number; done: number } | null;
  source: ResearchSourceView | null;
  /** The agent's reading of the goal, from `awaiting_scope` on. */
  brief: GoalBrief | null;
  /** How much of the evidence the manual rests on. Present with the proposal. */
  coverage: ManualProposal["coverage"] | null;
  /** What the research found across its batches; null before any batch was researched. */
  findings: FindingsView | null;
  /** The one batch of questions, in a proposal that is waiting for answers; empty otherwise. */
  questions: Question[];
  /** Every question the owner has been asked in this run, answered or open, so an answer can be shown next to its question and choice. */
  askedQuestions: Question[];
  /** How this manual differs from the version already running, when the skill has one that did not come from this run. */
  changes: ManualChanges | null;
  /** The owner's answers so far. */
  answers: Record<string, string>;
  /** The destinations the owner approved. Forward rules need theirs among these before the manual can be approved. */
  recipients: Recipient[];
  /** The manual: rule table, categories, destinations it proposes. Published only with its replay (needs_answers, ready_for_review). */
  proposal: ManualProposal | null;
  /** The held-out replay of this revision: agreement, forward precision, review rate, per-rule counts. */
  metrics: StoredReplayMetrics | null;
  /**
   * Destinations the owner approved in their other skills, offered as one-click "add" chips where they approve destinations
   * (never added by themselves). Only for a run that is published (waiting for answers, or for review); empty otherwise.
   */
  knownDestinations: KnownDestination[];
  /** Messages the proposal cites (and the replay disagreed on), for evidence links. Missing entries have expired. */
  evidence: Record<string, EvidenceView>;
  /** The approval digest of exactly what this view shows; send it back with the run id and revision. Only for a run ready for review. */
  digest: string | null;
  /** This run's manual was already approved as this version. */
  approvedVersion: number | null;
  /** Approving now is possible: the run is ready for review and no version came from it yet. */
  approvable: boolean;
};

const IN_FLIGHT: readonly ResearchStatus[] = ["queued", "interpreting", "awaiting_scope", "acquiring", "researching", "synthesizing"];
const PUBLISHED: readonly ResearchStatus[] = ["needs_answers", "ready_for_review"];
const MAX_EVIDENCE_VIEWS = 300;

type EvidenceRow = {
  id: string;
  subject: string;
  from_addr: string;
  received_at: Date;
  cohort: EvidenceCohort | null;
  observed: ObservedOutcome;
};

type SourceRow = { kind: EvidenceSourceKind; status: string; counters: Record<string, unknown> };

const numbers = (value: unknown): Record<string, number> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])))
    : {};

async function sourceView(db: Queryable, agentId: string, sourceId: string | null): Promise<ResearchSourceView | null> {
  if (sourceId === null) return null;
  const { rows } = await db.query<SourceRow>("select kind, status, counters from evidence_sources where id = $1 and agent_id = $2", [sourceId, agentId]);
  const source = rows[0];
  if (!source) return null;
  return { kind: source.kind, status: source.status, counters: numbers(source.counters), excludedBy: numbers(source.counters.excludedBy) };
}

function citedEvidenceIds(proposal: ManualProposal, metrics: StoredReplayMetrics | null, findings: FindingsView | null = null): string[] {
  const ids = new Set<string>();
  for (const finding of [...(findings?.patterns ?? []), ...(findings?.exceptions ?? []), ...(findings?.gaps ?? [])]) for (const id of finding.evidenceIds) ids.add(id);
  for (const rule of proposal.rules) for (const id of [...rule.evidenceIds, ...rule.counterexampleIds]) ids.add(id);
  for (const category of proposal.categories) for (const id of category.examples) ids.add(id);
  for (const id of metrics?.disagreements ?? []) ids.add(id);
  return [...ids].filter(isUuid).slice(0, MAX_EVIDENCE_VIEWS);
}

async function evidenceViews(db: Queryable, agentId: string, sourceId: string | null, ids: readonly string[]): Promise<Record<string, EvidenceView>> {
  if (sourceId === null || ids.length === 0) return {};
  const { rows } = await db.query<EvidenceRow>(
    "select id, subject, from_addr, received_at, cohort, observed from evidence_refs where agent_id = $1 and source_id = $2 and id = any($3::uuid[])",
    [agentId, sourceId, [...ids]],
  );
  return Object.fromEntries(
    rows.map((row) => [row.id, { id: row.id, subject: row.subject, from: row.from_addr, receivedAt: iso(row.received_at), cohort: row.cohort, observed: row.observed }]),
  );
}

/**
 * The owner's view of one research run. The proposal, its replay, and the digest appear only once the platform has
 * published them together; while a revision is being written the run shows progress and nothing to approve. The digest
 * is what approveVersion recomputes, so a view that is out of date is rejected there, never approved.
 */
export async function researchView(db: Queryable, agent: Pick<PersonalAgent, "id" | "revision">, run: ResearchRun): Promise<ResearchView> {
  const published = PUBLISHED.includes(run.status) && run.proposal !== null;
  const proposal = published ? run.proposal : null;
  const replay = published ? (run.metrics.replay as StoredReplayMetrics | undefined) : undefined;
  const metrics = replay ?? null;

  const { rows } = await db.query<{ version: number }>("select version from skill_versions where research_run_id = $1 and agent_id = $2", [run.id, agent.id]);
  const approvedVersion = rows[0]?.version ?? null;

  const findings = proposal === null ? null : findingsView(run.findings);
  let changes: ManualChanges | null = null;
  if (proposal !== null && approvedVersion === null) {
    const running = await db.query<{ version: number; manual: unknown; recipients: Recipient[] }>(
      `select version, manual, recipients from skill_versions
       where skill_id = $1 and agent_id = $2 and research_run_id <> $3 order by version desc limit 1`,
      [run.skillId, agent.id, run.id],
    );
    const current = running.rows[0];
    const manual = current === undefined ? undefined : v.safeParse(ManualProposal, current.manual);
    if (current !== undefined && manual?.success) {
      changes = diffManuals({ version: current.version, rules: manual.output.rules, recipients: current.recipients }, { rules: proposal.rules, recipients: run.recipients.length > 0 ? run.recipients : proposal.recipients });
    }
  }

  let digest: string | null = null;
  if (proposal !== null && run.status === "ready_for_review" && approvedVersion === null) {
    try {
      digest = proposalDigest({ manual: proposal, recipients: run.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: agent.revision });
    } catch {
      digest = null; // A stored proposal that does not validate cannot be approved; the owner starts a new run.
    }
  }

  return {
    id: run.id,
    revision: run.revision,
    status: run.status,
    inFlight: IN_FLIGHT.includes(run.status),
    error: run.error,
    createdAt: iso(run.createdAt),
    updatedAt: iso(run.updatedAt),
    progress: run.progress,
    source: await sourceView(db, agent.id, run.sourceId),
    brief: run.brief,
    coverage: proposal?.coverage ?? null,
    findings,
    questions: proposal?.questions ?? [],
    askedQuestions: askedQuestionsOf(run),
    changes,
    answers: run.answers,
    recipients: run.recipients,
    proposal,
    metrics,
    knownDestinations: PUBLISHED.includes(run.status) ? await knownDestinations(db, agent.id, run.skillId) : [],
    evidence: proposal === null ? {} : await evidenceViews(db, agent.id, run.sourceId, citedEvidenceIds(proposal, metrics, findings)),
    digest,
    approvedVersion,
    approvable: digest !== null,
  };
}

export type VersionView = {
  id: string;
  version: number;
  approvedAt: string;
  /** The digest the owner approved. */
  digest: string;
  evaluatorVersion: string;
  /** The agent revision the approval was bound to. */
  capabilityRevision: number;
  /** Where this version may forward. */
  recipients: Recipient[];
  manualMarkdown: string;
  rules: Rule[];
  coverage: ManualProposal["coverage"];
  /** The skill's activation runs this version. */
  isActive: boolean;
};

export function versionView(version: SkillVersion, activation: Pick<Activation, "versionId"> | null): VersionView {
  return {
    id: version.id,
    version: version.version,
    approvedAt: iso(version.approvedAt),
    digest: version.digest,
    evaluatorVersion: version.evaluatorVersion,
    capabilityRevision: version.capabilityRevision,
    recipients: version.recipients,
    manualMarkdown: version.manual.manualMarkdown,
    rules: version.manual.rules,
    coverage: version.manual.coverage,
    isActive: activation?.versionId === version.id,
  };
}

export type ActivationView = {
  skillId: string;
  versionId: string;
  /** The version's number, for display. */
  version: number;
  mode: ActivationMode;
  /** Bumps on every mode, version, recipient, or cap change. */
  generation: number;
  allowedRecipients: string[];
  dailyCap: number;
  updatedAt: string;
};

export async function activationView(db: Queryable, agentId: string, activation: Activation): Promise<ActivationView> {
  const { rows } = await db.query<{ version: number }>("select version from skill_versions where id = $1 and agent_id = $2", [activation.versionId, agentId]);
  return {
    skillId: activation.skillId,
    versionId: activation.versionId,
    version: rows[0]?.version ?? 0,
    mode: activation.mode,
    generation: activation.generation,
    allowedRecipients: activation.allowedRecipients,
    dailyCap: activation.dailyCap,
    updatedAt: iso(activation.updatedAt),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Bindings and enrollment

export type BindingItem = {
  id: string;
  skillId: string;
  sharedAddress: string;
  /** `list:<list-id>` or `sender:<address>`: the feed the platform enrolled from a test message. */
  sourceIdentity: string;
  sourceKind: SourceKind;
  enabled: boolean;
  /** The captured test message this binding was enrolled from. */
  enrolledFromEvent: string | null;
  createdAt: string;
};

export function bindingItem(binding: TriggerBinding): BindingItem {
  const eventId = binding.verification.eventId;
  return {
    id: binding.id,
    skillId: binding.skillId,
    sharedAddress: binding.sharedAddress,
    sourceIdentity: binding.sourceIdentity,
    sourceKind: binding.sourceKind,
    enabled: binding.enabled,
    enrolledFromEvent: typeof eventId === "string" ? eventId : null,
    createdAt: iso(binding.createdAt),
  };
}

/** A test message that reached the shared address carrying this skill's code and that nobody has enrolled yet. No text. */
export type CapturedMessageView = {
  eventId: string;
  receivedAt: string;
  sharedAddress: string;
  /** The From address. */
  from: string;
  /** The feed ingress authenticated the message as; null when no check passed. */
  identity: string | null;
  /** The owner can enroll this message's feed. */
  enrollable: boolean;
  /** Why it cannot be enrolled, in words for the owner. */
  problem: string | null;
};

export type BindingView = {
  /** The address to add to the mailing group; null when the deployment has none configured. */
  sharedAddress: string | null;
  /** The skill's enrollment code: put it in the text (body) of a test message sent through the feed. */
  enrollmentCode: string;
  /** The steps, in order, in words for the owner. */
  instructions: string[];
  /** Test messages carrying the code, newest first, ready to enroll. */
  captured: CapturedMessageView[];
  /** The feeds already enrolled for this skill. */
  bindings: BindingItem[];
  /**
   * Whether this deployment can take in a whole mailing group as one feed: the operator named a relay whose signature is
   * trusted to cover the group's List-Id (AQD_TRUSTED_LIST_RELAY_DOMAINS). Without one, a feed is one sender, whatever the
   * group delivers, and the dashboard says so before the owner connects it.
   */
  groupFeeds: boolean;
  /**
   * Messages that reached the shared address in the last 7 days and matched no feed of anyone, from any sender. Only a
   * count: their text is not kept and no sender is named. A skill that handles less mail than expected shows up here.
   */
  unmatchedRecent: number;
};

/** How far back `unmatchedRecent` counts. */
const UNMATCHED_WINDOW_DAYS = 7;

const MAX_CAPTURED = 20;
const UNAUTHENTICATED =
  "The test message did not authenticate as a list or a sender, so it does not identify a feed. Check how it was sent and send it again.";

type CapturedRow = { id: string; shared_address: string; source_identity: string | null; received_at: Date; from_address: string | null };

/**
 * The unassigned test messages that carry this skill's enrollment code, newest first, leaving out those whose feed is
 * enrolled by now (nothing is left to do with them). Ingress keeps the mail of an unassigned message only when it
 * carries a code of an existing skill, and the code is derived from ids only this owner is shown, so these are the
 * owner's own messages. Only metadata is returned.
 */
export async function capturedMessages(db: Queryable, agentId: string, skillId: string): Promise<CapturedMessageView[]> {
  if (!isUuid(skillId)) return [];
  const code = enrollmentCode(agentId, skillId);
  const { rows } = await db.query<CapturedRow>(
    `select e.id, e.shared_address, e.source_identity, e.received_at, e.mail -> 'from' ->> 'address' as from_address
     from inbound_events e
     where e.status = 'unassigned' and e.agent_id is null and e.mail is not null
       and position($1 in lower(e.mail ->> 'text')) > 0
       and not exists (
         select 1 from trigger_bindings b
         where b.enabled and b.shared_address = e.shared_address and b.source_identity = e.source_identity
       )
     order by e.received_at desc, e.id desc
     limit $2`,
    [code, MAX_CAPTURED],
  );
  return rows.map((row) => {
    const identity = v.safeParse(SourceIdentity, row.source_identity);
    return {
      eventId: row.id,
      receivedAt: iso(row.received_at),
      sharedAddress: row.shared_address,
      from: row.from_address ?? "",
      identity: identity.success ? identity.output : null,
      enrollable: identity.success,
      problem: identity.success ? null : UNAUTHENTICATED,
    };
  });
}

export async function bindingView(db: Queryable, agentId: string, skillId: string): Promise<BindingView> {
  let sharedAddress: string | null = null;
  try {
    sharedAddress = agentEmailAddress() ?? null;
  } catch {
    sharedAddress = null;
  }
  const code = enrollmentCode(agentId, skillId);
  const [captured, bindings, unmatched] = await Promise.all([
    capturedMessages(db, agentId, skillId),
    listBindings(db, agentId, skillId),
    sharedAddress === null
      ? Promise.resolve({ rows: [{ n: 0 }] })
      : db.query<{ n: number }>(
          `select count(*)::int as n from inbound_events
           where status = 'unassigned' and agent_id is null and review_reason = 'no_binding' and shared_address = $1
             and received_at > now() - $2 * interval '1 day'`,
          [sharedAddress, UNMATCHED_WINDOW_DAYS],
        ),
  ]);
  let groupFeeds = false;
  try {
    groupFeeds = trustedListRelayDomains().length > 0;
  } catch {
    groupFeeds = false;
  }
  const where = sharedAddress ?? "the shared agent address";
  return {
    sharedAddress,
    enrollmentCode: code,
    instructions: [
      sharedAddress === null
        ? "The shared agent address has not been set up on this deployment yet. Ask the person who runs it to set AQD_AGENT_EMAIL_ADDRESS."
        : `Add ${sharedAddress} to the mailing group (or the forwarding rule) whose mail this skill should handle.`,
      `Send one message through that group that contains this code in the body (not the subject): ${code}`,
      `When the message reaches ${where}, it appears here as a test message. Choose it to enroll that feed.`,
      "From the next email on that feed, the skill picks mail up. In shadow mode it only logs what it would have done. Check what the feed matches, shown next to it, before you rely on it.",
    ],
    captured,
    bindings: bindings.map(bindingItem),
    groupFeeds,
    unmatchedRecent: unmatched.rows[0]?.n ?? 0,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Imports

export type ImportExclusionView = { name: string; reason: "empty" | "oversize" | "duplicate" | "malformed" | "limit" | "unsupported"; detail?: string };

/** The result of one upload: what was kept and what was left out, and why. */
export type ImportResultView = {
  kind: "eml" | "csv";
  sourceId: string;
  accepted: number;
  excluded: ImportExclusionView[];
};

/** The open set of example messages a skill is collecting for its next research run. */
export type ImportsView = {
  open: { sourceId: string; examples: number; accepted: number; excluded: number; excludedBy: Record<string, number>; bytes: number } | null;
};

export async function importsView(db: Queryable, agentId: string, skillId: string): Promise<ImportsView> {
  const { rows } = await db.query<{ id: string; counters: Record<string, unknown>; examples: number }>(
    `select s.id, s.counters, (select count(*)::int from evidence_refs e where e.source_id = s.id and e.agent_id = s.agent_id) as examples
     from evidence_sources s
     where s.agent_id = $1 and s.skill_id = $2 and s.kind = 'import' and s.status = 'pending'`,
    [agentId, skillId],
  );
  const source = rows[0];
  if (!source) return { open: null };
  const counters = numbers(source.counters);
  return {
    open: {
      sourceId: source.id,
      examples: source.examples,
      accepted: counters.accepted ?? 0,
      excluded: counters.excluded ?? 0,
      excludedBy: numbers(source.counters.excludedBy),
      bytes: counters.importedBytes ?? 0,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Activity and effects

type ActivityBase = { id: string; at: string; cursor: string; skillId: string; skillTitle: string };

export type EffectRef = { id: string; status: EffectStatus };

export type DecisionItem = ActivityBase & {
  kind: "decision";
  mode: ActivationMode;
  action: DecisionAction;
  ruleId: string | null;
  recipient: string | null;
  reason: string;
  versionNumber: number;
  /** Who the message was from and its subject. Never its text. */
  from: { address: string; name: string };
  subject: string;
  effect: EffectRef | null;
};

export type ResearchItem = ActivityBase & {
  kind: "research";
  status: ResearchStatus;
  revision: number;
  error: string | null;
  /** The version approved from this run's manual, or null (the run's own status stays `ready_for_review`). */
  approvedVersion: number | null;
};

export type HeldItem = ActivityBase & {
  kind: "held";
  reason: HeldReason;
  mode: ActivationMode;
  versionNumber: number;
  /** Who the message was from and its subject. Never its text. */
  from: { address: string; name: string };
  subject: string;
};

export type ActivityItem = DecisionItem | ResearchItem | HeldItem;

export type ActivityResponse = {
  items: ActivityItem[];
  /** Pass as `before` to read the next page; null on the last page. */
  next: string | null;
};

export function activityItem(item: DecisionActivity | ResearchActivity | HeldActivity): ActivityItem {
  const base = { id: item.id, at: iso(item.at), cursor: item.cursor, skillId: item.skillId, skillTitle: item.skillTitle };
  if (item.kind === "held") {
    return { ...base, kind: "held", reason: item.reason, mode: item.mode, versionNumber: item.versionNumber, from: item.from, subject: item.subject };
  }
  if (item.kind === "research") return { ...base, kind: "research", status: item.status, revision: item.revision, error: item.error, approvedVersion: item.approvedVersion };
  return {
    ...base,
    kind: "decision",
    mode: item.mode,
    action: item.action,
    ruleId: item.ruleId,
    recipient: item.recipient,
    reason: item.reason,
    versionNumber: item.versionNumber,
    from: item.from,
    subject: item.subject,
    effect: item.effect,
  };
}

/** An outbound send, for the owner to settle when its outcome is unknown. */
export type EffectView = {
  id: string;
  skillId: string;
  status: EffectStatus;
  recipient: string;
  updatedAt: string;
  /** The owner can say whether it went out (status `unknown`). */
  resolvable: boolean;
};

type EffectRow = { id: string; skill_id: string; status: EffectStatus; recipient: string; updated_at: Date };

export async function effectView(db: Queryable, agentId: string, effectId: string): Promise<EffectView | null> {
  if (!isUuid(effectId)) return null;
  const { rows } = await db.query<EffectRow>("select id, skill_id, status, recipient, updated_at from outbox_effects where id = $1 and agent_id = $2", [effectId, agentId]);
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, skillId: row.skill_id, status: row.status, recipient: row.recipient, updatedAt: iso(row.updated_at), resolvable: row.status === "unknown" };
}

// ---------------------------------------------------------------------------------------------------------------
// The skill detail

export type EmailSkillDetail = {
  skill: SkillView;
  stage: SkillStage;
  /** The newest research run, or null before research starts. */
  research: ResearchView | null;
  /** Approved versions, newest first. */
  versions: VersionView[];
  activation: ActivationView | null;
  /** The shared address, the enrollment code, the steps, captured test messages, and enrolled feeds. */
  bindings: BindingView;
  imports: ImportsView;
  /** The latest decisions of this skill (at most 10), newest first. */
  recentDecisions: DecisionItem[];
};

const RECENT_DECISIONS = 10;

/** Everything the dashboard shows for one email skill. Throws SkillNotFoundError for a missing skill, a browser skill, or another agent's. */
export async function emailSkillDetail(db: Queryable, agent: PersonalAgent, skillId: string): Promise<EmailSkillDetail> {
  const skill = await getSkill(db, agent.id, skillId);
  if (skill?.kind !== "email_triage") throw new SkillNotFoundError();
  const [run, versions, activation, bindings, imports, activity] = await Promise.all([
    latestResearchRun(db, agent.id, skill.id),
    listVersions(db, agent.id, skill.id),
    getActivation(db, agent.id, skill.id),
    bindingView(db, agent.id, skill.id),
    importsView(db, agent.id, skill.id),
    listActivity(db, agent.id, { skillId: skill.id, limit: 50 }),
  ]);
  const research = run === null ? null : await researchView(db, agent, run);
  return {
    skill: skillView(skill),
    stage:
      skillStage({
        kind: skill.kind,
        runStatus: run?.status ?? null,
        runApproved: research?.approvedVersion != null,
        mode: activation?.mode ?? null,
        versions: versions.length,
      }) ?? "not_started",
    research,
    versions: versions.map((version) => versionView(version, activation)),
    activation: activation === null ? null : await activationView(db, agent.id, activation),
    bindings,
    imports,
    recentDecisions: activity.flatMap((item) => (item.kind === "decision" ? [activityItem(item) as DecisionItem] : [])).slice(0, RECENT_DECISIONS),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Subagents

export type SubagentTemplateView = {
  id: string;
  version: number;
  name: string;
  description: string;
  /** What the subagent may read or do, enforced by the tools mounted for it. */
  capabilities: string[];
  allowedStages: SubagentStageName[];
  /** The scope an attachment starts with. */
  defaultScope: Record<string, unknown>;
  /** The agent already has this template attached. */
  attached: boolean;
};

export type SubagentView = {
  id: string;
  templateId: string;
  templateVersion: number;
  displayName: string;
  /** From the template, null when the template is no longer offered. */
  templateName: string | null;
  /** What it can read or do. */
  capabilities: string[];
  /** The stages it is mounted in. */
  stages: SubagentStageName[];
  scope: Record<string, unknown>;
  /** It serves every skill of the agent. */
  allSkills: boolean;
  /** The skills it serves when `allSkills` is false. A skill that no longer exists is left out. */
  skills: { id: string; title: string }[];
  enabled: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type SubagentsResponse = { templates: SubagentTemplateView[]; attachments: SubagentView[] };

export function subagentTemplateView(template: SubagentTemplate, attached: boolean): SubagentTemplateView {
  return {
    id: template.id,
    version: template.version,
    name: template.name,
    description: template.description,
    capabilities: [...template.capabilities],
    allowedStages: [...template.allowedStages],
    defaultScope: { ...template.defaultScope },
    attached,
  };
}

export function subagentView(
  attachment: SubagentAttachment,
  templates: readonly SubagentTemplate[],
  skillTitles: ReadonlyMap<string, string>,
): SubagentView {
  const template = templates.find((candidate) => candidate.id === attachment.templateId);
  return {
    id: attachment.id,
    templateId: attachment.templateId,
    templateVersion: attachment.templateVersion,
    displayName: attachment.displayName,
    templateName: template?.name ?? null,
    capabilities: template ? [...template.capabilities] : [],
    stages: attachment.allowedStages,
    scope: attachment.scope,
    allSkills: attachment.skillIds === null,
    skills: (attachment.skillIds ?? []).flatMap((id) => {
      const title = skillTitles.get(id);
      return title === undefined ? [] : [{ id, title }];
    }),
    enabled: attachment.enabled,
    revision: attachment.revision,
    createdAt: iso(attachment.createdAt),
    updatedAt: iso(attachment.updatedAt),
  };
}

/** Titles of the agent's skills by id, for naming the skills a subagent serves. */
export async function skillTitles(db: Queryable, agentId: string): Promise<Map<string, string>> {
  const { rows } = await db.query<{ id: string; title: string }>("select id, title from skills where agent_id = $1", [agentId]);
  return new Map(rows.map((row) => [row.id, row.title]));
}

// ---------------------------------------------------------------------------------------------------------------
// Connections

export type ConnectionView = {
  id: string;
  vendor: ConnectionVendor;
  accountLabel: string;
  /** The Gmail account Composio reported when the connection was activated; null until then. */
  mailbox: string | null;
  status: ConnectionStatus;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
};

/** A connection without its secret reference or scope: the owner sees the account, not how it is reached. */
export function connectionView(connection: Connection): ConnectionView {
  return {
    id: connection.id,
    vendor: connection.vendor,
    accountLabel: connection.accountLabel,
    mailbox: connection.mailbox,
    status: connection.status,
    createdAt: iso(connection.createdAt),
    updatedAt: iso(connection.updatedAt),
    revokedAt: connection.revokedAt === null ? null : iso(connection.revokedAt),
  };
}

export type ConnectionsResponse = {
  connections: ConnectionView[];
  /** Gmail can be connected (a Composio key is set). Without it, use an import. */
  gmailAvailable: boolean;
};

export type ConnectionStartResponse = {
  connection: ConnectionView;
  /** Where the owner connects their Gmail account. Null when Composio gave no link (for example, the account is already connected): refresh the connection instead. */
  redirectUrl: string | null;
};

export type ConnectionRefreshResponse = {
  connection: ConnectionView;
  /** Composio reported the Gmail account as connected on this refresh. */
  connected: boolean;
};

export type ConnectionRevokeResponse = {
  connection: ConnectionView;
  /** Research runs that were reading through the connection and were stopped. */
  settledRuns: number;
};

export type NarrationResponse = { transcript: string };

// ---------------------------------------------------------------------------------------------------------------
// You: the profile, the notification settings, and the conversation log (docs/platform/PERSONAL_LAYER.md)

export type ProfileFieldView = {
  key: ProfileKey;
  value: string;
  /** Where the value came from: the owner typed it on the dashboard, or the agent picked it up from something they said. */
  source: ProfileSource;
  updatedAt: string;
};

export type OwnerSettingsView = {
  notifyChannel: NotifyChannel;
  notifyEmail: string | null;
  /** The address was proved with a code. Choosing email needs it. */
  notifyEmailVerified: boolean;
  /** Minutes since local midnight: no message of the agent's own goes out from `quietStart` to `quietEnd` (past midnight when it is the later of the two). */
  quietStart: number;
  quietEnd: number;
  weekend: Weekday[];
  dailyCap: number;
  maxDailyCap: number;
};

export type ProfileView = {
  /** The fields that are set, in the order the form shows them. */
  fields: ProfileFieldView[];
  /** The most characters of each value. */
  limits: Record<ProfileKey, number>;
  settings: OwnerSettingsView;
  /** The zone the agent reads the owner's clock in: their time zone when set, else the deployment's default. */
  zone: string;
  zoneIsDefault: boolean;
};

export async function profileView(db: Queryable, agentId: string): Promise<ProfileView> {
  const [fields, settings] = await Promise.all([getProfileFields(db, agentId), getOwnerSettings(db, agentId)]);
  const timezone = fields.find((field) => field.key === "timezone")?.value;
  return {
    fields: fields.map((field) => ({ key: field.key, value: field.value, source: field.source, updatedAt: iso(field.updatedAt) })),
    limits: { ...PROFILE_LIMITS },
    settings: { ...settings, maxDailyCap: MAX_DAILY_CAP },
    zone: zoneFor(timezone),
    zoneIsDefault: timezone === undefined,
  };
}

/** One turn of the owner's conversation log. Another agent's turns, and anything before the owner's last forget, are never in it. */
export type TurnView = {
  id: string;
  channel: OwnerChannel;
  kind: OwnerTurnKind;
  /** The turn is the owner's own words (what they typed, chose or said). An approval or an activation is rendered by the system. */
  ownWords: boolean;
  skillId: string | null;
  skillTitle: string | null;
  ownerText: string;
  /** What the owner had been shown or asked (the question prompts of a batch of answers). Not their words. */
  contextText: string | null;
  /** What the agent replied, when it did. */
  replyText: string | null;
  createdAt: string;
  /** Pass as `before` to read the turns older than this one. */
  cursor: string;
};

export type TurnsResponse = { items: TurnView[]; next: string | null };

export function turnView(turn: OwnerTurn): TurnView {
  return {
    id: turn.id,
    channel: turn.channel,
    kind: turn.kind,
    // The command they typed is theirs, though it is not "own words" for the memory gates (it says nothing a memory could hold).
    ownWords: OWN_WORDS_KINDS.includes(turn.kind) || turn.kind === "command",
    skillId: turn.skillId,
    skillTitle: turn.skillTitle,
    ownerText: turn.ownerText,
    contextText: turn.contextText,
    replyText: turn.replyText,
    createdAt: iso(turn.createdAt),
    cursor: turn.cursor,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Memory: what the agent remembers about the owner (docs/platform/PERSONAL_LAYER.md, PR B)

export type MemoryEntryView = {
  id: string;
  target: MemoryTarget;
  text: string;
  /** `pending` entries are suggestions: they wait for the owner and no model has seen them. */
  state: MemoryState;
  source: MemorySource;
  /** Where it came from, in words: "added by you", "from your answers in Invoice triage", "from WhatsApp". */
  origin: string;
  skillId: string | null;
  skillTitle: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MemoryView = {
  /** Entries in force, oldest first. */
  preferences: MemoryEntryView[];
  notes: MemoryEntryView[];
  /** Suggestions waiting for the owner to confirm or dismiss, oldest first. */
  pending: MemoryEntryView[];
  /** Characters of active text per list, and what each list may hold. */
  usage: Record<MemoryTarget, { used: number; limit: number }>;
  limits: { entry: number; entries: number; pending: number; pendingDays: number };
  /** The newest rolling summary of their conversations (written by the summariser), or null. Nothing from before their last forget. */
  summary: { text: string; uptoAt: string } | null;
};

/** The answer to adding an entry: what happened to it, and memory as it is now. */
export type MemoryAddResponse = { outcome: "added" | "pending" | "confirmed" | "duplicate" | "already_pending"; view: MemoryView };

/** The answer to forgetting everything: what was cleared (counts only). */
export type ForgetResponse = { cleared: ForgetCounts };

/** Where an entry came from, in words the owner recognises. Pure: the entry's source, and the turn it was learned from when there still is one. */
export function memoryOrigin(source: MemorySource, turn: { kind: OwnerTurnKind; channel: OwnerChannel } | null, skillTitle: string | null): string {
  if (source === "dashboard") return "added by you";
  if (source === "whatsapp" || turn?.channel === "whatsapp") return "from WhatsApp";
  if (turn === null) return "picked up from something you told your agent";
  const where = skillTitle === null ? "" : ` in ${skillTitle}`;
  if (turn.kind === "answers") return `from your answers${where}`;
  if (turn.kind === "goal") return `from what you asked for${where}`;
  return "picked up from something you told your agent";
}

type MemoryViewRow = {
  id: string;
  target: MemoryTarget;
  text: string;
  state: MemoryState;
  source: MemorySource;
  skill_id: string | null;
  skill_title: string | null;
  turn_kind: OwnerTurnKind | null;
  turn_channel: OwnerChannel | null;
  created_at: Date;
  updated_at: Date;
};

export async function memoryView(db: Queryable, agentId: string): Promise<MemoryView> {
  const [{ rows }, context] = await Promise.all([
    db.query<MemoryViewRow>(
      `select m.id, m.target, m.text, m.state, m.source, m.skill_id, s.title as skill_title, t.kind as turn_kind, t.channel as turn_channel, m.created_at, m.updated_at
       from agent_memories m
       left join owner_turns t on t.id = m.source_turn_id and t.agent_id = m.agent_id
       left join skills s on s.id = m.skill_id and s.agent_id = m.agent_id
       where m.agent_id = $1 order by m.created_at, m.id`,
      [agentId],
    ),
    ownerContext(db, agentId, { purpose: "whatsapp" }),
  ]);
  const views: MemoryEntryView[] = rows.map((row) => ({
    id: row.id,
    target: row.target,
    text: row.text,
    state: row.state,
    source: row.source,
    origin: memoryOrigin(row.source, row.turn_kind === null || row.turn_channel === null ? null : { kind: row.turn_kind, channel: row.turn_channel }, row.skill_title),
    skillId: row.skill_id,
    skillTitle: row.skill_title,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }));
  const used = (target: MemoryTarget) => views.filter((entry) => entry.state === "active" && entry.target === target).reduce((sum, entry) => sum + Array.from(entry.text).length, 0);
  return {
    preferences: views.filter((entry) => entry.state === "active" && entry.target === "preferences"),
    notes: views.filter((entry) => entry.state === "active" && entry.target === "notes"),
    pending: views.filter((entry) => entry.state === "pending"),
    usage: { preferences: { used: used("preferences"), limit: MEMORY_LIMITS.chars.preferences }, notes: { used: used("notes"), limit: MEMORY_LIMITS.chars.notes } },
    limits: { entry: MEMORY_LIMITS.entry, entries: MEMORY_LIMITS.entries, pending: MEMORY_LIMITS.pending, pendingDays: PENDING_MEMORY_DAYS },
    summary: context.summary === null ? null : { text: context.summary.text, uptoAt: iso(context.summary.uptoAt) },
  };
}

/** A destination the owner approved in another of their skills, offered as a one-click "add" when they approve destinations for this one. */
export type KnownDestination = { label: string; address: string; skillTitle: string };

const MAX_KNOWN_DESTINATIONS = 20;

/**
 * The destinations approved in the agent's other skills (from their recalls), each once, newest skill first. Offered, never
 * applied: the owner adds one with a click, and a destination only counts once they submit it with their answers.
 */
export async function knownDestinations(db: Queryable, agentId: string, exceptSkillId: string): Promise<KnownDestination[]> {
  const { rows } = await db.query<{ recall: unknown }>(
    "select recall from skill_recalls where agent_id = $1 and skill_id <> $2 order by updated_at desc, skill_id limit 10",
    [agentId, exceptSkillId],
  );
  const seen = new Set<string>();
  const destinations: KnownDestination[] = [];
  for (const row of rows) {
    const recall = v.safeParse(SkillRecall, row.recall);
    if (!recall.success) continue;
    for (const recipient of recall.output.recipients) {
      const key = recipient.address.toLowerCase();
      if (seen.has(key) || destinations.length >= MAX_KNOWN_DESTINATIONS) continue;
      seen.add(key);
      destinations.push({ label: recipient.label, address: key, skillTitle: recall.output.title });
    }
  }
  return destinations;
}
