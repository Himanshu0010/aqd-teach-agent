import { DECISION_TONE, decisionLabel, describeReason, formatDateTime, relativeTime, ruleName } from "./format";
import StatusChip from "./StatusChip";
import type { DecisionItem } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/** The latest decisions of one skill: what it did (or would have done), by which rule, and why. */
export default function DecisionList({ decisions }: { decisions: DecisionItem[] }) {
  if (decisions.length === 0) return <p className={styles.muted}>No decisions yet. Once mail arrives on a connected feed, each decision shows up here.</p>;
  return (
    <ul className={styles.decisions} aria-label="Recent decisions">
      {decisions.map((item) => (
        <li key={item.id}>
          <div className={styles.decisionMain}>
            <strong>{item.subject || "(no subject)"}</strong>
            <span className={styles.muted}>From {item.from.name ? `${item.from.name} <${item.from.address}>` : item.from.address || "an unknown sender"}</span>
            <span className={styles.muted}>{item.ruleId ? `Rule “${ruleName(item.ruleId)}”. ` : ""}{describeReason(item.reason)}</span>
          </div>
          <div className={styles.decisionAside}>
            <StatusChip chip={{ label: decisionLabel(item.action, item.mode), tone: DECISION_TONE[item.action] }} />
            <time className={styles.muted} dateTime={item.at} title={formatDateTime(item.at)}>{relativeTime(item.at)}</time>
          </div>
        </li>
      ))}
    </ul>
  );
}
