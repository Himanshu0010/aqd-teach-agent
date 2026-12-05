"use client";

import { FINISHED, type ProcedureSummary, type RunStatus } from "@/lib/types";
import type { WhatsAppRunSummary } from "@/lib/run-feed";
import styles from "../../workspace.module.css";

const runDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export const runStatusText: Record<RunStatus, string> = {
  starting: "Opening browser",
  running: "Live",
  waiting_approval: "Approval needed",
  waiting_person: "Help needed",
  succeeded: "Completed",
  failed: "Failed",
  stopped: "Stopped",
  error: "Error",
};

/** The browser runs started over WhatsApp, as before: watch one that is live, or look at one that finished. */
export default function WhatsAppRuns({
  runs,
  unavailable,
  procedures,
  onSelect,
}: {
  runs?: WhatsAppRunSummary[];
  unavailable: boolean;
  procedures?: ProcedureSummary[];
  onSelect: (procedureId: string, run: string) => void;
}) {
  return (
    <section className={styles.whatsAppRuns} aria-labelledby="whatsapp-runs-title">
      <div className={styles.whatsAppRunsHeading}>
        <h2 id="whatsapp-runs-title">WhatsApp runs</h2>
        <p>Watch the browser and review results from tasks you started in WhatsApp.</p>
      </div>
      {unavailable && <p className={styles.runsEmpty} role="status">Could not refresh WhatsApp runs. Retrying automatically.</p>}
      {!unavailable && !runs && <p className={styles.runsEmpty} role="status">Loading WhatsApp runs…</p>}
      {!unavailable && runs?.length === 0 && <p className={styles.runsEmpty}>No recent WhatsApp runs.</p>}
      {!!runs?.length && (
        <ul className={styles.runList}>
          {runs.map((run) => {
            const active = !FINISHED.includes(run.status);
            const title = procedures?.find((skill) => skill.id === run.procedureId)?.title ?? "Saved skill";
            return (
              <li className={styles.runRow} key={run.id}>
                <div>
                  <strong>{title}</strong>
                  <span className={styles.runDate}>{runDateFormat.format(run.startedAt)}</span>
                </div>
                <span className={active ? styles.activeRunStatus : styles.runStatus} aria-live="polite">{runStatusText[run.status]}</span>
                <button className={active ? "btn compact" : "btn secondary compact"} onClick={() => onSelect(run.procedureId, run.id)}>
                  {active ? "Watch browser" : "View run"}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
