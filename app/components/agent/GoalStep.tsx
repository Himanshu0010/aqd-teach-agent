"use client";

import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import BriefView from "./BriefView";
import { useAction } from "./hooks";
import type { EmailSkillDetail, ResearchView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

const OPERATING = ["ready_to_start", "shadow", "live", "paused"];

/** Step 1: what the owner asked for and what the agent understood from it, plus the way to (re)start research. */
export default function GoalStep({ detail, reload }: { detail: EmailSkillDetail; reload: () => Promise<void> }) {
  const api = useAgentRequest();
  const action = useAction();
  const { skill, research, stage } = detail;
  const operating = OPERATING.includes(stage);
  const canStart = stage === "not_started" || stage === "cancelled" || stage === "failed" || operating;

  async function start() {
    const started = await action.run(() => api<ResearchView>(skillPath(skill.id, "/research"), { method: "POST", json: { action: "start" } }));
    if (started) await reload();
  }

  return (
    <div className={styles.stack}>
      <div>
        <h3 className={styles.subhead}>What you asked for</h3>
        <p className={styles.preline}>{skill.goal}</p>
        {skill.intent.narration && (
          <details className={styles.details}>
            <summary>What you said</summary>
            <p className={styles.preline}>{skill.intent.narration}</p>
          </details>
        )}
      </div>

      {stage === "interpreting" && (
        <p className={styles.working} role="status"><span className={styles.spinner} aria-hidden="true" /> The agent is reading your description…</p>
      )}

      {research?.brief ? (
        <div>
          <h3 className={styles.subhead}>What the agent understood</h3>
          <BriefView brief={research.brief} />
        </div>
      ) : (
        stage !== "interpreting" && stage !== "not_started" && <p className={styles.muted}>The agent has not written down its understanding yet.</p>
      )}

      {canStart && (
        <div className={styles.stack}>
          {operating && <p className={styles.muted}>Want to change how it works? Start a new research run. The manual that is running now keeps running until you approve a new one.</p>}
          {stage === "failed" && <p className={styles.muted}>The last run did not finish. Starting again begins with your description.</p>}
          <div className={styles.actions}>
            <button className={operating ? "btn secondary" : "btn"} onClick={() => void start()} disabled={action.busy}>
              {action.busy ? "Starting…" : stage === "not_started" ? "Start research" : operating ? "Start a new research run" : "Try again"}
            </button>
          </div>
        </div>
      )}
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
    </div>
  );
}
