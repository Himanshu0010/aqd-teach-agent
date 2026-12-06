"use client";

import { blankRecipientRow, destinationsEmptied, missingDestinationsText, offeredDestinations, rowFromKnown, suggestRecipientId, toRecipientInput, MAX_RECIPIENTS, type RecipientErrors, type RecipientRow } from "./format";
import type { KnownDestination } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/**
 * The destinations the agent may forward to: a name, an address, and an id the rules use. Rows that came with the manual
 * keep their id (the rules refer to it). Nothing is forwarded to an address that is not listed and approved here.
 */
export default function RecipientsEditor({
  rows,
  errors,
  missing,
  missingWhen = "approval",
  suggestions = [],
  onChange,
  idPrefix,
}: {
  rows: RecipientRow[];
  errors: RecipientErrors[];
  /** Ids that rules forward to but that are not in the list. */
  missing: string[];
  /** Where the list is edited: with answers that rewrite the rules (`draft`, the hint only informs unless the list is empty) or before approval (it blocks). */
  missingWhen?: "draft" | "approval";
  /** Destinations approved in the owner's other skills: one-click "add" chips. Never added by themselves. */
  suggestions?: readonly KnownDestination[];
  onChange: (rows: RecipientRow[]) => void;
  idPrefix: string;
}) {
  const update = (key: string, patch: Partial<RecipientRow>) => onChange(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const taken = (except: string) => new Set(rows.filter((row) => row.key !== except).map((row) => row.id.trim()));
  const nextKey = () => `new-${Date.now().toString(36)}-${rows.length}`;
  const offered = offeredDestinations(suggestions, rows);
  const listed = toRecipientInput(rows).length;
  const missingHint = missingDestinationsText(missing, missingWhen, listed);
  // While answering, the hint only informs, unless the list was emptied under a forward rule: then nothing can be sent yet.
  const missingBlocks = missingWhen === "approval" || destinationsEmptied(listed, missing);

  return (
    <fieldset className={styles.recipients}>
      <legend>Approved destinations</legend>
      <p className={styles.hint}>Where the agent may forward mail. In shadow mode it only logs what it would send.</p>
      {rows.length === 0 && <p className={styles.muted}>No destinations yet. The agent will not forward anything until you add one.</p>}
      {offered.length > 0 && (
        <div className={styles.offered}>
          <p className={styles.hint} id={`${idPrefix}-offered`}>
            You approved these in your other skills. Adding one only lists it here: nothing is forwarded anywhere until you approve the manual.
          </p>
          <ul className={styles.offeredList} aria-describedby={`${idPrefix}-offered`}>
            {offered.map((known) => (
              <li key={known.address}>
                <button
                  type="button"
                  className="btn secondary compact"
                  onClick={() => onChange([...rows.filter((row) => !(row.id.trim() === "" && row.address.trim() === "" && row.label.trim() === "")), rowFromKnown(known, rows, nextKey())])}
                  disabled={rows.length >= MAX_RECIPIENTS}
                  aria-label={`Add ${known.label}, ${known.address}, from ${known.skillTitle}`}
                >
                  + {known.label} <span className={styles.offeredAddress}>{known.address}</span> <small>from {known.skillTitle}</small>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ul className={styles.recipientList}>
        {rows.map((row, index) => {
          const error = errors[index] ?? {};
          const base = `${idPrefix}-${row.key}`;
          return (
            <li key={row.key} className={styles.recipientRow}>
              <div className={styles.group}>
                <label htmlFor={`${base}-label`}>Name</label>
                <input
                  id={`${base}-label`}
                  className="input"
                  value={row.label}
                  maxLength={120}
                  placeholder="Legal team"
                  aria-invalid={!!error.label}
                  onChange={(event) => update(row.key, { label: event.target.value })}
                  onBlur={() => {
                    if (!row.locked && row.id.trim() === "" && row.label.trim() !== "") update(row.key, { id: suggestRecipientId(row.label, taken(row.key)) });
                  }}
                />
                {error.label && <p className={styles.fieldError} role="alert">{error.label}</p>}
              </div>
              <div className={styles.group}>
                <label htmlFor={`${base}-address`}>Email address</label>
                <input
                  id={`${base}-address`}
                  className="input"
                  type="email"
                  inputMode="email"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={row.address}
                  maxLength={254}
                  placeholder="legal@example.com"
                  aria-invalid={!!error.address}
                  onChange={(event) => update(row.key, { address: event.target.value })}
                />
                {error.address && <p className={styles.fieldError} role="alert">{error.address}</p>}
              </div>
              <div className={styles.group}>
                <label htmlFor={`${base}-id`}>Id</label>
                <input
                  id={`${base}-id`}
                  className={`input ${styles.mono}`}
                  value={row.id}
                  maxLength={64}
                  readOnly={row.locked}
                  spellCheck={false}
                  autoCapitalize="none"
                  placeholder="legal-team"
                  aria-invalid={!!error.id}
                  aria-describedby={row.locked ? `${base}-locked` : undefined}
                  onChange={(event) => update(row.key, { id: event.target.value })}
                />
                {row.locked && <span id={`${base}-locked`} className={styles.hint}>Used by the rules</span>}
                {error.id && <p className={styles.fieldError} role="alert">{error.id}</p>}
              </div>
              <button type="button" className="btn secondary compact" onClick={() => onChange(rows.filter((candidate) => candidate.key !== row.key))} aria-label={`Remove destination ${index + 1}`}>
                Remove
              </button>
            </li>
          );
        })}
      </ul>
      {missingHint && (
        <p className={missingBlocks ? "notice warn" : styles.hint} role={missingBlocks ? "alert" : "status"}>
          {missingHint}
        </p>
      )}
      <div className={styles.actions}>
        <button type="button" className="btn secondary compact" onClick={() => onChange([...rows, blankRecipientRow(nextKey())])} disabled={rows.length >= MAX_RECIPIENTS}>
          Add a destination
        </button>
      </div>
    </fieldset>
  );
}
