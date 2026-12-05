"use client";

import { useCallback, useEffect, useState } from "react";
import { useAgentRequest } from "./api-context";
import { errorMessage } from "./client";
import ConnectionCard from "./ConnectionCard";
import { safeHttpsUrl } from "./format";
import { useAction } from "./hooks";
import type { ConnectionsResponse, ConnectionStartResponse } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** Gmail through Composio, read only. Importing example messages always works without it. */
export default function ConnectionsTab({ onChanged }: { onChanged: () => void }) {
  const api = useAgentRequest();
  const connect = useAction();
  const [data, setData] = useState<ConnectionsResponse>();
  const [error, setError] = useState<string>();
  const [links, setLinks] = useState<Record<string, string>>({});
  const [missingLink, setMissingLink] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api<ConnectionsResponse>("/api/agent/connections"));
      setError(undefined);
    } catch (caught) {
      setError(errorMessage(caught, "Could not load your connections."));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  // The connection count above the tabs comes from the agent's catalog, so a change here refreshes that too.
  const changed = useCallback(() => {
    void load();
    onChanged();
  }, [load, onChanged]);

  async function startConnect() {
    setMissingLink(false);
    const result = await connect.run(() => api<ConnectionStartResponse>("/api/agent/connections", { method: "POST" }));
    if (!result) return;
    const url = safeHttpsUrl(result.redirectUrl);
    if (url) {
      setLinks((current) => ({ ...current, [result.connection.id]: url }));
      // Browsers may block a tab opened after a request; the sign-in link stays on the card either way.
      window.open(url, "_blank", "noopener,noreferrer");
    } else {
      setMissingLink(true);
    }
    changed();
  }

  const gmail = data?.connections.filter((connection) => connection.vendor === "composio_connect") ?? [];
  const current = gmail.filter((connection) => connection.status !== "revoked");
  const past = gmail.filter((connection) => connection.status === "revoked");

  return (
    <>
      <section className={styles.section} aria-labelledby="gmail-title">
        <div className={styles.sectionHeading}>
          <h2 id="gmail-title">Gmail</h2>
          <p>The agent only reads mail to learn from it. It never sends from your Gmail.</p>
        </div>
        <ul className={styles.cardDesc}>
          <li>Google’s consent screen may ask for wider access to your mailbox than the agent uses. The agent runs only four read-only actions: get your profile, search messages, and fetch a message or a thread. It never labels, moves, sends or deletes anything.</li>
          <li>The messages it reads (sender, recipients, subject and the start of the text, never attachments) are shown to the AI model that writes your manual, and are kept for 7 days, then cleared.</li>
          <li>Disconnect any time below. That stops new reads at once. Imported .eml files and CSV examples need none of this.</li>
        </ul>
        {error && (
          <div className={styles.loadError} role="alert">
            <p>{error}</p>
            <button className="btn secondary compact" onClick={() => void load()}>Try again</button>
          </div>
        )}
        {!data && !error && <p className={styles.emptyInline} role="status">Loading connections…</p>}
        {data && !data.gmailAvailable && (
          <p className="notice warn">Gmail is not available to your account on this deployment: it is off until the operator has set it up and approved you. Import example messages instead.</p>
        )}
        {data && (
          <div className={styles.stack}>
            {current.length === 0 && <p className={styles.emptyInline}>No Gmail account connected.</p>}
            <div className={styles.cards}>
              {current.map((connection) => (
                <ConnectionCard
                  key={connection.id}
                  connection={connection}
                  signInUrl={links[connection.id]}
                  onOpenSignIn={() => void startConnect()}
                  onChanged={changed}
                />
              ))}
            </div>
            <div className={styles.actions}>
              <button className="btn" onClick={() => void startConnect()} disabled={connect.busy || !data.gmailAvailable}>
                {connect.busy ? "Connecting…" : current.some((connection) => connection.status === "pending") ? "Get a new Gmail sign-in link" : "Connect Gmail"}
              </button>
            </div>
            {missingLink && <p className="notice warn" role="status">Gmail gave no sign-in link. If this account is already connected, choose “I’ve connected”.</p>}
            {connect.error && <p className="notice bad" role="alert">{connect.error}</p>}
          </div>
        )}
      </section>

      <section className={styles.section} aria-labelledby="imports-title">
        <div className={styles.sectionHeading}>
          <h2 id="imports-title">Imported examples</h2>
        </div>
        <p className={styles.cardDesc}>
          You can always give the agent examples by importing .eml files or a CSV when you create a skill. That works with or without Gmail.
        </p>
      </section>

      {past.length > 0 && (
        <section className={styles.section} aria-labelledby="past-title">
          <div className={styles.sectionHeading}>
            <h2 id="past-title">Disconnected</h2>
          </div>
          <div className={styles.cards}>
            {past.map((connection) => (
              <ConnectionCard key={connection.id} connection={connection} onOpenSignIn={() => undefined} onChanged={changed} />
            ))}
          </div>
        </section>
      )}
    </>
  );
}
