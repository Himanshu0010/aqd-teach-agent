"use client";

import StatusChip from "./StatusChip";
import { activationChip, formatDate, skillStatusChip } from "./format";
import type { Catalog } from "./useAgentCatalog";
import type { SkillListItem } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** The agent's email skills: status and activation chips, and a way to create the first one. */
export default function EmailSkillList({
  catalog,
  visible,
  onOpen,
  onCreate,
  onReload,
}: {
  catalog: Catalog;
  /** The skills that match the search; all of them when nothing is searched. */
  visible: SkillListItem[];
  onOpen: (id: string) => void;
  onCreate: () => void;
  onReload: () => void;
}) {
  if (catalog.status === "loading") return <p className={styles.emptyInline} role="status">Loading email skills…</p>;
  if (catalog.status === "unconfigured") {
    return (
      <div className={styles.unavailable}>
        <h2>Email skills are not set up here</h2>
        <p>This deployment has no platform database yet, so email skills cannot be created. Browser skills keep working.</p>
      </div>
    );
  }
  if (catalog.status === "error") {
    return (
      <div className={styles.loadError} role="alert">
        <p>{catalog.message}</p>
        <button className="btn secondary compact" onClick={onReload}>Try again</button>
      </div>
    );
  }
  if (catalog.emailSkills.length === 0) {
    return (
      <div className={styles.empty}>
        <h2>No email skills yet</h2>
        <p>Tell the agent how you want an inbox handled. It studies examples, asks its questions once, and writes a short manual for you to approve.</p>
        <button className="btn" onClick={onCreate}>Create an email skill</button>
      </div>
    );
  }
  if (visible.length === 0) return <p className={styles.emptyInline}>No email skills match your search.</p>;
  return (
    <div className={styles.panel}>
      <ul className={styles.list} aria-label="Email skills">
        {visible.map((skill) => {
          const status = skillStatusChip(skill);
          const running = activationChip(skill.activation);
          return (
            <li key={skill.id}>
              <button className={styles.rowButton} onClick={() => onOpen(skill.id)}>
                <span className={styles.rowIcon} aria-hidden="true"><span className={styles.mailIcon} /></span>
                <span className={styles.rowText}>
                  <strong>{skill.title}</strong>
                  {skill.goal && <span>{skill.goal}</span>}
                </span>
                <span className={styles.rowAside}>
                  <span className={styles.chips}>
                    {status && <StatusChip chip={status} />}
                    {running && <StatusChip chip={running} title={`Version ${skill.activation?.version}`} />}
                  </span>
                  <span className={styles.rowDate}>{formatDate(skill.updatedAt)}</span>
                </span>
                <span className={styles.chevron} aria-hidden="true">›</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
