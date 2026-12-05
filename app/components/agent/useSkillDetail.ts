"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentRequest } from "./api-context";
import { AgentApiError, errorMessage, skillPath } from "./client";
import { pollIntervalMs } from "./format";
import { usePoll } from "./hooks";
import type { EmailSkillDetail } from "@/lib/platform/views";

/**
 * One email skill, kept fresh: loaded once, reloaded by the page after every action, and polled while the agent is working
 * (every 2.5 s) or mail, or a feed's test message, may be arriving (every 6 s; see pollIntervalMs). A slow reply never overwrites a newer one, and a missing or foreign
 * id is `missing`, the same as one that never existed.
 */
export function useSkillDetail(skillId: string) {
  const api = useAgentRequest();
  const [detail, setDetail] = useState<EmailSkillDetail>();
  const [error, setError] = useState<string>();
  const [missing, setMissing] = useState(false);
  const sequence = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++sequence.current;
    try {
      const next = await api<EmailSkillDetail>(skillPath(skillId));
      if (mine !== sequence.current) return;
      setDetail(next);
      setError(undefined);
      setMissing(false);
    } catch (caught) {
      if (mine !== sequence.current) return;
      if (caught instanceof AgentApiError && caught.status === 404) setMissing(true);
      else setError(errorMessage(caught, "Could not load this skill."));
    }
  }, [api, skillId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  usePoll(reload, detail ? pollIntervalMs(detail) : null);

  return { detail, error, missing, reload };
}
