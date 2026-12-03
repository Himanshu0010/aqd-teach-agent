"use client";

import type { TaughtTask } from "@/lib/task-schema";

// Placeholder: the LLM runner and its run panel arrive in the next PR. Keep this prop signature.
export default function RunPanel({ procedureId, task }: { procedureId: string; task: TaughtTask }) {
  return (
    <div className="card" style={{ position: "sticky", top: 16 }} data-procedure={procedureId}>
      <h3>Run it</h3>
      <p className="hint" style={{ margin: 0 }}>
        Run it &mdash; the LLM runner arrives in the next PR. It will follow these instructions in a fresh browser
        {task.inputs.length ? `, asking for ${task.inputs.map((i) => i.name).join(", ")}` : ""}.
      </p>
    </div>
  );
}
