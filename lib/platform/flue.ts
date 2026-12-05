// The platform's Flue runtime, booted once inside the platform worker process (docs/platform/ARCHITECTURE.md,
// "Processes"). It has its own agents and its own SQLite file (`PLATFORM_FLUE_DB`), separate from the legacy runtime in
// lib/flue.ts.
//
// Flue allows one runtime per process, so this module must only ever be imported by the worker and its scripts and
// tests, never by anything under app/ and never by lib/flue.ts. start() throws if it is called twice, and the boot
// promise and the exact agent functions passed to it live on globalThis so a second copy of this module (a bundler or a
// hot reload) still shares them.
import type { Agent } from "@flue/runtime";
import { sqlite, start } from "@flue/runtime/node";
import { ClassifyMail } from "../../agents/platform/classify-mail";
import { PLATFORM_AGENT_NAMES, type PlatformAgentName } from "../../agents/platform/common";
import { InterpretGoal } from "../../agents/platform/interpret-goal";
import { ResearchEvidence } from "../../agents/platform/research-evidence";
import { SynthesizeManual } from "../../agents/platform/synthesize-manual";
import { platformFlueDb } from "./config";

export { PLATFORM_AGENT_NAMES, type PlatformAgentName };

/** Every agent the platform runtime serves, in a fixed order. */
export const PLATFORM_AGENTS: readonly Agent[] = Object.freeze([InterpretGoal, ResearchEvidence, SynthesizeManual, ClassifyMail]);

type FlueHandle = { stop(): Promise<void> };
type FlueState = { boot?: Promise<void>; flue?: FlueHandle; agents?: Map<string, Agent> };
const g = globalThis as typeof globalThis & { __aqdPlatformFlue?: FlueState };
const state: FlueState = (g.__aqdPlatformFlue ??= {});

const nameOf = (agent: Agent): string => (agent as Agent & { agentName?: string }).agentName ?? agent.name;

/**
 * Boots the platform runtime once per process; every caller awaits the same promise. A failed boot is forgotten, so a
 * later call tries again. The database path is read when the boot starts.
 */
export function startPlatformFlue(): Promise<void> {
  state.boot ??= (async () => {
    // Keep the very functions given to start(): registration is by identity.
    const agents = new Map(PLATFORM_AGENTS.map((agent) => [nameOf(agent), agent] as const));
    state.flue = await start({ agents: [...PLATFORM_AGENTS], db: sqlite(platformFlueDb()) });
    state.agents = agents;
  })().catch((error) => {
    state.boot = undefined;
    state.flue = undefined;
    state.agents = undefined;
    throw error;
  });
  return state.boot;
}

/** The registered agent with this pinned name, as passed to start(). Call startPlatformFlue() first. */
export function platformAgent(name: PlatformAgentName): Agent {
  const agent = state.agents?.get(name);
  if (!agent) {
    throw new Error(
      state.agents
        ? `Platform Flue agent "${name}" is not registered. Registered: ${[...state.agents.keys()].join(", ")}`
        : "The platform Flue runtime is not started. Call startPlatformFlue() first.",
    );
  }
  return agent;
}

/** Drains in-flight work and disconnects persistence, so a script or test process can exit. A later start boots afresh. */
export async function stopPlatformFlue(): Promise<void> {
  const flue = state.flue;
  const boot = state.boot;
  if (!boot) return;
  try {
    await boot;
  } catch {
    return; // Nothing started.
  }
  state.boot = undefined;
  state.flue = undefined;
  state.agents = undefined;
  await flue?.stop();
}
