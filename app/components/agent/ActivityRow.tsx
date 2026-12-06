"use client";

import { useAgentRequest } from "./api-context";
import {
  activationChip,
  DECISION_TONE,
  decisionLabel,
  describeReason,
  effectChip,
  formatDateTime,
  HELD_TEXT,
  relativeTime,
  researchActivityText,
  ruleName,
} from "./format";
import { useAction } from "./hooks";
import StatusChip from "./StatusChip";
import type { EffectStatus } from "@/lib/platform/contracts";
import type { ActivityItem, EffectView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** One line of what the agent did: a decision about a message, or a change in a research run. */
export default function ActivityRow({ item, onEffect }: { item: ActivityItem; onEffect: (effectId: string, status: EffectStatus) => void }) {
  const api = useAgentRequest();
  const action = useAction();
  const time = (
    <time className={styles.activityTime} dateTime={item.at} title={formatDateTime(item.at)}>{relativeTime(item.at)}</time>
  );

  if (item.kind === "research") {
    const research = researchActivityText(item);
    return (
      <li className={styles.activityRow}>
        <div className={styles.activityMain}>
          <strong>{research.title}</strong>
          <span className={styles.activityLine}>{item.skillTitle} · revision {item.revision}</span>
          {item.error && <span className={styles.activityLine}>{item.error}</span>}
        </div>
        <div className={styles.activityAside}>
          <StatusChip chip={{ label: "Research", tone: research.tone }} />
          {time}
        </div>
      </li>
    );
  }

  if (item.kind === "held") {
    const heldSender = item.from.name ? `${item.from.name} <${item.from.address}>` : item.from.address;
    return (
      <li className={styles.activityRow}>
        <div className={styles.activityMain}>
          <strong>{item.subject || "(no subject)"}</strong>
          <span className={styles.activityLine}>From {heldSender || "an unknown sender"}</span>
          <span className={styles.activityLine}>{item.skillTitle} · version {item.versionNumber}</span>
          <span className={styles.activityLine}>{HELD_TEXT[item.reason]}</span>
        </div>
        <div className={styles.activityAside}>
          <span className={styles.chips}>
            <StatusChip chip={{ label: "Not decided", tone: "warn" }} />
          </span>
          {time}
        </div>
      </li>
    );
  }

  const mode = activationChip({ mode: item.mode });
  const sender = item.from.name ? `${item.from.name} <${item.from.address}>` : item.from.address;
  const effect = item.effect;

  async function resolve(resolution: "sent" | "not_sent") {
    if (!effect) return;
    const view = await action.run(() => api<EffectView>(`/api/agent/effects/${encodeURIComponent(effect.id)}`, { method: "POST", json: { resolution } }));
    if (view) onEffect(effect.id, view.status);
  }

  return (
    <li className={styles.activityRow}>
      <div className={styles.activityMain}>
        <strong>{item.subject || "(no subject)"}</strong>
        <span className={styles.activityLine}>From {sender || "an unknown sender"}</span>
        <span className={styles.activityLine}>
          {item.skillTitle} · version {item.versionNumber}{item.ruleId ? ` · rule “${ruleName(item.ruleId)}”` : ""}
        </span>
        <span className={styles.activityLine}>{describeReason(item.reason)}</span>
        {item.recipient && <span className={styles.activityLine}>To {item.recipient}</span>}
      </div>
      <div className={styles.activityAside}>
        <span className={styles.chips}>
          {mode && <StatusChip chip={mode} />}
          <StatusChip chip={{ label: decisionLabel(item.action, item.mode), tone: DECISION_TONE[item.action] }} />
          {effect && <StatusChip chip={effectChip(effect.status)} />}
        </span>
        {time}
      </div>
      {effect?.status === "unknown" && (
        <div className={styles.activityActions}>
          <span className={styles.activityLine}>We could not tell whether this mail went out. Check, then say what happened.</span>
          <button className="btn secondary compact" onClick={() => void resolve("sent")} disabled={action.busy}>Mark sent</button>
          <button className="btn secondary compact" onClick={() => void resolve("not_sent")} disabled={action.busy}>Mark not sent</button>
          {action.error && <span className="notice bad" role="alert">{action.error}</span>}
        </div>
      )}
    </li>
  );
}
