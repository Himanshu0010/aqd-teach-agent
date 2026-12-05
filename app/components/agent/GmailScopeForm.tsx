"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { useAgentRequest } from "./api-context";
import { errorMessage } from "./client";
import {
  defaultGmailWindow,
  gmailScope,
  GMAIL_DEFAULT_MESSAGES,
  GMAIL_DEFAULT_QUERY,
  GMAIL_MAX_MESSAGES,
  usableGmailConnections,
  validateGmailScope,
  type GmailScopeDraft,
} from "./format";
import type { ConnectionsResponse } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/** Examples from a connected Gmail account: which account, the search, the dates, and how many messages at most. */
export default function GmailScopeForm({
  onSubmit,
  busy,
  canConfirm,
  onOpenConnections,
}: {
  onSubmit: (scope: ReturnType<typeof gmailScope>) => void;
  busy: boolean;
  /** The run is ready to take its examples. */
  canConfirm: boolean;
  onOpenConnections: () => void;
}) {
  const api = useAgentRequest();
  const id = useId();
  const [data, setData] = useState<ConnectionsResponse>();
  const [loadError, setLoadError] = useState<string>();
  const [draft, setDraft] = useState<GmailScopeDraft>(() => ({
    connectionId: "",
    query: GMAIL_DEFAULT_QUERY,
    ...defaultGmailWindow(),
    maxMessages: String(GMAIL_DEFAULT_MESSAGES),
  }));
  const [errors, setErrors] = useState<ReturnType<typeof validateGmailScope>>({});

  useEffect(() => {
    let cancelled = false;
    api<ConnectionsResponse>("/api/agent/connections")
      .then((response) => {
        if (cancelled) return;
        setData(response);
        const first = usableGmailConnections(response.connections)[0];
        if (first) setDraft((current) => (current.connectionId === "" ? { ...current, connectionId: first.id } : current));
      })
      .catch((caught) => !cancelled && setLoadError(errorMessage(caught, "Could not load your connections.")));
    return () => {
      cancelled = true;
    };
  }, [api]);

  const set = (key: keyof GmailScopeDraft) => (value: string) => setDraft((current) => ({ ...current, [key]: value }));

  function submit(event: FormEvent) {
    event.preventDefault();
    const found = validateGmailScope(draft);
    setErrors(found);
    if (Object.keys(found).length === 0) onSubmit(gmailScope(draft));
  }

  if (loadError) return <p className="notice bad" role="alert">{loadError}</p>;
  if (!data) return <p className={styles.muted} role="status">Loading your Gmail connections…</p>;
  if (!data.gmailAvailable) return <p className="notice warn">Gmail is not available to your account on this deployment. Import example messages instead.</p>;
  const connections = usableGmailConnections(data.connections);
  if (connections.length === 0) {
    return (
      <div className={styles.stack}>
        <p className={styles.muted}>No Gmail account is connected yet. Connect one, then come back here.</p>
        <div className={styles.actions}>
          <button className="btn secondary" onClick={onOpenConnections}>Go to Connections</button>
        </div>
      </div>
    );
  }

  const field = (key: keyof GmailScopeDraft) => ({
    "aria-invalid": errors[key] ? (true as const) : undefined,
    "aria-describedby": errors[key] ? `${id}-${key}-error` : undefined,
  });
  const error = (key: keyof GmailScopeDraft) => errors[key] && <p id={`${id}-${key}-error`} className={styles.fieldError} role="alert">{errors[key]}</p>;

  return (
    <form className={styles.stack} onSubmit={submit} noValidate>
      <div className={styles.group}>
        <label htmlFor={`${id}-account`}>Gmail account</label>
        <select id={`${id}-account`} className="input" value={draft.connectionId} onChange={(event) => set("connectionId")(event.target.value)} {...field("connectionId")}>
          {connections.map((connection) => <option key={connection.id} value={connection.id}>{connection.mailbox}</option>)}
        </select>
        {error("connectionId")}
      </div>
      <div className={styles.group}>
        <label htmlFor={`${id}-query`}>Gmail search</label>
        <input id={`${id}-query`} className="input" value={draft.query} maxLength={500} onChange={(event) => set("query")(event.target.value)} {...field("query")} />
        <p className={styles.hint}>Uses Gmail search words, such as <code>in:inbox</code> or <code>from:vendor.com</code>.</p>
        {error("query")}
      </div>
      <div className={styles.fieldRow}>
        <div className={styles.group}>
          <label htmlFor={`${id}-after`}>From</label>
          <input id={`${id}-after`} className="input" type="date" value={draft.after} onChange={(event) => set("after")(event.target.value)} {...field("after")} />
          {error("after")}
        </div>
        <div className={styles.group}>
          <label htmlFor={`${id}-before`}>Up to</label>
          <input id={`${id}-before`} className="input" type="date" value={draft.before} onChange={(event) => set("before")(event.target.value)} {...field("before")} />
          {error("before")}
        </div>
        <div className={styles.group}>
          <label htmlFor={`${id}-max`}>Most messages</label>
          <input
            id={`${id}-max`}
            className="input"
            type="number"
            inputMode="numeric"
            min={1}
            max={GMAIL_MAX_MESSAGES}
            value={draft.maxMessages}
            onChange={(event) => set("maxMessages")(event.target.value)}
            {...field("maxMessages")}
          />
          {error("maxMessages")}
        </div>
      </div>
      <p className={styles.hint}>The agent reads these messages to learn from them. It does not change or send anything in Gmail.</p>
      <div className={styles.actions}>
        <button className="btn" type="submit" disabled={busy || !canConfirm}>{busy ? "Confirming…" : "Use this Gmail search"}</button>
      </div>
      {!canConfirm && <p className={styles.muted}>You can confirm once the agent has finished reading your description.</p>}
    </form>
  );
}
