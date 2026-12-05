import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { AgentNotFoundError, getAgent, type PersonalAgent } from "../lib/platform/agents";
import {
  attachmentSnapshot,
  attachSubagent,
  AttachmentNotFoundError,
  isAttachmentCurrent,
  listAttachments,
  listTemplates,
  removeAttachment,
  SUBAGENT_TEMPLATES,
  SubagentConflictError,
  SubagentValidationError,
  updateAttachment,
} from "../lib/platform/subagents";
import { createEmailSkill } from "../lib/platform/skills";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const ACTOR = "owner:test";

const attach = (pool: pg.Pool, agent: PersonalAgent, overrides: Record<string, unknown> = {}) =>
  attachSubagent(pool, agent.id, { templateId: "evidence-reviewer", displayName: "Reviewer", allowedStages: ["research", "synthesis"], ...overrides } as never, ACTOR);

const revisionOf = async (pool: pg.Pool, agent: PersonalAgent) => (await getAgent(pool, agent.id))!.revision;
const skillOf = (pool: pg.Pool, agent: PersonalAgent) => createEmailSkill(pool, agent.id, { title: "Invoices", goal: "Route invoices." }, ACTOR);
const countOf = async (pool: pg.Pool, table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number;

// ---------------------------------------------------------------------------------------------------------------
// Templates

test("the template registry offers the evidence reviewer and cannot be modified", () => {
  const templates = listTemplates();
  assert.equal(templates, SUBAGENT_TEMPLATES);
  assert.equal(templates.length, 1);
  const [reviewer] = templates;
  assert.equal(reviewer!.id, "evidence-reviewer");
  assert.equal(reviewer!.version, 1);
  assert.equal(reviewer!.name, "Evidence reviewer");
  assert.match(reviewer!.description, /contradictions, missing example types, and weak rules during research/);
  assert.deepEqual(reviewer!.capabilities, ["read_evidence"]);
  assert.deepEqual(reviewer!.allowedStages, ["research", "synthesis"]);
  assert.deepEqual(reviewer!.defaultScope, { evidence: "cited_by_rules" });

  assert.ok(Object.isFrozen(templates) && Object.isFrozen(reviewer) && Object.isFrozen(reviewer!.capabilities) && Object.isFrozen(reviewer!.allowedStages));
  assert.throws(() => (templates as unknown as unknown[]).push({}), TypeError);
  assert.throws(() => ((reviewer as { name: string }).name = "x"), TypeError);
});

// ---------------------------------------------------------------------------------------------------------------
// attachSubagent and listAttachments

test("attachSubagent creates an enabled attachment, bumps the agent revision, and audits", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await skillOf(pool, agent);
    const attachment = await attach(pool, agent, { displayName: "  Careful reviewer ", skillIds: [skill.id] });
    assert.equal(attachment.agentId, agent.id);
    assert.equal(attachment.templateId, "evidence-reviewer");
    assert.equal(attachment.templateVersion, 1);
    assert.equal(attachment.displayName, "Careful reviewer");
    assert.deepEqual(attachment.allowedStages, ["research", "synthesis"]);
    assert.deepEqual(attachment.scope, { evidence: "cited_by_rules" });
    assert.deepEqual(attachment.skillIds, [skill.id]);
    assert.equal(attachment.enabled, true);
    assert.equal(attachment.revision, 1);
    assert.equal(attachment.removedAt, null);

    assert.equal(await revisionOf(pool, agent), 1);
    const revisions = await pool.query("select revision, change, actor from agent_revisions where agent_id = $1", [agent.id]);
    assert.deepEqual(revisions.rows, [{ revision: 1, change: { kind: "subagent.attach", attachmentId: attachment.id, templateId: "evidence-reviewer" }, actor: ACTOR }]);
    const events = await pool.query("select operation, target, actor from audit_events where agent_id = $1 and operation like 'subagent.%'", [agent.id]);
    assert.deepEqual(events.rows, [{ operation: "subagent.attach", target: attachment.id, actor: ACTOR }]);
    assert.deepEqual(await listAttachments(pool, agent.id), [attachment]);
  });
});

test("attachSubagent defaults to every skill and accepts a stage subset", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const attachment = await attach(pool, agent, { allowedStages: ["research"] });
    assert.equal(attachment.skillIds, null);
    assert.deepEqual(attachment.allowedStages, ["research"]);
  });
});

