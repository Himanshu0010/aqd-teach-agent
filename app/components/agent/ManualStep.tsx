"use client";

import { useMemo, useState } from "react";
import Markdown from "../MarkdownView";
import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import DiscardRun from "./DiscardRun";
import {
  formatDateTime,
  initialRecipientRows,
  missingDestinations,
  plural,
  rewritingManual,
  ruleName,
  toRecipientInput,
  validateRecipients,
  type Destination,
  type RecipientRow,
} from "./format";
import { useAction } from "./hooks";
import RecipientsEditor from "./RecipientsEditor";
import ReplayMetrics from "./ReplayMetrics";
import ReviseAnswers from "./ReviseAnswers";
import RuleTable from "./RuleTable";
import type { EmailSkillDetail, ResearchView, VersionView } from "@/lib/platform/views";
import "../procedure.css";
import styles from "./skill-page.module.css";

/** What approving this manual changes in the one that is running, so the owner does not have to compare two tables by eye. */
function ManualChangesList({ changes }: { changes: NonNullable<ResearchView["changes"]> }) {
  if (changes.unchanged) return <p className={styles.muted}>Compared with version {changes.fromVersion}, which is running now, nothing changes: the same rules and destinations.</p>;
  const line = (items: readonly string[]) => items.join(", ");
  return (
    <div>
      <h3 className={styles.subhead}>What changes from version {changes.fromVersion}, which is running now</h3>
      <ul className={styles.bullets}>
        {changes.rulesAdded.length > 0 && <li>New rules: {line(changes.rulesAdded.map(ruleName))}</li>}
        {changes.rulesRemoved.length > 0 && <li>Rules dropped: {line(changes.rulesRemoved.map(ruleName))}</li>}
        {changes.rulesChanged.map((rule) => <li key={rule.id}>“{ruleName(rule.id)}” changes its {line(rule.what)}</li>)}
        {changes.destinationsAdded.length > 0 && <li>New destinations: {line(changes.destinationsAdded)}</li>}
        {changes.destinationsRemoved.length > 0 && <li>Destinations dropped: {line(changes.destinationsRemoved)}</li>}
        {changes.destinationsChanged.length > 0 && <li>Destinations with a new address: {line(changes.destinationsChanged)}</li>}
      </ul>
    </div>
  );
}

/**
 * Step 5: the operating manual, the rule table, the gaps the agent could not close, and how it did on a test. Approving
 * freezes this exact manual as the next version. The approval carries the run, the revision and the digest the page showed,
 * so a manual that changed since is refused rather than approved.
 */
