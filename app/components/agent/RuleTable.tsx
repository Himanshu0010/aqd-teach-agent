import { describeAction, describeConditions, DECISION_TONE, observedText, plural, RULE_ACTION_TEXT, ruleEvidenceText, ruleName, type Destination } from "./format";
import StatusChip from "./StatusChip";
import type { Category, Rule } from "@/lib/platform/contracts";
import type { EvidenceView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

function Cited({ title, ids, evidence }: { title: string; ids: readonly string[]; evidence: Record<string, EvidenceView> }) {
  if (ids.length === 0) return null;
  const shown = ids.flatMap((id) => (evidence[id] ? [evidence[id]!] : []));
  const expired = ids.length - shown.length;
  return (
    <div>
      <h4 className={styles.citedTitle}>{title}</h4>
      <ul className={styles.cited}>
        {shown.map((item) => (
          <li key={item.id}>
            <strong>{item.subject || "(no subject)"}</strong>
            <span>From {item.from || "an unknown sender"} · {observedText(item.observed)}</span>
          </li>
        ))}
        {expired > 0 && <li><span>{plural(expired, "example")} no longer kept</span></li>}
      </ul>
    </div>
  );
}

/**
 * The manual's decision table: higher priority wins; a rule applies when every condition holds. Each row says what it does
 * and how many messages back it, and opens to the example messages it cites (who sent them and the subject, never the text).
 */
export default function RuleTable({
  rules,
  categories,
  destinations,
  evidence,
}: {
  rules: readonly Rule[];
  categories: readonly Pick<Category, "id" | "description">[];
  destinations: readonly Destination[];
  evidence: Record<string, EvidenceView>;
}) {
  if (rules.length === 0) return <p className={styles.muted}>This manual has no rules yet.</p>;
  const sorted = [...rules].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  return (
    <div className={styles.tableWrap}>
      <table className={styles.rules}>
        <caption className={styles.visuallyHidden}>Rules, highest priority first. A rule applies when every condition holds.</caption>
        <thead>
          <tr>
            <th scope="col">Priority</th>
            <th scope="col">When all of these are true</th>
            <th scope="col">Then</th>
            <th scope="col">Evidence</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((rule) => (
            <tr key={rule.id}>
              <td data-label="Priority"><span className={styles.priority}>{rule.priority}</span></td>
              <td data-label="When">
                <strong className={styles.ruleName}>{ruleName(rule.id)}</strong>
                <ul className={styles.conditions}>
                  {describeConditions(rule, categories).map((text, index) => <li key={index}>{text}</li>)}
                </ul>
                <p className={styles.rationale}>{rule.rationale}</p>
                {rule.uncertainty && <p className={styles.uncertain}>Not sure about: {rule.uncertainty}</p>}
              </td>
              <td data-label="Then">
                <StatusChip chip={{ label: RULE_ACTION_TEXT[rule.action], tone: DECISION_TONE[rule.action] }} />
                <p className={styles.thenText}>{describeAction(rule, destinations)}</p>
              </td>
              <td data-label="Evidence">
                <span>{ruleEvidenceText(rule)}</span>
                {(rule.evidenceIds.length > 0 || rule.counterexampleIds.length > 0) && (
                  <details className={styles.details}>
                    <summary>See the messages</summary>
                    <Cited title="For this rule" ids={rule.evidenceIds} evidence={evidence} />
                    <Cited title="Against this rule" ids={rule.counterexampleIds} evidence={evidence} />
                  </details>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
