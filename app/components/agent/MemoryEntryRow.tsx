"use client";

import { useState } from "react";
import { useAgentRequest } from "./api-context";
import { DELETE_ENTRY_NOTE, formatDateTime, memoryDraftProblem, PENDING_MEMORY_TEXT, relativeTime } from "./format";
import { useAction } from "./hooks";
import StatusChip from "./StatusChip";
import type { MemoryEntryView, MemoryView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/**
 * One thing the agent remembers, with where it came from. An entry in force can be rewritten or deleted. A suggestion (something
 * the agent picked up that you did not write yourself, such as an address) can be confirmed, which puts it in force, or
 * dismissed. Every action answers with memory as it is now.
 */
export default function MemoryEntryRow({ entry, entryLimit, onChanged }: { entry: MemoryEntryView; entryLimit: number; onChanged: (view: MemoryView) => void }) {
  const api = useAgentRequest();
  const action = useAction();
  const [mode, setMode] = useState<"view" | "edit" | "delete">("view");
  const [draft, setDraft] = useState(entry.text);
  const pending = entry.state === "pending";
  const problem = mode === "edit" ? memoryDraftProblem(draft, entryLimit) : null;
  const path = `/api/agent/memory/${encodeURIComponent(entry.id)}`;

  async function run(call: () => Promise<MemoryView>) {
    const view = await action.run(call);
    if (view) {
      setMode("view");
      onChanged(view);
    }
  }

  return (
    <li className={styles.memoryEntry}>
      <div className={styles.memoryMain}>
        <p className={styles.memoryText}>{entry.text}</p>
        <p className={styles.memoryMeta}>
          {entry.origin.charAt(0).toUpperCase() + entry.origin.slice(1)} ·{" "}
          <time dateTime={entry.updatedAt} title={formatDateTime(entry.updatedAt)}>{relativeTime(entry.updatedAt)}</time>
        </p>
        {pending && <p className={styles.memoryMeta}>{PENDING_MEMORY_TEXT}</p>}
      </div>
      <div className={styles.memoryActions}>
        {pending && <StatusChip chip={{ label: "Waiting for you", tone: "warn" }} />}
        {mode === "view" && pending && (
          <>
            <button className="btn compact" onClick={() => void run(() => api<MemoryView>(`${path}/confirm`, { method: "POST" }))} disabled={action.busy}>Confirm</button>
            <button className="btn secondary compact" onClick={() => void run(() => api<MemoryView>(path, { method: "DELETE" }))} disabled={action.busy}>Dismiss</button>
          </>
        )}
        {mode === "view" && !pending && (
          <>
            <button className="btn secondary compact" onClick={() => { action.clear(); setDraft(entry.text); setMode("edit"); }} disabled={action.busy}>Edit</button>
            <button className="btn secondary compact" onClick={() => { action.clear(); setMode("delete"); }} disabled={action.busy}>Delete</button>
          </>
        )}
        {mode === "delete" && (
          <>
            <span className={styles.muted}>Forget this? {DELETE_ENTRY_NOTE}</span>
            <button className="btn danger compact" onClick={() => void run(() => api<MemoryView>(path, { method: "DELETE" }))} disabled={action.busy}>{action.busy ? "Deleting…" : "Delete it"}</button>
            <button className="btn secondary compact" onClick={() => setMode("view")} disabled={action.busy}>Keep it</button>
          </>
        )}
      </div>
      {mode === "edit" && (
        <div className={styles.memoryEdit}>
          <label className={styles.visuallyHidden} htmlFor={`memory-edit-${entry.id}`}>Rewrite this entry</label>
          <textarea
            id={`memory-edit-${entry.id}`}
            className={`input ${styles.textarea}`}
            rows={2}
            maxLength={2000}
            value={draft}
            aria-invalid={problem !== null}
            onChange={(event) => setDraft(event.target.value)}
          />
          {problem && <p className={styles.fieldError}>{problem}</p>}
          <div className={styles.actions}>
            <button className="btn compact" onClick={() => void run(() => api<MemoryView>(path, { method: "PATCH", json: { text: draft } }))} disabled={action.busy || problem !== null || draft.trim() === entry.text}>
              {action.busy ? "Saving…" : "Save"}
            </button>
            <button className="btn secondary compact" onClick={() => setMode("view")} disabled={action.busy}>Cancel</button>
          </div>
        </div>
      )}
      {action.error && <p className={`notice bad ${styles.memoryError}`} role="alert">{action.error}</p>}
    </li>
  );
}
