"use client";

import { useEffect, useMemo, useState } from "react";
import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import DiscardRun from "./DiscardRun";
import {
  buildAnswers,
  canSubmitAnswers,
  initialAnswerDrafts,
  initialRecipientRows,
  missingDestinations,
  plural,
  toRecipientInput,
  validateRecipients,
  type AnswerDraft,
  type RecipientRow,
} from "./format";
import { useAction } from "./hooks";
import QuestionCard from "./QuestionCard";
import RecipientsEditor from "./RecipientsEditor";
import type { EmailSkillDetail, ResearchView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/**
 * Step 4: the agent's questions, all in one batch, and the destinations it may forward to. Submitting sends everything
 * at once and the agent writes the manual from it. The page keys this step by run and revision, so a new batch starts clean.
 */
export default function QuestionsStep({
  detail,
  reload,
  onDirtyChange,
}: {
  detail: EmailSkillDetail;
  reload: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const api = useAgentRequest();
  const action = useAction();
  const research = detail.research;
  const questions = useMemo(() => research?.questions ?? [], [research?.questions]);
  // What the agent remembered the owner choosing is preselected; they still submit the batch, and can press another choice.
  const [drafts, setDrafts] = useState<Record<string, AnswerDraft | undefined>>(() => initialAnswerDrafts(questions));
  const [rows, setRows] = useState<RecipientRow[]>(() => (research ? initialRecipientRows(research) : []));
  const [touched, setTouched] = useState(false);

  const answers = buildAnswers(questions, drafts);
  const answered = Object.keys(answers).length;
  const validation = useMemo(() => validateRecipients(rows), [rows]);
  const recipients = toRecipientInput(rows);
  // Shown as information only: the answers rewrite the rules, and approval checks every forward has its destination. An
  // emptied list under a forward rule is the exception: the platform would keep the destinations removed here.
  const missing = research?.proposal ? missingDestinations(research.proposal.rules, recipients) : [];
  const canSubmit = canSubmitAnswers({ status: research?.status, answered, recipients: recipients.length, recipientsValid: validation.ok, missing });

  useEffect(() => onDirtyChange?.(touched), [touched, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  if (!research) return null;
  if (research.status !== "needs_answers") {
    const given = Object.keys(research.answers).length;
    return (
      <p className={styles.muted}>
        {given > 0 ? `You answered ${plural(given, "question")} and approved ${plural(research.recipients.length, "destination")}.` : "There are no open questions."}
      </p>
    );
  }

  async function submit() {
    if (!research) return;
    const sent = await action.run(() =>
      api<ResearchView>(skillPath(detail.skill.id, "/answers"), { method: "POST", json: { runId: research.id, answers, recipients } }),
    );
    if (sent) {
      onDirtyChange?.(false);
      await reload();
    }
  }

  return (
    <div className={styles.stack}>
      <p className={styles.muted}>
        These are all of the agent’s questions, asked once. Answer what you can: press a choice or write your own answer. Anything you skip, the agent handles carefully.
      </p>
      <ol className={styles.questions}>
        {questions.map((question, index) => (
          <QuestionCard
            key={question.id}
            question={question}
            index={index + 1}
            draft={drafts[question.id]}
            onChange={(draft) => {
              setTouched(true);
              setDrafts((current) => ({ ...current, [question.id]: draft }));
            }}
          />
        ))}
      </ol>
      <RecipientsEditor
        idPrefix="answers"
        rows={rows}
        errors={validation.errors}
        missing={missing}
        missingWhen="draft"
        suggestions={research.knownDestinations}
        onChange={(next) => {
          setTouched(true);
          setRows(next);
        }}
      />
      {validation.message && <p className="notice bad" role="alert">{validation.message}</p>}
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
      <div className={styles.actions}>
        <button className="btn" onClick={() => void submit()} disabled={!canSubmit || action.busy}>
          {action.busy ? "Sending…" : "Submit answers"}
        </button>
        <span className={styles.muted}>
          {answered > 0 ? `${plural(answered, "answer")} ready.` : "Answer a question or add a destination to continue."} The agent then writes the manual.
        </span>
      </div>
      <DiscardRun detail={detail} reload={reload} />
    </div>
  );
}
