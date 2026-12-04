'use agent';
// Follows taught instructions in a real browser. One instance per run: the instance id is the run id (the Steel session id),
// and the agent finds its run (task, trail, inputs, page) in the in-memory registry. If the run is not there (the server restarted),
// every tool throws "This run's browser is gone" and the prompt tells the model to stop.
import { useModel, useSkill, useTool, type AgentProps, type ThinkingLevel } from "@flue/runtime";
import { browserTools } from "../lib/browser-tools";
import { buildSystemPrompt, GONE_PROMPT } from "../lib/run-prompt";
import { controlTools } from "../lib/run-tools";
import { store } from "../lib/store";

export const RUNNER_MODEL = process.env.RUNNER_MODEL || "anthropic/claude-sonnet-5-5";
export const RUNNER_THINKING = (process.env.RUNNER_THINKING || "low") as ThinkingLevel;

export function Runner({ id }: AgentProps) {
  const run = store.runs.get(id);
  useModel(RUNNER_MODEL, { thinkingLevel: RUNNER_THINKING });
  // No sandbox or global skill directory: this render exposes exactly this run's teaching.
  if (run) useSkill(run.skill);
  // The tool set is the same on every render (tools are created once per run), so the provider's prompt cache keeps working.
  for (const tool of run ? (run.tools ??= [...browserTools(run), ...controlTools(run)]) : [...browserTools(undefined), ...controlTools(undefined)]) useTool(tool);
  return run ? (run.prompt ??= buildSystemPrompt(run)) : GONE_PROMPT;
}

// Pinned so bundling or renaming the function never changes the agent's identity.
Runner.agentName = "teach-runner";
// A crashed run cannot resume: its browser connection lives in memory. Fifteen minutes matches Steel's session limit.
Runner.durability = { maxAttempts: 1, timeoutMs: 15 * 60_000 };
