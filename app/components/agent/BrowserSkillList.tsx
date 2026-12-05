"use client";

import type { ProcedureSummary } from "@/lib/types";
import styles from "../../workspace.module.css";

const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

/** The taught browser skills (the existing cards). Opening one shows the same procedure page as before. */
export default function BrowserSkillList({
  procedures,
  visible,
  listError,
  onRetry,
  onSelect,
  onTeach,
  teachLabel,
}: {
  procedures?: ProcedureSummary[];
  /** The ones that match the search. */
  visible?: ProcedureSummary[];
  listError: boolean;
  onRetry: () => void;
  onSelect: (id: string) => void;
  onTeach: () => void;
  teachLabel: string;
}) {
  return (
    <>
      {listError && (
        <div className={styles.loadError} role="alert">
          <p>Could not load your browser skills.</p>
          <button className="btn secondary compact" onClick={onRetry}>Try again</button>
        </div>
      )}
      {!procedures && !listError && <div className={styles.empty}><p role="status">Loading your skills…</p></div>}
      {procedures?.length === 0 && (
        <section className={styles.empty} aria-labelledby="empty-title">
          <span className={styles.emptyIcon} aria-hidden="true"><span className={styles.fileIcon} /></span>
          <h2 id="empty-title">No browser skills yet</h2>
          <p>Demonstrate a task in the live browser. After you stop recording, your skill will appear here.</p>
          <button className="btn secondary" onClick={onTeach}>{teachLabel}</button>
        </section>
      )}
      {!!procedures?.length && (
        <section className={styles.library} aria-label="Saved browser skills">
          <div className={styles.libraryTools}>
            <span>{procedures.length} {procedures.length === 1 ? "skill" : "skills"}</span>
          </div>
          {visible?.length === 0 ? (
            <p className={styles.noResults}>No browser skills match your search.</p>
          ) : (
            <ul className={styles.skillList}>
              {visible?.map((item) => (
                <li key={item.id}>
                  <button className={styles.skillRow} onClick={() => onSelect(item.id)}>
                    <span className={styles.rowIcon} aria-hidden="true"><span className={styles.fileIcon} /></span>
                    <span className={styles.rowText}>
                      <strong>{item.title}</strong>
                      {item.goal && <span>{item.goal}</span>}
                    </span>
                    {item.error ? (
                      <span className={styles.attention}>Needs attention</span>
                    ) : (
                      <span className={styles.rowDate}>{item.createdAt ? dateFormat.format(item.createdAt) : ""}</span>
                    )}
                    <span className={styles.chevron} aria-hidden="true">›</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </>
  );
}
