"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentRequest } from "./api-context";
import { AgentApiError, errorMessage } from "./client";
import type { AgentView, PlatformStatus, SkillListItem, SkillListResponse } from "@/lib/platform/views";

export type Catalog =
  | { status: "loading" }
  | { status: "ready"; agent: AgentView; emailSkills: SkillListItem[] }
  /** The deployment has no platform database: browser skills keep working, email skills are not available. */
  | { status: "unconfigured"; platform: PlatformStatus; message: string }
  | { status: "error"; message: string };

/**
 * The agent profile and its email skills. Both routes rescan the owner's taught procedures (as the browser skill list
 * does), so this loads once and again only when asked, never on a timer.
 */
export function useAgentCatalog() {
  const api = useAgentRequest();
  const [catalog, setCatalog] = useState<Catalog>({ status: "loading" });
  const sequence = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++sequence.current;
    try {
      const [agent, skills] = await Promise.all([api<AgentView>("/api/agent"), api<SkillListResponse>("/api/agent/skills")]);
      if (mine === sequence.current) setCatalog({ status: "ready", agent, emailSkills: skills.skills.filter((skill) => skill.kind === "email_triage") });
    } catch (error) {
      if (mine !== sequence.current || (error instanceof AgentApiError && error.status === 401)) return;
      if (error instanceof AgentApiError && error.code === "platform_not_configured" && error.platform) {
        setCatalog({ status: "unconfigured", platform: error.platform, message: error.message });
      } else {
        setCatalog((current) => (current.status === "ready" ? current : { status: "error", message: errorMessage(error, "Could not load your agent.") }));
      }
    }
  }, [api]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { catalog, reload };
}
