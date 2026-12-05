import { actionPhrase, percent, plural, REPLAY_TRUST_THRESHOLD, ruleName } from "./format";
import type { Rule } from "@/lib/platform/contracts";
import type { EvidenceView, ResearchView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

type Metrics = NonNullable<ResearchView["metrics"]>;

function Tile({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className={styles.metric}>
      <dt>{label}</dt>
      <dd>{value}</dd>
      <span>{detail}</span>
    </div>
  );
}

/**
 * How the manual did on messages the agent did not learn from: how often it agrees with what you did, how right its forwards
 * are, how much it sends to you, which messages it got differently, and what each rule did in the test. A test with few
 * messages whose outcome is known says so, since a percentage of four messages is not evidence.
 */
export default function ReplayMetrics({
  metrics,
  rules = [],
  evidence = {},
}: {
  metrics: Metrics | null;
  rules?: readonly Rule[];
  evidence?: Record<string, EvidenceView>;
}) {
  if (!metrics) return <p className={styles.muted}>No test results for this manual.</p>;
  const { agreement, forwardPrecision } = metrics;
  const undecided = Object.values(metrics.undecidedBy).reduce((sum, count) => sum + count, 0);
  const decisions = new Map((metrics.disagreementDecisions ?? []).map((entry) => [entry.evidenceId, entry] as const));
  const differing = metrics.disagreements.flatMap((id) => (evidence[id] ? [{ item: evidence[id]!, decision: decisions.get(id) }] : []));
  const expired = metrics.disagreements.length - differing.length;
  const tooFew = agreement.compared < REPLAY_TRUST_THRESHOLD;
  const untested = rules.filter((rule) => (metrics.perRule[rule.id]?.decided ?? 0) === 0 && (metrics.perRule[rule.id]?.matched ?? 0) === 0);
  const untestedForwards = untested.filter((rule) => rule.action === "forward");
  return (
    <div className={styles.stack}>
      <p className={styles.muted}>Tested on {plural(metrics.items, "message")} the agent held back and did not learn from.</p>
      {tooFew && (
        <p className="notice warn" role="status">
          Only {plural(agreement.compared, "test message")} {agreement.compared === 1 ? "has" : "have"} a known outcome, which is too few to trust these percentages (a solid check needs at least {REPLAY_TRUST_THRESHOLD}). Treat them as a first look, not as proof.
        </p>
      )}
      <dl className={styles.metrics}>
        <Tile
          label="Agrees with what you did"
          value={percent(agreement.rate)}
          detail={agreement.compared > 0 ? `${agreement.agreed} of ${agreement.compared} messages with a known outcome` : "No messages with a known outcome"}
        />
        <Tile
          label="Forwards that were right"
          value={percent(forwardPrecision.rate)}
          detail={forwardPrecision.predicted > 0 ? `${forwardPrecision.correct} of ${forwardPrecision.predicted} forwards` : "It would not forward any of these"}
        />
        <Tile
          label="Sent to you for review"
          value={percent(metrics.reviewRate)}
          detail={metrics.items > 0 ? `${metrics.wouldReview} of ${metrics.items} messages` : "No messages"}
        />
        <Tile label="Would forward / skip" value={`${metrics.wouldForward} / ${metrics.wouldSkip}`} detail="messages in the test" />
      </dl>
      {(metrics.destinationNotGraded ?? 0) > 0 && (
        <p className={styles.muted}>
          For {plural(metrics.destinationNotGraded ?? 0, "forward")}, the destination was not compared: you approved a different address from the one these messages went to before, so only whether to forward was checked.
        </p>
      )}
      {forwardPrecision.rate !== null && metrics.wouldForwardUnlabelled > 0 && (
        <p className={styles.muted}>{plural(metrics.wouldForwardUnlabelled, "forward")} could not be checked because what you did with those messages is not known.</p>
      )}
      {undecided > 0 && <p className={styles.muted}>No rule decided {plural(undecided, "message")}; those would go to review.</p>}
      {untestedForwards.length > 0 && (
        <p className="notice warn" role="status">
          {plural(untestedForwards.length, "forwarding rule")} never matched a test message ({untestedForwards.map((rule) => ruleName(rule.id)).join(", ")}), so the test says nothing about {untestedForwards.length === 1 ? "it" : "them"}.
        </p>
      )}
      {!metrics.repeatable && (
        <p className="notice warn" role="status">Some decisions changed between two runs of this test ({plural(metrics.unstable.length, "message")}). Treat these numbers with care.</p>
      )}

      {metrics.disagreements.length > 0 && (
        <details className={styles.details}>
          <summary>Where the manual and you differ ({metrics.disagreements.length})</summary>
          <ul className={styles.cited}>
            {differing.map(({ item, decision }) => (
              <li key={item.id}>
                <strong>{item.subject || "(no subject)"}</strong>
                <span>From {item.from || "an unknown sender"}</span>
                <span>You would: {actionPhrase(item.observed.action, item.observed.destination)}.</span>
                {decision ? <span>The manual would: {actionPhrase(decision.action, decision.recipient)}{decision.ruleId ? ` (rule “${ruleName(decision.ruleId)}”)` : ""}.</span> : <span>The manual decided differently.</span>}
              </li>
            ))}
            {expired > 0 && <li><span>{plural(expired, "message")} no longer kept</span></li>}
          </ul>
        </details>
      )}

      {rules.length > 0 && (
        <details className={styles.details}>
          <summary>What each rule did in the test</summary>
          <div className={styles.tableWrap}>
            <table className={styles.rules}>
              <caption className={styles.visuallyHidden}>For each rule, the test messages it matched and the ones it decided.</caption>
              <thead>
                <tr>
                  <th scope="col">Rule</th>
                  <th scope="col">Matched</th>
                  <th scope="col">Decided</th>
                </tr>
              </thead>
              <tbody>
                {[...rules].sort((a, b) => b.priority - a.priority).map((rule) => {
                  const counts = metrics.perRule[rule.id] ?? { matched: 0, decided: 0 };
                  return (
                    <tr key={rule.id}>
                      <td data-label="Rule">{ruleName(rule.id)}</td>
                      <td data-label="Matched">{counts.matched === 0 ? "Never matched" : plural(counts.matched, "message")}</td>
                      <td data-label="Decided">{counts.decided === 0 ? "None" : plural(counts.decided, "message")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}
