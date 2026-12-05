import { permittedActionsText } from "./format";
import type { GoalBrief } from "@/lib/platform/contracts";
import styles from "./skill-page.module.css";

function Facts({ title, items }: { title: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <dt>{title}</dt>
      <dd>
        <ul className={styles.bullets}>{items.map((item) => <li key={item}>{item}</li>)}</ul>
      </dd>
    </div>
  );
}

/** What the agent understood the goal to be: the objective, what it may do, what it must never do, and what it does not know yet. */
export default function BriefView({ brief }: { brief: GoalBrief }) {
  return (
    <dl className={styles.brief}>
      <div>
        <dt>Objective</dt>
        <dd>{brief.objective}</dd>
      </div>
      <div>
        <dt>It may</dt>
        <dd>{permittedActionsText(brief.permittedActions)}.</dd>
      </div>
      <div>
        <dt>It must never</dt>
        <dd>
          {brief.forbiddenActions.length > 0 && (
            <ul className={styles.bullets}>{brief.forbiddenActions.map((item) => <li key={item}>{item}</li>)}</ul>
          )}
          <span className={styles.muted}>It cannot reply to anyone. Its only actions are the ones above.</span>
        </dd>
      </div>
      <Facts title="Mail it reads" items={brief.sources} />
      <Facts title="Sensitive topics" items={brief.sensitiveTopics} />
      <Facts title="Possible destinations" items={brief.recipientCandidates} />
      <Facts title="What it still needs to find out" items={brief.unknowns} />
      <Facts title="What it assumed" items={brief.assumptions} />
    </dl>
  );
}
