// The platform's Flue runtime, booted once inside the platform worker process (docs/platform/ARCHITECTURE.md,
// "Processes"). It has its own agents and its own SQLite file (`PLATFORM_FLUE_DB`), separate from the legacy runtime in
// lib/flue.ts.
//
// Flue allows one runtime per process, so this module must only ever be imported by the worker and its scripts and
// tests, never by anything under app/ and never by lib/flue.ts. start() throws if it is called twice, and the boot
// promise and the exact agent functions passed to it live on globalThis so a second copy of this module (a bundler or a
// hot reload) still shares them.
import { observe, type Agent } from "@flue/runtime";
import { sqlite, start } from "@flue/runtime/node";
import { ClassifyMail } from "../../agents/platform/classify-mail";
import { PLATFORM_AGENT_NAMES, type PlatformAgentName } from "../../agents/platform/common";
import { InterpretGoal } from "../../agents/platform/interpret-goal";
import { MemoryReview } from "../../agents/platform/memory-review";
import { OwnerSummary } from "../../agents/platform/owner-summary";
import { ResearchEvidence } from "../../agents/platform/research-evidence";
import { SynthesizeManual } from "../../agents/platform/synthesize-manual";
import { platformFlueDb } from "./config";
import { markFlueStore, removeFlueStore, restrictFlueStore } from "./flue-store";

export { PLATFORM_AGENT_NAMES, type PlatformAgentName };

/** Every agent the platform runtime serves, in a fixed order. */
export const PLATFORM_AGENTS: readonly Agent[] = Object.freeze([InterpretGoal, ResearchEvidence, SynthesizeManual, ClassifyMail, MemoryReview, OwnerSummary]);

/** What the model used for one stage attempt. Numbers only: never a prompt, a reply or any mail content. */
export type StageUsage = {
  /** Model calls made. */
  turns: number;
  /** Model calls that failed or were aborted. */
  failedTurns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  /** Estimated cost in US dollars, from the model catalogue's rates. */
  cost: number;
  /** Time spent in model calls, in milliseconds. */
  modelMs: number;
};

const MAX_TRACKED_INSTANCES = 1000;
const usageByInstance = new Map<string, StageUsage>();
/** The model an instance's last call went to (`anthropic/claude-sonnet-5-5`), for the stage's log line; never stored with the usage. */
const modelByInstance = new Map<string, string>();
const MODEL_ID = /^[A-Za-z0-9_.:/@-]{1,120}$/;
const emptyUsage = (): StageUsage => ({ turns: 0, failedTurns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, modelMs: 0 });

const finite = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** Adds one completed model call to the instance's running total. Only leaf `turn` events are summed, never their roll-ups. */
function noteTurn(
  instanceId: string,
  turn: {
    durationMs?: unknown;
    isError?: unknown;
    request?: { providerId?: unknown; requestedModel?: unknown };
    response?: { usage?: Record<string, unknown> & { cost?: { total?: unknown } } };
  },
): void {
  let total = usageByInstance.get(instanceId);
  if (total === undefined) {
    if (usageByInstance.size >= MAX_TRACKED_INSTANCES) {
      const oldest = usageByInstance.keys().next().value!; // The oldest, whose attempt never reported back.
      usageByInstance.delete(oldest);
      modelByInstance.delete(oldest);
    }
    total = emptyUsage();
    usageByInstance.set(instanceId, total);
  }
  const { providerId, requestedModel } = turn.request ?? {};
  if (typeof requestedModel === "string") {
    const model = typeof providerId === "string" && !requestedModel.startsWith(`${providerId}/`) ? `${providerId}/${requestedModel}` : requestedModel;
    if (MODEL_ID.test(model)) modelByInstance.set(instanceId, model);
  }
  const usage = turn.response?.usage;
  total.turns += 1;
  if (turn.isError === true) total.failedTurns += 1;
  total.modelMs += finite(turn.durationMs);
  total.input += finite(usage?.input);
  total.output += finite(usage?.output);
  total.cacheRead += finite(usage?.cacheRead);
  total.cacheWrite += finite(usage?.cacheWrite);
  total.totalTokens += finite(usage?.totalTokens);
  total.cost += finite(usage?.cost?.total);
}

/** The usage of one stage attempt's Flue instance so far in this process; undefined when the instance made no model call here. */
export function stageUsage(instanceId: string): StageUsage | undefined {
  const total = usageByInstance.get(instanceId);
  return total === undefined ? undefined : { ...total, cost: Math.round(total.cost * 1e6) / 1e6 };
}

/** The model the instance's last call in this process went to; undefined when it made none here. */
export function stageModel(instanceId: string): string | undefined {
  return modelByInstance.get(instanceId);
}

/** Forgets an instance once its attempt is over. */
export function forgetStageUsage(instanceId: string): void {
  usageByInstance.delete(instanceId);
  modelByInstance.delete(instanceId);
}

type FlueHandle = { stop(): Promise<void> };
type FlueState = { boot?: Promise<void>; flue?: FlueHandle; agents?: Map<string, Agent>; rotation?: Promise<string[]>; observing?: boolean };
const g = globalThis as typeof globalThis & { __aqdPlatformFlue?: FlueState };
const state: FlueState = (g.__aqdPlatformFlue ??= {});

const nameOf = (agent: Agent): string => (agent as Agent & { agentName?: string }).agentName ?? agent.name;

/**
 * Boots the platform runtime once per process; every caller awaits the same promise. A failed boot is forgotten, so a
 * later call tries again. The database path is read when the boot starts.
 */
export function startPlatformFlue(): Promise<void> {
  // A rotation is deleting the journal: wait for it, so nothing boots on the file that is about to go.
  if (state.rotation) return state.rotation.then(() => startPlatformFlue());
  state.boot ??= (async () => {
    // Count what the model uses, per stage instance, once per process. The subscriber only adds numbers up and stays cheap.
    if (!state.observing) {
      state.observing = true;
      observe((event) => {
        if (event.type !== "turn" || event.purpose !== "agent" || event.instanceId === undefined) return;
        noteTurn(event.instanceId, event as Parameters<typeof noteTurn>[1]);
      });
    }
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

/**
 * Retention for the Flue journal: stops the runtime (which lets work in flight finish), deletes the SQLite file and its side
 * files, and boots a fresh runtime on a new, empty file with owner-only permissions. Stage attempts that were still open
 * lose their Flue instance and fail once; the job's next attempt starts a new one, so nothing is lost but one model call.
 * Another caller of startPlatformFlue() during a rotation waits for it. Returns the files removed. An in-memory journal
 * has nothing on disk, so there is nothing to rotate.
 */
export function rotatePlatformFlue(now: Date = new Date()): Promise<string[]> {
  const dbPath = platformFlueDb();
  if (dbPath === ":memory:") return Promise.resolve([]);
  state.rotation ??= (async () => {
    await stopPlatformFlue();
    const removed = await removeFlueStore(dbPath);
    await markFlueStore(dbPath, now, { replace: true });
    return removed;
  })().finally(() => {
    state.rotation = undefined;
  });
  const rotation = state.rotation;
  return rotation.then(async (removed) => {
    await startPlatformFlue();
    await restrictFlueStore(dbPath);
    return removed;
  });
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
