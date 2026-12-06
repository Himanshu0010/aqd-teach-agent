"use client";

import { useCallback, useEffect, useState } from "react";
import { useAgentRequest } from "./api-context";
import { errorMessage } from "./client";
import ConversationHistory from "./ConversationHistory";
import NotificationSettings from "./NotificationSettings";
import ProfileForm from "./ProfileForm";
import type { ProfileView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/**
 * You: what your agent knows about you, how it may reach you, and what you have told it. The agent uses all of this to talk to
 * you. None of it changes what happens to your mail: only the manual you approved does that.
 */
export default function YouTab({ onOpenUpdates }: { onOpenUpdates?: () => void } = {}) {
  const api = useAgentRequest();
  const [profile, setProfile] = useState<ProfileView>();
  const [error, setError] = useState<string>();
  // Saving a profile value is a turn in the history below it, so the history reads again.
  const [saves, setSaves] = useState(0);
  const saved = useCallback((view: ProfileView) => {
    setProfile(view);
    setSaves((count) => count + 1);
  }, []);

  const load = useCallback(async () => {
    try {
      setProfile(await api<ProfileView>("/api/agent/profile"));
      setError(undefined);
    } catch (caught) {
      setError(errorMessage(caught, "Could not load your profile."));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      {error && (
        <div className={styles.loadError} role="alert">
          <p>{error}</p>
          <button className="btn secondary compact" onClick={() => void load()}>Try again</button>
        </div>
      )}
      {!profile && !error && <p className={styles.emptyInline} role="status">Loading your profile…</p>}
      {profile && (
        <>
          <section className={styles.section} aria-labelledby="you-profile-title">
            <div className={styles.sectionHeading}>
              <h2 id="you-profile-title">About you</h2>
              <p>The agent uses this to talk to you. It never changes what happens to your mail.</p>
            </div>
            <div className={`${styles.panel} ${styles.panelPad}`}>
              <ProfileForm profile={profile} onSaved={saved} />
            </div>
          </section>

          <section className={styles.section} aria-labelledby="you-notify-title">
            <div className={styles.sectionHeading}>
              <h2 id="you-notify-title">How your agent reaches you</h2>
              <p>You choose where it may message you on its own, and when.</p>
            </div>
            <div className={`${styles.panel} ${styles.panelPad}`}>
              <NotificationSettings profile={profile} onSaved={saved} onOpenUpdates={onOpenUpdates} />
            </div>
          </section>
        </>
      )}

      <section className={styles.section} aria-labelledby="you-history-title">
        <div className={styles.sectionHeading}>
          <h2 id="you-history-title">What you have told your agent</h2>
          <p>Your goals, answers and messages, on the dashboard and on WhatsApp, newest first.</p>
        </div>
        <ConversationHistory refreshKey={saves} />
      </section>
    </>
  );
}
