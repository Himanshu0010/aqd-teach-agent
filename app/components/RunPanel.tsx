"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { TaughtTask } from "@/lib/task-schema";
import { FINISHED, type RunStatus, type RunView } from "@/lib/types";
import "./run-panel.css";

const LABEL: Record<RunStatus, string> = {
  starting: "Starting",
  running: "Running",
  waiting_approval: "Needs your OK",
  waiting_person: "Needs you",
  succeeded: "Succeeded",
  failed: "Failed",
  stopped: "Stopped",
  error: "Error",
};
const TONE: Record<RunStatus, string> = {
  starting: "muted",
  running: "ok",
  waiting_approval: "approve",
  waiting_person: "approve",
  succeeded: "ok",
  failed: "bad",
  stopped: "muted",
  error: "bad",
};

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Identifies one request for a person: the log only grows when the model asks something new, so a repeat ask has a new key. */
const waitKey = (run: RunView) => run.waitingCheckpoint ?? (run.waiting ? `${run.waiting.kind}:${run.events.length}` : "");

const storageKey = (procedureId: string) => `aqd-run:${procedureId}`;
const remember = (procedureId: string, id?: string) => {
  try {
    if (id) sessionStorage.setItem(storageKey(procedureId), id);
    else sessionStorage.removeItem(storageKey(procedureId));
  } catch {
    // storage can be blocked; the panel works without it
  }
};

async function post(url: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { ok: r.ok, data: await r.json().catch(() => ({})) };
  } catch (e) {
    return { ok: false, data: { error: String(e) } };
  }
}

