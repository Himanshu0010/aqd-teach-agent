"use client";

import { useState } from "react";
import type { TaughtTask } from "@/lib/task-schema";
import { tokenIssues } from "./tokens";

export const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const SOURCES = [
  { value: "ask_person", label: "ask a person" },
  { value: "secret", label: "secret" },
  { value: "matter", label: "from the matter" },
] as const;

type Source = TaughtTask["inputs"][number]["source"];
type Draft = {
  title: string;
  goal: string;
  start_url: string;
  instructions: string;
  inputs: { name: string; description: string; example: string; source: Source }[];
  approval_before: string;
  done_when: string;
  stop_and_ask_if: string;
  questions: string;
};

const lines = (xs: string[]) => xs.join("\n");
const unlines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

const toDraft = (t: TaughtTask): Draft => ({
  title: t.title,
  goal: t.goal,
  start_url: t.start_url,
  instructions: t.instructions,
  inputs: t.inputs.map((i) => ({ ...i })),
  approval_before: lines(t.approval_before),
  done_when: lines(t.done_when),
  stop_and_ask_if: lines(t.stop_and_ask_if),
  questions: lines(t.questions),
});

const toTask = (d: Draft): TaughtTask => ({
  title: d.title.trim(),
  goal: d.goal.trim(),
  start_url: d.start_url.trim(),
  instructions: d.instructions,
  inputs: d.inputs.map((i) => ({ ...i, name: i.name.trim() })),
  approval_before: unlines(d.approval_before),
  done_when: unlines(d.done_when),
  stop_and_ask_if: unlines(d.stop_and_ask_if),
  questions: unlines(d.questions),
});

/** Client-side checks; the server validates again. */
function problems(d: Draft): string[] {
  const out: string[] = [];
  if (!d.title.trim()) out.push("Give the task a title.");
  if (!/^https?:\/\/\S+$/i.test(d.start_url.trim())) out.push("The start URL must be a full address beginning with http:// or https://.");
  if (!d.instructions.trim()) out.push("The instructions are empty.");
  const seen = new Set<string>();
  d.inputs.forEach((i, n) => {
    const name = i.name.trim();
    if (!NAME_RE.test(name)) out.push(`Input ${n + 1}: the name must be lowercase letters, digits and underscores, starting with a letter (max 40).`);
    else if (seen.has(name)) out.push(`Input name "${name}" is used twice.`);
    seen.add(name);
  });
  return out;
}