test("attachSubagent rejects an unknown template, unsupported stages, and invalid input without side effects", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await assert.rejects(attach(pool, agent, { templateId: "general-purpose" }), (error) => error instanceof SubagentValidationError && /Unknown subagent template "general-purpose"/.test(error.message));
    await assert.rejects(attach(pool, agent, { allowedStages: ["research", "classify"] }), (error) => error instanceof SubagentValidationError && /cannot run in classify; it supports research, synthesis/.test(error.message));
    await assert.rejects(attach(pool, agent, { allowedStages: [] }), /Invalid length/);
    await assert.rejects(attach(pool, agent, { displayName: " " }), /Invalid length/);
    assert.equal(await countOf(pool, "subagent_attachments"), 0);
    assert.equal(await revisionOf(pool, agent), 0);
    assert.equal(await countOf(pool, "audit_events"), 0);
  });
});

test("attachSubagent rejects skills that are not the agent's", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [mine, theirs] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const ownSkill = await skillOf(pool, mine);
    const foreignSkill = await skillOf(pool, theirs);
    await assert.rejects(attach(pool, mine, { skillIds: [ownSkill.id, foreignSkill.id] }), (error) => error instanceof SubagentValidationError && /one of your skills/.test(error.message));
    await assert.rejects(attach(pool, mine, { skillIds: [randomUUID()] }), SubagentValidationError);
    assert.equal(await countOf(pool, "subagent_attachments"), 0);
    assert.equal(await revisionOf(pool, mine), 0);
    assert.ok(await attach(pool, mine, { skillIds: [ownSkill.id] }));
  });
});

test("an agent has one live attachment per template, and a removed one can be attached again", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const first = await attach(pool, agent);
    await assert.rejects(attach(pool, agent, { displayName: "Second" }), (error) => error instanceof SubagentConflictError && /already attached/.test(error.message));
    assert.equal(await revisionOf(pool, agent), 1, "the rejected attach did not bump the revision");

    await removeAttachment(pool, agent.id, first.id, ACTOR);
    const second = await attach(pool, agent, { displayName: "Second" });
    assert.notEqual(second.id, first.id);
    assert.deepEqual((await listAttachments(pool, agent.id)).map((attachment) => attachment.id), [second.id]);
  });
});

test("concurrent attaches of one template produce exactly one attachment", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => attach(pool, agent)));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    for (const result of results) if (result.status === "rejected") assert.ok(result.reason instanceof SubagentConflictError);
    assert.equal(await countOf(pool, "subagent_attachments"), 1);
    assert.equal(await revisionOf(pool, agent), 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// updateAttachment

test("updateAttachment renames and bumps the attachment and agent revisions", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const attachment = await attach(pool, agent);
    const updated = await updateAttachment(pool, agent.id, attachment.id, { displayName: "Renamed" }, ACTOR);
    assert.equal(updated.displayName, "Renamed");
    assert.equal(updated.revision, 2);
    assert.equal(await revisionOf(pool, agent), 2);
    const change = await pool.query("select change from agent_revisions where agent_id = $1 and revision = 2", [agent.id]);
    assert.deepEqual(change.rows[0].change, { kind: "subagent.update", attachmentId: attachment.id, changed: ["displayName"] });
    const events = await pool.query("select detail from audit_events where operation = 'subagent.update'");
    assert.deepEqual(events.rows, [{ detail: { changed: ["displayName"] } }]);
  });
});

test("updateAttachment changes stages, scopes skills, and disables or enables", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await skillOf(pool, agent);
    const attachment = await attach(pool, agent);

    const stages = await updateAttachment(pool, agent.id, attachment.id, { allowedStages: ["synthesis"] }, ACTOR);
    assert.deepEqual(stages.allowedStages, ["synthesis"]);

    const scoped = await updateAttachment(pool, agent.id, attachment.id, { skillIds: [skill.id] }, ACTOR);
    assert.deepEqual(scoped.skillIds, [skill.id]);
    const everything = await updateAttachment(pool, agent.id, attachment.id, { skillIds: null }, ACTOR);
    assert.equal(everything.skillIds, null);

    const disabled = await updateAttachment(pool, agent.id, attachment.id, { enabled: false }, ACTOR);
    assert.equal(disabled.enabled, false);
    const enabled = await updateAttachment(pool, agent.id, attachment.id, { enabled: true }, ACTOR);
    assert.equal(enabled.enabled, true);

    assert.equal(enabled.revision, 6);
    assert.equal(await revisionOf(pool, agent), 6);
  });
});

