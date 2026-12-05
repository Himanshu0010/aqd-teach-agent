import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { parseSkillMarkdown } from "@flue/runtime/internal";
import type pg from "pg";
import { getAgent, syncLegacySkills } from "../lib/platform/agents";
import type { AuthoringState } from "../lib/platform/contracts";
import { withTransaction } from "../lib/platform/db";
import {
  approveVersion,
  AuthoringTransitionError,
  createEmailSkill,
  getSkill,
  getVersion,
  InvalidProposalError,
  listSkills,
  listVersions,
  proposalDigest,
  renderSkillMd,
  ResearchRunNotFoundError,
  SkillNotFoundError,
  skillVersionName,
  StaleApprovalError,
  transitionAuthoring,
  updateSkill,
} from "../lib/platform/skills";
import { attachSubagent } from "../lib/platform/subagents";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { approveRun, AUDIT, digestFor, EVALUATOR_VERSION, FINANCE, manualFixture, newAgent, seedApproved, seedReviewedRun } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const ACTOR = "owner:test";

const create = (pool: pg.Pool, agentId: string, overrides: Record<string, unknown> = {}) =>
  createEmailSkill(pool, agentId, { title: "Invoice triage", goal: "Route invoices to Finance.", ...overrides } as never, ACTOR);

// ---------------------------------------------------------------------------------------------------------------
// Skills

test("createEmailSkill starts a draft that keeps the raw intent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const typed = await create(pool, agent.id, { title: "  Invoice triage ", goal: " Route invoices. " });
    assert.equal(typed.kind, "email_triage");
    assert.equal(typed.title, "Invoice triage");
    assert.equal(typed.goal, "Route invoices.");
    assert.equal(typed.authoringState, "draft");
    assert.equal(typed.legacyProcedureId, null);
    assert.equal(typed.agentId, agent.id);
    assert.deepEqual(typed.intent, { text: "Route invoices." });

    const narrated = await create(pool, agent.id, { narration: "This is my inbox, this is how I triage it." });
    assert.deepEqual(narrated.intent, { text: "Route invoices to Finance.", narration: "This is my inbox, this is how I triage it." });

    const events = await pool.query("select operation, target, detail from audit_events where operation = 'skill.create' order by created_at");
    assert.equal(events.rows.length, 2);
    assert.deepEqual(events.rows[0].detail, { title: "Invoice triage" });
  });
});

test("createEmailSkill validates its input", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await assert.rejects(create(pool, agent.id, { title: " " }), /Invalid length/);
    await assert.rejects(create(pool, agent.id, { goal: "" }), /Invalid length/);
    await assert.rejects(create(pool, agent.id, { extra: true }), /extra/);
    assert.equal((await pool.query("select count(*)::int as n from skills")).rows[0].n, 0);
  });
});

test("getSkill and listSkills are scoped to the agent, and malformed ids are not found", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const aliceSkill = await create(pool, alice.id, { title: "Alice's" });
    const [legacy] = await syncLegacySkills(pool, alice.id, [{ id: "proc-1", title: "Browser task", goal: "Do a thing." }]);
    const bobSkill = await create(pool, bob.id, { title: "Bob's" });

    assert.deepEqual(await getSkill(pool, alice.id, aliceSkill.id), aliceSkill);
    assert.equal((await getSkill(pool, alice.id, legacy!.id))!.kind, "browser_legacy");
    assert.equal(await getSkill(pool, bob.id, aliceSkill.id), null, "another agent's id looks like a missing one");
    assert.equal(await getSkill(pool, alice.id, "not-a-uuid"), null);
    assert.equal(await getSkill(pool, alice.id, randomUUID()), null);

    assert.deepEqual((await listSkills(pool, alice.id)).map((skill) => skill.id).sort(), [aliceSkill.id, legacy!.id].sort());
    assert.deepEqual((await listSkills(pool, bob.id)).map((skill) => skill.id), [bobSkill.id]);
    assert.deepEqual(await listSkills(pool, (await newAgent(pool)).id), []);
  });
});

