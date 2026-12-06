// Skill recall (docs/platform/PERSONAL_LAYER.md, PR B): a code-built, allowlisted record of one approved skill, so that when the
// owner sets up the next skill the research can say "last time you said..." instead of asking from scratch. It holds the skill's
// goal, the destinations the owner approved, the sensitive topics and forbidden actions of its brief, the owner's own answers (the
// choice's label, never its id) and one plain line for each rule.
//
// "Code-built" is the point. Nothing here is model prose: every field is read from the approved version, the research run's
// question log and the activation, and each string goes through `scrub` and is cut to one line. A rule is described from its
// predicates by this module, not from the rationale the model wrote beside it. A recall is context for what the agent proposes
// (hard boundary 3): it never authorises a destination, which still comes only from the run's approved recipients or from the
// evidence, and it is never an input of a mail decision (hard boundary 1).
//
// It is rebuilt when a version is approved and whenever an activation changes, and it describes the skill's newest version with the
// mode the skill is in now.
import * as v from "valibot";
import { isUuid, ManualProposal, Question, SkillRecall, type DecisionAction, type Predicate, type Recipient, type Rule } from "../contracts";
import { inTransaction, type Queryable } from "../db";
import { cleanText, cutText, refusalFor, scrub } from "./refusals";
import { log } from "../../log";
import { failureFields, storedContextText } from "./turns";

const MAX_ANSWERED = 12;
const MAX_RULES = 12;

/** One line, safe to keep: whitespace collapsed, secrets taken out, an order to the agent replaced, cut to `max`. */
function line(text: string, max: number): string {
  const one = cleanText(text);
  if (refusalFor(one)?.code === "aimed_at_agent") return "[removed]";
  return cutText(cleanText(scrub(one)), max);
}

const list = (items: readonly string[], max: number, count: number): string[] => items.slice(0, count).map((item) => line(item, max)).filter((item) => item !== "");

/**
 * A question prompt as an `answers` turn keeps it in its `context_text` (one line, scrubbed the way the turn is stored), so a prompt can be
 * found among the lines of the turns after a forget. Questions have no other mark in the log: the turn lists them by their prompts.
 */
const promptKey = (prompt: string): string => storedContextText(prompt.replace(/\s+/g, " ").trim()).replace(/\s+/g, " ").trim();

/** "a, b and c" for up to three terms, then "a, b, c and 2 more". */
function joined(items: readonly string[]): string {
  const shown = items.slice(0, 3).map((item) => `"${item}"`);
  const more = items.length - shown.length;
  return `${shown.slice(0, -1).join(", ")}${shown.length > 1 ? " or " : ""}${shown.at(-1) ?? ""}${more > 0 ? ` (and ${more} more)` : ""}`;
}

function describePredicate(predicate: Predicate, categories: ReadonlyMap<string, string>): string {
  switch (predicate.type) {
    case "from_domain":
      return `it is from ${joined(predicate.domains)}`;
    case "from_address":
      return `it is from ${joined(predicate.addresses)}`;
    case "subject_contains":
      return `the subject has ${joined(predicate.terms)}`;
    case "body_contains":
      return `the text has ${joined(predicate.terms)}`;
    case "has_attachment":
      return predicate.value ? "it has an attachment" : "it has no attachment";
    case "header_present":
      return `it has the ${predicate.name} header`;
    case "auto_generated":
      return "it is an automatic message";
    case "category":
      return `it is ${categories.get(predicate.id) ?? predicate.id}`;
  }
}

const ACTION_TEXT: Record<DecisionAction, string> = { forward: "forward it", review: "send it to the owner to review", skip: "leave it alone" };

/** One plain line for a rule: when its conditions hold, what the agent does. Built from the rule's predicates and the destination's name. */
export function describeRule(rule: Rule, recipients: readonly Pick<Recipient, "id" | "label">[], categories: ReadonlyMap<string, string> = new Map()): string {
  const when = rule.all.map((predicate) => describePredicate(predicate, categories)).join(" and ");
  const to = rule.action === "forward" ? ` to ${recipients.find((recipient) => recipient.id === rule.recipientId)?.label ?? "an approved destination"}` : "";
  return `When ${when}, ${ACTION_TEXT[rule.action]}${to}.`;
}

type Source = {
  title: string;
  goal: string;
  version_id: string;
  version: number;
  manual: unknown;
  recipients: unknown;
  run_answers: unknown;
  run_questions: unknown;
  mode: string | null;
  /** The owner has asked to be forgotten at some point. */
  forgot: boolean;
  /**
   * The questions the owner answered since their last forget, as the `answers` turns of this run after it recorded them (one prompt a
   * line, in the turn's `context_text`). Empty when they never forgot: then no answer is held back.
   */
  answered_prompts: string;
};

/**
 * The recall of one skill as it would be stored now, or null when it has nothing to recall: not an email skill of this agent,
 * or no approved version yet. Reads only this agent's rows.
 */
