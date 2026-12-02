"use client";

import { useEffect, useState } from "react";
import RunPanel from "./RunPanel";
import type { ProcedureDetail } from "@/lib/types";

const SOURCE: Record<string, string> = { matter: "from the matter", ask_person: "ask a person", secret: "secret" };

export default function ProcedureView({ id }: { id: string }) {
  const [detail, setDetail] = useState<ProcedureDetail>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    fetch(`/api/procedures/${id}`)
      .then((r) => r.json())
      .then((d) => (d.error ? setError(d.error) : setDetail(d)))
      .catch((e) => setError(String(e)));
  }, [id]);

  if (error) return <p className="notice bad">{error}</p>;
  if (!detail) return <p className="status">Loading…</p>;
  const p = detail.procedure;

  return (
    <section>
      <h2>{p.title}</h2>
      <p className="lead">
        {p.goal} Starts at <a href={p.start_url} target="_blank" rel="noreferrer">{p.start_url}</a>
      </p>

      <div className="grid2">
        <div>
          <div className="card">
            <h3>Steps</h3>
            <ol className="steps">
              {p.steps.map((s, i) => (
                <li key={i}>
                  {s.instruction}
                  {s.requires_approval && <span className="badge approve">approval</span>}
                  {s.target && (
                    <div className="target">
                      {s.target.role} &ldquo;{s.target.name}&rdquo;
                    </div>
                  )}
                  {s.requires_approval && s.approval_reason && <div className="target">{s.approval_reason}</div>}
                </li>
              ))}
            </ol>
          </div>

          {p.inputs.length > 0 && (
            <div className="card">
              <h3>Inputs</h3>
              <ul className="plain">
                {p.inputs.map((i) => (
                  <li key={i.name}>
                    <strong>{i.name}</strong> <span className="badge muted">{SOURCE[i.source] ?? i.source}</span>
                    <div className="target">{i.description}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="card">
            <h3>Done when</h3>
            <ul className="plain">{p.done_when.map((d, i) => <li key={i}>{d}</li>)}</ul>
            {p.stop_and_ask_if.length > 0 && (
              <>
                <h3 style={{ marginTop: 14 }}>Stop and ask a person if</h3>
                <ul className="plain">{p.stop_and_ask_if.map((d, i) => <li key={i}>{d}</li>)}</ul>
              </>
            )}
          </div>

          {p.questions.length > 0 && (
            <div className="card">
              <h3>Questions for the reviewer</h3>
              <ul className="plain">{p.questions.map((q, i) => <li key={i}>{q}</li>)}</ul>
            </div>
          )}

          {detail.narration && (
            <div className="card">
              <h3>What you said</h3>
              <p style={{ margin: 0 }}>{detail.narration}</p>
            </div>
          )}
        </div>

        <RunPanel procedureId={detail.id} procedure={p} />
      </div>
    </section>
  );
}
