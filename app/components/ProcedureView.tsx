"use client";

import { useCallback, useEffect, useState } from "react";
import Markdown from "./MarkdownView";
import RunPanel from "./RunPanel";
import TaskEditor from "./TaskEditor";
import type { TaughtTask } from "@/lib/task-schema";
import type { ProcedureDetail } from "@/lib/types";
import "./procedure.css";

const SOURCE: Record<string, string> = { matter: "from the matter", ask_person: "ask a person", secret: "secret" };

export default function ProcedureView({ id, onChanged }: { id: string; onChanged?: () => void }) {
  const [detail, setDetail] = useState<ProcedureDetail>();
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildError, setRebuildError] = useState<string>();
  // Bumped after a save or rebuild so the run panel remounts with the new instructions.
  const [version, setVersion] = useState(0);

  const load = useCallback(async () => {
    const d = await fetch(`/api/procedures/${id}`).then((r) => r.json());
    if (d.error) throw new Error(d.error);
    setDetail(d);
  }, [id]);

  useEffect(() => {
    load().catch((e) => setError(String(e.message ?? e)));
  }, [load]);

  const notifyChanged = () => {
    try {
      onChanged?.();
    } catch {
      // the sidebar refreshes on its own next time
    }
  };

  async function save(task: TaughtTask) {
    setSaving(true);
    setSaveError(undefined);
    try {
      const r = await fetch(`/api/procedures/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task }),
      });
      const body = await r.json();
      if (!r.ok || body.error) {
        setSaveError(body.error ?? `Save failed (${r.status})`);
      } else {
        // The PUT answered with the saved ProcedureDetail: use it as is. A refresh of the sidebar that fails is not a failed save.
        setDetail(body as ProcedureDetail);
        setVersion((n) => n + 1);
        setEditing(false);
        notifyChanged();
      }
    } catch (e) {
      setSaveError(String((e as Error).message ?? e));
    }
    setSaving(false);
  }

  async function rebuild() {
    const warn = detail?.legacy
      ? "Rebuild the instructions from the recording? This replaces the converted step list."
      : "Rebuild the instructions from the recording? This overwrites your edits to the instructions, inputs and guard rails.";
    if (!window.confirm(warn)) return;
    setRebuilding(true);
    setRebuildError(undefined);
    try {
      const d = await fetch(`/api/procedures/${id}/recompile`, { method: "POST" }).then((r) => r.json());
      if (d.error) {
        setRebuildError(d.error);
      } else {
        setDetail(d as ProcedureDetail); // recompile answers with the new ProcedureDetail
        setVersion((n) => n + 1);
        setEditing(false);
        notifyChanged();
      }
    } catch (e) {
      setRebuildError(String((e as Error).message ?? e));
    }
    setRebuilding(false);
  }

  if (error) return <p className="notice bad">{error}</p>;
  if (!detail) return <p className="status">Loading…</p>;
  const t = detail.task;
  const canRebuild = detail.recordedSteps > 0;

  return (
    <section>
      <div className="pv-head">
        <h2>
          {t.title}
          {detail.legacy && <span className="badge muted">legacy format</span>}
        </h2>
        {!editing && (
          <div className="pv-actions">
            <button className="btn secondary" onClick={() => { setSaveError(undefined); setEditing(true); }} disabled={rebuilding}>
              Edit
            </button>
            <button
              className="btn secondary"
              onClick={rebuild}
              disabled={rebuilding || !canRebuild}
              title={canRebuild ? "Compile the saved demo into new instructions" : "This session has no recorded steps to rebuild from"}
            >
              {rebuilding ? "Rebuilding… (about a minute)" : "Rebuild from the recording"}
            </button>
          </div>
        )}
      </div>
      {rebuildError && <p className="notice bad">{rebuildError}</p>}

      {detail.legacy && (
        <p className="notice warn">
          This was taught in the legacy format (a rigid step list), shown here converted. Saving an edit stores it as instructions
          for an AI agent{canRebuild ? `, or rebuild it from the saved demo (${detail.recordedSteps} recorded steps)` : ""}.
        </p>
      )}

      <div className="grid2">
        <div>
          {editing ? (
            <>
              <p className="hint" style={{ margin: "12px 0 0" }}>
                The run panel uses the saved version until you press Save.
              </p>
              <TaskEditor task={t} saving={saving} serverError={saveError} onSave={save} onCancel={() => setEditing(false)} />
            </>
          ) : (
            <>
              <p className="lead" style={{ marginTop: 8 }}>
                {t.goal}
                {t.start_url && (
                  <>
                    {" "}Starts at <a href={t.start_url} target="_blank" rel="noreferrer">{t.start_url}</a>
                  </>
                )}
              </p>

              {t.questions.length > 0 && (
                <div className="pv-questions" role="note">
                  <h3>Settle these before running</h3>
                  <p className="hint">The agent was unsure about these. Edit the instructions to answer them, then delete the question.</p>
                  <ul>{t.questions.map((q, i) => <li key={i}>{q}</li>)}</ul>
                </div>
              )}

              <div className="card">
                <h3>Instructions</h3>
                <Markdown source={t.instructions} />
              </div>

              {t.inputs.length > 0 && (
                <div className="card">
                  <h3>Inputs</h3>
                  <ul className="plain">
                    {t.inputs.map((i) => (
                      <li key={i.name}>
                        <span className="pv-token">{i.name}</span> <span className="badge muted">{SOURCE[i.source] ?? i.source}</span>
                        <div className="target">
                          {i.description}
                          {i.example ? ` e.g. “${i.example}”` : ""}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {t.approval_before.length > 0 && (
                <div className="card">
                  <h3>Needs a person&rsquo;s OK before</h3>
                  <ul className="plain">{t.approval_before.map((d, i) => <li key={i}>{d}</li>)}</ul>
                </div>
              )}

              <div className="card">
                <h3>Done when</h3>
                <ul className="plain">{t.done_when.map((d, i) => <li key={i}>{d}</li>)}</ul>
                {t.stop_and_ask_if.length > 0 && (
                  <>
                    <h3 style={{ marginTop: 14 }}>Stop and ask a person if</h3>
                    <ul className="plain">{t.stop_and_ask_if.map((d, i) => <li key={i}>{d}</li>)}</ul>
                  </>
                )}
              </div>

              {detail.narration && (
                <div className="card">
                  <h3>What you said</h3>
                  <p style={{ margin: 0 }}>{detail.narration}</p>
                </div>
              )}
            </>
          )}
        </div>

        <RunPanel key={version} procedureId={detail.id} task={detail.task} />
      </div>
    </section>
  );
}
