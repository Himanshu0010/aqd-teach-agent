"use client";

import { useState, type FormEvent } from "react";
import { useAgentRequest } from "./api-context";
import { capabilityText, STAGE_NAME_TEXT, subagentScopeText } from "./format";
import { useAction } from "./hooks";
import SkillScopeSelect, { type SkillScope } from "./SkillScopeSelect";
import StageSelect from "./StageSelect";
import StatusChip from "./StatusChip";
import type { SubagentStageName } from "@/lib/platform/contracts";
import type { SubagentTemplateView, SubagentView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** One subagent on the agent: on or off, rename it, change its stages and skills, or remove it. */
export default function SubagentCard({
  subagent,
  template,
  skills,
  onChanged,
}: {
  subagent: SubagentView;
  /** The template it came from, when that is still offered. */
  template?: SubagentTemplateView;
  skills: { id: string; title: string }[];
  onChanged: () => void;
}) {
  const api = useAgentRequest();
  const action = useAction();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [name, setName] = useState(subagent.displayName);
  const [stages, setStages] = useState<SubagentStageName[]>(subagent.stages);
  const [scope, setScope] = useState<SkillScope>({ all: subagent.allSkills, selected: subagent.skills.map((skill) => skill.id) });
  const [problem, setProblem] = useState<string>();
  const path = `/api/agent/subagents/${encodeURIComponent(subagent.id)}`;
  const stageOptions = template?.allowedStages ?? subagent.stages;

  function startEditing() {
    setName(subagent.displayName);
    setStages(subagent.stages);
    setScope({ all: subagent.allSkills, selected: subagent.skills.map((skill) => skill.id) });
    setProblem(undefined);
    action.clear();
    setEditing(true);
  }

  async function patch(json: Record<string, unknown>): Promise<boolean> {
    const updated = await action.run(() => api<SubagentView>(path, { method: "PATCH", json }));
    if (updated) onChanged();
    return updated !== undefined;
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const displayName = name.trim();
    if (displayName === "" || displayName.length > 80) return setProblem("Give it a name of up to 80 characters.");
    if (stages.length === 0) return setProblem("Choose at least one stage.");
    if (!scope.all && scope.selected.length === 0) return setProblem("Choose at least one skill, or serve all skills.");
    setProblem(undefined);
    if (await patch({ displayName, allowedStages: stages, skillIds: scope.all ? null : scope.selected })) setEditing(false);
  }

  async function remove() {
    const result = await action.run(() => api<{ ok: true }>(path, { method: "DELETE" }));
    if (result) onChanged();
  }

  return (
    <article className={styles.card} aria-label={subagent.displayName}>
      <div className={styles.cardHead}>
        <h3>{subagent.displayName}</h3>
        <StatusChip chip={subagent.enabled ? { label: "On", tone: "ok" } : { label: "Off", tone: "muted" }} />
      </div>
      {!editing && (
        <>
          <dl className={styles.facts}>
            <dt>Kind</dt>
            <dd>{subagent.templateName ?? "No longer offered"}</dd>
            <dt>What it can read</dt>
            <dd>
              {subagent.capabilities.length === 0 ? "Nothing" : <ul className={styles.bullets}>{subagent.capabilities.map((capability) => <li key={capability}>{capabilityText(capability)}</li>)}</ul>}
            </dd>
            <dt>Works in</dt>
            <dd>{subagent.stages.map((stage) => STAGE_NAME_TEXT[stage]).join(", ")}</dd>
            <dt>Skills it serves</dt>
            <dd>{subagentScopeText(subagent)}</dd>
          </dl>
          <div className={styles.toggleRow}>
            <button
              type="button"
              role="switch"
              aria-checked={subagent.enabled}
              aria-label={`${subagent.displayName} is ${subagent.enabled ? "on" : "off"}`}
              className={styles.switch}
              disabled={action.busy}
              onClick={() => void patch({ enabled: !subagent.enabled })}
            />
            <span>{subagent.enabled ? "On: it helps while the agent works." : "Off: the agent works without it."}</span>
          </div>
          {removing ? (
            <div className={styles.confirm} role="group" aria-label="Confirm removing">
              <span>Remove {subagent.displayName}? You can add it again later.</span>
              <button className="btn danger compact" onClick={() => void remove()} disabled={action.busy}>{action.busy ? "Removing…" : "Remove"}</button>
              <button className="btn secondary compact" onClick={() => setRemoving(false)} disabled={action.busy}>Keep it</button>
            </div>
          ) : (
            <div className={styles.actions}>
              <button className="btn secondary compact" onClick={startEditing} disabled={action.busy}>Edit</button>
              <button className="btn secondary compact" onClick={() => { action.clear(); setRemoving(true); }} disabled={action.busy}>Remove</button>
            </div>
          )}
        </>
      )}
      {editing && (
        <form className={styles.form} onSubmit={(event) => void save(event)} noValidate>
          <div className={styles.fieldGroup}>
            <label htmlFor={`rename-${subagent.id}`}>Name</label>
            <input id={`rename-${subagent.id}`} className="input" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
          </div>
          <StageSelect idPrefix={`stages-${subagent.id}`} options={stageOptions} value={stages} onChange={setStages} />
          <SkillScopeSelect idPrefix={`scope-${subagent.id}`} skills={skills} value={scope} onChange={setScope} />
          {problem && <p className="notice bad" role="alert">{problem}</p>}
          <div className={styles.actions}>
            <button className="btn" type="submit" disabled={action.busy}>{action.busy ? "Saving…" : "Save"}</button>
            <button className="btn secondary" type="button" onClick={() => setEditing(false)} disabled={action.busy}>Cancel</button>
          </div>
        </form>
      )}
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
    </article>
  );
}
