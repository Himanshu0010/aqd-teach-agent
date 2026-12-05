// The Evidence reviewer subagent: mounted only for an attempt whose frozen snapshot enables it, limited to the frozen
// packet, and dependent on the attachment still being current, both while the reviewer reads and when the stage commits.
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { isAttachmentStillCurrent, setAttachmentChecker, type AttachmentCheck } from "../lib/platform/attachment-check";
import { attachmentCheckerFor, setAttachmentChecker as setCheckerFromStages } from "../lib/platform/stages";
import { attachSubagent, attachmentSnapshot, updateAttachment } from "../lib/platform/subagents";
import { evidenceReviewer, EVIDENCE_REVIEWER_TEMPLATE_ID, reviewerAttachmentFor } from "../agents/platform/evidence-reviewer";
import { callTool, everythingIn, say, systemOf, toolResultsIn, toolsOf, type SeenContext } from "./fixtures/platform-stage-faux";
import { faux, skip, stopRuntime, withStages } from "./fixtures/platform-stage-harness";
import { evidenceItem, findings, manual, NO_ATTACHMENTS, researchInput, reviewerAttachment, seedStageJob, synthesisInput } from "./fixtures/platform-stage-inputs";

after(stopRuntime);
afterEach(() => setAttachmentChecker(null));

const parentTools = (context: SeenContext) => toolsOf(context).filter((name) => name !== "task");

/** A scripted research run in which the model delegates once to the reviewer and then records its findings. */
function scriptReviewerRun(seen: { parent: SeenContext[]; reviewer: SeenContext[] }, reviewerReads: string[]) {
  faux.setResponses([
    (context) => {
      seen.parent.push(context as SeenContext);
      return callTool("task", { agent: "evidence-reviewer", description: "Check the draft", prompt: "Check pattern invoices-to-finance against ev-1, ev-2 and ev-3." });
    },
    (context) => {
      seen.reviewer.push(context as SeenContext);
      return callTool("read_evidence", { ids: reviewerReads });
    },
    (context) => {
      seen.reviewer.push(context as SeenContext);
      return say("Contradictions: none found. Missing example types: no attachment example. Weak rules: none found.");
    },
    (context) => {
      seen.parent.push(context as SeenContext);
      return callTool("save_findings", findings());
    },
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// The roster

test("an attempt whose frozen snapshot enables the reviewer mounts it, and the reviewer runs and reads only the frozen packet", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    const attachment = reviewerAttachment("research");
    const checks: AttachmentCheck[] = [];
    setAttachmentChecker(async (check) => {
      checks.push(check);
      return true;
    });
    const seen = { parent: [] as SeenContext[], reviewer: [] as SeenContext[] };
    scriptReviewerRun(seen, ["ev-1", "ev-404"]);

    const result = await stages.researchBatch(researchInput(seed.scope, { attachments: { agentRevision: 3, attachments: [attachment] } }));
    assert.ok(result.ok, result.ok ? "" : result.detail);

    // The parent was offered exactly the result tool and the task tool, and the reviewer is on its roster.
    const first = seen.parent[0]!;
    assert.deepEqual(toolsOf(first), ["save_findings", "task"]);
    assert.match(systemOf(first), /Available Agents/);
    assert.match(systemOf(first), /evidence-reviewer/);
    assert.match(systemOf(first), /delegate exactly one check/);
    assert.ok(!systemOf(first).includes("None. No subagents"), "the roster is not empty");

    // The reviewer got its own world: read_evidence and nothing else, and no view of the parent's conversation.
    assert.equal(seen.reviewer.length, 2);
    assert.deepEqual(parentTools(seen.reviewer[0]!), ["read_evidence"]);
    assert.match(systemOf(seen.reviewer[0]!), /Evidence reviewer for a personal email assistant/);
    assert.ok(!everythingIn(seen.reviewer[0]!).includes("Stage: research one evidence batch"));

    // read_evidence returned the packet item and refused the id outside the packet.
    const read = toolResultsIn(seen.reviewer[1]!).join("\n");
    assert.match(read, /Please pay invoice ev-1 within thirty days/);
    assert.match(read, /"notInPacket":\["ev-404"\]/);
    assert.ok(!read.includes("ev-404\",\"threadKey"), "an id outside the packet returns no item");

    // The reviewer's answer reached the parent as the task result, and the checker was asked about the frozen attachment.
    assert.match(toolResultsIn(seen.parent[1]!).join("\n"), /Contradictions: none found/);
    assert.ok(checks.length >= 1);
    assert.deepEqual(checks[0], { agentId: seed.agentId, attachmentId: attachment.id, revision: attachment.revision, stage: "research" });
  });
});

