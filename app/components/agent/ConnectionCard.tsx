"use client";

import { useState } from "react";
import { useAgentRequest } from "./api-context";
import { CONNECTION_CHIP, formatDateTime, plural } from "./format";
import { useAction } from "./hooks";
import StatusChip from "./StatusChip";
import type { ConnectionRefreshResponse, ConnectionRevokeResponse, ConnectionView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** One data connection: waiting for the owner to finish, connected, or disconnected. */
export default function ConnectionCard({
  connection,
  signInUrl,
  onOpenSignIn,
  onChanged,
}: {
  connection: ConnectionView;
  /** The Gmail sign-in link, when this page already has one for this connection. */
  signInUrl?: string;
  /** Ask for a fresh sign-in link and open it. */
  onOpenSignIn: () => void;
  onChanged: () => void;
}) {
  const api = useAgentRequest();
  const action = useAction();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string>();
  const path = `/api/agent/connections/${encodeURIComponent(connection.id)}`;
  const chip = CONNECTION_CHIP[connection.status];

  async function refresh() {
    setNotice(undefined);
    const result = await action.run(() => api<ConnectionRefreshResponse>(path));
    if (!result) return;
    if (result.connected) onChanged();
    else setNotice("Gmail has not confirmed the connection yet. Finish signing in on the other tab, then try again.");
  }

  async function disconnect() {
    setNotice(undefined);
    setConfirming(false);
    const result = await action.run(() => api<ConnectionRevokeResponse>(path, { method: "DELETE" }));
    if (!result) return;
    if (result.settledRuns > 0) setNotice(`Disconnected. ${plural(result.settledRuns, "research run")} that was reading this account was stopped.`);
    onChanged();
  }

  return (
    <article className={styles.card} aria-label={connection.accountLabel}>
      <div className={styles.cardHead}>
        <h3>{connection.vendor === "import" ? "Imported examples" : "Gmail"}</h3>
        <StatusChip chip={chip} />
      </div>
      <dl className={styles.facts}>
        <dt>Mailbox</dt>
        <dd>{connection.mailbox ?? "Not confirmed yet"}</dd>
        <dt>{connection.status === "revoked" ? "Disconnected" : "Started"}</dt>
        <dd>{formatDateTime(connection.status === "revoked" && connection.revokedAt ? connection.revokedAt : connection.createdAt)}</dd>
      </dl>
      {connection.status === "pending" && (
        <div className={styles.stack}>
          <p className={styles.cardDesc}>Sign in to Gmail on the other tab, then come back and choose “I’ve connected”.</p>
          <div className={styles.actions}>
            {signInUrl ? (
              <a className="btn secondary" href={signInUrl} target="_blank" rel="noopener noreferrer">Open Gmail sign-in <span aria-hidden="true">↗</span></a>
            ) : (
              <button className="btn secondary" onClick={onOpenSignIn} disabled={action.busy}>Open Gmail sign-in</button>
            )}
            <button className="btn" onClick={() => void refresh()} disabled={action.busy}>{action.busy ? "Checking…" : "I’ve connected"}</button>
          </div>
        </div>
      )}
      {connection.status === "active" &&
        (confirming ? (
          <div className={styles.confirm} role="group" aria-label="Confirm disconnecting">
            <span>Disconnect this Gmail account? Research that is reading it will stop.</span>
            <button className="btn danger compact" onClick={() => void disconnect()} disabled={action.busy}>{action.busy ? "Disconnecting…" : "Disconnect"}</button>
            <button className="btn secondary compact" onClick={() => setConfirming(false)} disabled={action.busy}>Keep it</button>
          </div>
        ) : (
          <div className={styles.actions}>
            <button className="btn secondary compact" onClick={() => { setNotice(undefined); action.clear(); setConfirming(true); }} disabled={action.busy}>Disconnect</button>
          </div>
        ))}
      {notice && <p className="notice warn" role="status">{notice}</p>}
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
    </article>
  );
}
