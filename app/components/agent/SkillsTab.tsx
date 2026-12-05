"use client";

import { useState } from "react";
import BrowserSkillList from "./BrowserSkillList";
import EmailSkillList from "./EmailSkillList";
import WhatsAppRuns from "./WhatsAppRuns";
import type { Catalog } from "./useAgentCatalog";
import type { WhatsAppRunSummary } from "@/lib/run-feed";
import type { ProcedureSummary } from "@/lib/types";
import styles from "./agent.module.css";

/** Email skills, then browser skills, then the WhatsApp runs. One search box filters both lists. */
export default function SkillsTab({
  catalog,
  onReloadCatalog,
  procedures,
  listError,
  onRetryProcedures,
  onSelect,
  teachLabel,
  whatsAppRuns,
  runsUnavailable,
}: {
  catalog: Catalog;
  onReloadCatalog: () => void;
  procedures?: ProcedureSummary[];
  listError: boolean;
  onRetryProcedures: () => void;
  onSelect: (id: string, run?: string) => void;
  teachLabel: string;
  whatsAppRuns?: WhatsAppRunSummary[];
  runsUnavailable: boolean;
}) {
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const matches = (item: { title: string; goal: string }) => `${item.title} ${item.goal}`.toLowerCase().includes(search);
  const emailSkills = catalog.status === "ready" ? catalog.emailSkills.filter(matches) : [];
  const browserSkills = procedures?.filter(matches);
  const hasAny = (catalog.status === "ready" && catalog.emailSkills.length > 0) || !!procedures?.length;

  return (
    <>
      {hasAny && (
        <div className={`${styles.panel} ${styles.tools} ${styles.toolsBar}`}>
          <span>Search your skills</span>
          <label className={styles.search}>
            <span className={styles.visuallyHidden}>Search skills</span>
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search skills" />
          </label>
        </div>
      )}

      <section className={styles.section} aria-labelledby="email-skills-title">
        <div className={styles.sectionHeading}>
          <h2 id="email-skills-title">Email skills</h2>
          <p>The agent reads mail from a feed and decides what to do with it.</p>
        </div>
        <EmailSkillList
          catalog={catalog}
          visible={emailSkills}
          onOpen={(id) => onSelect(`email:${id}`)}
          onCreate={() => onSelect("email-new")}
          onReload={onReloadCatalog}
        />
      </section>

      <section className={styles.section} aria-labelledby="browser-skills-title">
        <div className={styles.sectionHeading}>
          <h2 id="browser-skills-title">Browser skills</h2>
          <p>Workflows you recorded in a live browser. Edit their instructions and run them again.</p>
        </div>
        <BrowserSkillList
          procedures={procedures}
          visible={browserSkills}
          listError={listError}
          onRetry={onRetryProcedures}
          onSelect={(id) => onSelect(id)}
          onTeach={() => onSelect("teaching")}
          teachLabel={teachLabel}
        />
      </section>

      <WhatsAppRuns runs={whatsAppRuns} unavailable={runsUnavailable} procedures={procedures} onSelect={onSelect} />
    </>
  );
}