test("updateSkill edits title and goal of the agent's email skill and audits the fields", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await create(pool, agent.id);
    const renamed = await updateSkill(pool, agent.id, skill.id, { title: " New title " }, ACTOR);
    assert.equal(renamed.title, "New title");
    assert.equal(renamed.goal, skill.goal);
    const both = await updateSkill(pool, agent.id, skill.id, { title: "T", goal: "G" }, ACTOR);
    assert.deepEqual([both.title, both.goal], ["T", "G"]);
    assert.deepEqual(both.intent, skill.intent, "the original intent is kept");
    assert.ok(both.updatedAt >= skill.updatedAt);
    const events = await pool.query("select detail from audit_events where operation = 'skill.update' order by created_at");
    assert.deepEqual(events.rows.map((row) => row.detail), [{ fields: ["title"] }, { fields: ["title", "goal"] }]);
  });
});

test("updateSkill rejects empty updates, other agents' skills, browser skills, and malformed ids", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const skill = await create(pool, alice.id);
    const [legacy] = await syncLegacySkills(pool, alice.id, [{ id: "proc-1", title: "Browser task", goal: "Do it." }]);
    await assert.rejects(updateSkill(pool, alice.id, skill.id, {}, ACTOR), /title or a goal/);
    await assert.rejects(updateSkill(pool, bob.id, skill.id, { title: "Hijacked" }, "owner:bob"), SkillNotFoundError);
    await assert.rejects(updateSkill(pool, alice.id, legacy!.id, { title: "Renamed" }, ACTOR), SkillNotFoundError);
    await assert.rejects(updateSkill(pool, alice.id, "not-a-uuid", { title: "x" }, ACTOR), SkillNotFoundError);
    assert.equal((await getSkill(pool, alice.id, skill.id))!.title, "Invoice triage");
    assert.equal((await getSkill(pool, alice.id, legacy!.id))!.title, "Browser task");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Authoring state machine

const STATES: AuthoringState[] = ["draft", "researching", "needs_answers", "ready_for_review", "approved"];
const LEGAL: [AuthoringState, AuthoringState][] = [
  ["draft", "researching"],
  ["researching", "needs_answers"],
  ["researching", "ready_for_review"],
  ["needs_answers", "researching"],
  ["needs_answers", "ready_for_review"],
  ["ready_for_review", "researching"],
  ["approved", "researching"],
];

async function skillIn(pool: pg.Pool, agentId: string, state: AuthoringState) {
  const skill = await create(pool, agentId);
  await pool.query("update skills set authoring_state = $2 where id = $1", [skill.id, state]);
  return skill;
}

test("transitionAuthoring follows the state machine for every pair of states", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    for (const from of STATES) {
      for (const to of STATES) {
        const skill = await skillIn(pool, agent.id, from);
        const legal = LEGAL.some(([a, b]) => a === from && b === to);
        if (legal) {
          const moved = await transitionAuthoring(pool, agent.id, skill.id, to);
          assert.equal(moved.authoringState, to, `${from} -> ${to}`);
          assert.equal((await getSkill(pool, agent.id, skill.id))!.authoringState, to);
        } else {
          await assert.rejects(
            transitionAuthoring(pool, agent.id, skill.id, to),
            (error) => error instanceof AuthoringTransitionError && error.from === from && error.to === to && error.message.startsWith(`Cannot move a skill from ${from} to ${to}.`),
            `${from} -> ${to} must be rejected`,
          );
          assert.equal((await getSkill(pool, agent.id, skill.id))!.authoringState, from, "a rejected transition changes nothing");
        }
      }
    }
  });
});

test("approval is reachable only through approveVersion, never through transitionAuthoring", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await skillIn(pool, agent.id, "ready_for_review");
    await assert.rejects(transitionAuthoring(pool, agent.id, skill.id, "approved"), /approving a research run \(approveVersion\)/);
    assert.equal((await getSkill(pool, agent.id, skill.id))!.authoringState, "ready_for_review");
  });
});

test("transitionAuthoring treats other agents' skills, browser skills, and bad ids as not found", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [alice, bob] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const skill = await create(pool, alice.id);
    const [legacy] = await syncLegacySkills(pool, alice.id, [{ id: "proc-1", title: "Browser task", goal: "Do it." }]);
    await assert.rejects(transitionAuthoring(pool, bob.id, skill.id, "researching"), SkillNotFoundError);
    await assert.rejects(transitionAuthoring(pool, alice.id, legacy!.id, "researching"), SkillNotFoundError);
    await assert.rejects(transitionAuthoring(pool, alice.id, randomUUID(), "researching"), SkillNotFoundError);
    await assert.rejects(transitionAuthoring(pool, alice.id, "not-a-uuid", "researching"), SkillNotFoundError);
    assert.equal((await getSkill(pool, alice.id, skill.id))!.authoringState, "draft");
  });
});

