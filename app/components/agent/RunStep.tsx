"use client";

import { useState } from "react";
import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import DecisionList from "./DecisionList";
import { ACTIVATION_MODES, activationChip, formatDateTime, MODE_TEXT, permittedActionsText, plural } from "./format";
import { useAction } from "./hooks";
import LiveConfirm from "./LiveConfirm";
import StatusChip from "./StatusChip";
import type { ActivationMode } from "@/lib/platform/contracts";
import type { ActivationView, EmailSkillDetail, PlatformStatus } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

const MODE_HELP: Record<ActivationMode, string> = {
  paused: "Stops the skill. New mail is not decided on and nothing is sent.",
  shadow: "Decides on new mail and logs what it would do. Nothing is sent.",
  live: "Forwards matching mail to the destinations you choose.",
};

/**
 * Step 7: start the skill. Shadow only logs what it would have done; live sends real mail, so it asks first and shows the
 * exact version, destinations and daily limit. Pause is always one click. The latest decisions sit underneath.
 */
export default function RunStep({
  detail,
  reload,
  platform,
  onOpenActivity,
}: {
  detail: EmailSkillDetail;
  reload: () => Promise<void>;
  platform?: PlatformStatus;
  onOpenActivity: () => void;
}) {
  const api = useAgentRequest();
  const action = useAction();
  const [confirmingLive, setConfirmingLive] = useState(false);
  const { activation, versions, recentDecisions, research, skill } = detail;
  const latest = versions[0];
  const mode = activation?.mode ?? null;
  const brief = research?.brief ?? null;

  if (!latest) return <p className={styles.muted}>Approve the manual first. Then you can start it here.</p>;

  async function apply(body: { mode: ActivationMode; versionId: string; allowedRecipients?: string[]; dailyCap?: number }): Promise<boolean> {
    const result = await action.run(() => api<ActivationView>(skillPath(skill.id, "/activation"), { method: "POST", json: body }));
    if (!result) return false;
    await reload();
    return true;
  }

  const newer = activation && activation.versionId !== latest.id;

  return (
    <div className={styles.stack}>
      <div className={styles.runStatus} role="status" aria-live="polite">
        {activation ? (
          <>
            <StatusChip chip={activationChip(activation)!} />
            <span>
              Version {activation.version} · changed {formatDateTime(activation.updatedAt)}
              {mode === "live" && activation.allowedRecipients.length > 0 ? ` · sends to ${activation.allowedRecipients.join(", ")}, at most ${plural(activation.dailyCap, "message")} a day` : ""}
            </span>
          </>
        ) : (
          <span>Not started. Version {latest.version} is approved and ready.</span>
        )}
      </div>

      {newer && (
        <p className="notice warn">
          Version {activation.version} is running, but version {latest.version} is newer. Choose Shadow or Live to switch to version {latest.version}.
        </p>
      )}

      <div className={styles.modes} role="group" aria-label="How it runs">
        {ACTIVATION_MODES.map((candidate) => {
          const selected = mode === candidate && !newer;
          const unavailable = candidate === "paused" && activation === null;
          return (
            <button
              key={candidate}
              type="button"
              aria-pressed={selected}
              disabled={action.busy || selected || unavailable}
              className={candidate === "live" ? styles.modeLive : undefined}
              onClick={() => {
                action.clear();
                if (candidate === "live") return setConfirmingLive(true);
                setConfirmingLive(false);
                void apply({ mode: candidate, versionId: candidate === "paused" ? activation!.versionId : latest.id });
              }}
            >
              <strong>{MODE_TEXT[candidate]}</strong>
              <span>{MODE_HELP[candidate]}</span>
            </button>
          );
        })}
      </div>
      {mode === null && (
        <div className={styles.actions}>
          <button className="btn" onClick={() => void apply({ mode: "shadow", versionId: latest.id })} disabled={action.busy}>
            {action.busy ? "Starting…" : "Start in shadow mode"}
          </button>
          <span className={styles.muted}>Recommended first. You can go live later.</span>
        </div>
      )}
      {mode === "live" && (
        <div className={styles.actions}>
          <button className="btn secondary" onClick={() => activation && void apply({ mode: "paused", versionId: activation.versionId })} disabled={action.busy}>Pause now</button>
        </div>
      )}

      {confirmingLive && (
        <LiveConfirm
          version={latest}
          activation={activation}
          sendingStopped={platform?.outboundDisabled ?? false}
          busy={action.busy}
          error={action.error}
          onCancel={() => setConfirmingLive(false)}
          onConfirm={async (choice) => {
            if (await apply({ mode: "live", versionId: latest.id, ...choice })) setConfirmingLive(false);
          }}
        />
      )}
      {!confirmingLive && action.error && <p className="notice bad" role="alert">{action.error}</p>}

      <div>
        <h3 className={styles.subhead}>What this skill may do</h3>
        <p className={styles.muted}>
          {brief ? `It may ${permittedActionsText(brief.permittedActions)}.` : "It may forward to approved destinations, flag mail for review, or skip it."} It cannot reply to anyone.
        </p>
      </div>

      <div>
        <div className={styles.rowHead}>
          <h3 className={styles.subhead}>Recent decisions</h3>
          <button className="btn secondary compact" onClick={onOpenActivity}>See all activity</button>
        </div>
        <DecisionList decisions={recentDecisions} />
      </div>
    </div>
  );
}
