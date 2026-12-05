"use client";

import { useState } from "react";
import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import GmailScopeForm from "./GmailScopeForm";
import ImportUploader from "./ImportUploader";
import { plural, sourceCounterItems } from "./format";
import { useAction } from "./hooks";
import type { EmailSkillDetail, ResearchView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

type Choice = "import" | "gmail";

/**
 * Step 2: where the agent learns from. Import .eml files or a CSV, or search a connected Gmail account, then confirm.
 * Once research is under way this shows what was taken.
 */
export default function ExamplesStep({
  detail,
  reload,
  onOpenConnections,
}: {
  detail: EmailSkillDetail;
  reload: () => Promise<void>;
  onOpenConnections: () => void;
}) {
  const api = useAgentRequest();
  const action = useAction();
  const [choice, setChoice] = useState<Choice>("import");
  const { research, imports, skill, stage } = detail;
  const choosing = stage === "interpreting" || stage === "choose_examples";
  const canConfirm = research?.status === "awaiting_scope";

  async function confirm(source: { kind: "import" } | { kind: "gmail"; connectionId: string; query: string; after: string; before: string; maxMessages: number }) {
    if (!research) return;
    const confirmed = await action.run(() =>
      api<ResearchView>(skillPath(skill.id, "/research"), { method: "POST", json: { action: "confirm_scope", runId: research.id, scope: { source } } }),
    );
    if (confirmed) await reload();
  }

  if (!choosing) {
    const counters = sourceCounterItems(research?.source ?? null);
    const accepted = research?.source?.counters.accepted;
    return research?.source ? (
      <div className={styles.stack}>
        <p>
          <strong>{research.source.kind === "gmail" ? "Gmail search" : "Imported examples"}</strong>
          {typeof accepted === "number" ? `: ${plural(accepted, "message")} kept as examples.` : "."}
        </p>
        {counters.length > 0 && (
          <dl className={styles.tiles}>
            {counters.map((item) => (
              <div key={item.key} className={styles.tile}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    ) : (
      <p className={styles.muted}>No examples were chosen for the latest run.</p>
    );
  }

  return (
    <div className={styles.stack}>
      {!canConfirm && <p className={styles.working} role="status"><span className={styles.spinner} aria-hidden="true" /> The agent is still reading your description. You can add examples now and confirm in a moment.</p>}
      <div className={styles.choice} role="radiogroup" aria-label="Where should the examples come from?">
        <button type="button" role="radio" aria-checked={choice === "import"} onClick={() => setChoice("import")}>Import files</button>
        <button type="button" role="radio" aria-checked={choice === "gmail"} onClick={() => setChoice("gmail")}>Search Gmail</button>
      </div>

      {choice === "import" ? (
        <>
          <ImportUploader skillId={skill.id} open={imports.open} onUploaded={reload} />
          <div className={styles.actions}>
            <button className="btn" onClick={() => void confirm({ kind: "import" })} disabled={action.busy || !canConfirm || !imports.open || imports.open.examples === 0}>
              {action.busy ? "Confirming…" : "Use these examples"}
            </button>
          </div>
        </>
      ) : (
        <GmailScopeForm busy={action.busy} canConfirm={canConfirm} onSubmit={(scope) => void confirm(scope.source)} onOpenConnections={onOpenConnections} />
      )}
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}
    </div>
  );
}
