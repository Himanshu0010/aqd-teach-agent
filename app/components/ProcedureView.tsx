"use client";

import { useEffect, useState } from "react";
import RunPanel from "./RunPanel";
import type { ProcedureDetail } from "@/lib/types";

const SOURCE: Record<string, string> = { matter: "from the matter", ask_person: "ask a person", secret: "secret" };

export default function ProcedureView({ id }: { id: string }) {
  const [detail, setDetail] = useState<ProcedureDetail>();
  const [error, setError] = useState<string>();
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildError, setRebuildError] = useState<string>();

  useEffect(() => {
    fetch(`/api/procedures/${id}`)
      .then((r) => r.json())
      .then((d) => (d.error ? setError(d.error) : setDetail(d)))
      .catch((e) => setError(String(e)));
  }, [id]);

  async function rebuild() {
    setRebuilding(true);
    setRebuildError(undefined);
    try {
      const d = await fetch(`/api/procedures/${id}/recompile`, { method: "POST" }).then((r) => r.json());
      if (d.error) setRebuildError(d.error);
      else setDetail(d);
    } catch (e) {
      setRebuildError(String(e));
    }
    setRebuilding(false);
  }

  if (error) return <p className="notice bad">{error}</p>;
  if (!detail) return <p className="status">Loading…</p>;
  const t = detail.task;

  return (
    <section>
      <h2>
        {t.title}
        {detail.legacy && <span className="badge muted">legacy format</span>}
      </h2>
      <p className="lead">
        {t.goal} Starts at <a href={t.start_url} target="_blank" rel="noreferrer">{t.start_url}</a>
      </p>

      {detail.legacy && (
        <div className="notice warn">
          <p style={{ margin: "0 0 8px" }}>
            This was taught in the legacy format (a rigid step list), shown here converted. Rebuild it as instructions for an
            AI agent from the saved demo{detail.recordedSteps ? ` (${detail.recordedSteps} recorded steps)` : ""}.
          </p>
          <button className="btn" onClick={rebuild} disabled={rebuilding || !detail.recordedSteps}>
            {rebuilding ? "Rebuilding… (about a minute)" : "Rebuild instructions"}
          </button>
          {rebuildError && <p style={{ margin: "8px 0 0" }}>{rebuildError}</p>}
        </div>
      )}

      <div className="grid2">
        <div>
          <div className="card">
            <h3>Instructions</h3>
            <div style={{ whiteSpace: "pre-wrap" }}>{t.instructions}</div>
          </div>

          {t.inputs.length > 0 && (
            <div className="card">
              <h3>Inputs</h3>
              <ul className="plain">
                {t.inputs.map((i) => (
                  <li key={i.name}>
                    <strong>{i.name}</strong> <span className="badge muted">{SOURCE[i.source] ?? i.source}</span>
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

          {t.questions.length > 0 && (
            <div className="card">
              <h3>Questions for the reviewer</h3>
              <ul className="plain">{t.questions.map((q, i) => <li key={i}>{q}</li>)}</ul>
            </div>
          )}

          {detail.narration && (
            <div className="card">
              <h3>What you said</h3>
              <p style={{ margin: 0 }}>{detail.narration}</p>
            </div>
          )}
        </div>

        <RunPanel procedureId={detail.id} task={t} />
      </div>
    </section>
  );
}
