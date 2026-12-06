// What each place the owner acts records in their conversation log (docs/platform/PERSONAL_LAYER.md, PR A item 3). The routes
// call these after the action has succeeded, so recording can never undo or block it; each one is best-effort and
// returns the turn, or null when it could not be recorded (the failure is logged by class and code, never by text).
//
// | Action                                       | Kind        | owner_text                                   | context_text                |
// | Skill created, or its title or goal patched; | goal        | the title, goal and reviewed narration       | not used                    |
// | research started with a narration            |             |                                              |                             |
// | Answers submitted                            | answers     | one line per answer: the choice label or text | the question prompts, same order |
// | Version approved                             | approval    | "Approved version N of {title}"              | not used                    |
// | Activation mode changed                      | activation  | the mode, rendered                           | not used                    |
//
// `approval` and `activation` turns are rendered by the system: they are kept for the summary and the history, and they are
// not the owner's own words (OWN_WORDS_KINDS leaves them out). A choice label in an `answers` turn was written by the synthesis model,
// so an address, link, domain name or phone number in it is taken out before it is stored (see `answersTurnText`).
import type { ActivationMode, OwnerChannel } from "../contracts";
import type { Queryable } from "../db";
import type { Skill, SkillVersion } from "../skills";
import { withoutHandles } from "./own-words";
import { recordOwnerTurnSafely, storedOwnerText, type OwnerTurn } from "./turns";

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The owner's title, goal and reviewed narration, as the words of a `goal` turn. Absent parts are left out. */
export function goalTurnText(parts: { title?: string; goal?: string; narration?: string }): string {
  return [
    parts.title !== undefined && `Title: ${oneLine(parts.title)}`,
    parts.goal !== undefined && `Goal: ${parts.goal.trim()}`,
    parts.narration !== undefined && parts.narration.trim() !== "" && `Narration: ${parts.narration.trim()}`,
  ]
    .filter((line): line is string => line !== false)
    .join("\n");
}

type AskedQuestion = { id: string; prompt: string; choices: readonly { id: string; label: string }[] };

/**
 * The words of an `answers` turn: one line per answer, the label of the choice the owner picked or the text they wrote, and,
 * as context in the same order, the prompts they were answering. What they were asked is not their words, so it is context.
 *
 * A choice label is written by the synthesis model, from what the mail evidence held, and the owner only picked it: an address, link,
 * domain name or phone number in it is not something they wrote, so it is taken out (`[removed]`) before the line is stored. The turn
 * is read back as the owner's own words (memory, profile, reminders and summaries count a handle as theirs only when it is in them), and
 * a label that echoed `pay@evil.test` must not make that address theirs. The text they typed in a free-text answer is theirs whole.
 */
export function answersTurnText(answers: Readonly<Record<string, string>>, questions: readonly AskedQuestion[]): { ownerText: string; contextText: string } {
  const asked = new Map(questions.map((question) => [question.id, question] as const));
  const ownerLines: string[] = [];
  const contextLines: string[] = [];
  for (const [id, answer] of Object.entries(answers)) {
    const question = asked.get(id);
    const chosen = question?.choices.find((choice) => choice.id === answer);
    ownerLines.push(oneLine(chosen === undefined ? answer : withoutHandles(chosen.label)));
    contextLines.push(oneLine(question?.prompt ?? id));
  }
  return { ownerText: ownerLines.join("\n"), contextText: contextLines.join("\n") };
}

/** "Approved version 2 of Invoice triage": rendered by the system, not the owner's words. */
export const approvalTurnText = (title: string, version: number): string => `Approved version ${version} of ${oneLine(title)}`;

/** The activation mode, rendered: by the system, not the owner's words. */
export function activationTurnText(title: string, mode: ActivationMode, version: number): string {
  const name = oneLine(title);
  return mode === "paused" ? `Paused ${name} (version ${version})` : `Set ${name} to ${mode} mode (version ${version})`;
}

const DASHBOARD: OwnerChannel = "dashboard";

