"use client";

import { coverageItems, plural, researchProgress, RESEARCH_TEXT, sourceCounterItems } from "./format";
import type { EmailSkillDetail } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/**
 * Step 3: the agent studying the examples. Live progress while it works (the page refreshes every few seconds), then
 * how much of the evidence the manual rests on and the patterns it found.
 */
export default function ResearchStep({ detail }: { detail: EmailSkillDetail }) {
  const { research } = detail;
  if (!research) return <p className={styles.muted}>Research starts once you have chosen examples.</p>;

  const working = research.inFlight && research.status !== "awaiting_scope";
  const progress = researchProgress(research);
  const counters = sourceCounterItems(research.source);
  const proposal = research.proposal;
  const coverage = research.coverage;

  return (
    <div className={styles.stack}>
      {working && (
        <div className={styles.progress}>
          <p className={styles.working} role="status" aria-live="polite">
            <span className={styles.spinner} aria-hidden="true" /> {progress.label}
          </p>
          {progress.percent !== null && (
            <div className={styles.bar} role="progressbar" aria-label="Research progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}>
              <span style={{ width: `${progress.percent}%` }} />
            </div>
          )}
        </div>
      )}
      {!working && research.status === "failed" && <p className={styles.muted}>This run did not finish. The reason is at the top of the page.</p>}
      {!working && research.status === "cancelled" && <p className="notice warn" role="status">This research run was cancelled.</p>}
      {research.status === "awaiting_scope" && <p className={styles.muted}>Waiting for you to choose examples.</p>}

      {counters.length > 0 && (
        <div>
          <h3 className={styles.subhead}>Messages</h3>
          <dl className={styles.tiles}>
            {counters.map((item) => (
              <div key={item.key} className={styles.tile}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {coverage && (
        <div>
          <h3 className={styles.subhead}>How much the manual rests on</h3>
          <dl className={styles.tiles}>
            {coverageItems(coverage).map((item) => (
              <div key={item.key} className={styles.tile} title={item.hint}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {proposal && (
        <div>
          <h3 className={styles.subhead}>Patterns it found</h3>
          {proposal.categories.length === 0 ? (
            <p className={styles.muted}>No repeating kinds of mail stood out. The rules rely on senders, subjects, and headers.</p>
          ) : (
            <ul className={styles.patterns}>
              {proposal.categories.map((category) => (
                <li key={category.id}>
                  <strong>{category.description}</strong>
                  <span>{plural(category.examples.length, "example")} cited</span>
                </li>
              ))}
            </ul>
          )}
          <p className={styles.muted}>{plural(proposal.rules.length, "rule")} written from these patterns.</p>
        </div>
      )}

      {!working && !proposal && research.status !== "failed" && research.status !== "cancelled" && research.status !== "awaiting_scope" && (
        <p className={styles.muted}>{RESEARCH_TEXT[research.status]}.</p>
      )}
    </div>
  );
}
