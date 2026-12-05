"use client";

import OutboundControl from "./OutboundControl";
import { attentionItems, type Attention } from "./format";
import type { Catalog } from "./useAgentCatalog";
import styles from "./agent.module.css";

/** The numbers and the things that need the owner, above the tabs. */
export default function AgentSummary({
  catalog,
  browserSkills,
  onAttention,
  onReload,
}: {
  catalog: Catalog;
  browserSkills?: number;
  onAttention: (target: Attention["target"], key: Attention["key"]) => void;
  onReload: () => void;
}) {
  if (catalog.status !== "ready") return null;
  const { agent } = catalog;
  const attention = attentionItems(agent.counts);
  const stats: [label: string, value: number | undefined][] = [
    ["Email skills", agent.counts.emailSkills],
    ["Browser skills", browserSkills],
    ["In shadow", agent.counts.shadowSkills],
    ["Live", agent.counts.liveSkills],
    ["Subagents", agent.counts.subagents],
    ["Connections", agent.counts.connections],
  ];
  return (
    <section className={styles.summary} aria-label="Your agent at a glance">
      {agent.platform.outboundDisabled && (
        <div className={styles.stopBanner} role="status">
          <p>
            <strong>Sending is stopped.</strong>
            Skills keep reading and deciding, but no mail goes out until sending is turned back on.
          </p>
        </div>
      )}
      <dl className={styles.stats}>
        {stats.map(([label, value]) => (
          <div className={styles.stat} key={label}>
            <dt>{label}</dt>
            <dd>{value ?? "…"}</dd>
          </div>
        ))}
      </dl>
      {attention.length > 0 && (
        <div className={styles.attention}>
          {attention.map((item) => (
            <button key={item.key} className={styles.attentionButton} onClick={() => onAttention(item.target, item.key)}>
              {item.text} <span aria-hidden="true">›</span>
            </button>
          ))}
        </div>
      )}
      {agent.platform.isOperator && <OutboundControl stopped={agent.platform.outboundDisabled} onChanged={onReload} />}
    </section>
  );
}
