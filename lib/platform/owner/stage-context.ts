// What the agent remembers about its owner, as the optional input of the two research stages that propose something for them to
// review (docs/platform/PERSONAL_LAYER.md, "Using memory when a skill is set up"): the interpret stage that reads their goal, and the
// synthesis stage that writes the manual and asks the questions.
//
// Memory changes proposals only. It is rendered as data (`renderOwnerContext` opens it with the line that says so), it is never
// an input of the classify stage or of `evaluate()`, and a stage cannot turn it into a destination: forwards still come only from
// the run's approved recipients or the evidence. The ids the block shows (memory entries and earlier skills) are frozen with the
// synthesis attempt, so the runner can refuse a question that says it remembered something the stage was never shown.
//
// Building it is best-effort. Research must not stop because the owner's context could not be read (the database blinked, one
// row is odd): the stage then runs without it, as it did before memory existed. The failure is logged by class and code.
import { log } from "../../log";
import type { Queryable } from "../db";
import { idsInOwnerContext, ownerContext, renderOwnerContext } from "./context";
import { failureFields } from "./turns";

export type InterpretOwnerContext = { owner?: string };
export type SynthesisOwnerContext = { owner?: string; memoryIds?: string[]; recallSkillIds?: string[] };

/** The owner block for the interpret stage, or nothing. The skill being set up is left out of "earlier skills". */
export async function interpretOwnerContext(db: Queryable, agentId: string, skillId: string): Promise<InterpretOwnerContext> {
  try {
    const text = renderOwnerContext(await ownerContext(db, agentId, { purpose: "interpret", excludeSkillId: skillId }), "interpret");
    return text === "" ? {} : { owner: text };
  } catch (error) {
    // The stage runs without it.
    log.warn("owner.context_unavailable", { stage: "interpret", skillId, ...failureFields(error) });
    return {};
  }
}

/** The owner block for the synthesis stage and the ids it shows (memory entries, earlier skills), or nothing. */
export async function synthesisOwnerContext(db: Queryable, agentId: string, skillId: string): Promise<SynthesisOwnerContext> {
  try {
    const text = renderOwnerContext(await ownerContext(db, agentId, { purpose: "synthesis", excludeSkillId: skillId }), "synthesis");
    if (text === "") return {};
    const { memoryIds, skillIds } = idsInOwnerContext(text);
    return { owner: text, memoryIds, recallSkillIds: skillIds };
  } catch (error) {
    // The stage runs without it.
    log.warn("owner.context_unavailable", { stage: "synthesis", skillId, ...failureFields(error) });
    return {};
  }
}
