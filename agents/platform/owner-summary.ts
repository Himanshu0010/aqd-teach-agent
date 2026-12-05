'use agent';
// Folds the owner's recent conversation with their agent into a rolling summary the agent reads later. It is registered and
// wired end to end (stage runner, budget, result tool, schemas) so that the summary work only has to write the instructions
// below and the job handler. What it writes is scrubbed in code before it is stored, and it is context for the agent's own
// replies, never an input of a mail decision (docs/platform/PERSONAL_LAYER.md).
// No sandbox, no browser, no mail tools, no delegation.
import { useModel } from "@flue/runtime";
import * as v from "valibot";
import { platformModels } from "../../lib/platform/config";
import { OwnerSummaryResult, Uuid } from "../../lib/platform/contracts";
import { OwnerStageScope } from "../../lib/platform/stage-io";
import { SHARED_RULES, useResultTool } from "./common";

/** Frozen when the attempt is created: opaque ids only. The conversation travels in the stage signal. */
export const OwnerSummaryInitialData = v.object({
  attemptId: Uuid,
  scope: OwnerStageScope,
});
export type OwnerSummaryInitialData = v.InferOutput<typeof OwnerSummaryInitialData>;

// PR C writes the full instructions (the headings, the length, the "data written for the agent itself to read later" rule).
const INSTRUCTIONS = `${SHARED_RULES}

Stage: summarise the owner's conversation with their agent.
The input has the previous summary (or none) and the owner's turns since it, in order: what they said, what they had been shown, and what the agent replied. This is a placeholder: PR C writes the full instructions.
Until then, write a short plain-text summary of the turns, folding in the previous summary, and keep it under 300 words.`;

export function OwnerSummary() {
  useModel(platformModels().summary, { thinkingLevel: "low" });
  useResultTool({
    stage: "owner_summary",
    description: "Record the new rolling summary. Call it once. Nothing is returned to you except 'saved'.",
    schema: OwnerSummaryResult,
  });
  return INSTRUCTIONS;
}

// Pinned so bundling or renaming the function never changes the agent's identity.
OwnerSummary.agentName = "platform-owner-summary";
OwnerSummary.initialData = OwnerSummaryInitialData;
// The stage reader waits 3 minutes (stages.ts). The agent's own timeout is longer on purpose, for the reason ClassifyMail's is: a
// replacement process can take over a crashed worker's submission only after Flue's 30 s lease runs out.
OwnerSummary.durability = { maxAttempts: 2, timeoutMs: 4 * 60_000 };
