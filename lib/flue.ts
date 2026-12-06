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
import { removeFlueStore } from "./platform/flue-store";
import { RUNS_DIR } from "./store";

/** Every agent the runtime serves: the instruction compiler and the LLM runner. */
export const AGENTS: Agent[] = [Compiler, Runner, SkillSelector];

type FlueState = { boot?: Promise<unknown>; agents?: Map<string, Agent> };
const g = globalThis as typeof globalThis & { __aqdFlue?: FlueState };
const state: FlueState = (g.__aqdFlue ??= {});

/** The old default journal, which nothing opens now unless `FLUE_DB` names it. */
const OLD_JOURNAL = () => path.join(RUNS_DIR, "flue.db");

/**
 * Where this runtime keeps its conversations: `FLUE_DB`, else memory. Memory, because nothing here is ever resumed (a run cannot be
 * resumed after a restart, and a compile or a skill selection is one call that is read at once), and because every WhatsApp chat turn
 * goes through this runtime with the owner's profile, memory, rolling summary and message in it. A file would keep all of that
 * with nothing to rotate it and no way for the owner's forget to reach it (docs/platform/PERSONAL_LAYER.md, Integration item 13).
 */
export function legacyFlueDb(): string {
  return process.env.FLUE_DB || ":memory:";
}

/** Boot the runtime once per process; every caller awaits the same promise. */
export function ensureFlue(): Promise<void> {
  state.boot ??= (async () => {
    await mkdir(RUNS_DIR, { recursive: true });
    // Keep the very functions given to start() (registration may be by identity).
    state.agents = new Map(AGENTS.map((a) => [(a as Agent & { agentName?: string }).agentName ?? a.name, a]));
    // An earlier build kept every conversation in runs/flue.db, the owner's words included, and nothing ever deleted it. Nothing in it is
    // needed (see legacyFlueDb), so when this runtime no longer uses it, it goes, with its -wal and -shm. Failing to delete is no reason to not boot.
    if (!process.env.FLUE_DB) {
      await removeFlueStore(OLD_JOURNAL()).catch((error) => {
        console.warn(`The old Flue journal could not be deleted: ${error instanceof Error ? error.name : "Error"}${typeof (error as { code?: unknown }).code === "string" ? ` ${(error as { code: string }).code}` : ""}.`);
      });
    }
    // FLUE_DB overrides the database path. Scripts use ":memory:" so they never fight the dev server over the SQLite file.
    await start({ agents: AGENTS, db: sqlite(legacyFlueDb()) });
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