/**
 * A skill created, or its title or goal patched (`only` names the parts that were patched), or research started on a skill
 * that has a narration. With `skipIfSame`, nothing is recorded when the skill's newest goal turn already says exactly this, so
 * starting research again on an unchanged skill does not repeat the owner's words in the log.
 */
export async function recordGoalTurn(
  db: Queryable,
  skill: Pick<Skill, "id" | "agentId" | "title" | "goal" | "intent">,
  options: { only?: readonly ("title" | "goal")[]; narration?: boolean; runId?: string; skipIfSame?: boolean } = {},
): Promise<OwnerTurn | null> {
  const only = options.only ?? ["title", "goal"];
  const ownerText = goalTurnText({
    ...(only.includes("title") ? { title: skill.title } : {}),
    ...(only.includes("goal") ? { goal: skill.goal } : {}),
    ...(options.narration === true && skill.intent.narration !== undefined ? { narration: skill.intent.narration } : {}),
  });
  if (ownerText === "") return null;
  try {
    if (options.skipIfSame === true) {
      const latest = await db.query<{ owner_text: string }>(
        "select owner_text from owner_turns where agent_id = $1 and skill_id = $2 and kind = 'goal' order by created_at desc, id desc limit 1",
        [skill.agentId, skill.id],
      );
      if (latest.rows[0]?.owner_text === storedOwnerText(ownerText)) return null;
    }
  } catch {
    // The comparison is only to avoid a repeat: when it cannot be made, the turn is recorded.
  }
  return recordOwnerTurnSafely(db, { agentId: skill.agentId, channel: DASHBOARD, kind: "goal", skillId: skill.id, ...(options.runId === undefined ? {} : { runId: options.runId }), ownerText });
}

/** Answers submitted for a skill's research run. Nothing is recorded when there were no answers (destinations alone are not answers). */
export function recordAnswersTurn(
  db: Queryable,
  input: { agentId: string; skillId: string; runId: string; answers: Readonly<Record<string, string>>; questions: readonly AskedQuestion[] },
): Promise<OwnerTurn | null> {
  if (Object.keys(input.answers).length === 0) return Promise.resolve(null);
  const { ownerText, contextText } = answersTurnText(input.answers, input.questions);
  return recordOwnerTurnSafely(db, { agentId: input.agentId, channel: DASHBOARD, kind: "answers", skillId: input.skillId, runId: input.runId, ownerText, contextText });
}

/** A version approved. */
export function recordApprovalTurn(db: Queryable, skill: Pick<Skill, "id" | "agentId" | "title">, version: Pick<SkillVersion, "version" | "researchRunId">): Promise<OwnerTurn | null> {
  return recordOwnerTurnSafely(db, {
    agentId: skill.agentId,
    channel: DASHBOARD,
    kind: "approval",
    skillId: skill.id,
    runId: version.researchRunId,
    ownerText: approvalTurnText(skill.title, version.version),
  });
}

/** An activation whose mode (or version) changed. Nothing is recorded when the owner saved the same thing again. */
export function recordActivationTurn(
  db: Queryable,
  skill: Pick<Skill, "id" | "agentId" | "title">,
  change: { mode: ActivationMode; versionId: string; version: number; previous: { mode: ActivationMode; versionId: string } | null },
): Promise<OwnerTurn | null> {
  if (change.previous !== null && change.previous.mode === change.mode && change.previous.versionId === change.versionId) return Promise.resolve(null);
  return recordOwnerTurnSafely(db, {
    agentId: skill.agentId,
    channel: DASHBOARD,
    kind: "activation",
    skillId: skill.id,
    ownerText: activationTurnText(skill.title, change.mode, change.version),
  });
}

/**
 * An entry the owner wrote or rewrote in the Memory tab. It is their own words (a `memory` turn counts as such), so an address
 * or a name in it is theirs when a later review restates it. It is kept in the history, and it is nothing for the memory review to
 * read: the entry is already saved, by the owner.
 */
export function recordMemoryTurn(db: Queryable, agentId: string, text: string): Promise<OwnerTurn | null> {
  return recordOwnerTurnSafely(db, { agentId, channel: DASHBOARD, kind: "memory", ownerText: text }, { review: false });
}
