"use client";

import { useEffect, useState } from "react";
import { useAgentRequest } from "./api-context";
import { timeToMinutes } from "./format";
import { useAction } from "./hooks";
import StatusChip from "./StatusChip";
import { SCHEDULE_TEXT, scheduleChip, scheduleWhen, timeInputValue } from "./updates-format";
import type { ScheduleView, SchedulesResponse } from "@/lib/platform/owner/updates-view";
import styles from "./agent.module.css";

/** One of the agent's own schedules: on or off, and what time of day it comes. Changing the time saves on its own button. */
function SystemScheduleRow({ schedule, zone, onChanged }: { schedule: ScheduleView; zone: string; onChanged: (data: SchedulesResponse) => void }) {
  const api = useAgentRequest();
  const action = useAction();
  const text = SCHEDULE_TEXT[schedule.kind];
  const saved = timeInputValue(schedule.localTime);
  const [time, setTime] = useState(saved);
  // A change made elsewhere (or this row saved) replaces what is being typed.
  useEffect(() => setTime(saved), [saved]);
  const minutes = timeToMinutes(time);
  const moved = time !== saved && minutes !== null;

  async function patch(json: { enabled?: boolean; localTime?: number }) {
    const data = await action.run(() => api<SchedulesResponse>("/api/agent/schedules", { method: "PATCH", json: { id: schedule.id, ...json } }));
    if (data) onChanged(data);
  }

  return (
    <li className={styles.activityRow}>
      <div className={styles.activityMain}>
        <strong>{text.label}</strong>
        <p className={styles.turnText}>{text.what}</p>
        <p className={styles.muted}>
          {scheduleWhen(schedule)}
          {schedule.nextRunLocal !== null ? `. Next: ${schedule.nextRunLocal}.` : ". Paused, so it will not come."}
        </p>
        <div className={styles.actions}>
          <label className={styles.muted} htmlFor={`time-${schedule.id}`}>Time ({zone})</label>
          <input id={`time-${schedule.id}`} className="input" type="time" value={time} onChange={(event) => setTime(event.target.value)} disabled={action.busy} />
          {moved && <button className="btn secondary compact" onClick={() => void patch({ localTime: minutes })} disabled={action.busy}>{action.busy ? "Saving…" : "Save time"}</button>}
        </div>
        {action.error && <p className="notice bad" role="alert">{action.error}</p>}
      </div>
      <div className={styles.activityAside}>
        <span className={styles.chips}>
          <StatusChip chip={scheduleChip(schedule)} />
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={schedule.status === "active"}
          aria-label={`${text.label} is ${schedule.status === "active" ? "on" : "off"}`}
          className={styles.switch}
          disabled={action.busy}
          onClick={() => void patch({ enabled: schedule.status !== "active" })}
        />
      </div>
    </li>
  );
}

/**
 * What the agent comes back about on its own: the schedules it was given when a skill started, each of which you can turn off or move. They only
 * ever tell you something, with a link to this dashboard: none of them asks you to approve, start or forward anything.
 */
export default function SchedulesPanel({ data, onChanged }: { data: SchedulesResponse; onChanged: (data: SchedulesResponse) => void }) {
  const system = data.schedules.filter((schedule) => schedule.system);
  return (
    <section className={styles.section} aria-labelledby="updates-schedules-title">
      <div className={styles.sectionHeading}>
        <h2 id="updates-schedules-title">What your agent sends on its own</h2>
        <p>Times are in {data.zone}. They respect your quiet hours and your daily limit.</p>
      </div>
      <div className={styles.panel}>
        {system.length === 0 ? (
          <p className={styles.emptyInline}>Nothing yet. Your agent starts these when it has an email skill running in shadow or live mode.</p>
        ) : (
          <ul className={styles.list} aria-label="Schedules">
            {system.map((schedule) => <SystemScheduleRow key={schedule.id} schedule={schedule} zone={data.zone} onChanged={onChanged} />)}
          </ul>
        )}
      </div>
    </section>
  );
}
