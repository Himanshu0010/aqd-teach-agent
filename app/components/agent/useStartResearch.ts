"use client";

import { useCallback } from "react";
import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import { useAction } from "./hooks";
import type { ResearchView } from "@/lib/platform/views";

/**
 * Starts a new research run for a skill (the agent reads the description again) and reloads the page after. Used wherever
 * the owner can begin again: the Goal step, the failed-run notice, and discarding a run at the questions or the review.
 */
export function useStartResearch(skillId: string, reload: () => Promise<void>) {
  const api = useAgentRequest();
  const { run, busy, error, clear } = useAction();
  const start = useCallback(async () => {
    const started = await run(() => api<ResearchView>(skillPath(skillId, "/research"), { method: "POST", json: { action: "start" } }));
    if (started) await reload();
  }, [api, run, skillId, reload]);
  return { start, busy, error, clear };
}