test("five simultaneous identical transitions: exactly one wins", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await skillIn(pool, agent.id, "researching");
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => transitionAuthoring(pool, agent.id, skill.id, "needs_answers")));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    for (const result of results) {
      if (result.status === "rejected") assert.ok(result.reason instanceof AuthoringTransitionError && result.reason.from === "needs_answers");
    }
    assert.equal((await getSkill(pool, agent.id, skill.id))!.authoringState, "needs_answers");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// proposalDigest

test("proposalDigest is deterministic and covers every input", () => {
  const manual = manualFixture();
  const base = { manual, recipients: [FINANCE], evaluatorVersion: "policy-1", capabilityRevision: 0 };
  const digest = proposalDigest(base);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(proposalDigest({ ...base }), digest);
  assert.equal(proposalDigest({ ...base, manual: JSON.parse(JSON.stringify(manual)) }), digest, "stored JSON and the parsed manual digest alike");
  assert.equal(proposalDigest({ ...base, recipients: [{ source: "owner", label: "Finance", address: "finance@example.com", id: "finance" }] }), digest, "key order does not matter");

  assert.notEqual(proposalDigest({ ...base, manual: { ...manual, manualMarkdown: "Changed." } }), digest);
  assert.notEqual(proposalDigest({ ...base, recipients: [FINANCE, AUDIT] }), digest);
  assert.notEqual(proposalDigest({ ...base, evaluatorVersion: "policy-2" }), digest);
  assert.notEqual(proposalDigest({ ...base, capabilityRevision: 1 }), digest);
});

test("proposalDigest rejects a manual or recipients that are not valid", () => {
  const base = { manual: manualFixture(), recipients: [FINANCE], evaluatorVersion: "policy-1", capabilityRevision: 0 };
  assert.throws(() => proposalDigest({ ...base, manual: { rules: [] } }));
  assert.throws(() => proposalDigest({ ...base, recipients: [{ id: "x" }] }));
  assert.throws(() => proposalDigest({ ...base, manual: null }));
});

// ---------------------------------------------------------------------------------------------------------------
// SKILL.md

