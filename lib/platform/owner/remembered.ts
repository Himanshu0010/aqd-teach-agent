// Where a preselected answer comes from (docs/platform/PERSONAL_LAYER.md, "Using memory when a skill is set up").
//
// The synthesis model may say that a question's answer was remembered (`Question.remembered`), and the page then preselects that choice
// and shows a note as "From earlier". A preselected answer is a statement about what the owner said, so a model that read mail, and can
// be steered by it, must not be the one making it: it could cite a real earlier skill with the choice and the note it wants, and a hurried
// owner would submit it as theirs. The stage runner only checks that the ids it cites are in the owner context the attempt was given and
// that the choice is one of the question's own (`rememberedProblems`). This module closes the rest, in code, from the same frozen text:
//
//  - the note is written here from the cited source (the earlier skill's own recorded answer, or the memory entry's own text), never taken
//    from the model;
//  - the choice stays preselected only when the source supports it: it is worded exactly as an answer the owner gave in the cited earlier
//    skill, or the cited memory entry says it in so many words and says nothing against it ("Never forward invoices to the accountant"
//    does not say "Forward invoices to the accountant"). Otherwise the question keeps its note (the owner reads what they said before)
//    and the owner picks for themselves;
//  - when this skill's own goal already says everything the cited memory entry says (the addresses it names and every other word of it
//    are in the goal, or the entry and the goal both say the preselected choice in so many words), the note points at the goal and does
//    not quote the entry: the owner wrote the goal for this task, and an entry is the agent's own record, whose wording is not theirs.
//    An entry that says not, never, stop, closed or the like is always quoted, since it may be what the goal no longer reflects; and so
//    is one that says anything the goal does not (an entry that "invoices now go to ap@" is not stated by a goal naming ap@ for disputes).
//
// The sources are read back from the owner block the stage was shown (`renderOwnerContext`, purpose `synthesis`), the way the ids are
// (`idsInOwnerContext`): every entry in it is one line, so no text of an entry can add a line that looks like another.
import type { Question } from "../contracts";
import { handlesIn } from "./own-words";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const MEMORY_LINE = new RegExp(`^\\[(${UUID})\\] (.+)$`);
const SKILL_LINE = new RegExp(`^- \\[(${UUID})\\] (.+?) \\(version \\d+, \\w+\\)\\. Goal: `);
// The prompt is read lazily, so an answer that itself says `", the owner chose "` stays whole in the answer and cannot pass for another one.
const ANSWER_LINE = /^ {2}Asked "(.*?)", the owner chose "(.*)"$/;

export type OwnerSources = {
  /** Memory entries (preferences and notes) by id, with their text. */
  memories: Map<string, string>;
  /** Earlier skills by id, with their title and the answers the owner gave in them. */
  skills: Map<string, { title: string; answered: { prompt: string; answer: string }[] }>;
};

/** What the owner block shows, by id: the memory entries and, for each earlier skill, its title and the answers recorded for it. */
export function ownerSources(block: string | undefined): OwnerSources {
  const sources: OwnerSources = { memories: new Map(), skills: new Map() };
  if (block === undefined) return sources;
  let current: { title: string; answered: { prompt: string; answer: string }[] } | undefined;
  for (const line of block.split("\n")) {
    const memory = MEMORY_LINE.exec(line);
    if (memory !== null) {
      sources.memories.set(memory[1]!, memory[2]!);
      current = undefined;
      continue;
    }
    const skill = SKILL_LINE.exec(line);
    if (skill !== null) {
      current = { title: skill[2]!, answered: [] };
      sources.skills.set(skill[1]!, current);
      continue;
    }
    const answer = ANSWER_LINE.exec(line);
    if (answer !== null && current !== undefined) {
      current.answered.push({ prompt: answer[1]!, answer: answer[2]! });
      continue;
    }
    // Any other line that is not part of a skill's block (a section heading, a blank line, the next entry) ends it.
    if (!line.startsWith("  ")) current = undefined;
  }
  return sources;
}