export async function buildSkillRecall(db: Queryable, agentId: string, skillId: string): Promise<{ versionId: string; recall: SkillRecall } | null> {
  if (!isUuid(skillId)) return null;
  const { rows } = await db.query<Source>(
    `select s.title, s.goal, ver.id as version_id, ver.version, ver.manual, ver.recipients,
            r.answers as run_answers, r.question_log as run_questions, act.mode,
            (a.forgot_at is not null) as forgot,
            coalesce((
               select string_agg(t.context_text, E'\\n') from owner_turns t
               where a.forgot_at is not null and t.agent_id = s.agent_id and t.run_id = r.id and t.kind = 'answers' and t.created_at > a.forgot_at
            ), '') as answered_prompts
     from skills s
     join personal_agents a on a.id = s.agent_id
     join lateral (select * from skill_versions v where v.skill_id = s.id and v.agent_id = s.agent_id order by v.version desc limit 1) ver on true
     left join research_runs r on r.id = ver.research_run_id and r.agent_id = ver.agent_id
     left join activations act on act.skill_id = s.id and act.agent_id = s.agent_id
     where s.id = $1 and s.agent_id = $2 and s.kind = 'email_triage'`,
    [skillId, agentId],
  );
  const row = rows[0];
  if (!row) return null;
  const manual = v.safeParse(ManualProposal, row.manual);
  if (!manual.success) return null; // A manual that no longer parses is not recalled, rather than recalled wrongly.
  const recipients = v.safeParse(v.array(v.object({ id: v.string(), address: v.string(), label: v.string() })), row.recipients);
  const approved = recipients.success ? recipients.output : [];

  // What the owner answered, with the label of the choice they picked. Answers they gave before their last forget are not brought
  // back by a rebuild: the forget removed their words, and neither a later approval nor a later activation renews them. Whether
  // an answer is theirs to keep is judged by when they said it: the run's answers are one merged map (`research_runs.answers`, which a
  // forget does not touch), so an answer is kept only when the question it answers is in an `answers` turn of this run after the
  // forget (a forget deletes the earlier turns). Any one answer after it does not bring back the rest. This is by when they said it,
  // not by when the version was approved: the owner can answer, forget, and approve what the answers produced after.
  const answeredSinceForget = row.forgot ? new Set(row.answered_prompts.split("\n").map(promptKey)) : null;
  const answers = v.safeParse(v.record(v.string(), v.string()), row.run_answers);
  const asked = v.safeParse(v.array(Question), row.run_questions);
  const answered: SkillRecall["answered"] = [];
  if (answers.success && asked.success) {
    for (const question of asked.output) {
      const given = answers.output[question.id];
      if (given === undefined) continue;
      if (answeredSinceForget !== null && !answeredSinceForget.has(promptKey(question.prompt))) continue;
      const label = question.choices.find((choice) => choice.id === given)?.label ?? given;
      answered.push({ prompt: line(question.prompt, 500), answer: line(label, 1000) });
      if (answered.length >= MAX_ANSWERED) break;
    }
  }

  const categories = new Map(manual.output.categories.map((category) => [category.id, line(category.description, 120)] as const));
  const rules = [...manual.output.rules]
    .sort((a, b) => b.priority - a.priority)
    .slice(0, MAX_RULES)
    .map((rule) => ({ action: rule.action, does: line(describeRule(rule, approved, categories), 300) }));

  const recall = v.parse(SkillRecall, {
    title: line(row.title, 200),
    goal: line(row.goal, 300),
    versionNumber: row.version,
    mode: row.mode === "shadow" || row.mode === "live" ? row.mode : "paused",
    recipients: approved.slice(0, 20).map((recipient) => ({ label: line(recipient.label, 120), address: cutText(cleanText(recipient.address), 320) })),
    sensitiveTopics: list(manual.output.brief.sensitiveTopics, 200, 20),
    forbiddenActions: list(manual.output.brief.forbiddenActions, 64, 10),
    answered,
    rules,
  });
  return { versionId: row.version_id, recall };
}

/**
 * Rebuilds the recall of a skill and stores it (one row per skill), or removes the row when the skill has nothing to recall.
 * Called after a version is approved and after every activation change. Returns the stored recall, or null.
 */
export async function refreshSkillRecall(db: Queryable, agentId: string, skillId: string): Promise<SkillRecall | null> {
  return inTransaction(db, async (tx) => {
    // The lock every writer of this agent's memory takes, and the one a forget holds until it commits. The recall holds the owner's
    // answers, so it is read and written in one step with a forget on one side of it: without the lock a rebuild that read the
    // answers just before the forget could write them back just after it.
    await tx.query("select 1 from personal_agents where id = $1 for no key update", [agentId]);
    const built = await buildSkillRecall(tx, agentId, skillId);
    if (built === null) {
      if (isUuid(skillId)) await tx.query("delete from skill_recalls where skill_id = $1 and agent_id = $2", [skillId, agentId]);
      return null;
    }
    await tx.query(
      `insert into skill_recalls (skill_id, agent_id, version_id, recall) values ($1, $2, $3, $4::jsonb)
       on conflict (skill_id) do update set version_id = excluded.version_id, recall = excluded.recall, updated_at = now()
       where skill_recalls.agent_id = excluded.agent_id`,
      [skillId, agentId, built.versionId, JSON.stringify(built.recall)],
    );
    return built.recall;
  });
}

/**
 * `refreshSkillRecall` for the routes that approve a version or change an activation: those have already succeeded, so a recall
 * that cannot be rebuilt (the database blinked) is logged by class and code and never fails them. The next change rebuilds it.
 */
export async function refreshSkillRecallSafely(db: Queryable, agentId: string, skillId: string): Promise<void> {
  try {
    await refreshSkillRecall(db, agentId, skillId);
  } catch (error) {
    log.warn("owner.recall_refresh_failed", { skillId, ...failureFields(error) });
  }
}
