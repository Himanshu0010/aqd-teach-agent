'use agent';
// Reads one thing the owner said and records what is worth remembering for later: lasting preferences, durable facts about
// their work, and profile values. It is registered and wired end to end (stage runner, budget, result tool, schemas) so that
// the memory work only has to write the instructions below and the job handler. Everything it returns is gated in code
// before anything is saved, and none of it is ever an input of a mail decision (docs/platform/PERSONAL_LAYER.md).
// No sandbox, no browser, no mail tools, no delegation.
import { useModel } from "@flue/runtime";
import * as v from "valibot";
import { platformModels } from "../../lib/platform/config";
import { MemoryReviewResult, Uuid } from "../../lib/platform/contracts";
import { OwnerStageScope } from "../../lib/platform/stage-io";
import { SHARED_RULES, useResultTool } from "./common";

/** Frozen when the attempt is created: opaque ids only. The owner's words travel in the stage signal. */
export const MemoryReviewInitialData = v.object({
  attemptId: Uuid,
  scope: OwnerStageScope,
  turnId: Uuid,
});
export type MemoryReviewInitialData = v.InferOutput<typeof MemoryReviewInitialData>;

// PR B writes the full instructions (what is worth remembering, how to supersede, why empty is the usual answer).
const INSTRUCTIONS = `${SHARED_RULES}

Stage: review what the owner said for anything to remember.
The input has one turn: the owner's own words (ownerText), what they had been shown at the time (contextText, which is not their words), the title of the skill it was about, the memory already held (with ids) and their profile. This is a placeholder: PR B writes the full instructions.
Until then, return empty preferences, notes and profile arrays: saving nothing is always acceptable.`;

export function MemoryReview() {
  useModel(platformModels().memory, { thinkingLevel: "low" });
  useResultTool({
    stage: "memory_review",
    description: "Record what is worth remembering from this turn. Call it once. Empty arrays are the usual answer. Nothing is returned to you except 'saved'.",
    schema: MemoryReviewResult,
  });
  return INSTRUCTIONS;
}

// Pinned so bundling or renaming the function never changes the agent's identity.
MemoryReview.agentName = "platform-memory-review";
MemoryReview.initialData = MemoryReviewInitialData;
// The stage reader waits 90 s (stages.ts). The agent's own timeout is longer on purpose, for the reason ClassifyMail's is: a
// replacement process can take over a crashed worker's submission only after Flue's 30 s lease runs out.
MemoryReview.durability = { maxAttempts: 2, timeoutMs: 2 * 60_000 };
