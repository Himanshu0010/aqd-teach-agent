// The process-level answer to "is this subagent attachment still enabled?", asked by platform agent tools at call time
// and by the stage runner at commit time (docs/platform/ARCHITECTURE.md, "Evidence reviewer subagent").
//
// Agent code runs inside the Flue runtime and holds no database handle, so the worker registers one function here when
// it boots (`setAttachmentChecker`, usually built by `attachmentCheckerFor` in stages.ts). It lives in its own module so
// agents/platform/* and lib/platform/stages.ts can both use it without importing each other.
import type { SubagentStageName } from "./contracts";

export type AttachmentCheck = {
  /** The personal agent the attachment must belong to. */
  agentId: string;
  attachmentId: string;
  /** The attachment revision the stage attempt froze. */
  revision: number;
  stage: SubagentStageName;
};

export type AttachmentChecker = (check: AttachmentCheck) => Promise<boolean>;

// On globalThis so a second copy of this module (a bundler or a hot reload) still sees the checker the worker set.
const g = globalThis as typeof globalThis & { __aqdAttachmentChecker?: AttachmentChecker | null };

/** Registers the checker for this process; `null` removes it (and every later check is denied). */
export function setAttachmentChecker(checker: AttachmentChecker | null): void {
  g.__aqdAttachmentChecker = checker;
}

/**
 * Whether the attachment is still enabled at the frozen revision. Denies when no checker is registered and when the
 * checker throws, so a missing or failing dependency can only remove a capability, never grant one.
 */
export async function isAttachmentStillCurrent(check: AttachmentCheck): Promise<boolean> {
  const checker = g.__aqdAttachmentChecker;
  if (!checker) return false;
  try {
    return (await checker(check)) === true;
  } catch {
    return false;
  }
}
