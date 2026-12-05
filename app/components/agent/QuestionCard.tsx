"use client";

import { QUESTION_DEFAULT_TEXT, rememberedNote, type AnswerDraft } from "./format";
import type { Question } from "@/lib/platform/contracts";
import styles from "./skill-page.module.css";

/** One of the agent's questions: the prompt, what each answer costs, choices to press, and room for a different answer. */
export default function QuestionCard({
  question,
  index,
  draft,
  onChange,
}: {
  question: Question;
  /** 1-based. */
  index: number;
  draft: AnswerDraft | undefined;
  onChange: (draft: AnswerDraft) => void;
}) {
  const textId = `question-${question.id}-text`;
  const hintId = `question-${question.id}-tradeoff`;
  const groupId = `question-${question.id}-label`;
  const note = rememberedNote(question);
  return (
    <li className={styles.question}>
      <h3 id={groupId} className={styles.questionPrompt}>
        <span className={styles.questionNumber} aria-hidden="true">{index}</span> {question.prompt}
      </h3>
      <p id={hintId} className={styles.tradeoff}>{question.tradeoff}</p>
      {note !== null && (
        <p className={styles.remembered}>
          <strong>From earlier:</strong> {note} <span>Still your call: change it if it no longer fits.</span>
        </p>
      )}
      {question.choices.length > 0 && (
        <div className={styles.choices} role="radiogroup" aria-labelledby={groupId} aria-describedby={hintId}>
          {question.choices.map((choice) => (
            <button
              key={choice.id}
              type="button"
              role="radio"
              aria-checked={draft?.choice === choice.id}
              onClick={() => onChange(draft?.choice === choice.id ? {} : { choice: choice.id })}
            >
              {choice.label}
            </button>
          ))}
        </div>
      )}
      <div className={styles.group}>
        <label htmlFor={textId}>{question.choices.length > 0 ? "Or answer in your own words" : "Your answer"}</label>
        <textarea
          id={textId}
          className={`input ${styles.textarea}`}
          rows={2}
          maxLength={1000}
          value={draft?.text ?? ""}
          onChange={(event) => onChange(event.target.value === "" ? {} : { text: event.target.value })}
        />
      </div>
      <p className={styles.hint}>If you skip this, the agent will {QUESTION_DEFAULT_TEXT[question.defaultOutcome]} when unsure.</p>
    </li>
  );
}
