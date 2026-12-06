"use client";

import { useMemo, useState } from "react";
import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import {
  answerLabel,
  changedAnswers,
  destinationsEmptied,
  humanizeId,
  initialRecipientRows,
  missingDestinations,
  recipientsChanged,
  toRecipientInput,
  validateRecipients,
  type RecipientRow,
} from "./format";
import { useAction } from "./hooks";
import RecipientsEditor from "./RecipientsEditor";
import type { EmailSkillDetail, ResearchView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/**
 * "Change my answers", at the review: edit what you told the agent, or the destinations it may forward to, and send it.
 * The agent rewrites the manual from the new answers (a new revision, which you review again). Each answer is shown under the
 * question it answers, with the label of the choice you pressed.
 */
export default function ReviseAnswers({ detail, reload }: { detail: EmailSkillDetail; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const research = detail.research;
  if (!research || (Object.keys(research.answers).length === 0 && research.recipients.length === 0)) return null;
  if (!open) {
    return (
      <div className={styles.actions}>
        <button className="btn secondary" onClick={() => setOpen(true)}>Change my answers</button>
      </div>
    );
  }
  return <ReviseForm skillId={detail.skill.id} research={research} reload={reload} onCancel={() => setOpen(false)} />;
}

function ReviseForm({ skillId, research, reload, onCancel }: { skillId: string; research: ResearchView; reload: () => Promise<void>; onCancel: () => void }) {
  const api = useAgentRequest();
  const action = useAction();
  const [drafts, setDrafts] = useState<Record<string, string>>(() => ({ ...research.answers }));
  // Only the destinations the owner already approved: the ones the manual merely proposes are never approved by sending this.
  const [rows, setRows] = useState<RecipientRow[]>(() => initialRecipientRows({ recipients: research.recipients, proposal: null }));
  const validation = useMemo(() => validateRecipients(rows), [rows]);
  const recipients = toRecipientInput(rows);
  const answers = changedAnswers(research.answers, drafts);
  const destinationsChanged = recipientsChanged(research.recipients, recipients);
  const missing = research.proposal ? missingDestinations(research.proposal.rules, recipients) : [];
  const changed = Object.keys(answers).length > 0 || destinationsChanged;
  // An emptied list is sent as "keep the approved destinations", so it cannot go out while a draft rule forwards.
  const emptied = destinationsEmptied(recipients.length, missing);

  async function submit() {
    const sent = await action.run(() =>
      api<ResearchView>(skillPath(skillId, "/answers"), { method: "POST", json: { runId: research.id, answers, recipients: destinationsChanged ? recipients : [] } }),
    );
    if (sent) await reload();
  }

  return (
    <div className={styles.stack}>
      <p className={styles.muted}>
        Change an answer or a destination. The agent then rewrites the manual, and you review it again. An answer you leave as it is stays.
      </p>
      {Object.keys(research.answers).map((id) => {
        const question = research.askedQuestions.find((candidate) => candidate.id === id);
        const chosen = answerLabel(question, research.answers[id] ?? "");
        return (
        <div className={styles.group} key={id}>
          <label htmlFor={`revise-${id}`}>{question ? question.prompt : humanizeId(id)}</label>
          {chosen && <p className={styles.hint}>You chose: {chosen}. Type to change it.</p>}
          <textarea
            id={`revise-${id}`}
            className={`input ${styles.textarea}`}
            rows={2}
            maxLength={1000}
            value={drafts[id] ?? ""}
            onChange={(event) => setDrafts((current) => ({ ...current, [id]: event.target.value }))}
          />
        </div>
        );
      })}
      <RecipientsEditor idPrefix="revise" rows={rows} errors={validation.errors} missing={missing} missingWhen="draft" suggestions={research.knownDestinations} onChange={setRows} />
      {validation.message && <p className="notice bad" role="alert">{validation.message}</p>}
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
      <div className={styles.actions}>
        <button className="btn" onClick={() => void submit()} disabled={!changed || !validation.ok || emptied || action.busy}>
          {action.busy ? "Sending…" : "Send changes"}
        </button>
        <button className="btn secondary" onClick={onCancel} disabled={action.busy}>Cancel</button>
        {!changed && <span className={styles.muted}>Change an answer or a destination to send.</span>}
      </div>
    </div>
  );
}
