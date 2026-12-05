"use client";

import { coverageItems, observedText, plural, researchProgress, RESEARCH_TEXT, sourceCounterItems } from "./format";
import type { EmailSkillDetail, EvidenceView, FindingView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

function FindingList({ title, items, evidence, empty }: { title: string; items: readonly FindingView[]; evidence: Record<string, EvidenceView>; empty?: string }) {
  if (items.length === 0) return empty ? <p className={styles.muted}>{empty}</p> : null;
  return (
    <div>
      <h4 className={styles.citedTitle}>{title}</h4>
      <ul className={styles.patterns}>
        {items.map((finding) => {
          const shown = finding.evidenceIds.flatMap((id) => (evidence[id] ? [evidence[id]!] : []));
          return (
            <li key={`${finding.id}:${finding.description}`}>
              <strong>{finding.description}</strong>
              <span>{plural(finding.support, "message")} behind it</span>
              {shown.length > 0 && (
                <details className={styles.details}>
                  <summary>Example messages</summary>
                  <ul className={styles.cited}>
                    {shown.map((item) => (
                      <li key={item.id}>
                        <strong>{item.subject || "(no subject)"}</strong>
                        <span>From {item.from || "an unknown sender"} · {observedText(item.observed)}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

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
        <div className={styles.stack}>
          <h3 className={styles.subhead}>What the agent found</h3>
          {research.findings === null ? (
            <p className={styles.muted}>The findings of this run are not available.</p>
          ) : (
            <>
              <FindingList title="Patterns" items={research.findings.patterns} evidence={research.evidence} empty="It found no repeating patterns in these messages." />
              <FindingList title="Exceptions and cases handled differently" items={research.findings.exceptions} evidence={research.evidence} />
              <FindingList title="What it could not settle" items={research.findings.gaps} evidence={research.evidence} />
              {research.findings.outcomeNotes.length > 0 && (
                <div>
                  <h4 className={styles.citedTitle}>How far the history can be trusted</h4>
                  <ul className={styles.bullets}>{research.findings.outcomeNotes.map((note) => <li key={note}>{note}</li>)}</ul>
                </div>
              )}
            </>
          )}
          {proposal.categories.length > 0 && (
            <div>
              <h4 className={styles.citedTitle}>Kinds of mail it will have to recognise</h4>
              <ul className={styles.patterns}>
                {proposal.categories.map((category) => (
                  <li key={category.id}>
                    <strong>{category.description}</strong>
                    <span>{plural(category.examples.length, "example")} cited</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className={styles.muted}>{plural(proposal.rules.length, "rule")} written from these findings. You review them in the Manual step.</p>
        </div>
      )}

      {!working && !proposal && research.status !== "failed" && research.status !== "cancelled" && research.status !== "awaiting_scope" && (
        <p className={styles.muted}>{RESEARCH_TEXT[research.status]}.</p>
      )}
    </div>
  );
}
