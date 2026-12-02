"use client";

import { useEffect, useState } from "react";
import { FINISHED, type RunView } from "@/lib/types";
import type { Procedure } from "@/lib/procedure-schema";

const STATUS: Record<string, { label: string; tone: "ok" | "bad" | "muted" | "approve" }> = {
  running: { label: "Running", tone: "muted" },
  waiting_approval: { label: "Waiting for approval", tone: "approve" },
  succeeded: { label: "Succeeded", tone: "ok" },
  stopped_for_approval: { label: "Stopped: not approved", tone: "approve" },
  needs_repair: { label: "Needs repair: page changed", tone: "bad" },
  verify_failed: { label: "Finished, but the check failed", tone: "bad" },
  error: { label: "Error", tone: "bad" },
};

export default function RunPanel({ procedureId, procedure }: { procedureId: string; procedure: Procedure }) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(procedure.inputs.map((i) => [i.name, i.source === "secret" ? "" : i.example])),
  );
  const [autoApprove, setAutoApprove] = useState(false);
  const [run, setRun] = useState<RunView>();
  const [error, setError] = useState<string>();
  const [starting, setStarting] = useState(false);

  const active = run && !FINISHED.includes(run.status);

  // Poll the run while it is going.
  useEffect(() => {
    if (!run || FINISHED.includes(run.status)) return;
    const t = setTimeout(async () => {
      const next = await fetch(`/api/runs/${run.id}`).then((r) => r.json());
      if (!next.error) setRun(next);
    }, 1000);
    return () => clearTimeout(t);
  }, [run]);

  async function start() {
    setStarting(true);
    setError(undefined);
    setRun(undefined);
    const inputs: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    for (const i of procedure.inputs) (i.source === "secret" ? secrets : inputs)[i.name] = values[i.name] ?? "";
    const r = await fetch("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ procedureId, inputs, secrets, autoApprove }),
    }).then((r) => r.json());
    setStarting(false);
    if (r.error) setError(r.error);
    else setRun(r);
  }

  async function answer(ok: boolean) {
    if (!run) return;
    await fetch(`/api/runs/${run.id}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok }),
    });
  }

  const status = run ? STATUS[run.status] : undefined;

  return (
    <div className="card" style={{ position: "sticky", top: 16 }}>
      <h3>Run it</h3>
      {procedure.inputs.map((i) => (
        <div className="field" key={i.name}>
          <label htmlFor={`in-${i.name}`}>{i.name}</label>
          <input
            id={`in-${i.name}`}
            className="input"
            type={i.source === "secret" ? "password" : "text"}
            autoComplete={i.source === "secret" ? "new-password" : "off"}
            value={values[i.name] ?? ""}
            onChange={(e) => setValues({ ...values, [i.name]: e.target.value })}
            disabled={!!active}
          />
          <span className="hint">
            {i.description}
            {i.source === "secret" ? " Used for this run only, never saved or shown to the AI." : ""}
          </span>
        </div>
      ))}
      {procedure.steps.some((s) => s.requires_approval) && (
        <label className="check">
          <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} disabled={!!active} />
          Approve the flagged steps automatically (otherwise the run pauses and asks you)
        </label>
      )}
      <button className="btn block" onClick={start} disabled={starting || !!active}>
        {starting ? "Opening a browser…" : active ? "Running…" : "Run in a new browser"}
      </button>

      {error && <p className="notice bad" style={{ marginTop: 12 }}>{error}</p>}

      {run && (
        <>
          <p style={{ margin: "14px 0 8px" }}>
            <span className={`badge ${status?.tone}`} style={{ marginLeft: 0 }}>{status?.label}</span>
          </p>
          {run.pendingApproval && (
            <div className="approval">
              <p>
                <strong>Step {run.pendingApproval.n} needs your approval:</strong> {run.pendingApproval.instruction}
                {run.pendingApproval.reason ? ` (${run.pendingApproval.reason})` : ""}
              </p>
              <div className="bar" style={{ marginBottom: 0 }}>
                <button className="btn" onClick={() => answer(true)}>Approve</button>
                <button className="btn secondary" onClick={() => answer(false)}>Decline</button>
              </div>
            </div>
          )}
          {active && (
            <div className="viewer" style={{ marginBottom: 12 }}>
              <iframe src={run.viewerUrl} title="Agent's browser" allow="autoplay; fullscreen" />
            </div>
          )}
          <ul className="log">
            {run.events.map((e) => (
              <li key={e.n}>
                <span className="n">{e.n}.</span>
                <span>
                  {e.instruction}
                  {e.status !== "ok" && <span className={`badge ${e.status === "declined" ? "approve" : "bad"}`}>{e.status}</span>}
                  {e.detail && <div className="d">{e.detail}</div>}
                </span>
              </li>
            ))}
          </ul>
          {run.error && <p className="notice bad" style={{ marginTop: 12 }}>{run.error}</p>}
          {!active && run.hasScreenshot && (
            <img className="screenshot" src={`/api/runs/${run.id}/screenshot`} alt="The page when the run ended" />
          )}
          {!active && run.finalUrl && <p className="mono" style={{ marginTop: 8 }}>{run.finalUrl}</p>}
        </>
      )}
    </div>
  );
}
