import { percent, plural } from "./format";
import type { ResearchView } from "@/lib/platform/views";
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

/** How the manual did on messages the agent did not learn from: how often it agrees with what you did, how right its forwards are, how much it sends to you. */
export default function ReplayMetrics({ metrics }: { metrics: Metrics | null }) {
  if (!metrics) return <p className={styles.muted}>No test results for this manual.</p>;
  const { agreement, forwardPrecision } = metrics;
  const undecided = Object.values(metrics.undecidedBy).reduce((sum, count) => sum + count, 0);
  return (
    <div className={styles.stack}>
      <p className={styles.muted}>Tested on {plural(metrics.items, "message")} the agent held back and did not learn from.</p>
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
      {forwardPrecision.rate !== null && metrics.wouldForwardUnlabelled > 0 && (
        <p className={styles.muted}>{plural(metrics.wouldForwardUnlabelled, "forward")} could not be checked because what you did with those messages is not known.</p>
      )}
      {undecided > 0 && <p className={styles.muted}>No rule decided {plural(undecided, "message")}; those would go to review.</p>}
      {!metrics.repeatable && (
        <p className="notice warn" role="status">Some decisions changed between two runs of this test ({plural(metrics.unstable.length, "message")}). Treat these numbers with care.</p>
      )}
    </div>
  );
}
