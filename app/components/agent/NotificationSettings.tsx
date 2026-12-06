"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useAgentRequest } from "./api-context";
import { notifyChannelChoices, notifyEmailNote, QUIET_HOURS_NOTE, quietHoursText, settingsChanges, settingsDraftOf, settingsProblem, timeToMinutes, WEEKDAY_CHOICES, type SettingsDraft } from "./format";
import { useAction } from "./hooks";
import type { Weekday } from "@/lib/platform/contracts";
import type { ProfileView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** How and when the agent may reach the owner on its own: the channel, quiet hours, which days are the weekend, and a daily limit. */
export default function NotificationSettings({
  profile,
  onSaved,
  onOpenUpdates,
}: {
  profile: ProfileView;
  onSaved: (profile: ProfileView) => void;
  /** Opens the Updates tab, where an email address is verified. */
  onOpenUpdates?: () => void;
}) {
  const api = useAgentRequest();
  const action = useAction();
  const { settings } = profile;
  const [draft, setDraft] = useState<SettingsDraft>(() => settingsDraftOf(settings));
  const [saved, setSaved] = useState(false);

  // The same settings handed over again (a profile save) must not wipe what is being changed here.
  const savedSettings = JSON.stringify(settings);
  useEffect(() => {
    setDraft(settingsDraftOf(settings));
  }, [savedSettings]);

  const changes = settingsChanges(settings, draft);
  const hasChanges = Object.keys(changes).length > 0;
  const problem = hasChanges ? settingsProblem(draft, settings) : null;
  const start = timeToMinutes(draft.quietStart);
  const end = timeToMinutes(draft.quietEnd);

  function change(update: Partial<SettingsDraft>) {
    setSaved(false);
    setDraft((current) => ({ ...current, ...update }));
  }

  function toggleDay(day: Weekday, on: boolean) {
    change({ weekend: on ? [...draft.weekend, day] : draft.weekend.filter((candidate) => candidate !== day) });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!hasChanges || problem !== null) return;
    setSaved(false);
    const view = await action.run(() => api<ProfileView>("/api/agent/profile", { method: "PATCH", json: { settings: changes } }));
    if (view) {
      onSaved(view);
      setSaved(true);
    }
  }

  return (
    <form className={styles.form} onSubmit={(event) => void save(event)} noValidate aria-label="Notifications">
      <div className={styles.formGrid}>
        <div className={styles.fieldGroup}>
          <label htmlFor="notify-channel">Where the agent may message you</label>
          <select id="notify-channel" className="input" value={draft.notifyChannel} onChange={(event) => change({ notifyChannel: event.target.value as SettingsDraft["notifyChannel"] })}>
            {notifyChannelChoices(settings).map((channel) => (
              <option key={channel.value} value={channel.value} disabled={channel.disabled}>
                {channel.label}
              </option>
            ))}
          </select>
          <p className={styles.hint}>
            {notifyEmailNote(settings)}
            {onOpenUpdates && <> <button type="button" className="text-button" onClick={onOpenUpdates}>Open the Updates tab</button></>}
          </p>
          <p className={styles.hint}>Updates only ever go to you, never to anyone who sends you mail. They link to this dashboard and never ask you to approve or forward anything.</p>
        </div>
        <div className={styles.fieldGroup}>
          <label htmlFor="notify-cap">Most messages a day</label>
          <input id="notify-cap" className="input" inputMode="numeric" value={draft.dailyCap} onChange={(event) => change({ dailyCap: event.target.value })} />
          <p className={styles.hint}>From 0 to {settings.maxDailyCap}. Zero means the agent only answers when you write.</p>
        </div>
      </div>

      <div className={styles.formGrid}>
        <div className={styles.fieldGroup}>
          <label htmlFor="quiet-start">Quiet hours start</label>
          <input id="quiet-start" className="input" type="time" value={draft.quietStart} onChange={(event) => change({ quietStart: event.target.value })} />
        </div>
        <div className={styles.fieldGroup}>
          <label htmlFor="quiet-end">Quiet hours end</label>
          <input id="quiet-end" className="input" type="time" value={draft.quietEnd} onChange={(event) => change({ quietEnd: event.target.value })} />
        </div>
      </div>
      <p className={styles.hint}>
        {start !== null && end !== null ? `Quiet hours: ${quietHoursText(start, end)}, in ` : "Quiet hours are in "}
        {profile.zone}{profile.zoneIsDefault ? " (the default: set your time zone above to change it)" : ""}. {QUIET_HOURS_NOTE}
      </p>

      <fieldset className={styles.fieldGroup}>
        <legend>Your weekend</legend>
        <ul className={`${styles.checkList} ${styles.dayList}`}>
          {WEEKDAY_CHOICES.map((day) => (
            <li key={day.value}>
              <label className={styles.checkRow}>
                <input type="checkbox" checked={draft.weekend.includes(day.value)} onChange={(event) => toggleDay(day.value, event.target.checked)} />
                {day.label}
              </label>
            </li>
          ))}
        </ul>
        <p className={styles.hint}>The agent treats the other days as your working days.</p>
      </fieldset>

      {problem && <p className="notice warn" role="alert">{problem}</p>}
      <div className={styles.actions}>
        <button className="btn" type="submit" disabled={action.busy || !hasChanges || problem !== null}>{action.busy ? "Saving…" : "Save"}</button>
        {saved && !hasChanges && <span className={styles.muted} role="status">Saved.</span>}
      </div>
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
    </form>
  );
}
