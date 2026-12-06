"use client";

import { useState } from "react";
import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import CopyButton from "./CopyButton";
import { capturedMessageText, describeFeedScope, describeIdentity, formatDateTime, pollIntervalMs } from "./format";
import { useAction } from "./hooks";
import StatusChip from "./StatusChip";
import type { BindingItem, EmailSkillDetail } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/**
 * Step 6: how mail reaches the skill. The owner adds the agent's address to the mailing group, sends one test message
 * carrying the skill's code, chooses that message here, and from the next email on that feed the skill picks mail up.
 */
export default function FeedStep({ detail, reload }: { detail: EmailSkillDetail; reload: () => Promise<void> }) {
  const api = useAgentRequest();
  const enroll = useAction();
  const remove = useAction();
  const [removing, setRemoving] = useState<string>();
  const { bindings, skill } = detail;
  // The page looks for new test messages by itself until a feed is connected (see pollIntervalMs).
  const refreshes = pollIntervalMs(detail) !== null;
  const path = skillPath(skill.id, "/bindings");

  async function enrollFeed(eventId: string) {
    const item = await enroll.run(() => api<BindingItem>(path, { method: "POST", json: { eventId } }));
    if (item) await reload();
  }

  async function removeFeed(bindingId: string) {
    const item = await remove.run(() => api<BindingItem>(`${path}?bindingId=${encodeURIComponent(bindingId)}`, { method: "DELETE" }));
    setRemoving(undefined);
    if (item) await reload();
  }

  return (
    <div className={styles.stack}>
      <div className={styles.feedFacts}>
        <div className={styles.copyRow}>
          <div>
            <span className={styles.factLabel}>The agent’s email address</span>
            {bindings.sharedAddress ? <strong className={styles.mono}>{bindings.sharedAddress}</strong> : <span className={styles.muted}>Not set up on this deployment yet.</span>}
          </div>
          {bindings.sharedAddress && <CopyButton text={bindings.sharedAddress} label="the agent’s email address" />}
        </div>
        <div className={styles.copyRow}>
          <div>
            <span className={styles.factLabel}>This skill’s code</span>
            <strong className={styles.mono}>{bindings.enrollmentCode}</strong>
          </div>
          <CopyButton text={bindings.enrollmentCode} label="this skill’s code" />
        </div>
      </div>

      <ol className={styles.instructions}>
        {bindings.instructions.map((line) => <li key={line}>{line}</li>)}
      </ol>

      <div>
        <div className={styles.rowHead}>
          <h3 className={styles.subhead}>Test messages</h3>
          <button className="btn secondary compact" onClick={() => void reload()}>Refresh</button>
        </div>
        {bindings.captured.length === 0 ? (
          <p className={styles.muted} role="status">Nothing has arrived yet. {refreshes ? "This list refreshes by itself." : "Choose Refresh to look again."}</p>
        ) : (
          <ul className={styles.feeds}>
            {bindings.captured.map((message) => {
              const text = capturedMessageText(message);
              return (
              <li key={message.eventId}>
                <div>
                  <strong>{text.title}</strong>
                  {text.lines.map((line) => <span key={line} className={styles.muted}>{line}</span>)}
                  {message.enrollable && <span className={styles.muted}>If you connect it: {describeFeedScope(message.identity)}</span>}
                  {message.problem && <span className={styles.fieldError}>{message.problem}</span>}
                </div>
                <button className="btn compact" onClick={() => void enrollFeed(message.eventId)} disabled={!message.enrollable || enroll.busy}>
                  {enroll.busy ? "Connecting…" : "Connect this feed"}
                </button>
              </li>
              );
            })}
          </ul>
        )}
        {!bindings.groupFeeds && (
          <p className="notice warn" role="note">
            This deployment connects one sender at a time, not a whole group. The skill will pick up only mail written by the person whose test message you choose; mail from everyone else in the group will not reach it. To take in a whole group, the person who runs the deployment must trust the group’s mail relay first.
          </p>
        )}
        {enroll.error && <p className="notice bad" role="alert">{enroll.error}</p>}
      </div>

      <div>
        <h3 className={styles.subhead}>Connected feeds</h3>
        {bindings.bindings.length === 0 ? (
          <p className={styles.muted}>No feed is connected yet, so no mail reaches this skill.</p>
        ) : (
          <ul className={styles.feeds}>
            {bindings.bindings.map((binding) => (
              <li key={binding.id}>
                <div>
                  <strong>{describeIdentity(binding.sourceIdentity)}</strong>
                  <span className={styles.muted}>Connected {formatDateTime(binding.createdAt)}</span>
                  <span className={styles.muted}>{describeFeedScope(binding.sourceIdentity)}</span>
                </div>
                {!binding.enabled && <StatusChip chip={{ label: "Off", tone: "muted" }} />}
                {removing === binding.id ? (
                  <div className={styles.confirm} role="group" aria-label="Confirm removing the feed">
                    <span>Remove this feed? That also pauses the skill.</span>
                    <button className="btn danger compact" onClick={() => void removeFeed(binding.id)} disabled={remove.busy}>{remove.busy ? "Removing…" : "Remove"}</button>
                    <button className="btn secondary compact" onClick={() => setRemoving(undefined)} disabled={remove.busy}>Keep it</button>
                  </div>
                ) : (
                  <button className="btn secondary compact" onClick={() => { remove.clear(); setRemoving(binding.id); }} disabled={remove.busy}>Remove</button>
                )}
              </li>
            ))}
          </ul>
        )}
        {remove.error && <p className="notice bad" role="alert">{remove.error}</p>}
        {bindings.bindings.some((binding) => binding.enabled) && bindings.unmatchedRecent > 0 && (
          <p className="notice warn" role="status">
            {bindings.unmatchedRecent} {bindings.unmatchedRecent === 1 ? "message" : "messages"} reached {bindings.sharedAddress ?? "the agent’s address"} in the last 7 days without matching any connected feed, from any sender. Their text is not kept. If you expected some of them here, they came from a sender that is not connected.
          </p>
        )}
      </div>
    </div>
  );
}