export default function RunPanel({ procedureId, task, linkedRun }: { procedureId: string; task: TaughtTask; linkedRun?: string }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [autoApprove, setAutoApprove] = useState(false);
  const [run, setRun] = useState<RunView>();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(() => Date.now());
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const [handoff, setHandoff] = useState<"takeover" | "resume">();
  const [closing, setClosing] = useState(false);
  const handoffRequest = useRef(false);
  const closeRequest = useRef(false);
  const viewVersion = useRef(0);
  // The request the person already answered. The buttons stay off until the polled run moves on (a new request or another status).
  const [answered, setAnswered] = useState<string>();
  const [loadingRun, setLoadingRun] = useState(!!linkedRun);
  const logBox = useRef<HTMLDivElement>(null);
  const followingLog = useRef(true);

  const active = !!run && !FINISHED.includes(run.status);

  // A new procedure: forget the run on screen, and pick up one that was started before a page reload.
  useEffect(() => {
    setRun(undefined);
    setError(undefined);
    setAnswered(undefined);
    setValues({});
    setLoadingRun(false);
    let id = linkedRun;
    try {
      id ||= sessionStorage.getItem(storageKey(procedureId)) ?? undefined;
    } catch {}
    if (!id) return;
    setLoadingRun(true);
    const controller = new AbortController();
    fetch(`/api/runs/${id}`, { cache: "no-store", signal: controller.signal })
      .then((r) => (r.ok ? r.json() : undefined))
      .then((v: RunView | undefined) => {
        if (controller.signal.aborted) return;
        if (v?.procedureId === procedureId) setRun(v);
        else if (linkedRun) setError("This run is no longer available in your account.");
      })
      .catch(() => {
        if (linkedRun && !controller.signal.aborted) setError("Could not load this run. Refresh the page to try again.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoadingRun(false); });
    return () => controller.abort();
  }, [procedureId, linkedRun]);

  // Poll while the run is active; tick the clock.
  const runId = run?.id;
  useEffect(() => {
    if (!runId || !active) return;
    let stopped = false;
    const poll = async () => {
      if (handoffRequest.current) return;
      const version = viewVersion.current;
      try {
        const r = await fetch(`/api/runs/${runId}`, { cache: "no-store" });
        if (r.ok) {
          const view: RunView = await r.json();
          if (!stopped && version === viewVersion.current) setRun(view);
        }
        else if (r.status === 404 && !stopped && version === viewVersion.current) {
          setError("The server no longer knows this run (it may have restarted).");
          setRun(undefined);
          remember(procedureId);
        }
      } catch {
        // a missed poll is fine; the next one retries
      }
    };
    const t = setInterval(() => {
      setNow(Date.now());
      void poll();
    }, 1000);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [runId, active, procedureId]);

  useEffect(() => {
    if (followingLog.current && logBox.current) logBox.current.scrollTop = logBox.current.scrollHeight;
  }, [run?.events.length]);

  const ready = task.inputs.every((i) => i.source === "secret" || (values[i.name] ?? "").trim());

  const start = useCallback(async () => {
    setStarting(true);
    setError(undefined);
    const inputs: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    for (const i of task.inputs) {
      const value = values[i.name] ?? "";
      if (i.source === "secret") {
        if (value) secrets[i.name] = value;
      } else inputs[i.name] = value;
    }
    const r = await post("/api/runs", { procedureId, inputs, secrets, autoApprove });
    setStarting(false);
    if (!r.ok) return setError(String(r.data.error ?? "Could not start the run."));
    setValues((v) => Object.fromEntries(Object.entries(v).filter(([k]) => task.inputs.find((i) => i.name === k)?.source !== "secret")));
    const view = r.data as unknown as RunView;
    remember(procedureId, view.id);
    setNow(Date.now());
    setRun(view);
  }, [task.inputs, values, procedureId, autoApprove]);

  async function decide(ok: boolean) {
    if (!run || closeRequest.current || sending || answered === waitKey(run)) return;
    const version = viewVersion.current;
    setSending(true);
    const r = await post(`/api/runs/${run.id}/approve`, { ok, checkpoint: run.waitingCheckpoint });
    setSending(false);
    if (version !== viewVersion.current) return;
    if (r.ok) {
      setError(undefined);
      setAnswered(waitKey(run));
    } else setError(String(r.data.error ?? "Could not send the decision."));
  }

  async function send(text: string) {
    if (!run || closeRequest.current || !text.trim() || sending || answered === waitKey(run)) return;
    const version = viewVersion.current;
    setSending(true);
    const r = await post(`/api/runs/${run.id}/answer`, { text, checkpoint: run.waitingCheckpoint });
    setSending(false);
    if (version !== viewVersion.current) return;
    if (r.ok) {
      setReply("");
      setError(undefined);
      setAnswered(waitKey(run));
    } else setError(String(r.data.error ?? "Could not send the answer."));
  }

  async function endBrowser() {
    if (!run || !active || closeRequest.current) return;
    if (!window.confirm("Stop this run and end its browser session?")) return;
    closeRequest.current = true;
    viewVersion.current++;
    setClosing(true);
    setError(undefined);
    const response = await post(`/api/runs/${run.id}/stop`);
    viewVersion.current++;
    if (response.ok) setRun(response.data as unknown as RunView);
    else setError(String(response.data.error ?? "Could not end the browser session. Try again."));
    closeRequest.current = false;
    setClosing(false);
  }

  async function changeControl(action: "takeover" | "resume") {
    if (!run || handoffRequest.current || closeRequest.current) return;
    handoffRequest.current = true;
    const version = ++viewVersion.current;
    setHandoff(action);
    setError(undefined);
    try {
      const response = await post(`/api/runs/${run.id}/${action}`);
      if (version !== viewVersion.current) return;
      if (response.ok) {
        setRun(response.data as unknown as RunView);
      } else {
        setError(String(response.data.error ?? "Could not change browser control."));
      }
    } finally {
      handoffRequest.current = false;
      setHandoff(undefined);
    }
  }

  function again() {
    remember(procedureId);
    setRun(undefined);
    setError(undefined);
    setAnswered(undefined);
    followingLog.current = true;
  }

  // ---- before a run ----
  if (loadingRun && !run) {
    return <div className="card run-panel"><p className="hint" role="status">Loading run…</p></div>;
  }
  if (!run) {
    return (
      <div className="card run-panel run-setup" data-procedure={procedureId}>
        <h3>Run setup</h3>
        <p className="hint" style={{ margin: "0 0 12px" }}>
            The agent follows this skill in your Steel browser. If the site requires a new sign-in, you can take over.
        </p>
        {error && <p className="notice bad">{error}</p>}
        {task.inputs.map((i) => (
          <div className="field" key={i.name}>
            <label htmlFor={`run-${i.name}`}>{i.name}</label>
            <input
              id={`run-${i.name}`}
              className="input"
              type={i.source === "secret" ? "password" : "text"}
              autoComplete={i.source === "secret" ? "new-password" : "off"}
              placeholder={i.source === "secret" ? "" : i.example}
              value={values[i.name] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [i.name]: e.target.value }))}
            />
            <span className="hint">
              {i.description}
              {i.source === "secret" ? " Used for this run only, never shown to the AI or saved." : ""}
            </span>
          </div>
        ))}
        <label className="check">
          <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} />
          <span>
            Auto-approve actions such as submitting, paying, or sending. <span className="hint">Only for tasks you trust.</span>
          </span>
        </label>
        <button className="btn block" onClick={start} disabled={starting || !ready}>
          {starting ? "Opening your browser…" : "Start run"}
        </button>
      </div>
    );
  }

  // ---- a run on screen ----
  const waiting = closing || run.manualControl || handoff === "takeover" ? undefined : run.waiting;
  const busy = sending || !!handoff || (!!waiting && answered === waitKey(run));
  const takeOver = !!run.controlUrl && handoff !== "resume";
  const liveUrl = closing ? undefined : takeOver ? run.controlUrl : run.viewerUrl;
  const pausing = run.manualControl === "pausing" || handoff === "takeover";
  const statusLabel = !active ? LABEL[run.status]
    : !liveUrl ? "Closing browser"
    : takeOver ? "You have control"
    : pausing ? "Pausing agent"
    : handoff === "resume" ? "Resuming agent"
    : LABEL[run.status];
  const elapsed = clock((run.endedAt ?? now) - run.startedAt);

  return (
    <div className="card run-panel" data-procedure={procedureId}>
      <div className="row">
        <h3 style={{ margin: 0 }} className="grow">
          {run.source === "whatsapp" ? "WhatsApp run" : "Agent run"} <span className={`badge ${TONE[run.status]}`}>{statusLabel}</span>
        </h3>
        <span className="meta">
          {run.model} · {elapsed}
        </span>
      </div>

      {error && <p className="notice bad" role="alert">{error}</p>}

      {waiting?.kind === "approval" && (
        <div className="approval">
          {waiting.draft ? (
            <>
              <p><strong>The agent drafted an email</strong></p>
              <dl className="draft-details">
                <dt>To</dt><dd>{waiting.draft.to}</dd>
                <dt>Subject</dt><dd>{waiting.draft.subject}</dd>
                <dt>Message</dt><dd>{waiting.draft.body}</dd>
              </dl>
            </>
          ) : (
            <>
              <p><strong>Approve this?</strong><br />{waiting.action}</p>
              <p className="target">{waiting.reason}</p>
            </>
          )}
          <div className="row" style={{ marginBottom: 0 }}>
            <button className="btn" onClick={() => decide(true)} disabled={busy}>
              {waiting.draft ? "Send email" : "Approve"}
            </button>
            <button className="btn secondary" onClick={() => decide(false)} disabled={busy}>
              {waiting.draft ? "Don't send" : "Decline"}
            </button>
          </div>
        </div>
      )}

      {waiting?.kind === "person" && (
        <div className="ask">
          <p>
            <strong>The agent asks:</strong> {waiting.question}
          </p>
          {!waiting.takeOver && <input
            className="input"
            value={reply}
            placeholder="Your answer"
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && send(reply)}
          />}
          {!waiting.takeOver && (
            <div className="row" style={{ marginBottom: 0 }}>
              <button className="btn" onClick={() => send(reply)} disabled={busy || !reply.trim()}>
                Send answer
              </button>
            </div>
          )}
        </div>
      )}

      {active && liveUrl && (
        <div className="live">
          <div className="browser-toolbar">
            <span role="status">{takeOver ? "You control this browser." : pausing ? "Waiting for the current action to finish." : "Live browser · View only"}</span>
            <div className="browser-actions">
              {takeOver ? (
                <button className="btn compact" onClick={() => changeControl("resume")} disabled={busy}>Resume agent</button>
              ) : (
                <button className="btn secondary compact" onClick={() => changeControl("takeover")} disabled={busy || pausing || run.status === "starting"}>
                  {pausing ? "Taking over…" : handoff === "resume" ? "Resuming agent…" : "Take over"}
                </button>
              )}
              <button className="btn danger compact" onClick={endBrowser}>End browser session</button>
            </div>
          </div>
          <div className="viewer">
            <iframe key={liveUrl} src={liveUrl} title="Live browser" allow="clipboard-read; clipboard-write" />
          </div>
        </div>
      )}
      {active && !liveUrl && <p className="hint" role="status">Closing the browser…</p>}

      {!active && (
        <div style={{ marginTop: 12 }}>
          {run.error && run.status === "error" && <p className="notice bad">{run.error}</p>}
          {run.summary && <p className="summary" style={{ margin: "0 0 10px" }}>{run.summary}</p>}
          {run.finalUrl && (
            <p className="target final-url" style={{ margin: "0 0 10px" }}>
              Ended on {run.finalUrl}
            </p>
          )}
          {run.hasScreenshot && (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="screenshot" src={`/api/runs/${run.id}/screenshot`} alt="The browser when the run ended" />
          )}
        </div>
      )}

      <h4 className="log-heading">Agent activity</h4>
      <div
        className="log-box"
        ref={logBox}
        role="region"
        aria-label="Agent activity"
        tabIndex={0}
        onScroll={(event) => {
          const box = event.currentTarget;
          followingLog.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
        }}
      >
        <ul className="log">
          {run.events.map((e) => (
            <li key={e.n}>
              <span className="n">{e.n}</span>
              <span className={e.ok ? undefined : "bad"}>
                <span className="kind">{e.kind}</span>
                {e.text}
              </span>
              {e.detail && <span className="detail">{e.detail}</span>}
            </li>
          ))}
        </ul>
      </div>

      {!active && (
        <div className="row" style={{ marginTop: 12, marginBottom: 0 }}>
          <button className="btn secondary" onClick={again}>
            Run again
          </button>
        </div>
      )}
    </div>
  );
}
