// The Flue runtime, booted once inside this Node process (the Next.js server, or a script run with tsx).
//
// start() throws if it is called twice in one process, and `next dev` can load lib/ in several route
// bundles. So the boot promise and the exact agent functions passed to start() live on globalThis, and
// everything that dispatches uses those same references.
import { start, sqlite } from "@flue/runtime/node";
import type { Agent } from "@flue/runtime";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { Compiler } from "../agents/compiler";
import { Runner } from "../agents/runner";
import { SkillSelector } from "../agents/skill-selector";
import { RUNS_DIR } from "./store";

/** Every agent the runtime serves: the instruction compiler and the LLM runner. */
export const AGENTS: Agent[] = [Compiler, Runner, SkillSelector];

type FlueState = { boot?: Promise<unknown>; agents?: Map<string, Agent> };
const g = globalThis as typeof globalThis & { __aqdFlue?: FlueState };
const state: FlueState = (g.__aqdFlue ??= {});

/** Boot the runtime once per process; every caller awaits the same promise. */
export function ensureFlue(): Promise<void> {
  state.boot ??= (async () => {
    await mkdir(RUNS_DIR, { recursive: true });
    // Keep the very functions given to start() (registration may be by identity).
    state.agents = new Map(AGENTS.map((a) => [(a as Agent & { agentName?: string }).agentName ?? a.name, a]));
    // FLUE_DB overrides the database path. Scripts use ":memory:" so they never fight the dev server over the SQLite file.
    await start({ agents: AGENTS, db: sqlite(process.env.FLUE_DB || path.join(RUNS_DIR, "flue.db")) });
  })().catch((e) => {
    state.boot = undefined; // let a later call try again
    throw e;
  });
  return state.boot as Promise<void>;
}

/** The agent registered under `name` (its pinned agentName), as passed to start(). Call ensureFlue() first. */
export function registeredAgent(name: string): Agent {
  const agent = state.agents?.get(name);
  if (!agent) throw new Error(`Flue agent "${name}" is not registered. Registered: ${[...(state.agents?.keys() ?? [])].join(", ") || "none"}`);
  return agent;
}
