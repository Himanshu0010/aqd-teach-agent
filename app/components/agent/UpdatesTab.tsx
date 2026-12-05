"use client";

import { useCallback, useEffect, useState } from "react";
import { useAgentRequest } from "./api-context";
import { errorMessage } from "./client";
import EmailVerification from "./EmailVerification";
import { useAction, usePoll } from "./hooks";
import NoticeList from "./NoticeList";
import RemindersPanel from "./RemindersPanel";
import SchedulesPanel from "./SchedulesPanel";
import { channelStatusText, dailyUseText, noticeReason, refreshNotices } from "./updates-format";
import type { DigestSendResponse, NoticesResponse, SchedulesResponse } from "@/lib/platform/owner/updates-view";
import styles from "./agent.module.css";

/** How often the list of what the agent sent is read again while the tab is open and visible. */
const REFRESH_MS = 20_000;

/**
 * Updates: what your agent sends you on its own and when, the reminders you asked for, how it reaches you (and proving an email address), and what
 * it has sent. None of these messages asks you to approve, start or forward anything: they tell you, and link to this dashboard.
 */
export default function UpdatesTab() {
  const api = useAgentRequest();
  const sendNow = useAction();
  const [schedules, setSchedules] = useState<SchedulesResponse>();
  const [notices, setNotices] = useState<NoticesResponse>();
  const [error, setError] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [sent, setSent] = useState<DigestSendResponse>();

  const loadSchedules = useCallback(async () => {
    try {
      setSchedules(await api<SchedulesResponse>("/api/agent/schedules"));
      setError(undefined);
    } catch (caught) {
      setError(errorMessage(caught, "Could not load your updates."));
    }
  }, [api]);

  const loadNotices = useCallback(async () => {
    try {
      const fresh = await api<NoticesResponse>("/api/agent/notices");
      // Older pages the owner loaded stay (the tab reads the newest page every 20 seconds).
      setNotices((current) => refreshNotices(current, fresh));
      setError(undefined);
    } catch (caught) {
      setError(errorMessage(caught, "Could not load your updates."));
    }
  }, [api]);

  const loadAll = useCallback(() => {
    void loadSchedules();
    void loadNotices();
  }, [loadSchedules, loadNotices]);

  useEffect(loadAll, [loadAll]);
  // What was sent changes without the owner doing anything (the worker says things, the bot delivers them).
  usePoll(loadNotices, REFRESH_MS);

  async function more() {
    if (!notices?.next) return;
    setLoadingMore(true);
    try {
      const page = await api<NoticesResponse>(`/api/agent/notices?before=${encodeURIComponent(notices.next)}`);
      setNotices((current) => (current ? { ...page, items: [...current.items, ...page.items], status: current.status } : page));
    } catch (caught) {
      setError(errorMessage(caught, "Could not load more."));
    } finally {
      setLoadingMore(false);
    }
  }

  async function sendDigestNow() {
    setSent(undefined);
    const result = await sendNow.run(() => api<DigestSendResponse>("/api/agent/digest/send", { method: "POST" }));
    if (result) {
      setSent(result);
      void loadNotices();
    }
  }

  const reminders = schedules?.schedules.filter((schedule) => !schedule.system) ?? [];

  return (
    <>
      {error && (
        <div className={styles.loadError} role="alert">
          <p>{error}</p>
          <button className="btn secondary compact" onClick={loadAll}>Try again</button>
        </div>
      )}
      {!schedules && !notices && !error && <p className={styles.emptyInline} role="status">Loading your updates…</p>}

      {schedules && <SchedulesPanel data={schedules} onChanged={setSchedules} />}
      {schedules && <RemindersPanel reminders={reminders} zone={schedules.zone} max={schedules.maxReminders} onChanged={() => void loadSchedules()} />}

      {notices && (
        <section className={styles.section} aria-labelledby="updates-channel-title">
          <div className={styles.sectionHeading}>
            <h2 id="updates-channel-title">How your agent reaches you</h2>
            <p>Choose the channel and your quiet hours in the You tab.</p>
          </div>
          <div className={`${styles.panel} ${styles.panelPad}`}>
            <p>{channelStatusText(notices.status)}</p>
            <p className={styles.muted}>{dailyUseText(notices.status)}</p>
            <div className={styles.actions}>
              <button className="btn secondary" onClick={() => void sendDigestNow()} disabled={sendNow.busy}>{sendNow.busy ? "Sending…" : "Send today's digest now"}</button>
              <span className={styles.muted}>For testing: it ignores quiet hours, not your daily limit.</span>
            </div>
            {sendNow.error && <p className="notice bad" role="alert">{sendNow.error}</p>}
            {sent && (
              <p className={sent.outcome === "queued" ? "notice ok" : "notice warn"} role="status">
                {sent.outcome === "queued" ? "Queued. It will reach you in a moment." : `Not sent. ${noticeReason(sent.notice) ?? "Your agent has nowhere to send it."}`}
              </p>
            )}
            <h3>Email</h3>
            <EmailVerification status={notices.status} onChanged={loadNotices} />
          </div>
        </section>
      )}

      {notices && (
        <section className={styles.section} aria-labelledby="updates-notices-title">
          <div className={styles.sectionHeading}>
            <h2 id="updates-notices-title">What your agent has sent you</h2>
            <p>Newest first.</p>
          </div>
          <div className={styles.panel}>
            <NoticeList items={notices.items} next={notices.next} loadingMore={loadingMore} onMore={() => void more()} />
          </div>
        </section>
      )}
    </>
  );
}