export default function TaskEditor({
  task,
  saving,
  serverError,
  showInstructions = true,
  onSave,
  onCancel,
}: {
  task: TaughtTask;
  saving: boolean;
  serverError?: string;
  showInstructions?: boolean;
  onSave: (task: TaughtTask) => void;
  onCancel: () => void;
}) {
  const [d, setD] = useState<Draft>(() => toDraft(task));
  const [tried, setTried] = useState(false);
  const found = problems(d);
  const dangling = tokenIssues(d.instructions, d.inputs.map((i) => i.name));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((p) => ({ ...p, [k]: v }));
  const setInput = (n: number, patch: Partial<Draft["inputs"][number]>) =>
    setD((p) => ({ ...p, inputs: p.inputs.map((i, j) => (j === n ? { ...i, ...patch } : i)) }));
  const nameBad = (name: string) => !NAME_RE.test(name.trim());

  function submit() {
    setTried(true);
    if (found.length === 0) onSave(toTask(d));
  }

  const area = (k: "approval_before" | "done_when" | "stop_and_ask_if" | "questions", label: string, hint: string) => (
    <div className="field">
      <label htmlFor={`pv-${k}`}>{label}</label>
      <textarea id={`pv-${k}`} className="input pv-area" rows={4} value={d[k]} onChange={(e) => set(k, e.target.value)} />
      <span className="hint">{hint}</span>
    </div>
  );

  return (
    <form
      className="pv-edit"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="card">
        <h3>Task</h3>
        <div className="field">
          <label htmlFor="pv-title">Title</label>
          <input id="pv-title" className="input" value={d.title} onChange={(e) => set("title", e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="pv-goal">Goal</label>
          <textarea id="pv-goal" className="input pv-area" rows={2} value={d.goal} onChange={(e) => set("goal", e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="pv-url">Start URL</label>
          <input id="pv-url" className="input" value={d.start_url} onChange={(e) => set("start_url", e.target.value)} placeholder="https://portal.example.ae/login" />
        </div>
      </div>

      {showInstructions && <div className="card">
        <h3>Instructions</h3>
        <div className="field">
          <textarea
            className="input pv-instructions"
            rows={20}
            value={d.instructions}
            onChange={(e) => set("instructions", e.target.value)}
            aria-label="Instructions"
            spellCheck={false}
          />
          <span className="hint">
            Numbered steps for the agent. Quote exact visible labels. Write {"{{input_name}}"} where an input goes. Supports **bold**,{" "}
            `code`, headings and lists.
          </span>
        </div>
      </div>}

      <div className="card">
        <h3>Inputs</h3>
        {d.inputs.length === 0 && <p className="hint">No inputs. The task runs the same way every time.</p>}
        {d.inputs.map((i, n) => (
          <div className="pv-input-row" key={n}>
            <input
              className={`input${tried && nameBad(i.name) ? " pv-invalid" : ""}`}
              value={i.name}
              onChange={(e) => setInput(n, { name: e.target.value })}
              placeholder="name (e.g. company_name)"
              aria-label={`Input ${n + 1} name`}
              aria-invalid={nameBad(i.name)}
              spellCheck={false}
            />
            <input className="input" value={i.description} onChange={(e) => setInput(n, { description: e.target.value })} placeholder="description" aria-label={`Input ${n + 1} description`} />
            <input className="input" value={i.example} onChange={(e) => setInput(n, { example: e.target.value })} placeholder="example" aria-label={`Input ${n + 1} example`} />
            <select className="input" value={i.source} onChange={(e) => setInput(n, { source: e.target.value as Source })} aria-label={`Input ${n + 1} source`}>
              {SOURCES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            <button type="button" className="btn secondary" onClick={() => setD((p) => ({ ...p, inputs: p.inputs.filter((_, j) => j !== n) }))} aria-label={`Remove input ${n + 1}`}>
              Remove
            </button>
          </div>
        ))}
        {d.inputs.some((i) => i.name && nameBad(i.name)) && (
          <p className="hint pv-bad">Names use lowercase letters, digits and underscores, start with a letter, and are at most 40 characters.</p>
        )}
        <button type="button" className="btn secondary" onClick={() => setD((p) => ({ ...p, inputs: [...p.inputs, { name: "", description: "", example: "", source: "ask_person" }] }))}>
          Add input
        </button>
      </div>

      <div className="card">
        <h3>Guard rails</h3>
        <p className="hint">One item per line.</p>
        {area("approval_before", "Needs a person's OK before", "Actions that must be approved right before they happen.")}
        {area("done_when", "Done when", "How the agent knows the task is finished.")}
        {area("stop_and_ask_if", "Stop and ask a person if", "Situations the agent should not handle alone.")}
        {area("questions", "Questions for the reviewer", "Open points to settle in the instructions. Delete a line once it is settled.")}
      </div>

      {showInstructions && (dangling.unknown.length > 0 || dangling.unused.length > 0) && (
        <div className="notice warn" role="status">
          {dangling.unknown.length > 0 && (
            <div>
              The instructions use {dangling.unknown.map((t) => `{{${t}}}`).join(", ")}, but no input has {dangling.unknown.length === 1 ? "that name" : "those names"}. The agent would
              see the braces as text.
            </div>
          )}
          {dangling.unused.length > 0 && (
            <div>
              {dangling.unused.length === 1 ? "This input is" : "These inputs are"} never used in the instructions: {dangling.unused.join(", ")}.
            </div>
          )}
          <div className="hint">You can still save.</div>
        </div>
      )}
      {tried && found.length > 0 && (
        <div className="notice bad" role="alert">
          {found.map((p, i) => (
            <div key={i}>{p}</div>
          ))}
        </div>
      )}
      {serverError && (
        <p className="notice bad" role="alert">
          {serverError}
        </p>
      )}
      <div className="bar">
        <button type="submit" className="btn" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
        <button type="button" className="btn secondary" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </form>
  );
}
