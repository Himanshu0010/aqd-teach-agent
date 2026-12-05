"use client";

import { useCallback, useEffect, useState } from "react";
import { useAgentRequest } from "./api-context";
import { errorMessage } from "./client";
import SubagentCard from "./SubagentCard";
import SubagentTemplateCard from "./SubagentTemplateCard";
import type { SubagentsResponse } from "@/lib/platform/views";
import styles from "./agent.module.css";

/** Specialist helpers on the agent: the ones it can add, and the ones it has. */
export default function SubagentsTab({ skills, onChanged }: { skills: { id: string; title: string }[]; onChanged: () => void }) {
  const api = useAgentRequest();
  const [data, setData] = useState<SubagentsResponse>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      setData(await api<SubagentsResponse>("/api/agent/subagents"));
      setError(undefined);
    } catch (caught) {
      setError(errorMessage(caught, "Could not load your subagents."));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  // The subagent count above the tabs comes from the agent's catalog, so a change here refreshes that too.
  const changed = useCallback(() => {
    void load();
    onChanged();
  }, [load, onChanged]);

  return (
    <>
      {error && (
        <div className={styles.loadError} role="alert">
          <p>{error}</p>
          <button className="btn secondary compact" onClick={() => void load()}>Try again</button>
        </div>
      )}
      {!data && !error && <p className={styles.emptyInline} role="status">Loading subagents…</p>}
      {data && (
        <>
          <section className={styles.section} aria-labelledby="subagents-attached">
            <div className={styles.sectionHeading}>
              <h2 id="subagents-attached">Your subagents</h2>
              <p>Changing a subagent means any manual still waiting for your approval has to be reviewed again.</p>
            </div>
            {data.attachments.length === 0 ? (
              <p className={styles.emptyInline}>No subagents yet. Add one below to give your agent a specialist to check its work.</p>
            ) : (
              <div className={styles.cards}>
                {data.attachments.map((attachment) => (
                  <SubagentCard
                    key={`${attachment.id}:${attachment.revision}`}
                    subagent={attachment}
                    template={data.templates.find((template) => template.id === attachment.templateId)}
                    skills={skills}
                    onChanged={changed}
                  />
                ))}
              </div>
            )}
          </section>
          <section className={styles.section} aria-labelledby="subagents-templates">
            <div className={styles.sectionHeading}>
              <h2 id="subagents-templates">Add a subagent</h2>
              <p>Each one can only do what is listed under what it can read.</p>
            </div>
            <div className={styles.cards}>
              {data.templates.map((template) => (
                <SubagentTemplateCard key={template.id} template={template} skills={skills} onAdded={changed} />
              ))}
            </div>
          </section>
        </>
      )}
    </>
  );
}
