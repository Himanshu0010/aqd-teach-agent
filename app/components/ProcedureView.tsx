"use client";

import { useEffect, useState, type KeyboardEvent } from "react";
import Markdown from "./MarkdownView";
import RunPanel from "./RunPanel";
import SkillFileEditor, { markdownBody, useSkillFile } from "./SkillFileEditor";
import TaskEditor from "./TaskEditor";
import type { TaughtTask } from "@/lib/task-schema";
import type { ProcedureDetail } from "@/lib/types";
import "./procedure.css";
import styles from "./skill-workspace.module.css";

const SOURCE = { matter: "From matter", ask_person: "Entered per run", secret: "Secret" } as const;
const TABS = [
  { value: "overview", label: "Overview" },
  { value: "file", label: "SKILL.md" },
  { value: "run", label: "Run" },
] as const;
type Tab = (typeof TABS)[number]["value"];

async function rebuildFromRecording(url: string): Promise<ProcedureDetail> {
  const queued = await fetch(url, { method: "POST", signal: AbortSignal.timeout(30_000) });
  const body = await queued.json();
  if (!queued.ok || typeof body.jobId !== "string") throw new Error(body.error ?? "Could not start rebuilding this skill.");
  const statusUrl = `${url}?job=${encodeURIComponent(body.jobId)}`;
  const deadline = Date.now() + 8 * 60_000;
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 2000));
    const response = await fetch(statusUrl, { cache: "no-store", signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
    if (!response || response.status === 202 || [502, 503, 504, 520, 521, 522, 523, 524].includes(response.status)) continue;
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Could not rebuild this skill.");
    return result;
  }
  throw new Error("This rebuild is taking longer than expected. Refresh the skill for the latest version.");
}

