"use client";

import { useCallback, useState } from "react";
import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import ExamplesStep from "./ExamplesStep";
import FeedStep from "./FeedStep";
import GoalStep from "./GoalStep";
import ManualStep from "./ManualStep";
import QuestionsStep from "./QuestionsStep";
import ResearchStep from "./ResearchStep";
import RunStep from "./RunStep";
import SkillStepper from "./SkillStepper";
import StatusChip from "./StatusChip";
import StepCard from "./StepCard";
import { activationChip, cancelRunLabel, MODE_TEXT, plural, runFailedText, skillStatusChip, skillSteps, stageText, type StepId, type StepInfo } from "./format";
import { useAction } from "./hooks";
import { useSkillDetail } from "./useSkillDetail";
import { useStartResearch } from "./useStartResearch";
import type { ActivationView, EmailSkillDetail, PlatformStatus, ResearchView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

const WAITING_FOR: Record<StepId, string> = {
  goal: "",
  examples: "After the agent reads your description",
  research: "After you choose examples",
  questions: "After the research finishes",
  manual: "After you answer the questions",
  feed: "After you approve the manual",
  run: "After you approve the manual",
};

/** One line for a step that is closed, from what the skill already holds. */
function summaryOf(id: StepId, detail: EmailSkillDetail): string | undefined {
  const { research, versions, activation, bindings, skill } = detail;
  switch (id) {
    case "goal":
      return research?.brief?.objective ?? skill.goal;
    case "examples": {
      const accepted = research?.source?.counters.accepted;
      if (!research?.source) return undefined;
      return `${research.source.kind === "gmail" ? "Gmail search" : "Imported examples"}${typeof accepted === "number" ? `, ${plural(accepted, "message")} kept` : ""}`;
    }
    case "research":
      return research?.coverage ? `${plural(research.coverage.acquired, "message")} read, ${plural(research.proposal?.rules.length ?? 0, "rule")}` : undefined;
    case "questions":
      return research ? `${plural(Object.keys(research.answers).length, "answer")}, ${plural(research.recipients.length, "destination")} approved` : undefined;
    case "manual":
      return versions[0] ? `Version ${versions[0].version} approved` : undefined;
    case "feed":
      return `${plural(bindings.bindings.filter((binding) => binding.enabled).length, "feed")} connected`;
    case "run":
      return activation ? `${MODE_TEXT[activation.mode]}, version ${activation.version}` : "Not started";
  }
}

/**
 * An email skill from first words to a running agent, as seven steps: goal, examples, research, questions, manual, connect
 * the feed, run. The current step is open, finished ones fold into a line, and everything refreshes by itself while the agent
 * works. Every number and label comes from the owner APIs; nothing here decides what is allowed.
 */
export default function EmailSkillPage({
  skillId,
  platform,
  onBack,
  onOpenConnections,
  onOpenActivity,
  onDirtyChange,
}: {
  skillId: string;
  platform?: PlatformStatus;
  onBack: () => void;
  onOpenConnections: () => void;
  onOpenActivity: (skillId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const api = useAgentRequest();
  const cancel = useAction();
  const pause = useAction();
  const { detail, error, missing, reload } = useSkillDetail(skillId);
  const restart = useStartResearch(skillId, reload);
  const [opened, setOpened] = useState<Partial<Record<StepId, boolean>>>({});

  const choose = useCallback((id: StepId) => {
    setOpened((current) => ({ ...current, [id]: true }));
    requestAnimationFrame(() => {
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      document.getElementById(`step-${id}`)?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    });
  }, []);

  if (missing) {
    return (
      <div className={styles.page}>
        <div className="page-heading"><div><h1>Skill not found</h1><p>It may have been removed, or it is not yours.</p></div></div>
        <button className="btn secondary" onClick={onBack}>Back to your agent</button>
      </div>
    );
  }
  if (!detail) {
    return error ? (
      <div className={styles.page}>
        <p className="notice bad" role="alert">{error}</p>
        <div className={styles.actions}>
          <button className="btn secondary" onClick={() => void reload()}>Try again</button>
          <button className="btn secondary" onClick={onBack}>Back to your agent</button>
        </div>
      </div>
    ) : (
      <div className={styles.page}><p role="status">Loading this skill…</p></div>
    );
  }

  const { skill, research, stage } = detail;
  const feeds = detail.bindings.bindings.filter((binding) => binding.enabled).length;
  const steps = skillSteps({ stage, research, feeds, hasVersion: detail.versions.length > 0, activated: detail.activation !== null });
  // A skill that keeps running while a new run is studied keeps its Run step open, so how it runs and Pause are in view.
  const isOpen = (step: StepInfo) => opened[step.id] ?? (step.state === "current" || step.state === "failed" || (step.id === "run" && detail.activation !== null));
  const toggle = (step: StepInfo) => setOpened((current) => ({ ...current, [step.id]: !isOpen(step) }));
  const status = skillStatusChip({ authoringState: skill.authoringState, stage, research });
  const running = activationChip(detail.activation);

  async function cancelResearch(run: ResearchView) {
    const cancelled = await cancel.run(() => api<ResearchView>(skillPath(skill.id, "/research"), { method: "POST", json: { action: "cancel", runId: run.id } }));
    if (cancelled) await reload();
  }

  // Pause is one click from anywhere on the page, whatever step the owner is looking at.
  async function pauseNow(activation: ActivationView) {
    const paused = await pause.run(() => api<ActivationView>(skillPath(skill.id, "/activation"), { method: "POST", json: { mode: "paused", versionId: activation.versionId } }));
    if (paused) await reload();
  }

  const body: Record<StepId, React.ReactNode> = {
    goal: <GoalStep detail={detail} reload={reload} />,
    examples: <ExamplesStep detail={detail} reload={reload} onOpenConnections={onOpenConnections} />,
    research: <ResearchStep detail={detail} />,
    questions: <QuestionsStep key={`${research?.id}:${research?.revision}`} detail={detail} reload={reload} onDirtyChange={onDirtyChange} />,
    manual: <ManualStep detail={detail} reload={reload} />,
    feed: <FeedStep detail={detail} reload={reload} />,
    run: <RunStep detail={detail} reload={reload} platform={platform} onOpenActivity={() => onOpenActivity(skill.id)} />,
  };

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerText}>
          <h1>{skill.title}</h1>
          <p role="status" aria-live="polite">{stageText(stage, research)}</p>
        </div>
        <div className={styles.headerAside}>
          <span className={styles.chips}>
            {status && <StatusChip chip={status} />}
            {running && <StatusChip chip={running} />}
          </span>
          <span className={styles.chips}>
            {detail.activation && detail.activation.mode !== "paused" && (
              <button className="btn secondary compact" onClick={() => void pauseNow(detail.activation!)} disabled={pause.busy}>
                {pause.busy ? "Pausing…" : "Pause now"}
              </button>
            )}
            {research?.inFlight && (
              <button className="btn secondary compact" onClick={() => void cancelResearch(research)} disabled={cancel.busy}>
                {cancel.busy ? "Cancelling…" : cancelRunLabel(research.status)}
              </button>
            )}
          </span>
        </div>
      </header>

      {error && <p className="notice warn" role="status">Could not refresh this page. Showing what we had a moment ago. <button className="text-button" onClick={() => void reload()}>Try again</button></p>}
      {cancel.error && <p className="notice bad" role="alert">{cancel.error}</p>}
      {pause.error && <p className="notice bad" role="alert">{pause.error}</p>}
      {research?.status === "failed" && (
        <div className={`notice bad ${styles.noticeStack}`} role="alert">
          <p>{runFailedText(research)}: {research.error ?? "something went wrong."}</p>
          <div className={styles.actions}>
            <button className="btn secondary compact" onClick={() => void restart.start()} disabled={restart.busy}>{restart.busy ? "Starting…" : "Start again"}</button>
            <span>It begins again with your description.</span>
          </div>
          {restart.error && <p>{restart.error}</p>}
        </div>
      )}

      <SkillStepper steps={steps} onChoose={choose} />

      <div className={styles.steps}>
        {steps.map((step, index) => (
          <StepCard
            key={step.id}
            step={step}
            index={index + 1}
            open={isOpen(step)}
            onToggle={() => toggle(step)}
            summary={summaryOf(step.id, detail)}
            waitingFor={WAITING_FOR[step.id]}
          >
            {body[step.id]}
          </StepCard>
        ))}
      </div>
    </div>
  );
}