test("an attempt without an enabled reviewer has an empty roster, so a task call for it fails and nothing runs", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    const seen: SeenContext[] = [];
    faux.setResponses([
      (context) => {
        seen.push(context as SeenContext);
        return callTool("task", { agent: "evidence-reviewer", description: "Check", prompt: "Check ev-1." });
      },
      (context) => {
        seen.push(context as SeenContext);
        return callTool("save_findings", findings());
      },
    ]);
    const callsBefore = faux.state.callCount;
    const result = await stages.researchBatch(researchInput(seed.scope));
    assert.ok(result.ok, result.ok ? "" : result.detail);

    assert.match(systemOf(seen[0]!), /None\. No subagents are currently declared/);
    assert.ok(!systemOf(seen[0]!).includes("delegate exactly one check"), "no reviewer paragraph either");
    const miss = toolResultsIn(seen[1]!).join("\n");
    assert.match(miss, /evidence-reviewer/);
    assert.match(miss, /not|unknown|no (?:such )?agent|available/i);
    assert.equal(faux.state.callCount - callsBefore, 2, "no child session ran");
  });
});

test("a reviewer attachment that covers only another stage, or another template version, is not mounted", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    const seen: SeenContext[] = [];
    faux.setResponses([
      (context) => {
        seen.push(context as SeenContext);
        return callTool("save_findings", findings());
      },
    ]);
    const attachments = { agentRevision: 1, attachments: [reviewerAttachment("synthesis"), reviewerAttachment("research", { templateVersion: 2 })] };
    const result = await stages.researchBatch(researchInput(seed.scope, { attachments }));
    assert.ok(result.ok);
    assert.match(systemOf(seen[0]!), /None\. No subagents are currently declared/);
  });
});

test("the synthesis agent mounts the reviewer too, and offers no tool besides the result tool and task", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const seen: SeenContext[] = [];
    faux.setResponses([
      (context) => {
        seen.push(context as SeenContext);
        return callTool("save_manual", manual());
      },
    ]);
    const result = await stages.synthesize(synthesisInput(seed.scope, { attachments: { agentRevision: 2, attachments: [reviewerAttachment("synthesis")] } }));
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.deepEqual(toolsOf(seen[0]!), ["save_manual", "task"]);
    assert.match(systemOf(seen[0]!), /evidence-reviewer/);
    assert.match(systemOf(seen[0]!), /reviewerNotes/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The attachment check while the reviewer reads

test("a revoked attachment makes read_evidence refuse, and the reviewer reports itself unavailable", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    setAttachmentChecker(async () => false);
    const seen = { parent: [] as SeenContext[], reviewer: [] as SeenContext[] };
    faux.setResponses([
      (context) => {
        seen.parent.push(context as SeenContext);
        return callTool("task", { agent: "evidence-reviewer", description: "Check", prompt: "Check ev-1." });
      },
      (context) => {
        seen.reviewer.push(context as SeenContext);
        return callTool("read_evidence", { ids: ["ev-1"] });
      },
      (context) => {
        seen.reviewer.push(context as SeenContext);
        return say("Reviewer unavailable. The attachment is no longer enabled.");
      },
      (context) => {
        seen.parent.push(context as SeenContext);
        return callTool("save_findings", findings());
      },
    ]);
    const result = await stages.researchBatch(researchInput(seed.scope, { attachments: { agentRevision: 1, attachments: [reviewerAttachment("research")] } }));
    assert.ok(result.ok, result.ok ? "" : result.detail);

    const refusal = toolResultsIn(seen.reviewer[1]!).join("\n");
    assert.match(refusal, /no longer enabled/);
    assert.ok(!refusal.includes("Please pay invoice"), "no evidence is returned once the attachment is revoked");
    assert.match(toolResultsIn(seen.parent[1]!).join("\n"), /Reviewer unavailable/);
  });
});