test("skillVersionName builds a Flue-valid kebab name ending in the version", () => {
  assert.equal(skillVersionName("Invoice triage", 1), "invoice-triage-v1");
  assert.equal(skillVersionName("  Réunion: Q3 / Q4!!  ", 12), "reunion-q3-q4-v12");
  assert.equal(skillVersionName("日本語のタイトル", 2), "email-skill-v2", "a title with no ASCII letters falls back");
  assert.equal(skillVersionName("---", 3), "email-skill-v3");
  const long = skillVersionName("a".repeat(200), 100);
  assert.equal(long.length, 64);
  assert.ok(long.endsWith("-v100"));
  const hyphenated = skillVersionName(`${"a".repeat(58)} b`, 1);
  assert.match(hyphenated, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.ok(hyphenated.length <= 64);
});

test("renderSkillMd produces a SKILL.md that Flue accepts", () => {
  const manual = manualFixture([FINANCE, AUDIT]);
  const markdown = renderSkillMd({ title: "Invoice triage", goal: "Route invoices to Finance." }, manual, [FINANCE, AUDIT], 3);
  const name = "invoice-triage-v3";
  const parsed = parseSkillMarkdown(markdown, { directoryName: name, path: "SKILL.md" });
  assert.equal(parsed.name, name);
  assert.equal(parsed.description, 'Follow the approved operating manual for "Invoice triage" (version 3) when handling its mail.');
  assert.ok(markdown.endsWith("\n"));

  const body = parsed.body;
  assert.match(body, /^# Invoice triage \(version 3\)\n\nRoute invoices to Finance\.\n\n## Operating manual\n\nForward ordinary vendor invoices to Finance\./);
  assert.match(body, /## Categories\n\n- invoice: A vendor invoice/);
  assert.match(body, /## Approved recipients\n\n- Finance <finance@example\.com> \(finance\)\n- Audit <audit@example\.com> \(audit\)/);
  assert.ok(markdown.indexOf("## Operating manual") < markdown.indexOf("## Decision rules") && markdown.indexOf("## Decision rules") < markdown.indexOf("## Approved recipients"));
});

test("renderSkillMd lists rules by priority with their conditions, action, and recipient", () => {
  const markdown = renderSkillMd({ title: "Invoice triage", goal: "g" }, manualFixture(), [FINANCE], 1);
  const table = markdown.split("\n").filter((line) => line.startsWith("|"));
  assert.deepEqual(table, [
    "| Priority | Conditions | Action | Recipient |",
    "| --- | --- | --- | --- |",
    '| 100 | Body contains any of "bank details", "new account" | review | - |',
    "| 80 | Classified as invoice AND From domain is one of vendor.example.com | forward | Finance <finance@example.com> |",
    "| 60 | Automatically generated (auto-submitted, bulk, auto-reply, or delivery status mail) | skip | - |",
    "| Default | No rule matches, or the situation is uncertain | review | - |",
  ]);
});

test("renderSkillMd describes every predicate type and escapes table cells", () => {
  const manual = manualFixture();
  const rule = (id: string, priority: number, all: unknown[]) => ({ ...manual.rules[0]!, id, priority, all, action: "review" as const });
  const withRules = {
    ...manual,
    rules: [
      rule("a", 10, [{ type: "from_address", addresses: ["a@x.example", "b@x.example"] }, { type: "subject_contains", terms: ["a|b", 'say "hi"'] }]),
      rule("b", 10, [{ type: "has_attachment", value: true }, { type: "has_attachment", value: false }, { type: "header_present", name: "list-id" }]),
    ],
  } as never;
  const markdown = renderSkillMd({ title: "T", goal: "g" }, withRules, [], 1);
  assert.match(markdown, /\| 10 \| From address is one of a@x\.example, b@x\.example AND Subject contains any of "a\\\|b", "say \\"hi\\"" \| review \| - \|/);
  assert.match(markdown, /\| 10 \| Has an attachment AND Has no attachment AND Header list-id is present \| review \| - \|/);
  assert.ok(markdown.indexOf("| 10 | From address") < markdown.indexOf("| 10 | Has an"), "equal priorities are ordered by rule id");
  assert.match(markdown, /## Approved recipients\n\nNone\. This version cannot forward mail\./);
});

test("renderSkillMd omits the categories section when there are none and flattens a multi-line title", () => {
  const markdown = renderSkillMd({ title: "Line one\nLine two", goal: "g" }, { ...manualFixture(), categories: [], rules: [] } as never, [FINANCE], 1);
  assert.doesNotMatch(markdown, /## Categories/);
  const parsed = parseSkillMarkdown(markdown, { directoryName: "line-one-line-two-v1", path: "SKILL.md" });
  assert.match(parsed.body, /^# Line one Line two \(version 1\)/);
});

// ---------------------------------------------------------------------------------------------------------------
// approveVersion, listVersions, getVersion

test("approveVersion creates version 1, renders SKILL.md, approves the skill, and audits", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const run = await seedReviewedRun(pool, agent);
    const digest = await digestFor(pool, agent, run);
    const version = await approveRun(pool, agent, run);

    assert.equal(version.version, 1);
    assert.equal(version.skillId, run.skill.id);
    assert.equal(version.agentId, agent.id);
    assert.equal(version.researchRunId, run.runId);
    assert.equal(version.digest, digest);
    assert.equal(version.evaluatorVersion, EVALUATOR_VERSION);
    assert.equal(version.capabilityRevision, 0);
    assert.equal(version.approvedBy, `owner:${agent.ownerId}`);
    assert.deepEqual(version.manual, run.manual);
    assert.deepEqual(version.recipients, [FINANCE]);
    assert.equal(version.skillMd, renderSkillMd(run.skill, run.manual, run.recipients, 1));
    assert.ok(version.approvedAt instanceof Date);
    assert.equal((await getSkill(pool, agent.id, run.skill.id))!.authoringState, "approved");

    const events = await pool.query("select actor, target, detail from audit_events where operation = 'skill.approve'");
    assert.equal(events.rows.length, 1);
    assert.equal(events.rows[0].target, run.skill.id);
    assert.deepEqual(events.rows[0].detail, {
      versionId: version.id, version: 1, runId: run.runId, revision: 1, digest, capabilityRevision: 0, evaluatorVersion: EVALUATOR_VERSION,
    });
    assert.doesNotMatch(JSON.stringify(events.rows), /Forward ordinary vendor invoices/, "the manual text is not copied into the audit trail");
  });
});

test("approving a re-researched skill adds version 2 and keeps version 1 intact", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, version: first } = await seedApproved(pool);
    const rerun = await seedReviewedRun(pool, agent, { skill: (await getSkill(pool, agent.id, skill.id))!, revision: 1 });
    const second = await approveRun(pool, agent, rerun);
    assert.equal(second.version, 2);
    assert.match(second.skillMd, /^---\nname: invoice-triage-v2\n/);
    assert.deepEqual((await listVersions(pool, agent.id, skill.id)).map((version) => version.version), [2, 1]);
    assert.deepEqual(await getVersion(pool, agent.id, first.id), first);
  });
});