test("updateAttachment that changes nothing does not bump any revision", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const attachment = await attach(pool, agent);
    const same = await updateAttachment(
      pool, agent.id, attachment.id,
      { displayName: attachment.displayName, enabled: true, skillIds: null, allowedStages: ["synthesis", "research"] },
      ACTOR,
    );
    assert.deepEqual(same, attachment);
    assert.equal(await revisionOf(pool, agent), 1);
    assert.equal((await pool.query("select count(*)::int as n from audit_events")).rows[0].n, 1, "only the attach was audited");
  });
});

test("updateAttachment validates stages and skills against the template and the agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [agent, other] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const foreign = await skillOf(pool, other);
    const attachment = await attach(pool, agent);
    await assert.rejects(updateAttachment(pool, agent.id, attachment.id, { allowedStages: ["classify"] }, ACTOR), SubagentValidationError);
    await assert.rejects(updateAttachment(pool, agent.id, attachment.id, { skillIds: [foreign.id] }, ACTOR), SubagentValidationError);
    await assert.rejects(updateAttachment(pool, agent.id, attachment.id, {}, ACTOR), /at least one field/);
    assert.equal(await revisionOf(pool, agent), 1);
    assert.deepEqual((await listAttachments(pool, agent.id))[0], attachment);
  });
});

test("updateAttachment and removeAttachment reject unknown, malformed, and removed ids", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const attachment = await attach(pool, agent);
    for (const id of [randomUUID(), "not-a-uuid"]) {
      await assert.rejects(updateAttachment(pool, agent.id, id, { enabled: false }, ACTOR), AttachmentNotFoundError);
      await assert.rejects(removeAttachment(pool, agent.id, id, ACTOR), AttachmentNotFoundError);
    }
    await removeAttachment(pool, agent.id, attachment.id, ACTOR);
    await assert.rejects(updateAttachment(pool, agent.id, attachment.id, { enabled: true }, ACTOR), AttachmentNotFoundError);
    await assert.rejects(removeAttachment(pool, agent.id, attachment.id, ACTOR), AttachmentNotFoundError);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// removeAttachment

test("removeAttachment soft-removes: disabled, stamped, hidden from the list, row kept", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const attachment = await attach(pool, agent);
    await removeAttachment(pool, agent.id, attachment.id, ACTOR);

    assert.deepEqual(await listAttachments(pool, agent.id), []);
    const { rows } = await pool.query("select enabled, removed_at, revision from subagent_attachments where id = $1", [attachment.id]);
    assert.equal(rows[0].enabled, false);
    assert.ok(rows[0].removed_at instanceof Date);
    assert.equal(rows[0].revision, 2);
    assert.equal(await revisionOf(pool, agent), 2);
    const change = await pool.query("select change from agent_revisions where agent_id = $1 and revision = 2", [agent.id]);
    assert.deepEqual(change.rows[0].change, { kind: "subagent.remove", attachmentId: attachment.id, templateId: "evidence-reviewer" });
    assert.equal((await pool.query("select count(*)::int as n from audit_events where operation = 'subagent.remove'")).rows[0].n, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// attachmentSnapshot and isAttachmentCurrent

test("attachmentSnapshot lists only enabled, live attachments that cover the stage and the skill", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const [skillA, skillB] = await Promise.all([skillOf(pool, agent), skillOf(pool, agent)]);
    const emptySnapshot = await attachmentSnapshot(pool, agent.id, { stage: "research", skillId: skillA.id });
    assert.deepEqual(emptySnapshot, { agentRevision: 0, attachments: [] });

    const attachment = await attach(pool, agent, { displayName: "Reviewer", skillIds: [skillA.id] });
    const snapshot = await attachmentSnapshot(pool, agent.id, { stage: "research", skillId: skillA.id });
    assert.deepEqual(snapshot, {
      agentRevision: 1,
      attachments: [{ id: attachment.id, templateId: "evidence-reviewer", templateVersion: 1, displayName: "Reviewer", stages: ["research", "synthesis"], revision: 1 }],
    });

    assert.deepEqual((await attachmentSnapshot(pool, agent.id, { stage: "research", skillId: skillB.id })).attachments, [], "another skill is not covered");
    assert.deepEqual((await attachmentSnapshot(pool, agent.id, { stage: "classify", skillId: skillA.id })).attachments, [], "another stage is not covered");
    assert.equal((await attachmentSnapshot(pool, agent.id, { stage: "classify", skillId: skillA.id })).agentRevision, 1);

    await updateAttachment(pool, agent.id, attachment.id, { skillIds: null }, ACTOR);
    assert.equal((await attachmentSnapshot(pool, agent.id, { stage: "synthesis", skillId: skillB.id })).attachments.length, 1, "null covers every skill");

    await updateAttachment(pool, agent.id, attachment.id, { enabled: false }, ACTOR);
    assert.deepEqual(await attachmentSnapshot(pool, agent.id, { stage: "synthesis", skillId: skillB.id }), { agentRevision: 3, attachments: [] });

    await updateAttachment(pool, agent.id, attachment.id, { enabled: true }, ACTOR);
    await removeAttachment(pool, agent.id, attachment.id, ACTOR);
    assert.deepEqual(await attachmentSnapshot(pool, agent.id, { stage: "synthesis", skillId: skillB.id }), { agentRevision: 5, attachments: [] });
  });
});

