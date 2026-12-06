"use client";

import { useState } from "react";
import ActivityTab from "./ActivityTab";
import AgentSummary from "./AgentSummary";
import AgentTabs, { type TabSpec } from "./AgentTabs";
import ConnectionsTab from "./ConnectionsTab";
import MemoryTab from "./MemoryTab";
import PlatformNotice from "./PlatformNotice";
import SkillsTab from "./SkillsTab";
import SubagentsTab from "./SubagentsTab";
import TodayCard from "./TodayCard";
import UpdatesTab from "./UpdatesTab";
import YouTab from "./YouTab";
import { attentionActivityFilters, type ActivityFilters, type Attention } from "./format";
import type { Catalog } from "./useAgentCatalog";
import type { WhatsAppRunSummary } from "@/lib/run-feed";
import type { ProcedureSummary } from "@/lib/types";
import styles from "./agent.module.css";

export type AgentTab = "skills" | "subagents" | "connections" | "activity" | "you" | "memory" | "updates";
/** Where to open the home: a tab, and for the activity tab the filters to start with. */
export type HomeTarget = { tab: AgentTab; activity?: Partial<ActivityFilters> };

/** The signed-in home: "Your agent", its numbers, and the Skills, Subagents, Connections, Activity, You, Memory and Updates tabs. */
export default function AgentHome({
  catalog,
  onReloadCatalog,
  procedures,
  listError,
  onRetryProcedures,
  onSelect,
  teachingActive,
  whatsAppRuns,
  runsUnavailable,
  target,
}: {
  catalog: Catalog;
  onReloadCatalog: () => void;
  procedures?: ProcedureSummary[];
  listError: boolean;
  onRetryProcedures: () => void;
  onSelect: (id: string, run?: string) => void;
  teachingActive: boolean;
  whatsAppRuns?: WhatsAppRunSummary[];
  runsUnavailable: boolean;
  target?: HomeTarget;
}) {
  const [tab, setTab] = useState<AgentTab>(target?.tab ?? "skills");
  // A new key makes the activity tab start again with the filters it was sent here with.
  const [activity, setActivity] = useState<{ key: number; filters?: Partial<ActivityFilters> }>({ key: 0, filters: target?.activity });
  const ready = catalog.status === "ready";
  const unconfigured = catalog.status === "unconfigured";
  const emailSkills = catalog.status === "ready" ? catalog.emailSkills : [];
  const skillChoices = emailSkills.map((skill) => ({ id: skill.id, title: skill.title }));
  const teachLabel = teachingActive ? "Return to browser" : "Teach a browser skill";

  const tabs: TabSpec<AgentTab>[] = [
    { id: "skills", label: "Skills" },
    { id: "subagents", label: "Subagents", count: ready ? catalog.agent.counts.subagents : undefined },
    { id: "connections", label: "Connections", count: ready ? catalog.agent.counts.connections : undefined },
    { id: "activity", label: "Activity" },
    { id: "you", label: "You" },
    { id: "memory", label: "Memory" },
    { id: "updates", label: "Updates" },
  ];

  function attention(targetTab: Attention["target"], key: Attention["key"]) {
    if (targetTab === "activity") {
      setActivity((current) => ({ key: current.key + 1, filters: attentionActivityFilters(key) }));
    }
    setTab(targetTab);
  }

  return (
    <div className={styles.home}>
      <div className="page-heading">
        <div>
          <h1>Your agent</h1>
          <p>One agent for your email and your browser tasks. Describe a task, let it study examples, approve a short manual, and add skills and helpers over time.</p>
        </div>
        <div className={styles.homeActions}>
          <button className="btn secondary" onClick={() => onSelect("teaching")}>
            <span aria-hidden="true">{teachingActive ? "↗" : "+"}</span> {teachLabel}
          </button>
          <button className="btn" onClick={() => onSelect("email-new")} disabled={unconfigured} title={unconfigured ? "Email skills need the agent platform database." : undefined}>
            <span aria-hidden="true">+</span> Create an email skill
          </button>
        </div>
      </div>

      <AgentSummary catalog={catalog} browserSkills={procedures?.length} onAttention={attention} onReload={onReloadCatalog} />

      {/* Today (PR C): the day so far, and the last seven days, from the deterministic digest. Only once there is an email skill to report on. */}
      {ready && emailSkills.length > 0 && <TodayCard onOpenSkill={(id) => onSelect(`email:${id}`)} />}

      <AgentTabs tabs={tabs} selected={tab} onChange={setTab} idPrefix="agent" label="Your agent" />
      <div className={styles.tabPanel} role="tabpanel" id="agent-panel" aria-labelledby={`agent-tab-${tab}`} tabIndex={-1}>
        {tab === "skills" && (
          <SkillsTab
            catalog={catalog}
            onReloadCatalog={onReloadCatalog}
            procedures={procedures}
            listError={listError}
            onRetryProcedures={onRetryProcedures}
            onSelect={onSelect}
            teachLabel={teachLabel}
            whatsAppRuns={whatsAppRuns}
            runsUnavailable={runsUnavailable}
          />
        )}
        {tab === "subagents" && (unconfigured ? <PlatformNotice what="Subagents" /> : <SubagentsTab skills={skillChoices} onChanged={onReloadCatalog} />)}
        {tab === "connections" && (unconfigured ? <PlatformNotice what="Connections" /> : <ConnectionsTab onChanged={onReloadCatalog} />)}
        {tab === "activity" && (unconfigured ? <PlatformNotice what="Activity" /> : <ActivityTab key={activity.key} skills={skillChoices} initialFilters={activity.filters} onChanged={onReloadCatalog} />)}
        {tab === "you" && (unconfigured ? <PlatformNotice what="Your profile" /> : <YouTab onOpenUpdates={() => setTab("updates")} />)}
        {tab === "memory" && (unconfigured ? <PlatformNotice what="Memory" /> : <MemoryTab />)}
        {tab === "updates" && (unconfigured ? <PlatformNotice what="Updates" /> : <UpdatesTab />)}
      </div>
    </div>
  );
}
