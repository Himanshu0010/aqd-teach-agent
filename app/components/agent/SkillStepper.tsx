"use client";

import type { StepId, StepInfo } from "./format";
import styles from "./skill-page.module.css";

/** The seven steps at a glance. Choosing one scrolls to it (and opens it when it has been reached). */
export default function SkillStepper({ steps, onChoose }: { steps: StepInfo[]; onChoose: (id: StepId) => void }) {
  return (
    <nav aria-label="Progress">
      <ol className={styles.stepper}>
        {steps.map((step, index) => (
          <li key={step.id} className={`${styles.stepperItem} ${styles[`stepper_${step.state}`]}`} aria-current={step.state === "current" || step.state === "failed" ? "step" : undefined}>
            <button type="button" onClick={() => onChoose(step.id)}>
              <span className={styles.stepperDot} aria-hidden="true">{step.state === "done" ? "✓" : index + 1}</span>
              <span className={styles.stepperLabel}>
                {step.label}
                <span className={styles.visuallyHidden}>
                  {step.state === "done" ? ", done" : step.state === "current" ? ", current step" : step.state === "failed" ? ", needs attention" : step.state === "available" ? ", can be done now" : ", not reached yet"}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}