test("approveVersion rejects a digest that does not match what the owner reviewed", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const run = await seedReviewedRun(pool, agent);
    const input = {
      agentId: agent.id, skillId: run.skill.id, runId: run.runId, revision: run.revision, approvedBy: ACTOR, evaluatorVersion: EVALUATOR_VERSION,
    };
    for (const expectedDigest of ["0".repeat(64), "", await digestFor(pool, agent, { ...run, manual: manualFixture([FINANCE, AUDIT]) })]) {
      await assert.rejects(approveVersion(pool, { ...input, expectedDigest }), StaleApprovalError);
    }
    await assert.rejects(
      approveVersion(pool, { ...input, expectedDigest: await digestFor(pool, agent, run), evaluatorVersion: "policy-2" }),
      StaleApprovalError,
      "a different evaluator version changes the digest",
    );
    assert.equal((await getSkill(pool, agent.id, run.skill.id))!.authoringState, "ready_for_review", "a rejected approval changes nothing");
    assert.deepEqual(await listVersions(pool, agent.id, run.skill.id), []);
  });
});

test("an attachment change after review makes the approval stale", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const run = await seedReviewedRun(pool, agent);
    const reviewed = await digestFor(pool, agent, run);
    await attachSubagent(pool, agent.id, { templateId: "evidence-reviewer", displayName: "Reviewer", allowedStages: ["research"], skillIds: null }, ACTOR);

    await assert.rejects(
      approveVersion(pool, { agentId: agent.id, skillId: run.skill.id, runId: run.runId, revision: 1, expectedDigest: reviewed, approvedBy: ACTOR, evaluatorVersion: EVALUATOR_VERSION }),
      (error) => error instanceof StaleApprovalError && /capabilities changed/.test(error.message),
    );
    assert.equal((await getSkill(pool, agent.id, run.skill.id))!.authoringState, "ready_for_review");
    const refreshed = await approveRun(pool, agent, run);
    assert.equal(refreshed.capabilityRevision, 1, "reviewing again at the new revision succeeds");
    assert.equal((await getAgent(pool, agent.id))!.revision, 1);
  });
});

test("approveVersion checks the run: status, revision, ownership, and existence", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [agent, other] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const run = await seedReviewedRun(pool, agent);
    const expectedDigest = await digestFor(pool, agent, run);
    const base = { agentId: agent.id, skillId: run.skill.id, runId: run.runId, revision: 1, expectedDigest, approvedBy: ACTOR, evaluatorVersion: EVALUATOR_VERSION };
    const unchanged = async () => assert.equal((await getSkill(pool, agent.id, run.skill.id))!.authoringState, "ready_for_review");

    await assert.rejects(approveVersion(pool, { ...base, revision: 2 }), (error) => error instanceof StaleApprovalError && /revision 1.*not revision 2|now at revision 1/.test(error.message));
    await unchanged();

    for (const status of ["researching", "needs_answers", "failed", "cancelled"]) {
      await pool.query("update research_runs set status = $2 where id = $1", [run.runId, status]);
      await assert.rejects(approveVersion(pool, base), (error) => error instanceof StaleApprovalError && error.message.includes(`is ${status}`));
    }
    await pool.query("update research_runs set status = 'ready_for_review' where id = $1", [run.runId]);
    await unchanged();

    await assert.rejects(approveVersion(pool, { ...base, runId: randomUUID() }), ResearchRunNotFoundError);
    await assert.rejects(approveVersion(pool, { ...base, runId: "not-a-uuid" }), ResearchRunNotFoundError);
    const otherRun = await seedReviewedRun(pool, other);
    await assert.rejects(approveVersion(pool, { ...base, runId: otherRun.runId }), ResearchRunNotFoundError, "another agent's run");
    const sameAgentOtherSkill = await seedReviewedRun(pool, agent);
    await assert.rejects(approveVersion(pool, { ...base, runId: sameAgentOtherSkill.runId }), ResearchRunNotFoundError, "a run of a different skill");
    await unchanged();
    assert.deepEqual(await listVersions(pool, agent.id, run.skill.id), []);
  });
});