test("attachmentSnapshot rejects an unknown agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(attachmentSnapshot(pool, randomUUID(), { stage: "research", skillId: randomUUID() }), AgentNotFoundError);
  });
});

test("isAttachmentCurrent is true only for the exact frozen revision while the attachment is live and covers the stage", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const attachment = await attach(pool, agent);
    const current = (revision: number, stage: "research" | "classify" = "research") => isAttachmentCurrent(pool, agent.id, attachment.id, revision, stage);

    assert.equal(await current(1), true);
    assert.equal(await current(2), false, "a revision the attachment has not reached");
    assert.equal(await current(1, "classify"), false, "a stage the attachment does not cover");
    assert.equal(await isAttachmentCurrent(pool, agent.id, "not-a-uuid", 1, "research"), false);
    assert.equal(await isAttachmentCurrent(pool, agent.id, randomUUID(), 1, "research"), false);

    await updateAttachment(pool, agent.id, attachment.id, { displayName: "Renamed" }, ACTOR);
    assert.equal(await current(1), false, "any change invalidates frozen work");
    assert.equal(await current(2), true);

    await updateAttachment(pool, agent.id, attachment.id, { enabled: false }, ACTOR);
    assert.equal(await current(3), false, "disabled");
    await updateAttachment(pool, agent.id, attachment.id, { enabled: true }, ACTOR);
    assert.equal(await current(4), true);

    await removeAttachment(pool, agent.id, attachment.id, ACTOR);
    assert.equal(await current(5), false, "removed");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Owner isolation

test("one agent cannot see, change, remove, or snapshot another agent's attachment", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool, "alice"), newAgent(pool, "bob")]);
    const aliceSkill = await skillOf(pool, alice);
    const aliceAttachment = await attach(pool, alice, { displayName: "Alice's reviewer" });
    const bobAttachment = await attach(pool, bob, { displayName: "Bob's reviewer" });

    assert.deepEqual((await listAttachments(pool, bob.id)).map((attachment) => attachment.id), [bobAttachment.id]);
    await assert.rejects(updateAttachment(pool, bob.id, aliceAttachment.id, { displayName: "Hijacked" }, "owner:bob"), AttachmentNotFoundError);
    await assert.rejects(updateAttachment(pool, bob.id, aliceAttachment.id, { enabled: false }, "owner:bob"), AttachmentNotFoundError);
    await assert.rejects(removeAttachment(pool, bob.id, aliceAttachment.id, "owner:bob"), AttachmentNotFoundError);
    assert.equal(await isAttachmentCurrent(pool, bob.id, aliceAttachment.id, 1, "research"), false);

    const bobSnapshot = await attachmentSnapshot(pool, bob.id, { stage: "research", skillId: aliceSkill.id });
    assert.deepEqual(bobSnapshot.attachments.map((attachment) => attachment.id), [bobAttachment.id], "Bob's own attachment covers every skill, but Alice's never appears");

    const untouched = (await listAttachments(pool, alice.id))[0]!;
    assert.deepEqual(untouched, aliceAttachment);
    assert.equal(await revisionOf(pool, alice), 1, "Alice's revision never moved");
    assert.equal(await revisionOf(pool, bob), 1);
  });
});
