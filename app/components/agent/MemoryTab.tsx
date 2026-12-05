"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useAgentRequest } from "./api-context";
import { errorMessage } from "./client";
import { formatDateTime, MEMORY_OUTCOME_TEXT, MEMORY_TARGET_TEXT, memoryDraftProblem, memoryUsageText, plural } from "./format";
import ForgetEverything from "./ForgetEverything";
import { useAction } from "./hooks";
import MemoryEntryRow from "./MemoryEntryRow";
import type { MemoryTarget } from "@/lib/platform/contracts";
import type { MemoryAddResponse, MemoryView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** Adds one entry to a list. What you type is saved at once: a secret, a card number or an order to the agent is refused. */
function AddEntry({ target, view, onAdded }: { target: MemoryTarget; view: MemoryView; onAdded: (view: MemoryView, message: string) => void }) {
  const api = useAgentRequest();
  const action = useAction();
  const [text, setText] = useState("");
  const { hint, placeholder, title } = MEMORY_TARGET_TEXT[target];
  const problem = text.trim() === "" ? null : memoryDraftProblem(text, view.limits.entry);
  const usage = view.usage[target];

  async function add(event: FormEvent) {
    event.preventDefault();
    if (memoryDraftProblem(text, view.limits.entry) !== null) return;
    const response = await action.run(() => api<MemoryAddResponse>("/api/agent/memory", { method: "POST", json: { target, text } }));
    if (response) {
      setText("");
      onAdded(response.view, MEMORY_OUTCOME_TEXT[response.outcome]);
    }
  }

  return (
    <form className={styles.memoryAdd} onSubmit={(event) => void add(event)} noValidate aria-label={`Add to ${title}`}>
      <div className={styles.fieldGroup}>
        <label htmlFor={`memory-add-${target}`}>Add something</label>
        <textarea
          id={`memory-add-${target}`}
          className={`input ${styles.textarea}`}
          rows={2}
          maxLength={2000}
          value={text}
          placeholder={placeholder}
          aria-invalid={problem !== null}
          aria-describedby={`memory-add-${target}-hint`}
          onChange={(event) => setText(event.target.value)}
        />
        {problem && <p className={styles.fieldError}>{problem}</p>}
        <p className={styles.hint} id={`memory-add-${target}-hint`}>{hint} Passwords, codes and card numbers are never kept.</p>
      </div>
      <div className={styles.actions}>
        <button className="btn compact" type="submit" disabled={action.busy || text.trim() === "" || problem !== null}>{action.busy ? "Saving…" : "Add"}</button>
        <span className={styles.memoryUsage}>{memoryUsageText(usage.used, usage.limit)}</span>
      </div>
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
    </form>
  );
}

/**
 * Memory: what your agent remembers about you across skills, where each thing came from, and how to change it. It uses this only
 * to talk to you and to propose a manual for you to read and sign. It never changes what happens to your mail.
 */
export default function MemoryTab() {
  const api = useAgentRequest();
  const [view, setView] = useState<MemoryView>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();

  const load = useCallback(async () => {
    try {
      setView(await api<MemoryView>("/api/agent/memory"));
      setError(undefined);
    } catch (caught) {
      setError(errorMessage(caught, "Could not load your agent's memory."));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const changed = (next: MemoryView, said?: string) => {
    setView(next);
    setMessage(said);
  };

  return (
    <>
      {error && (
        <div className={styles.loadError} role="alert">
          <p>{error}</p>
          <button className="btn secondary compact" onClick={() => void load()}>Try again</button>
        </div>
      )}
      {!view && !error && <p className={styles.emptyInline} role="status">Loading what your agent remembers…</p>}
      {view && (
        <>
          <div aria-live="polite">{message && <p className={styles.muted} role="status">{message}</p>}</div>

          {view.pending.length > 0 && (
            <section className={styles.section} aria-labelledby="memory-pending-title">
              <div className={styles.sectionHeading}>
                <h2 id="memory-pending-title">Waiting for you ({view.pending.length})</h2>
                <p>Things I picked up that have something you did not write yourself. Nothing uses them until you confirm.</p>
              </div>
              <div className={styles.panel}>
                <ul className={styles.list} aria-label="Suggestions waiting for you">
                  {view.pending.map((entry) => <MemoryEntryRow key={entry.id} entry={entry} entryLimit={view.limits.entry} onChanged={(next) => changed(next)} />)}
                </ul>
              </div>
            </section>
          )}

          {(["preferences", "notes"] as const).map((target) => {
            const entries = view[target];
            const { title, hint } = MEMORY_TARGET_TEXT[target];
            return (
              <section className={styles.section} key={target} aria-labelledby={`memory-${target}-title`}>
                <div className={styles.sectionHeading}>
                  <h2 id={`memory-${target}-title`}>{title}</h2>
                  <p>{hint}</p>
                </div>
                <div className={styles.panel}>
                  {entries.length === 0 ? (
                    <p className={styles.emptyInline}>Nothing saved here yet.</p>
                  ) : (
                    <ul className={styles.list} aria-label={title}>
                      {entries.map((entry) => <MemoryEntryRow key={entry.id} entry={entry} entryLimit={view.limits.entry} onChanged={(next) => changed(next)} />)}
                    </ul>
                  )}
                  <AddEntry target={target} view={view} onAdded={changed} />
                </div>
              </section>
            );
          })}

          <section className={styles.section} aria-labelledby="memory-summary-title">
            <div className={styles.sectionHeading}>
              <h2 id="memory-summary-title">What we have talked about</h2>
              <p>A short summary I keep of your conversations, so I can pick up where we left off.</p>
            </div>
            <div className={`${styles.panel} ${styles.panelPad}`}>
              {view.summary ? (
                <>
                  <p className={styles.summaryText}>{view.summary.text}</p>
                  <p className={styles.hint}>Up to {formatDateTime(view.summary.uptoAt)}.</p>
                </>
              ) : (
                <p className={styles.muted}>No summary yet. I write one once there is a conversation to sum up.</p>
              )}
            </div>
          </section>

          <section className={styles.section} aria-labelledby="memory-forget-title">
            <div className={styles.sectionHeading}>
              <h2 id="memory-forget-title">Start again</h2>
              <p>{plural(view.preferences.length + view.notes.length, "entry", "entries")} saved.</p>
            </div>
            <ForgetEverything onForgotten={() => void load()} />
          </section>
        </>
      )}
    </>
  );
}
