"use client";

import { useState, type FormEvent } from "react";
import { useAgentRequest } from "./api-context";
import { capabilityText, STAGE_NAME_TEXT } from "./format";
import { useAction } from "./hooks";
import SkillScopeSelect, { type SkillScope } from "./SkillScopeSelect";
import StageSelect from "./StageSelect";
import StatusChip from "./StatusChip";
import type { SubagentStageName } from "@/lib/platform/contracts";
import type { SubagentTemplateView, SubagentView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** A specialist the agent can add: what it does, what it can read, and the form to add it. */
export default function SubagentTemplateCard({
  template,
  skills,
  onAdded,
}: {
  template: SubagentTemplateView;
  skills: { id: string; title: string }[];
  onAdded: () => void;
}) {
  const api = useAgentRequest();
  const action = useAction();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState(template.name);
  const [stages, setStages] = useState<SubagentStageName[]>(template.allowedStages);
  const [scope, setScope] = useState<SkillScope>({ all: true, selected: [] });
  const [problem, setProblem] = useState<string>();
  const idPrefix = `add-${template.id}`;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const displayName = name.trim();
    if (displayName === "" || displayName.length > 80) return setProblem("Give it a name of up to 80 characters.");
    if (stages.length === 0) return setProblem("Choose at least one stage.");
    if (!scope.all && scope.selected.length === 0) return setProblem("Choose at least one skill, or serve all skills.");
    setProblem(undefined);
    const created = await action.run(() =>
      api<SubagentView>("/api/agent/subagents", {
        method: "POST",
        json: { templateId: template.id, displayName, allowedStages: stages, skillIds: scope.all ? null : scope.selected },
      }),
    );
    if (created) {
      setAdding(false);
      onAdded();
    }
  }

  return (
    <article className={styles.card} aria-label={template.name}>
      <div className={styles.cardHead}>
        <h3>{template.name}</h3>
        {template.attached && <StatusChip chip={{ label: "Added", tone: "ok" }} />}
      </div>
      <p className={styles.cardDesc}>{template.description}</p>
      <dl className={styles.facts}>
        <dt>What it can read</dt>
        <dd>
          <ul className={styles.bullets}>{template.capabilities.map((capability) => <li key={capability}>{capabilityText(capability)}</li>)}</ul>
        </dd>
        <dt>Works in</dt>
        <dd>{template.allowedStages.map((stage) => STAGE_NAME_TEXT[stage]).join(", ")}</dd>
      </dl>
      {!adding ? (
        <div className={styles.actions}>
          <button className="btn" onClick={() => setAdding(true)} disabled={template.attached}>{template.attached ? "Already added" : "Add"}</button>
        </div>
      ) : (
        <form className={styles.form} onSubmit={(event) => void submit(event)} noValidate>
          <div className={styles.fieldGroup}>
            <label htmlFor={`${idPrefix}-name`}>Name</label>
            <input id={`${idPrefix}-name`} className="input" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
          </div>
          <StageSelect idPrefix={`${idPrefix}-stage`} options={template.allowedStages} value={stages} onChange={setStages} />
          <SkillScopeSelect idPrefix={idPrefix} skills={skills} value={scope} onChange={setScope} />
          {(problem || action.error) && <p className="notice bad" role="alert">{problem ?? action.error}</p>}
          <div className={styles.actions}>
            <button className="btn" type="submit" disabled={action.busy}>{action.busy ? "Adding…" : "Add subagent"}</button>
            <button className="btn secondary" type="button" onClick={() => setAdding(false)} disabled={action.busy}>Cancel</button>
          </div>
        </form>
      )}
    </article>
  );
}