test("approveVersion refuses a run that already produced a version, and the run under review is approved instead", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, run: first, version: v1 } = await seedApproved(pool);
    const second = await seedReviewedRun(pool, agent, { skill });
    const stale = {
      agentId: agent.id, skillId: skill.id, runId: first.runId, revision: first.revision, expectedDigest: await digestFor(pool, agent, first),
      approvedBy: ACTOR, evaluatorVersion: EVALUATOR_VERSION,
    };

    // A stale tab or a replayed request carries the first run's id, revision, and still-matching digest.
    await assert.rejects(approveVersion(pool, stale), (error) => error instanceof StaleApprovalError && /already approved as version 1/.test(error.message));
    assert.equal((await getSkill(pool, agent.id, skill.id))!.authoringState, "ready_for_review", "the rejected approval changed nothing");
    assert.deepEqual((await listVersions(pool, agent.id, skill.id)).map((version) => version.id), [v1.id]);

    const v2 = await approveRun(pool, agent, second);
    assert.equal(v2.version, 2);
    assert.equal(v2.researchRunId, second.runId, "the run the owner reviewed is the one that was approved");

    // The skill returns to review without a new run; the newest run was already approved, so it cannot be approved again.
    await transitionAuthoring(pool, agent.id, skill.id, "researching");
    await transitionAuthoring(pool, agent.id, skill.id, "ready_for_review");
    await assert.rejects(approveRun(pool, agent, second), (error) => error instanceof StaleApprovalError && /already approved as version 2/.test(error.message));
    assert.equal((await listVersions(pool, agent.id, skill.id)).length, 2);
  });
});

test("approveVersion refuses a run that a newer run of the skill has superseded", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const older = await seedReviewedRun(pool, agent);
    const { rows } = await pool.query<{ id: string }>(
      `insert into research_runs (agent_id, skill_id, revision, status, proposal, recipients)
       select agent_id, skill_id, revision, status, proposal, recipients from research_runs where id = $1 returning id`,
      [older.runId],
    );
    const newer = { ...older, runId: rows[0]!.id };

    await assert.rejects(
      approveRun(pool, agent, older),
      (error) => error instanceof StaleApprovalError && /newer research run exists/.test(error.message),
    );
    assert.equal((await getSkill(pool, agent.id, older.skill.id))!.authoringState, "ready_for_review");
    assert.deepEqual(await listVersions(pool, agent.id, older.skill.id), []);

    const approved = await approveRun(pool, agent, newer);
    assert.equal(approved.researchRunId, newer.runId);
  });
});

test("approveVersion requires a skill in ready_for_review that belongs to the agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const [agent, other] = await Promise.all([newAgent(pool), newAgent(pool)]);
    const run = await seedReviewedRun(pool, agent);
    const expectedDigest = await digestFor(pool, agent, run);
    const base = { agentId: agent.id, skillId: run.skill.id, runId: run.runId, revision: 1, expectedDigest, approvedBy: ACTOR, evaluatorVersion: EVALUATOR_VERSION };

    await assert.rejects(approveVersion(pool, { ...base, agentId: other.id }), SkillNotFoundError, "another agent cannot approve it");
    await assert.rejects(approveVersion(pool, { ...base, skillId: randomUUID() }), SkillNotFoundError);
    await pool.query("update skills set authoring_state = 'researching' where id = $1", [run.skill.id]);
    await assert.rejects(approveVersion(pool, base), (error) => error instanceof AuthoringTransitionError && error.from === "researching" && error.to === "approved");
    await assert.rejects(approveVersion(pool, { ...base, approvedBy: " " }), /approving identity/);
    await assert.rejects(approveVersion(pool, { ...base, evaluatorVersion: "" }), /evaluator version/);
    assert.deepEqual(await listVersions(pool, agent.id, run.skill.id), []);
  });
});