export default function ProcedureView({
  id,
  linkedRun,
  onChanged,
  onDirtyChange,
}: {
  id: string;
  linkedRun?: string;
  onChanged?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [detail, setDetail] = useState<ProcedureDetail>();
  const [error, setError] = useState<string>();
  const [canRetry, setCanRetry] = useState(false);
  const [tab, setTab] = useState<Tab>(linkedRun ? "run" : "overview");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildError, setRebuildError] = useState<string>();
  const [version, setVersion] = useState(0);
  const editor = useSkillFile(id, !!detail, version);

  useEffect(() => onDirtyChange?.(editor.dirty), [editor.dirty, onDirtyChange]);

  const endpoint = `/api/procedures/${encodeURIComponent(id)}`;
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
        const data = await response.json();
        setCanRetry(response.status === 422 && data.canRebuild === true);
        if (!response.ok) throw new Error(data.error ?? "Could not open this skill.");
        setDetail(data);
      } catch (error) {
        if (!controller.signal.aborted) setError((error as Error).message);
      }
    }
    void load();
    return () => controller.abort();
  }, [endpoint]);

  async function save(task: TaughtTask) {
    setSaving(true);
    setSaveError(undefined);
    try {
      const response = await fetch(endpoint, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Could not save task settings.");
      setDetail(data);
      setVersion((current) => current + 1);
      setEditing(false);
      onChanged?.();
    } catch (error) {
      setSaveError((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function rebuild() {
    if (detail) {
      const prompt = editor.file?.saved.customized
        ? "Rebuild the task settings from the original recording? Your saved SKILL.md edits will be kept."
        : "Rebuild from the original recording? This updates the generated skill and replaces edited task settings.";
      if (!window.confirm(prompt)) return;
    }
    setRebuilding(true);
    setRebuildError(undefined);
    try {
      setDetail(await rebuildFromRecording(`${endpoint}/recompile`));
      setError(undefined);
      setVersion((current) => current + 1);
      setEditing(false);
      onChanged?.();
    } catch (error) {
      setRebuildError((error as Error).message);
    } finally {
      setRebuilding(false);
    }
  }

  function openSettings() {
    setSaveError(undefined);
    setEditing(true);
    setTab("overview");
  }

  function moveTab(event: KeyboardEvent<HTMLButtonElement>) {
    const index = TABS.findIndex(({ value }) => value === tab);
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = (index + 1) % TABS.length; break;
      case "ArrowLeft": next = (index - 1 + TABS.length) % TABS.length; break;
      case "Home": next = 0; break;
      case "End": next = TABS.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const target = TABS[next].value;
    setTab(target);
    document.getElementById(`skill-tab-${target}`)?.focus();
  }

  if (error) {
    return (
      <section>
        <div className="page-heading"><h1>Saved recording</h1></div>
        <div className={styles.panel}>
          <p className="notice bad" role="alert">{error}</p>
          {canRetry && <button className="btn" onClick={rebuild} disabled={rebuilding}>{rebuilding ? "Building skill…" : "Build skill"}</button>}
          {rebuildError && <p className="notice bad" role="alert">{rebuildError}</p>}
        </div>
      </section>
    );
  }
  if (!detail) return <p className="status" role="status">Loading skill…</p>;

  const task = detail.task;
  const customized = editor.file?.saved.customized ?? false;
  return (
    <section>
      <header className="page-heading">
        <div className={styles.title}>
          <h1>{task.title}</h1>
          <p>{task.goal}</p>
        </div>
        <div className={styles.actions}>
          <button className="btn secondary" onClick={() => setTab("file")}>Edit SKILL.md</button>
          <button className="btn" onClick={() => setTab("run")}>Run skill <span aria-hidden="true">→</span></button>
        </div>
      </header>

      <div role="tablist" aria-label="Skill views" className={styles.tabs}>
        {TABS.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            role="tab"
            id={`skill-tab-${value}`}
            aria-controls={`skill-panel-${value}`}
            aria-selected={tab === value}
            tabIndex={tab === value ? 0 : -1}
            onClick={() => setTab(value)}
            onKeyDown={moveTab}
          >
            {label}
            {value === "file" && editor.dirty && <span className={styles.unsavedDot} title="Unsaved changes" />}
          </button>
        ))}
      </div>

      {rebuildError && <p className="notice bad" role="alert">{rebuildError}</p>}

      <div role="tabpanel" id="skill-panel-overview" aria-labelledby="skill-tab-overview" hidden={tab !== "overview"}>
        {editing ? (
          <>
            <div className={styles.settingsHeader}>
              <h2>Task settings</h2>
              {customized && <p>Your customized instructions are editable in <button className="text-button" onClick={() => setTab("file")}>SKILL.md</button>.</p>}
            </div>
            <TaskEditor task={task} saving={saving} serverError={saveError} showInstructions={!customized} onSave={save} onCancel={() => setEditing(false)} />
          </>
        ) : (
          <div className={styles.overviewLayout}>
            <div className={styles.stack}>
              <section className={styles.panel}>
                <h2>Instructions</h2>
                {customized ? <Markdown source={markdownBody(editor.file!.saved.content)} /> : <Markdown source={task.instructions} />}
              </section>

              {task.questions.length > 0 && (
                <section className={styles.panel}>
                  <h2>Questions to review</h2>
                  <ul className={styles.detailList}>{task.questions.map((question, index) => <li key={index}>{question}</li>)}</ul>
                </section>
              )}
              {detail.narration && (
                <details className={styles.panel}>
                  <summary>Recording transcript</summary>
                  <p className={styles.transcript}>{detail.narration}</p>
                </details>
              )}
            </div>

            <aside className={styles.stack} aria-label="Task details">
              <section className={styles.panel}>
                <div className={styles.sectionHeading}>
                  <h2>Task settings</h2>
                  <button className="btn secondary compact" onClick={openSettings} disabled={rebuilding}>Edit settings</button>
                </div>
                <dl className={styles.info}>
                  <dt>Starting page</dt>
                  <dd><a href={/^https?:\/\//i.test(task.start_url) ? task.start_url : undefined} target="_blank" rel="noreferrer">{task.start_url || "No page set"}</a></dd>
                  <dt>Recording</dt>
                  <dd>{detail.recordedSteps ? `${detail.recordedSteps} captured steps` : "No captured steps"}</dd>
                </dl>
                {detail.recordedSteps > 0 && (
                  <button className="text-button" onClick={rebuild} disabled={rebuilding}>
                    {rebuilding ? "Rebuilding…" : "Rebuild from recording"}
                  </button>
                )}
              </section>

              {task.inputs.length > 0 && (
                <section className={styles.panel}>
                  <h2>Run inputs</h2>
                  <ul className={styles.inputList}>
                    {task.inputs.map((input) => (
                      <li key={input.name}>
                        <div className={styles.inputTitle}><code>{input.name}</code><span>{SOURCE[input.source]}</span></div>
                        <p>{input.description}</p>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {task.approval_before.length > 0 && (
                <section className={styles.panel}>
                  <h2>Requires approval</h2>
                  <ul className={styles.detailList}>{task.approval_before.map((step, index) => <li key={index}>{step}</li>)}</ul>
                </section>
              )}
              {!customized && (task.done_when.length > 0 || task.stop_and_ask_if.length > 0) && (
                <section className={styles.panel}>
                  <RuleList title="Done when" entries={task.done_when} />
                  <RuleList title="Ask for help when" entries={task.stop_and_ask_if} />
                </section>
              )}
            </aside>
          </div>
        )}
      </div>

      <div role="tabpanel" id="skill-panel-file" aria-labelledby="skill-tab-file" hidden={tab !== "file"}>
        <SkillFileEditor editor={editor} onSettings={openSettings} />
      </div>
      <div role="tabpanel" id="skill-panel-run" aria-labelledby="skill-tab-run" hidden={tab !== "run"}>
        {editor.dirty && <p className="notice warn">New runs use the saved skill. <button className="text-button" onClick={() => setTab("file")}>Review your unsaved edits</button></p>}
        <RunPanel key={version} procedureId={detail.id} task={task} linkedRun={linkedRun} />
      </div>
    </section>
  );
}

function RuleList({ title, entries }: { title: string; entries: string[] }) {
  if (!entries.length) return null;
  return (
    <div className={styles.ruleSection}>
      <h2>{title}</h2>
      <ul className={styles.detailList}>{entries.map((entry, index) => <li key={index}>{entry}</li>)}</ul>
    </div>
  );
}
