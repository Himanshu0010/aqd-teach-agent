"use client";

import { useState, type FormEvent } from "react";
import { useAgentRequest } from "./api-context";
import { useAction } from "./hooks";
import { reminderProblem, scheduleWhen } from "./updates-format";
import type { ScheduleView } from "@/lib/platform/owner/updates-view";
import styles from "./agent.module.css";

type Repeat = "" | "daily" | "weekdays" | "weekly";

/** The reminders you asked for, each with its next time and a way to cancel it, and a form to add one the same way you would ask on WhatsApp. */
export default function RemindersPanel({ reminders, zone, max, onChanged }: { reminders: ScheduleView[]; zone: string; max: number; onChanged: () => void }) {
  const api = useAgentRequest();
  const add = useAction();
  const cancel = useAction();
  const [at, setAt] = useState("");
  const [note, setNote] = useState("");
  const [repeat, setRepeat] = useState<Repeat>("");
  const [problem, setProblem] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const found = reminderProblem({ at, note });
    setProblem(found);
    if (found !== null) return;
    const made = await add.run(() => api<ScheduleView>("/api/agent/schedules/new", { method: "POST", json: { at: at.trim(), note: note.trim(), ...(repeat === "" ? {} : { repeat }) } }));
    if (made) {
      setAt("");
      setNote("");
      setRepeat("");
      onChanged();
    }
  }

  async function remove(reminder: ScheduleView) {
    const done = await cancel.run(() => api<ScheduleView>(`/api/agent/schedules/${encodeURIComponent(reminder.id)}`, { method: "DELETE" }));
    if (done) onChanged();
  }

  return (
    <section className={styles.section} aria-labelledby="updates-reminders-title">
      <div className={styles.sectionHeading}>
        <h2 id="updates-reminders-title">Your reminders</h2>
        <p>You can also ask on WhatsApp: “remind me tomorrow at 9 to call Sam”. Send REMINDERS to list them and CANCEL REMINDERS to stop them all.</p>
      </div>
      <div className={styles.panel}>
        {reminders.length === 0 ? (
          <p className={styles.emptyInline}>No reminders scheduled.</p>
        ) : (
          <ul className={styles.list} aria-label="Reminders">
            {reminders.map((reminder) => (
              <li key={reminder.id} className={styles.activityRow}>
                <div className={styles.activityMain}>
                  <strong>{reminder.note}</strong>
                  <p className={styles.muted}>
                    {reminder.nextRunLocal}
                    {reminder.repeat === null ? "" : `, then ${scheduleWhen(reminder)}`}
                  </p>
                </div>
                <div className={styles.activityAside}>
                  <button className="btn secondary compact" onClick={() => void remove(reminder)} disabled={cancel.busy} aria-label={`Cancel the reminder: ${reminder.note}`}>Cancel</button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {cancel.error && <p className="notice bad" role="alert">{cancel.error}</p>}
        <form className={`${styles.form} ${styles.panelPad}`} onSubmit={(event) => void submit(event)} noValidate aria-label="Add a reminder">
          <div className={styles.formGrid}>
            <div className={styles.fieldGroup}>
              <label htmlFor="reminder-at">When</label>
              <input id="reminder-at" className="input" value={at} placeholder="tomorrow 9am, in 2h, monday 14:30" maxLength={80} onChange={(event) => setAt(event.target.value)} aria-describedby="reminder-at-hint" />
              <p className={styles.hint} id="reminder-at-hint">In your own time ({zone}): at least 5 minutes ahead, at most 90 days.</p>
            </div>
            <div className={styles.fieldGroup}>
              <label htmlFor="reminder-note">Remind me</label>
              <input id="reminder-note" className="input" value={note} placeholder="Call Sam about the contract" onChange={(event) => setNote(event.target.value)} />
              <p className={styles.hint}>Never put a password, code or card number in a reminder.</p>
            </div>
            <div className={styles.fieldGroup}>
              <label htmlFor="reminder-repeat">Repeat</label>
              <select id="reminder-repeat" className="input" value={repeat} onChange={(event) => setRepeat(event.target.value as Repeat)}>
                <option value="">Once</option>
                <option value="daily">Every day</option>
                <option value="weekdays">On my working days</option>
                <option value="weekly">Every week</option>
              </select>
            </div>
          </div>
          {problem && <p className="notice warn" role="alert">{problem}</p>}
          {add.error && <p className="notice bad" role="alert">{add.error}</p>}
          <div className={styles.actions}>
            <button className="btn" type="submit" disabled={add.busy || reminders.length >= max}>{add.busy ? "Adding…" : "Add reminder"}</button>
            {reminders.length >= max && <span className={styles.muted}>You have {max} reminders waiting, the most there can be.</span>}
          </div>
        </form>
      </div>
    </section>
  );
}
