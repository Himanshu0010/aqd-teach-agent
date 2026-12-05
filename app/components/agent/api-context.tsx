"use client";

import { createContext, useCallback, useContext, type ReactNode } from "react";
import { AgentApiError, request, type RequestOptions } from "./client";

// One place that knows what to do when the session ends: every dashboard call goes through the request function this
// context hands out, and a 401 from any of them signs the person out of the page (the same as the rest of the app).

const SignedOutContext = createContext<(() => void) | undefined>(undefined);

export function AgentApiProvider({ onSignedOut, children }: { onSignedOut: () => void; children: ReactNode }) {
  return <SignedOutContext.Provider value={onSignedOut}>{children}</SignedOutContext.Provider>;
}

export type AgentRequest = <T>(path: string, options?: RequestOptions) => Promise<T>;

export function useAgentRequest(): AgentRequest {
  const onSignedOut = useContext(SignedOutContext);
  return useCallback<AgentRequest>(
    async <T,>(path: string, options?: RequestOptions) => {
      try {
        return await request<T>(path, options);
      } catch (error) {
        if (error instanceof AgentApiError && error.status === 401) onSignedOut?.();
        throw error;
      }
    },
    [onSignedOut],
  );
}
