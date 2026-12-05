"use client";

import { useState } from "react";
import { useAgentRequest } from "./api-context";
import { clearedText } from "./format";
import { useAction } from "./hooks";
import type { ForgetResponse } from "@/lib/platform/views";
import styles from "./agent.module.css";

/**
 * "Forget everything": the same as FORGET ALL on WhatsApp. It asks first, because it cannot be undone. Skills, approvals and the
 * activity record stay; what the agent remembers about you, and what you told it, goes.
 */
export default function ForgetEverything({ onForgotten }: { onForgotten: () => void }) {
  const api = useAgentRequest();
  const action = useAction();
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState<string>();

  async function forget() {
    const response = await action.run(() => api<ForgetResponse>("/api/agent/forget", { method: "POST", json: { confirm: true } }));
    if (response) {
      setConfirming(false);
      setDone(clearedText(response.cleared));
      onForgotten();
    }
  }

  return (
    <div className={styles.dangerZone}>
      <p>
        Forget everything: what I have saved about you, your profile details, my summaries and the history of what you told me. Your skills, approvals and
        activity record stay as they are. This cannot be undone.
      </p>
      {confirming ? (
        <div className={styles.confirm} role="group" aria-label="Confirm forgetting everything">
          <span>Forget everything now?</span>
          <button className="btn danger compact" onClick={() => void forget()} disabled={action.busy}>{action.busy ? "Forgetting…" : "Yes, forget everything"}</button>
          <button className="btn secondary compact" onClick={() => { action.clear(); setConfirming(false); }} disabled={action.busy}>Keep it all</button>
        </div>
      ) : (
        <div className={styles.actions}>
          <button className="btn danger" onClick={() => { action.clear(); setDone(undefined); setConfirming(true); }}>Forget everything</button>
        </div>
      )}
      {done && <p className={styles.muted} role="status">{done}</p>}
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
    </div>
  );
}