test("with no checker registered the reviewer is denied", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.evidence");
    setAttachmentChecker(null);
    const seen: SeenContext[] = [];
    faux.setResponses([
      () => callTool("task", { agent: "evidence-reviewer", description: "Check", prompt: "Check ev-1." }),
      () => callTool("read_evidence", { ids: ["ev-1"] }),
      (context) => {
        seen.push(context as SeenContext);
        return say("Reviewer unavailable.");
      },
      () => callTool("save_findings", findings()),
    ]);
    const result = await stages.researchBatch(researchInput(seed.scope, { attachments: { agentRevision: 1, attachments: [reviewerAttachment("research")] } }));
    assert.ok(result.ok);
    assert.match(toolResultsIn(seen[0]!).join("\n"), /no longer enabled/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Reviewer notes at commit time

const NOTES = "Rule invoice-to-finance rests on two examples; no attachment example exists.";

test("reviewer notes are kept when the frozen attachment is still current at commit", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const attachment = await attachSubagent(pool, seed.agentId, { templateId: EVIDENCE_REVIEWER_TEMPLATE_ID, displayName: "Reviewer", allowedStages: ["synthesis"], skillIds: null }, "owner:test");
    setCheckerFromStages(attachmentCheckerFor(pool));
    const snapshot = await attachmentSnapshot(pool, seed.agentId, { stage: "synthesis", skillId: seed.skillId });
    assert.equal(snapshot.attachments[0]?.id, attachment.id);

    faux.setResponses([callTool("save_manual", manual({ reviewerNotes: NOTES }))]);
    const result = await stages.synthesize(synthesisInput(seed.scope, { attachments: snapshot }));
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.equal(result.value.reviewerNotes, NOTES);
  });
});

test("reviewer notes are dropped when the attachment is disabled after the attempt froze, and the rest of the manual is kept", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const attachment = await attachSubagent(pool, seed.agentId, { templateId: EVIDENCE_REVIEWER_TEMPLATE_ID, displayName: "Reviewer", allowedStages: ["synthesis"], skillIds: null }, "owner:test");
    setCheckerFromStages(attachmentCheckerFor(pool));
    const snapshot = await attachmentSnapshot(pool, seed.agentId, { stage: "synthesis", skillId: seed.skillId });

    faux.setResponses([
      async () => {
        // The owner switches the reviewer off while the model is still working.
        await updateAttachment(pool, seed.agentId, attachment.id, { enabled: false }, "owner:test");
        return callTool("save_manual", manual({ reviewerNotes: NOTES }));
      },
    ]);
    const result = await stages.synthesize(synthesisInput(seed.scope, { attachments: snapshot }));
    assert.ok(result.ok, result.ok ? "" : result.detail);
    assert.equal(result.value.reviewerNotes, undefined);
    assert.equal(result.value.rules.length, manual().rules.length);
    const stored = (await pool.query("select result from stage_attempts where id = $1", [result.attemptId])).rows[0].result;
    assert.ok(!("reviewerNotes" in stored), "the stored result has no reviewer notes either");
  });
});

test("reviewer notes are dropped when no reviewer was ever frozen into the attempt", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    setAttachmentChecker(async () => true);
    faux.setResponses([callTool("save_manual", manual({ reviewerNotes: NOTES }))]);
    const result = await stages.synthesize(synthesisInput(seed.scope, { attachments: NO_ATTACHMENTS }));
    assert.ok(result.ok);
    assert.equal(result.value.reviewerNotes, undefined);
  });
});