test("approveVersion refuses a manual whose forward rule has no approved recipient", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const run = await seedReviewedRun(pool, agent);
    await pool.query("update research_runs set recipients = '[]'::jsonb where id = $1", [run.runId]);
    const expectedDigest = proposalDigest({ manual: run.manual, recipients: [], evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: 0 });
    await assert.rejects(
      approveVersion(pool, { agentId: agent.id, skillId: run.skill.id, runId: run.runId, revision: 1, expectedDigest, approvedBy: ACTOR, evaluatorVersion: EVALUATOR_VERSION }),
      (error) => error instanceof InvalidProposalError && /Rule "invoice-to-finance" forwards to recipient "finance".*not among the approved recipients/.test(error.message),
    );
    assert.equal((await getSkill(pool, agent.id, run.skill.id))!.authoringState, "ready_for_review");
  });
});

test("approveVersion refuses a run with a missing or invalid stored proposal", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const run = await seedReviewedRun(pool, agent);
    const input = { agentId: agent.id, skillId: run.skill.id, runId: run.runId, revision: 1, expectedDigest: "0".repeat(64), approvedBy: ACTOR, evaluatorVersion: EVALUATOR_VERSION };
    await pool.query("update research_runs set proposal = null where id = $1", [run.runId]);
    await assert.rejects(approveVersion(pool, input), (error) => error instanceof InvalidProposalError && /stored proposal is invalid/.test(error.message));
    await pool.query("update research_runs set proposal = '{\"rules\": []}'::jsonb where id = $1", [run.runId]);
    await assert.rejects(approveVersion(pool, input), InvalidProposalError);
    assert.equal((await getSkill(pool, agent.id, run.skill.id))!.authoringState, "ready_for_review");
  });
});

test("two simultaneous approvals of one run produce one version", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const run = await seedReviewedRun(pool, agent);
    const input = {
      agentId: agent.id, skillId: run.skill.id, runId: run.runId, revision: 1, expectedDigest: await digestFor(pool, agent, run), approvedBy: ACTOR, evaluatorVersion: EVALUATOR_VERSION,
    };
    const results = await Promise.allSettled([approveVersion(pool, input), approveVersion(pool, input), approveVersion(pool, input)]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    for (const result of results) if (result.status === "rejected") assert.ok(result.reason instanceof AuthoringTransitionError);
    assert.equal((await listVersions(pool, agent.id, run.skill.id)).length, 1);
  });
});

test("approveVersion joins a caller's transaction and rolls back with it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const run = await seedReviewedRun(pool, agent);
    const expectedDigest = await digestFor(pool, agent, run);
    await assert.rejects(
      withTransaction(pool, async (tx) => {
        const version = await approveVersion(tx, { agentId: agent.id, skillId: run.skill.id, runId: run.runId, revision: 1, expectedDigest, approvedBy: ACTOR, evaluatorVersion: EVALUATOR_VERSION });
        assert.equal(version.version, 1);
        throw new Error("outer rollback");
      }),
      /outer rollback/,
    );
    assert.equal((await pool.query("select count(*)::int as n from skill_versions")).rows[0].n, 0);
    assert.equal((await pool.query("select count(*)::int as n from audit_events where operation = 'skill.approve'")).rows[0].n, 0);
    assert.equal((await getSkill(pool, agent.id, run.skill.id))!.authoringState, "ready_for_review");
  });
});

test("approved versions are immutable", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { version } = await seedApproved(pool);
    for (const sql of ["update skill_versions set skill_md = 'x' where id = $1", "delete from skill_versions where id = $1"]) {
      await assert.rejects(pool.query(sql, [version.id]), (error: unknown) => (error as { code?: string }).code === "23001");
    }
  });
});

test("versions are listed and fetched only for the owning agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, version } = await seedApproved(pool);
    const stranger = await newAgent(pool);
    assert.deepEqual(await listVersions(pool, agent.id, skill.id), [version]);
    assert.deepEqual(await getVersion(pool, agent.id, version.id), version);

    assert.deepEqual(await listVersions(pool, stranger.id, skill.id), []);
    assert.equal(await getVersion(pool, stranger.id, version.id), null);
    assert.deepEqual(await listVersions(pool, agent.id, "not-a-uuid"), []);
    assert.equal(await getVersion(pool, agent.id, "not-a-uuid"), null);
    assert.equal(await getVersion(pool, agent.id, randomUUID()), null);
  });
});
