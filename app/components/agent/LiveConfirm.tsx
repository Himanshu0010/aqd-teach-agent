"use client";

import { useId, useState } from "react";
import { DEFAULT_DAILY_CAP, formatDateTime, liveProblem, MAX_DAILY_CAP, parseDailyCap } from "./format";
import type { ActivationView, VersionView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/**
 * Going live asks first and shows exactly what will happen: which version, which destinations (ticked by the owner from
 * the ones this version approved), and the most it may send in a day.
 */
export default function LiveConfirm({
  version,
  activation,
  sendingStopped,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  version: VersionView;
  activation: ActivationView | null;
  /** Sending is stopped for the whole platform right now. */
  sendingStopped: boolean;
  busy: boolean;
  error?: string;
  onConfirm: (choice: { allowedRecipients: string[]; dailyCap: number }) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const approved = new Set(version.recipients.map((recipient) => recipient.address.toLowerCase()));
  const [selected, setSelected] = useState<string[]>(() => (activation?.allowedRecipients ?? []).map((address) => address.toLowerCase()).filter((address) => approved.has(address)));
  const [cap, setCap] = useState(String(activation?.dailyCap ?? DEFAULT_DAILY_CAP));
  const problem = liveProblem(version, selected, cap);
  const parsed = parseDailyCap(cap);

  return (
    <section className={styles.liveConfirm} aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Go live with version {version.version}?</h3>
      <p>
        Live means the agent really sends mail. It will forward matching messages to the destinations you tick below, and nowhere else. It never replies to anyone. Version {version.version} was approved {formatDateTime(version.approvedAt)}.
      </p>
      <p>
        A forward is a plain-text copy sent from the agent’s own address, with the original author named in the text. <strong>Attachments are not carried</strong>: if the original had a PDF, the recipient gets a line saying so, not the file. Mail that is mostly an attachment is held for you instead of forwarded.
      </p>
      {sendingStopped && <p className="notice warn" role="status">Sending is stopped for every agent right now, so nothing will go out until an operator turns it back on.</p>}

      <fieldset className={styles.group}>
        <legend>It may send to</legend>
        {version.recipients.length === 0 ? (
          <p className={styles.muted}>This version approved no destinations, so it can only run in shadow mode.</p>
        ) : (
          <ul className={styles.checkList}>
            {version.recipients.map((recipient) => {
              const address = recipient.address.toLowerCase();
              return (
                <li key={recipient.id}>
                  <label className={styles.checkRow} htmlFor={`${id}-${recipient.id}`}>
                    <input
                      id={`${id}-${recipient.id}`}
                      type="checkbox"
                      checked={selected.includes(address)}
                      onChange={(event) => setSelected((current) => (event.target.checked ? [...current, address] : current.filter((entry) => entry !== address)))}
                    />
                    <span>
                      {recipient.label}
                      <small>{recipient.address}</small>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>

      <div className={styles.group}>
        <label htmlFor={`${id}-cap`}>Most messages it may send in a day</label>
        <input
          id={`${id}-cap`}
          className={`input ${styles.capInput}`}
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_DAILY_CAP}
          value={cap}
          aria-invalid={parsed === null}
          onChange={(event) => setCap(event.target.value)}
        />
      </div>

      {error && <p className="notice bad" role="alert">{error}</p>}
      {problem && version.recipients.length > 0 && <p className={styles.muted}>{problem}</p>}
      <div className={styles.actions}>
        <button
          className="btn danger"
          onClick={() => parsed !== null && onConfirm({ allowedRecipients: selected, dailyCap: parsed })}
          disabled={busy || problem !== null}
        >
          {busy ? "Going live…" : `Go live with version ${version.version}`}
        </button>
        <button className="btn secondary" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </section>
  );
}
