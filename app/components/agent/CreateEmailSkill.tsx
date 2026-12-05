"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useAgentRequest } from "./api-context";
import { useAction } from "./hooks";
import NarrationRecorder from "./NarrationRecorder";
import type { EmailSkillDetail, PlatformStatus } from "@/lib/platform/views";
import styles from "./create-skill.module.css";

const MAX_TITLE = 120;
const MAX_GOAL = 4000;
const MAX_NARRATION = 20_000;

/**
 * Starts an email skill: a name, the task in the owner's own words (typed, narrated, or both), then Create. The skill and
 * its first research run are made together, so the next page already shows the agent reading the description.
 */
export default function CreateEmailSkill({
  platform,
  onCreated,
  onCancel,
  onDirtyChange,
}: {
  platform?: PlatformStatus;
  onCreated: (skillId: string) => void;
  onCancel: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const api = useAgentRequest();
  const action = useAction();
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [narration, setNarration] = useState("");
  const [problems, setProblems] = useState<{ title?: string; goal?: string }>({});

  const dirty = title.trim() !== "" || goal.trim() !== "" || narration.trim() !== "";
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  function onTranscript(text: string) {
    const heard = text.trim();
    if (heard === "") return;
    setNarration((current) => (current.trim() === "" ? heard : `${current.trim()}\n\n${heard}`).slice(0, MAX_NARRATION));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const name = title.trim();
    const said = narration.trim();
    // A narration can stand in for the typed description.
    const description = goal.trim() || said.slice(0, MAX_GOAL).trim();
    const found: { title?: string; goal?: string } = {};
    if (name === "") found.title = "Give the skill a name.";
    else if (name.length > MAX_TITLE) found.title = `Keep the name to ${MAX_TITLE} characters.`;
    if (description === "") found.goal = "Describe the task, or record a narration.";
    setProblems(found);
    if (found.title || found.goal) return;
    const detail = await action.run(() =>
      api<EmailSkillDetail>("/api/agent/skills", {
        method: "POST",
        json: { title: name, goal: description, ...(said === "" ? {} : { narration: said }) },
        timeoutMs: 60_000,
      }),
    );
    if (detail) {
      onDirtyChange?.(false);
      onCreated(detail.skill.id);
    }
  }

  return (
    <section className={styles.page} aria-labelledby="create-skill-title">
      <div className="page-heading">
        <div>
          <h1 id="create-skill-title">Create an email skill</h1>
          <p>Say what mail comes in and how you want it handled. The agent studies examples, asks its questions once, and writes a short manual for you to approve.</p>
        </div>
      </div>
      <form className={`${styles.card} ${styles.form}`} onSubmit={(event) => void submit(event)} noValidate>
        <div className={styles.group}>
          <label htmlFor="skill-title">Name</label>
          <input
            id="skill-title"
            className="input"
            value={title}
            maxLength={MAX_TITLE}
            placeholder="Triage the legal inbox"
            aria-invalid={!!problems.title}
            aria-describedby={problems.title ? "skill-title-error" : undefined}
            onChange={(event) => setTitle(event.target.value)}
          />
          {problems.title && <p id="skill-title-error" className={styles.error} role="alert">{problems.title}</p>}
        </div>

        <div className={styles.group}>
          <label htmlFor="skill-goal">Describe the task in your own words</label>
          <textarea
            id="skill-goal"
            className={`input ${styles.textarea}`}
            value={goal}
            maxLength={MAX_GOAL}
            aria-invalid={!!problems.goal}
            aria-describedby={problems.goal ? "skill-goal-error skill-goal-hint" : "skill-goal-hint"}
            placeholder="This is my inbox. Contracts from our vendors go to the legal team. Newsletters can be skipped. Anything unclear comes to me. Never reply to anyone."
            onChange={(event) => setGoal(event.target.value)}
          />
          <p id="skill-goal-hint" className={styles.hint}>You can type it, say it, or both. Say what must never happen, such as replying.</p>
          {problems.goal && <p id="skill-goal-error" className={styles.error} role="alert">{problems.goal}</p>}
        </div>

        <div className={styles.group}>
          <span className={styles.legend}>Narration <span className={styles.optional}>(optional)</span></span>
          <NarrationRecorder available={platform?.narrationAvailable ?? false} onTranscript={onTranscript} />
        </div>

        {narration !== "" && (
          <div className={styles.group}>
            <label htmlFor="skill-narration">What you said</label>
            <textarea
              id="skill-narration"
              className={`input ${styles.textarea} ${styles.transcript}`}
              value={narration}
              maxLength={MAX_NARRATION}
              onChange={(event) => setNarration(event.target.value)}
            />
            <p className={styles.hint}>Read it and fix any words the transcript got wrong. The agent reads this along with your description.</p>
            <div className={styles.actions}>
              <button type="button" className="btn secondary compact" onClick={() => setNarration("")}>Remove the transcript</button>
            </div>
          </div>
        )}

        {action.error && <p className="notice bad" role="alert">{action.error}</p>}
        <div className={styles.actions}>
          <button className="btn" type="submit" disabled={action.busy}>{action.busy ? "Creating…" : "Create skill"}</button>
          <button className="btn secondary" type="button" onClick={onCancel} disabled={action.busy}>Cancel</button>
        </div>
      </form>
    </section>
  );
}
