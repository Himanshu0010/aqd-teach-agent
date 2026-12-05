"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useAgentRequest } from "./api-context";
import { PROFILE_FIELDS, profileChanges, profileDraftsOf, profileProblems, profileSourceText, relativeTime, type ProfileDrafts } from "./format";
import { useAction } from "./hooks";
import type { ProfileView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** What the agent knows about the owner: one value per field, each saying where it came from. Saving sends only what changed. */
export default function ProfileForm({ profile, onSaved }: { profile: ProfileView; onSaved: (profile: ProfileView) => void }) {
  const api = useAgentRequest();
  const action = useAction();
  const [drafts, setDrafts] = useState<ProfileDrafts>(() => profileDraftsOf(profile.fields));
  const [saved, setSaved] = useState(false);

  // A value saved from here (or changed elsewhere, such as the agent picking something up) replaces the drafts. Saving the
  // notification settings hands over the same values again, and that must not wipe what is being typed here.
  const savedValues = JSON.stringify(profile.fields);
  useEffect(() => {
    setDrafts(profileDraftsOf(profile.fields));
  }, [savedValues]);

  const changes = profileChanges(profile.fields, drafts);
  const problems = profileProblems(drafts, profile.limits);
  const hasChanges = Object.keys(changes).length > 0;
  const hasProblems = Object.keys(problems).length > 0;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!hasChanges || hasProblems) return;
    setSaved(false);
    const view = await action.run(() => api<ProfileView>("/api/agent/profile", { method: "PATCH", json: { fields: changes } }));
    if (view) {
      onSaved(view);
      setSaved(true);
    }
  }

  return (
    <form className={styles.form} onSubmit={(event) => void save(event)} noValidate aria-label="About you">
      <div className={styles.formGrid}>
        {PROFILE_FIELDS.map(({ key, label, hint, placeholder }) => {
          const field = profile.fields.find((candidate) => candidate.key === key);
          const problem = problems[key];
          return (
            <div className={styles.fieldGroup} key={key}>
              <label htmlFor={`profile-${key}`}>{label}</label>
              <input
                id={`profile-${key}`}
                className="input"
                value={drafts[key] ?? ""}
                placeholder={placeholder}
                maxLength={profile.limits[key] * 2}
                aria-invalid={problem !== undefined}
                aria-describedby={`profile-${key}-hint`}
                onChange={(event) => {
                  setSaved(false);
                  setDrafts((current) => ({ ...current, [key]: event.target.value }));
                }}
              />
              {problem && <p className={styles.fieldError}>{problem}</p>}
              <p className={styles.hint} id={`profile-${key}-hint`}>
                {field ? `${profileSourceText(field.source)} · ${relativeTime(field.updatedAt)}.` : hint}
              </p>
            </div>
          );
        })}
      </div>
      <p className={styles.hint}>Clear a box and save to make the agent forget that one thing. Passwords, codes and card numbers are never kept.</p>
      <div className={styles.actions}>
        <button className="btn" type="submit" disabled={action.busy || !hasChanges || hasProblems}>{action.busy ? "Saving…" : "Save"}</button>
        {saved && !hasChanges && <span className={styles.muted} role="status">Saved.</span>}
      </div>
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
    </form>
  );
}
