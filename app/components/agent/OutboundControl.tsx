"use client";

import { useState } from "react";
import { useAgentRequest } from "./api-context";
import { useAction } from "./hooks";
import styles from "./agent.module.css";

/**
 * The global stop for outbound mail, for operators only (the API refuses anyone else). Stopping is one click; turning
 * sending back on asks first, because it lets every agent send real mail again.
 */
export default function OutboundControl({ stopped, onChanged }: { stopped: boolean; onChanged: () => void }) {
  const api = useAgentRequest();
  const action = useAction();
  const [confirming, setConfirming] = useState(false);
  const [stillStopped, setStillStopped] = useState(false);

  async function set(disabled: boolean) {
    setConfirming(false);
    setStillStopped(false);
    const result = await action.run(() => api<{ outboundDisabled: boolean }>("/api/agent/controls/outbound", { method: "POST", json: { disabled } }));
    if (!result) return;
    // A stop set in the server environment stays on whatever is clicked here.
    if (!disabled && result.outboundDisabled) setStillStopped(true);
    onChanged();
  }

  return (
    <section className={styles.operator} aria-label="Operator controls">
      <p>
        <strong>Operator control.</strong> {stopped ? "Sending is stopped for every agent." : "Sending is on for every agent."}
      </p>
      <div className={styles.actions}>
        {stopped ? (
          confirming ? (
            <>
              <span>Turn sending back on for everyone?</span>
              <button className="btn compact" onClick={() => void set(false)} disabled={action.busy}>Turn sending on</button>
              <button className="btn secondary compact" onClick={() => setConfirming(false)}>Cancel</button>
            </>
          ) : (
            <button className="btn secondary compact" onClick={() => setConfirming(true)} disabled={action.busy}>Turn sending on</button>
          )
        ) : (
          <button className="btn danger compact" onClick={() => void set(true)} disabled={action.busy}>{action.busy ? "Stopping…" : "Stop all sending"}</button>
        )}
      </div>
      {stillStopped && <p role="status">A server setting still stops sending. Ask whoever runs the server to clear it.</p>}
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
    </section>
  );
}