export default function ManualStep({ detail, reload }: { detail: EmailSkillDetail; reload: () => Promise<void> }) {
  const api = useAgentRequest();
  const approve = useAction();
  const confirm = useAction();
  const { research, versions } = detail;
  const latest = versions[0];
  const proposal = research?.proposal ?? null;
  const reviewing = research?.status === "ready_for_review" && research.approvedVersion === null;
  const nextVersion = (latest?.version ?? 0) + 1;

  const destinations: Destination[] = useMemo(() => {
    const seen = new Set<string>();
    return [...(research?.recipients ?? []), ...(proposal?.recipients ?? []), ...(latest?.recipients ?? [])].filter((recipient) => {
      if (seen.has(recipient.id)) return false;
      seen.add(recipient.id);
      return true;
    });
  }, [research?.recipients, proposal?.recipients, latest?.recipients]);

  const markdown = proposal?.manualMarkdown ?? latest?.manualMarkdown;
  const rules = proposal?.rules ?? latest?.rules ?? [];
  const categories = proposal?.categories ?? [];
  const missing = reviewing && proposal ? missingDestinations(proposal.rules, research.recipients) : [];

  async function approveNow(current: ResearchView) {
    if (!current.digest) return;
    const version = await approve.run(() =>
      api<VersionView>(skillPath(detail.skill.id, "/approve"), { method: "POST", json: { runId: current.id, revision: current.revision, digest: current.digest } }),
    );
    if (version) await reload();
  }

  // After answers are sent the run writes the next revision: say so, rather than a manual that is about to change.
  const rewriting = rewritingManual(research);
  const rewritingNote = (
    <p className={styles.working} role="status" aria-live="polite">
      <span className={styles.spinner} aria-hidden="true" /> The agent is rewriting the manual with your answers. It appears here for you to review when it is ready.
    </p>
  );
  if (!markdown) return rewriting ? rewritingNote : <p className={styles.muted}>The manual appears here once the agent has written it.</p>;

  return (
    <div className={styles.stack}>
      {rewriting && rewritingNote}
      {research?.approvedVersion != null && (
        <p className="notice ok" role="status">
          This manual is approved as version {research.approvedVersion}.
        </p>
      )}
      {!reviewing && latest && research?.approvedVersion == null && (
        <p className={styles.muted}>Showing version {latest.version}, approved {formatDateTime(latest.approvedAt)}.</p>
      )}

      <div className={styles.manual}>
        <Markdown source={markdown} />
      </div>

      {research?.changes && <ManualChangesList changes={research.changes} />}

      <div>
        <h3 className={styles.subhead}>Rules</h3>
        <RuleTable rules={rules} categories={categories} destinations={destinations} evidence={research?.evidence ?? {}} />
      </div>

      {proposal && proposal.gaps.length > 0 && (
        <div>
          <h3 className={styles.subhead}>Gaps the agent could not close</h3>
          <ul className={styles.bullets}>{proposal.gaps.map((gap) => <li key={gap}>{gap}</li>)}</ul>
        </div>
      )}
      {proposal?.reviewerNotes && (
        <div>
          <h3 className={styles.subhead}>Reviewer notes</h3>
          <div className={styles.manual}><Markdown source={proposal.reviewerNotes} /></div>
        </div>
      )}

      {research && proposal && (
        <div>
          <h3 className={styles.subhead}>How it did on a test</h3>
          <ReplayMetrics metrics={research.metrics} rules={proposal.rules} evidence={research.evidence} />
        </div>
      )}

      {reviewing && research && proposal && (
        <div className={styles.approve}>
          {missing.length > 0 ? (
            <ConfirmDestinations detail={detail} reload={reload} action={confirm} missing={missing} />
          ) : (
            <>
              <h3 className={styles.subhead}>Approve this manual</h3>
              <p className={styles.muted}>
                Approving makes this version {nextVersion}. It is frozen: to change it later you approve a new version. Approving does not start anything. You choose that next.
              </p>
              <p className={styles.muted}>It forwards to {research.recipients.length > 0 ? plural(research.recipients.length, "approved destination") : "no destinations"}; it never replies.</p>
              {approve.error && <p className="notice bad" role="alert">{approve.error}</p>}
              {approve.stale && (
                <div className={styles.actions}>
                  <button className="btn secondary" onClick={() => { approve.clear(); void reload(); }}>Reload the latest manual</button>
                </div>
              )}
              <div className={styles.actions}>
                <button className="btn" onClick={() => void approveNow(research)} disabled={!research.approvable || approve.busy}>
                  {approve.busy ? "Approving…" : `Approve version ${nextVersion}`}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {reviewing && research && proposal && (
        <div className={styles.approve}>
          <h3 className={styles.subhead}>Not right?</h3>
          <p className={styles.muted}>
            Change what you told the agent and it rewrites the manual for you to review again, or discard this run and start over. Nothing is approved until you approve it.
          </p>
          <ReviseAnswers detail={detail} reload={reload} />
          <DiscardRun detail={detail} reload={reload} />
        </div>
      )}
    </div>
  );
}

/** The edge case where rules forward to a destination the owner has not confirmed: confirm them (the agent then rewrites the manual). */
function ConfirmDestinations({
  detail,
  reload,
  action,
  missing,
}: {
  detail: EmailSkillDetail;
  reload: () => Promise<void>;
  action: ReturnType<typeof useAction>;
  missing: string[];
}) {
  const api = useAgentRequest();
  const research = detail.research!;
  const [rows, setRows] = useState<RecipientRow[]>(() => initialRecipientRows(research));
  const validation = useMemo(() => validateRecipients(rows), [rows]);
  const recipients = toRecipientInput(rows);
  const stillMissing = research.proposal ? missingDestinations(research.proposal.rules, recipients) : [];

  async function submit() {
    const sent = await action.run(() => api<ResearchView>(skillPath(detail.skill.id, "/answers"), { method: "POST", json: { runId: research.id, answers: {}, recipients } }));
    if (sent) await reload();
  }

  return (
    <div className={styles.stack}>
      <h3 className={styles.subhead}>Confirm where it may forward</h3>
      <p className={styles.muted}>
        Rules forward to {missing.map((id) => `“${id}”`).join(", ")}. Confirm the destinations below. The agent then rewrites the manual with them, and you approve after.
      </p>
      <RecipientsEditor idPrefix="confirm" rows={rows} errors={validation.errors} missing={stillMissing} suggestions={research.knownDestinations} onChange={setRows} />
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
      <div className={styles.actions}>
        <button className="btn" onClick={() => void submit()} disabled={action.busy || !validation.ok || recipients.length === 0 || stillMissing.length > 0}>
          {action.busy ? "Sending…" : "Confirm destinations"}
        </button>
      </div>
    </div>
  );
}