test("reviewer notes are dropped when the checker is missing or fails", { skip }, async () => {
  await withStages(async (stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const input = synthesisInput(seed.scope, { attachments: { agentRevision: 1, attachments: [reviewerAttachment("synthesis")] } });
    setAttachmentChecker(async () => {
      throw new Error("database unavailable");
    });
    faux.setResponses([callTool("save_manual", manual({ reviewerNotes: NOTES }))]);
    const result = await stages.synthesize(input);
    assert.ok(result.ok);
    assert.equal(result.value.reviewerNotes, undefined);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Pieces

test("attachmentCheckerFor asks PostgreSQL about the exact attachment, agent, revision and stage", { skip }, async () => {
  await withStages(async (_stages, pool) => {
    const seed = await seedStageJob(pool, "research.synthesize");
    const other = await seedStageJob(pool, "research.synthesize");
    const attachment = await attachSubagent(pool, seed.agentId, { templateId: EVIDENCE_REVIEWER_TEMPLATE_ID, displayName: "Reviewer", allowedStages: ["synthesis"], skillIds: null }, "owner:test");
    const check = attachmentCheckerFor(pool);
    const probe = { agentId: seed.agentId, attachmentId: attachment.id, revision: attachment.revision, stage: "synthesis" as const };
    assert.equal(await check(probe), true);
    assert.equal(await check({ ...probe, agentId: other.agentId }), false, "another agent's attachment id means nothing");
    assert.equal(await check({ ...probe, stage: "research" }), false, "the attachment does not cover research");
    assert.equal(await check({ ...probe, revision: attachment.revision + 1 }), false, "a stale revision is not current");
    await updateAttachment(pool, seed.agentId, attachment.id, { enabled: false }, "owner:test");
    assert.equal(await check(probe), false);
  });
});

test("the attachment check is denied until a checker is registered, and a throwing checker denies", async () => {
  const probe: AttachmentCheck = { agentId: "a", attachmentId: "b", revision: 1, stage: "research" };
  setAttachmentChecker(null);
  assert.equal(await isAttachmentStillCurrent(probe), false);
  setAttachmentChecker(async (check) => check.attachmentId === "b");
  assert.equal(await isAttachmentStillCurrent(probe), true);
  assert.equal(await isAttachmentStillCurrent({ ...probe, attachmentId: "c" }), false);
  setAttachmentChecker(async () => "yes" as unknown as boolean);
  assert.equal(await isAttachmentStillCurrent(probe), false, "only a real true grants it");
  setAttachmentChecker(async () => {
    throw new Error("boom");
  });
  assert.equal(await isAttachmentStillCurrent(probe), false);
  assert.equal(setCheckerFromStages, setAttachmentChecker, "stages.ts re-exports the same function");
});

test("reviewerAttachmentFor finds only an evidence-reviewer v1 attachment that covers the stage", () => {
  const research = reviewerAttachment("research");
  const both = reviewerAttachment("both");
  const snapshot = { agentRevision: 4, attachments: [reviewerAttachment("synthesis"), { ...reviewerAttachment("research"), templateId: "other" }, research, both] };
  assert.equal(reviewerAttachmentFor("research", snapshot), research);
  assert.equal(reviewerAttachmentFor("synthesis", snapshot)?.stages.includes("synthesis"), true);
  assert.equal(reviewerAttachmentFor("research", NO_ATTACHMENTS), undefined);
  assert.equal(reviewerAttachmentFor("research", { agentRevision: 0, attachments: [reviewerAttachment("research", { templateVersion: 2 })] }), undefined);
});

test("evidenceReviewer builds a frozen subagent definition named for its template", () => {
  const definition = evidenceReviewer({ agentId: "a", stage: "research", attachment: { id: "x", revision: 1 }, evidence: [evidenceItem("ev-1")] });
  assert.equal(definition.name, "evidence-reviewer");
  assert.match(definition.description, /contradictions, missing example types, and weak rules/);
  assert.equal(typeof definition.agent, "function");
  assert.ok(Object.isFrozen(definition));
});
