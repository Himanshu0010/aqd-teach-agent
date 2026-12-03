// Shared by scripts/e2e.ts and scripts/run.ts: start a run through lib/runs.ts, print its log as it grows, and let a callback answer for the person.
import { answer, approve, getRunView, startRun, stopRun } from "../lib/runs";
import type { RunEvent, RunView } from "../lib/types";
import { FINISHED } from "../lib/types";

const time = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

export function formatEvent(e: RunEvent, startedAt: number): string {
  const mark = e.ok ? " " : "!";
  return `${time(e.at - startedAt)} ${mark} ${e.kind.padEnd(8)} ${e.tool.padEnd(18)} ${e.text}${e.detail ? `\n${" ".repeat(32)}-> ${e.detail}` : ""}`;
}

export type Responder = (view: RunView) => Promise<void> | void;

/** Start a run and follow it to the end. `respond` is called whenever the run waits for approval or a person. */
export async function driveRun(
  start: Parameters<typeof startRun>[0],
  respond: Responder,
  { timeoutMs = 14 * 60_000, onStarted }: { timeoutMs?: number; onStarted?: (runId: string) => void } = {},
): Promise<RunView> {
  const first = await startRun(start);
  onStarted?.(first.id);
  console.log(`run ${first.id}  model ${first.model}`);
  console.log(`watch it: ${first.viewerUrl}\n`);
  let printed = 0;
  let waitingKey = "";
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const view = (await getRunView(first.id))!;
    for (const e of view.events.slice(printed)) console.log(formatEvent(e, view.startedAt));
    printed = view.events.length;
    if (FINISHED.includes(view.status)) return view;
    if (Date.now() > deadline) {
      console.log("script timeout: stopping the run");
      return (await stopRun(first.id))!;
    }
    const key = view.waiting ? `${view.waiting.kind}:${view.events.length}` : "";
    if (view.waiting && key !== waitingKey) {
      waitingKey = key;
      await respond(view);
    }
    await new Promise((r) => setTimeout(r, 700));
  }
}

export { answer, approve };
