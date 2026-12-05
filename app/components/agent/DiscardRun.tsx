"use client";

import { useState } from "react";
import { useStartResearch } from "./useStartResearch";
import type { EmailSkillDetail } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/**
 * "Discard and start a new run": the way out of a run the owner no longer wants, at the questions or at the review. It asks
 * first, because the run's questions and manual are dropped. Nothing was approved from it, and a manual that is already
 * running keeps running.
 */
export default function DiscardRun({ detail, reload }: { detail: EmailSkillDetail; reload: () => Promise<void> }) {
  const { start, busy, error, clear } = useStartResearch(detail.skill.id, reload);
  const [confirming, setConfirming] = useState(false);

  return (
    <div className={styles.stack}>
      {confirming ? (
        <div className={styles.confirm} role="group" aria-label="Confirm starting a new run">
          <span>
            Discard this run and start a new one? The agent reads your description again, and you choose examples and answer its questions again.
            {detail.activation !== null ? " The manual that is running now keeps running." : ""}
          </span>
          <button className="btn danger compact" onClick={() => void start()} disabled={busy}>{busy ? "Starting…" : "Discard and start"}</button>
          <button className="btn secondary compact" onClick={() => { clear(); setConfirming(false); }} disabled={busy}>Keep it</button>
        </div>
      ) : (
        <div className={styles.actions}>
          <button className="btn secondary" onClick={() => { clear(); setConfirming(true); }}>Discard and start a new run</button>
        </div>
      )}
      {error && <p className="notice bad" role="alert">{error}</p>}
    </div>
  );
}