/** A text as it is compared: one line, lower case, no punctuation at its ends. */
const same = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase().replace(/^[\s.,;:!?"'()]+|[\s.,;:!?"'()]+$/g, "");

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** How alike two prompts are: the share of the words they have in common (0 to 1). */
function likeness(a: string, b: string): number {
  const left = wordsOf(a);
  const right = wordsOf(b);
  if (left.size === 0 || right.size === 0) return 0;
  let common = 0;
  for (const word of left) if (right.has(word)) common++;
  return common / (left.size + right.size - common);
}

/** The prompts that are alike enough for an earlier answer to be shown beside a question (and never enough to preselect it). */
const LIKE_ENOUGH = 0.3;
/** The shortest choice label a memory entry can settle: a one-word label ("Yes", "No", "Review") is inside nearly every entry. */
const LEAST_LABEL_CHARS = 8;
const NOTE_LIMIT = 200;

const cut = (text: string): string => (text.length <= NOTE_LIMIT ? text : `${text.slice(0, NOTE_LIMIT - 1).trimEnd()}…`);

/** A text's words in order, lower case; "don't" is one word ("dont"), so its negation is not lost. */
const wordList = (text: string): string[] => text.toLowerCase().replace(/(\p{L})['’]t\b/gu, "$1t").match(/[\p{L}\p{N}]+/gu) ?? [];

/** Words that turn a text against what it names: "never forward ...", "stop sending to ...", "that mailbox is being shut down". */
const TURNING = new Set(
  (
    "not never no nor none nothing dont doesnt didnt wont cant cannot shouldnt mustnt isnt arent wasnt stop stopped stopping cease ceased quit " +
    "avoid without except excluding unless instead rather close closed closing shut shutting cancel cancelled canceled retire retired disable disabled anymore"
  ).split(" "),
);

/**
 * Whether a text says a choice in so many words: its whole label, as whole words, inside the text, and no word that turns the text against
 * it anywhere else ("Never forward invoices to the accountant again" does not say "Forward invoices to the accountant").
 */
function entrySays(entry: string, label: string): boolean {
  const wanted = same(label);
  if (wanted.length < LEAST_LABEL_CHARS) return false;
  const said = ` ${wordList(entry).join(" ")} `;
  const choice = ` ${wordList(wanted).join(" ")} `;
  const at = said.indexOf(choice);
  if (at < 0) return false;
  return !`${said.slice(0, at)} ${said.slice(at + choice.length)}`.split(" ").some((word) => TURNING.has(word));
}

/**
 * The remark the agent may add to an entry about where it came from, "(stated by owner; does not by itself authorise forwarding)": its
 * words are the platform's, not the owner's. Only a closing parenthesis made of nothing but these clauses is set aside.
 */
const STOCK_REMARK = /\(([^()]{1,200})\)\s*$/;
const STOCK_CLAUSES = /(?:stated|said|told|noted|confirmed|recorded) by (?:the )?(?:owner|user)|does not (?:by itself |on its own |in itself )?authori[sz]e (?:a |any )?forward(?:ing|s)?/gi;

function withoutStockRemark(entry: string): string {
  const remark = STOCK_REMARK.exec(entry);
  return remark !== null && remark[1]!.replace(STOCK_CLAUSES, "").replace(/[\s.,;:]+/g, "") === "" ? entry.slice(0, remark.index) : entry;
}

/** Words that say nothing of their own in an entry ("with", "the", "mail"), and verbs that say where mail goes ("belongs with" is "forward to"). */
const FILLER = new Set("a an the to for of with and or in on at by from my our me i it its them they their this that these those is are be all any every always should must please mail mails email emails message messages".split(" "));
const GOES = new Set("go goes going belong belongs send sends sent forward forwards forwarded forwarding route routes routed routing deliver delivers delivered".split(" "));
const stem = (word: string): string => (GOES.has(word) ? "(goes)" : word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);

/** Whether every word of an entry (apart from filler) is also in the goal: the entry adds nothing the goal does not say. */
function addsNothing(entry: string, goal: string): boolean {
  const goalWords = new Set(wordList(goal).map(stem));
  return wordList(entry).every((word) => FILLER.has(word) || goalWords.has(stem(word)));
}

/**
 * The questions with each `remembered` settled in code (see the top of this file). A `remembered` whose source is not in the block (which
 * the stage runner has already refused, so this does not happen to a validated proposal) is dropped. Questions without one are returned
 * as they are. `goal` is this skill's goal and narration as the owner wrote them (the synthesis input's `goal`).
 */
export function settleRemembered(block: string | undefined, questions: readonly Question[], goal?: { text: string; narration?: string }): Question[] {
  const sources = ownerSources(block);
  const goalText = goal === undefined ? "" : `${goal.text}\n${goal.narration ?? ""}`;
  const goalEmails = new Set(handlesIn(goalText).emails);
  /**
   * The note for a memory entry the goal already states, or undefined (the entry is then quoted): the entry turns against nothing, and
   * either the addresses it names and all its other words are in the goal, or it and the goal both say the preselected choice.
   */
  const statedByGoal = (entry: string, label: string | undefined, preselect: boolean): string | undefined => {
    const content = withoutStockRemark(entry);
    if (goalText === "" || wordList(content).some((word) => TURNING.has(word))) return undefined;
    const emails = [...new Set(handlesIn(content).emails)];
    if (emails.length > 0 && emails.every((email) => goalEmails.has(email)) && addsNothing(content, goalText)) return `In this skill's description you named ${emails.join(", ")}.`;
    if (preselect && label !== undefined && entrySays(goalText, label)) return `In this skill's description you wrote: ${label}`;
    return undefined;
  };
  return questions.map((question) => {
    const remembered = question.remembered;
    if (remembered === undefined) return question;
    const { memoryId, skillId, choiceId } = remembered;
    const skill = skillId === undefined ? undefined : sources.skills.get(skillId);
    const entry = memoryId === undefined ? undefined : sources.memories.get(memoryId);
    const { remembered: _model, ...plain } = question;
    if (skill === undefined && entry === undefined) return plain;

    const choice = choiceId === undefined ? undefined : question.choices.find((candidate) => candidate.id === choiceId);
    let preselect = false;
    let note: string | undefined;

    if (skill !== undefined) {
      const said = choice === undefined ? undefined : skill.answered.find((answered) => same(answered.answer) === same(choice.label));
      if (said !== undefined) {
        preselect = true;
        note = `For ${skill.title} you chose: ${said.answer}`;
      } else {
        // No answer of theirs is worded like the choice, so nothing is preselected. If an answer to a like question is on record, say it.
        const alike = skill.answered
          .map((answered) => ({ answered, score: likeness(answered.prompt, question.prompt) }))
          .filter(({ score }) => score >= LIKE_ENOUGH)
          .sort((a, b) => b.score - a.score)[0];
        // The question they answered goes in the note: it was a like question, not this one, and the owner reads it as what it is.
        note = alike === undefined ? `From ${skill.title}, which you set up before.` : `For ${skill.title}, asked "${alike.answered.prompt}", you chose: ${alike.answered.answer}`;
      }
    }
    if (entry !== undefined && !preselect) {
      preselect = choice !== undefined && entrySays(entry, choice.label);
      if (skill === undefined || preselect) note = statedByGoal(entry, choice?.label, preselect) ?? `You told me: ${entry}`;
    }

    return {
      ...plain,
      remembered: {
        ...(memoryId === undefined ? {} : { memoryId }),
        ...(skillId === undefined ? {} : { skillId }),
        ...(preselect && choiceId !== undefined ? { choiceId } : {}),
        note: cut(note ?? "From earlier."),
      },
    };
  });
}
