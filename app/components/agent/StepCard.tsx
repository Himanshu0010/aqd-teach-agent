"use client";

import type { ReactNode } from "react";
import type { StepInfo } from "./format";
import styles from "./skill-page.module.css";

const STATE_TEXT = { done: "Done", current: "Now", upcoming: "Later", failed: "Needs attention", available: "Ready" } as const;

/**
 * One step of the guided flow. The current step is open; a finished one, or one that can be done now beside the current
 * one (`available`), shows a one-line summary and opens on request; a step that has not been reached yet says what it waits
 * for and cannot be opened.
 */
export default function StepCard({
  step,
  index,
  open,
  onToggle,
  summary,
  waitingFor,
  children,
}: {
  step: StepInfo;
  /** 1-based, as shown. */
  index: number;
  open: boolean;
  onToggle: () => void;
  summary?: string;
  waitingFor?: string;
  children: ReactNode;
}) {
  const upcoming = step.state === "upcoming";
  const bodyId = `step-${step.id}-body`;
  return (
    <section id={`step-${step.id}`} className={`${styles.stepCard} ${styles[`card_${step.state}`]}`} aria-labelledby={`step-${step.id}-title`} data-state={step.state}>
      <div className={styles.stepHead}>
        <span className={styles.stepBadge} aria-hidden="true">{step.state === "done" ? "✓" : index}</span>
        <div className={styles.stepHeading}>
          <h2 id={`step-${step.id}-title`}>{step.label}</h2>
          {!open && (upcoming ? waitingFor : summary) && <p className={styles.stepSummary}>{upcoming ? waitingFor : summary}</p>}
        </div>
        <span className={`${styles.stepState} ${styles[`state_${step.state}`]}`}>{STATE_TEXT[step.state]}</span>
        {!upcoming && (
          <button type="button" className="btn secondary compact" onClick={onToggle} aria-expanded={open} aria-controls={bodyId}>
            {open ? "Hide" : "Show"}
          </button>
        )}
      </div>
      {open && !upcoming && <div id={bodyId} className={styles.stepBody}>{children}</div>}
    </section>
  );
}
