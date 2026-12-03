"use client";

import { useCallback, useEffect, useState } from "react";
import TeachPanel from "./components/TeachPanel";
import ProcedureView from "./components/ProcedureView";
import type { ProcedureSummary } from "@/lib/types";

type Health = { steel: boolean; anthropic: boolean; openai: boolean };

export default function Home() {
  const [health, setHealth] = useState<Health | null>(null);
  const [procedures, setProcedures] = useState<ProcedureSummary[]>([]);
  const [selected, setSelected] = useState<string>("new");

  const refresh = useCallback(async () => {
    try {
      const list = await fetch("/api/procedures").then((r) => r.json());
      setProcedures(Array.isArray(list) ? list : []);
    } catch {
      // keep the list we have; the next refresh retries
    }
  }, []);

  useEffect(() => {
    fetch("/api/health").then((r) => r.json()).then(setHealth).catch(() => {});
    refresh();
  }, [refresh]);

  const missing = health
    ? [
        !health.steel && "STEEL_API_KEY (needed for the browser)",
        !health.anthropic && "ANTHROPIC_API_KEY (needed to turn a demo into instructions)",
      ].filter(Boolean)
    : [];

  return (
    <div className="shell">
      <aside className="sidebar">
        <h1>Teach the agent</h1>
        <p className="sub">Show a browser task once. Review the instructions. Let the agent follow them.</p>
        <button className="btn block" onClick={() => setSelected("new")}>
          New teaching
        </button>
        <h2>Procedures</h2>
        {procedures.length === 0 ? (
          <p className="sub">None yet.</p>
        ) : (
          <ul className="proc-list">
            {procedures.map((p) => (
              <li key={p.id}>
                <button className={selected === p.id ? "active" : ""} onClick={() => setSelected(p.id)}>
                  <span className="t">
                    {p.title}
                    {p.legacy && <span className="badge muted">legacy</span>}
                    {p.error && <span className="badge bad" title={p.error}>unreadable</span>}
                  </span>
                  <span className="m">{p.createdAt ? new Date(p.createdAt).toLocaleString() : ""}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      <main className="main">
        {missing.length > 0 && (
          <p className="notice bad">Add to .env and restart: {missing.join(", ")}.</p>
        )}
        {health && !health.openai && selected === "new" && (
          <p className="notice warn">
            No OPENAI_API_KEY: your voice is recorded but not transcribed, so the instructions are built from your clicks
            only.
          </p>
        )}
        {selected === "new" ? (
          <TeachPanel
            onCompiled={async (id) => {
              await refresh();
              setSelected(id);
            }}
          />
        ) : (
          <ProcedureView key={selected} id={selected} onChanged={refresh} />
        )}
      </main>
    </div>
  );
}
