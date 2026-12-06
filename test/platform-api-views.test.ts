// The owner-facing view models in lib/platform/views.ts: the stage a skill is in, what the deployment reports, what is
// shown of a research run at each point, and that nothing secret or textual is carried into a view.
import { testDatabaseUrl, withApi, withEnv } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { enrollmentCode, type Activation, type TriggerBinding } from "../lib/platform/activations";
import type { DecisionActivity, ResearchActivity } from "../lib/platform/activity";
import { ensurePersonalAgent, syncLegacySkills } from "../lib/platform/agents";
import type { Connection } from "../lib/platform/connections";
import type { ResearchStatus } from "../lib/platform/contracts";
import { getResearchRun } from "../lib/platform/research";
import { SkillNotFoundError, listVersions, type Skill } from "../lib/platform/skills";
import { listTemplates, type SubagentAttachment } from "../lib/platform/subagents";
import {
  activationView,
  activityItem,
  agentView,
  bindingItem,
  bindingView,
  diffManuals,
  findingsView,
  capturedMessages,
  connectionView,
  effectView,
  emailSkillDetail,
  importsView,
  platformStatus,
  researchView,
  skillStage,
  skillView,
  subagentTemplateView,
  subagentView,
  versionView,
  type SkillStage,
} from "../lib/platform/views";
import { approveRun, digestFor, seedApproved, seedReviewedRun } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

// ---------------------------------------------------------------------------------------------------------------
// skillStage

test("a skill's stage follows its newest research run until the run is approved, then follows how it runs", () => {
  const stage = (runStatus: ResearchStatus | null, options: { runApproved?: boolean; mode?: "paused" | "shadow" | "live" | null; versions?: number } = {}): SkillStage | null =>
    skillStage({ kind: "email_triage", runStatus, runApproved: options.runApproved ?? false, mode: options.mode ?? null, versions: options.versions ?? 0 });

  // Before research and while it works.
  assert.equal(stage(null), "not_started");
  assert.equal(stage("queued"), "interpreting");
  assert.equal(stage("interpreting"), "interpreting");
  assert.equal(stage("awaiting_scope"), "choose_examples");
  for (const working of ["acquiring", "researching", "synthesizing"] as const) assert.equal(stage(working), "researching", working);
  assert.equal(stage("needs_answers"), "answer_questions");
  assert.equal(stage("ready_for_review"), "review");

  // A run that failed or was cancelled, with nothing behind it.
  assert.equal(stage("failed"), "failed");
  assert.equal(stage("cancelled"), "cancelled");

  // After approval: ready to start, then how it runs.
  assert.equal(stage("ready_for_review", { runApproved: true, versions: 1 }), "ready_to_start");
  for (const mode of ["shadow", "live", "paused"] as const) assert.equal(stage("ready_for_review", { runApproved: true, versions: 1, mode }), mode);

  // A skill that already runs keeps showing how while a newer run works or ends badly behind it.
  assert.equal(stage("failed", { mode: "live", versions: 1 }), "live");
  assert.equal(stage("cancelled", { mode: "shadow", versions: 1 }), "shadow");
  assert.equal(stage("failed", { versions: 1 }), "ready_to_start", "approved but never started");
  assert.equal(stage(null, { mode: "paused", versions: 1 }), "paused");
  assert.equal(stage("queued", { mode: "live", versions: 1 }), "interpreting", "a new run is the news");

  assert.equal(skillStage({ kind: "browser_legacy", runStatus: null, runApproved: false, mode: null, versions: 0 }), null, "browser skills have no email stage");
});

// ---------------------------------------------------------------------------------------------------------------
// platformStatus

test("platformStatus reports what the deployment can do and never throws on a broken setting", async () => {
  const clean = { AQD_AGENT_EMAIL_ADDRESS: undefined, COMPOSIO_API_KEY: undefined, COMPOSION_API_KEY: undefined, OPENAI_API_KEY: undefined, AQD_OUTBOUND_DISABLED: undefined };
  await withEnv(clean, async () => {
    assert.deepEqual(await platformStatus(null, { isOperator: false }), { configured: false, sharedAddress: null, outboundDisabled: false, gmailAvailable: false, narrationAvailable: false, isOperator: false });
  });
  await withEnv({ ...clean, AQD_AGENT_EMAIL_ADDRESS: " Agent@Agents.Example.com ", COMPOSIO_API_KEY: "ck_x_iiiiiiii", OPENAI_API_KEY: "sk-test" }, async () => {
    assert.deepEqual(await platformStatus(null, { isOperator: true, isGmailOwner: true }), { configured: false, sharedAddress: "agent@agents.example.com", outboundDisabled: false, gmailAvailable: true, narrationAvailable: true, isOperator: true });
    // A key alone does not make Gmail available to someone the operator has not approved.
    assert.equal((await platformStatus(null, { isOperator: true })).gmailAvailable, false);
    assert.equal((await platformStatus(null, { isOperator: true, isGmailOwner: false })).gmailAvailable, false);
  });
  // Settings that do not parse read as unavailable, not as an error.
  await withEnv({ ...clean, AQD_AGENT_EMAIL_ADDRESS: "not an address", COMPOSIO_API_KEY: "ck_a_jjjjjjjj", COMPOSION_API_KEY: "ck_b_kkkkkkkk", OPENAI_API_KEY: "   " }, async () => {
    const status = await platformStatus(null, { isOperator: false });
    assert.deepEqual([status.sharedAddress, status.gmailAvailable, status.narrationAvailable], [null, false, false]);
  });
});

test("platformStatus reads the outbound stop from the environment or the database, and reads an unreadable one as stopped", { skip }, async () => {
  await withApi(async ({ pool }) => {
    assert.equal((await platformStatus(pool, { isOperator: false })).outboundDisabled, false);
    await pool.query("insert into platform_controls (key, value) values ('outbound_disabled', 'true'::jsonb) on conflict (key) do update set value = excluded.value");
    assert.equal((await platformStatus(pool, { isOperator: false })).outboundDisabled, true);
    await pool.query("update platform_controls set value = 'false'::jsonb where key = 'outbound_disabled'");
    assert.equal((await platformStatus(pool, { isOperator: false })).outboundDisabled, false);
    await withEnv({ AQD_OUTBOUND_DISABLED: "1" }, async () => assert.equal((await platformStatus(pool, { isOperator: false })).outboundDisabled, true));
    await withEnv({ AQD_OUTBOUND_DISABLED: "maybe" }, async () => assert.equal((await platformStatus(pool, { isOperator: false })).outboundDisabled, true, "a setting that does not parse fails closed"));
    await pool.query("update platform_controls set value = '\"garbage\"'::jsonb where key = 'outbound_disabled'");
    assert.equal((await platformStatus(pool, { isOperator: false })).outboundDisabled, true, "a corrupt control fails closed");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Plain mappers

const at = new Date("2026-03-02T09:15:00.000Z");

test("a connection view shows the account and not how it is reached", () => {
  const connection: Connection = {
    id: randomUUID(), agentId: randomUUID(), vendor: "composio_connect", accountLabel: "Work Gmail", mailbox: "owner@example.com", status: "active",
    scope: { internal: "detail" }, secretRef: "COMPOSIO_API_KEY", createdAt: at, updatedAt: at, revokedAt: null,
  };
  const view = connectionView(connection);
  assert.deepEqual(view, { id: connection.id, vendor: "composio_connect", accountLabel: "Work Gmail", mailbox: "owner@example.com", status: "active", createdAt: at.toISOString(), updatedAt: at.toISOString(), revokedAt: null });
  assert.equal(connectionView({ ...connection, status: "revoked", revokedAt: at }).revokedAt, at.toISOString());
  assert.ok(!JSON.stringify(view).includes("COMPOSIO") && !JSON.stringify(view).includes("agentId"));
});

test("a subagent view names the template, the capabilities, the stages, and the skills it serves", () => {
  const skillIds = [randomUUID(), randomUUID()];
  const attachment: SubagentAttachment = {
    id: randomUUID(), agentId: randomUUID(), templateId: "evidence-reviewer", templateVersion: 1, displayName: "Reviewer", allowedStages: ["research"], scope: { evidence: "cited_by_rules" },
    skillIds, enabled: true, revision: 3, removedAt: null, createdAt: at, updatedAt: at,
  };
  const templates = listTemplates();
  const titles = new Map([[skillIds[0]!, "Invoice triage"]]);
  const view = subagentView(attachment, templates, titles);
  assert.deepEqual([view.templateName, view.capabilities, view.stages, view.allSkills, view.skills, view.revision], ["Evidence reviewer", ["read_evidence"], ["research"], false, [{ id: skillIds[0], title: "Invoice triage" }], 3], "a skill that is gone is left out");
  assert.deepEqual(subagentView({ ...attachment, skillIds: null }, templates, titles).skills, []);
  assert.equal(subagentView({ ...attachment, skillIds: null }, templates, titles).allSkills, true);
  const orphan = subagentView({ ...attachment, templateId: "retired" }, templates, titles);
  assert.deepEqual([orphan.templateName, orphan.capabilities], [null, []], "a template that is no longer offered still shows its attachment");
  const template = subagentTemplateView(templates[0]!, true);
  assert.deepEqual([template.attached, template.capabilities, template.allowedStages], [true, ["read_evidence"], ["research", "synthesis"]]);
  template.capabilities.push("x");
  assert.deepEqual(templates[0]!.capabilities, ["read_evidence"], "a view is a copy");
});

test("an activity item is plain JSON with the decision's sender and subject and nothing more", () => {
  const base = { id: randomUUID(), at, cursor: "2026-03-02T09:15:00.000000Z|x", skillId: randomUUID(), skillTitle: "Invoice triage" };
  const decision: DecisionActivity = {
    ...base, kind: "decision", mode: "live", action: "forward", ruleId: "invoice", recipient: "finance@example.com", reason: "matched:invoice", versionNumber: 2,
    from: { address: "billing@vendor.example.com", name: "Billing" }, subject: "Invoice 1", effect: { id: randomUUID(), status: "sent" },
  };
  assert.deepEqual(activityItem(decision), { ...decision, at: at.toISOString() });
  const research: ResearchActivity = { ...base, kind: "research", status: "failed", revision: 2, error: "The Gmail connection was revoked.", approvedVersion: null };
  assert.deepEqual(activityItem(research), { ...research, at: at.toISOString() });
  const approved: ResearchActivity = { ...research, status: "ready_for_review", error: null, approvedVersion: 3 };
  assert.deepEqual(activityItem(approved), { ...approved, at: at.toISOString() }, "a run whose manual was approved carries its version");
  assert.equal(typeof activityItem(decision).at, "string");
  assert.equal(JSON.parse(JSON.stringify(activityItem(decision))).at, at.toISOString());
});

test("skill, version, activation, and binding views are JSON, and keep the digest the owner approved", () => {
  const skill: Skill = { id: randomUUID(), agentId: randomUUID(), kind: "email_triage", title: "Triage", goal: "Triage mail.", authoringState: "approved", legacyProcedureId: null, intent: { text: "Triage mail." }, createdAt: at, updatedAt: at };
  assert.deepEqual(skillView(skill), { id: skill.id, title: "Triage", goal: "Triage mail.", authoringState: "approved", intent: { text: "Triage mail." }, createdAt: at.toISOString(), updatedAt: at.toISOString() });
  assert.deepEqual(skillView({ ...skill, intent: {} }).intent, {});
  assert.deepEqual(skillView({ ...skill, intent: { text: "a", narration: "b" } }).intent, { text: "a", narration: "b" });

  const binding: TriggerBinding = { id: randomUUID(), agentId: skill.agentId, skillId: skill.id, sharedAddress: "agent@agents.example.com", sourceIdentity: "list:invoices.example.com", sourceKind: "list", verification: { method: "captured_message", eventId: "event-1" }, enabled: true, createdAt: at, updatedAt: at };
  assert.deepEqual(bindingItem(binding), { id: binding.id, skillId: skill.id, sharedAddress: "agent@agents.example.com", sourceIdentity: "list:invoices.example.com", sourceKind: "list", enabled: true, enrolledFromEvent: "event-1", createdAt: at.toISOString() });
  assert.equal(bindingItem({ ...binding, verification: {} }).enrolledFromEvent, null);
  assert.equal(bindingItem({ ...binding, verification: { eventId: 5 } }).enrolledFromEvent, null);
});

// ---------------------------------------------------------------------------------------------------------------
// With a database

test("a research run shows its proposal, replay, and digest only once the platform has published them together", { skip }, async () => {
  await withApi(async ({ pool, alice }) => {
    const agent = await ensurePersonalAgent(pool, alice.user.id);
    const reviewed = await seedReviewedRun(pool, agent);
    const viewOf = async () => researchView(pool, agent, (await getResearchRun(pool, agent.id, reviewed.skill.id, reviewed.runId))!);
    const setRun = (sql: string, ...params: unknown[]) => pool.query(`update research_runs set ${sql} where id = $1`, [reviewed.runId, ...params]);

    // Ready for review: the manual, the numbers, and the digest of exactly this.
    let view = await viewOf();
    assert.deepEqual([view.status, view.inFlight, view.approvable, view.approvedVersion, view.revision], ["ready_for_review", false, true, null, 1]);
    assert.equal(view.digest, await digestFor(pool, agent, reviewed));
    assert.equal(view.proposal?.rules.length, 3);
    assert.deepEqual(view.coverage, reviewed.manual.coverage);
    assert.equal(view.recipients[0]?.address, "finance@example.com");
    assert.equal(view.metrics, null, "no replay was stored for this seeded run");
    assert.deepEqual(view.evidence, {}, "ids that name no stored message give no links");
    assert.deepEqual(view.source, null);

    // The agent's revision moves: the digest moves with it.
    await pool.query("update personal_agents set revision = revision + 1 where id = $1", [agent.id]);
    const moved = await researchView(pool, { id: agent.id, revision: agent.revision + 1 }, (await getResearchRun(pool, agent.id, reviewed.skill.id, reviewed.runId))!);
    assert.notEqual(moved.digest, view.digest);

    // Waiting on answers: the questions and the manual, nothing to approve yet.
    await setRun("status = 'needs_answers'");
    view = await viewOf();
    assert.deepEqual([view.status, view.digest, view.approvable, view.proposal !== null], ["needs_answers", null, false, true]);

    // Being written, failed, or cancelled: no manual is shown, and a failure says why.
    for (const status of ["synthesizing", "researching", "queued"] as const) {
      await setRun("status = $2", status);
      view = await viewOf();
      assert.deepEqual([view.status, view.inFlight, view.proposal, view.digest, view.coverage, view.questions, view.metrics], [status, true, null, null, null, [], null], status);
    }
    await setRun("status = 'failed', error = $2", "The manual could not be checked against the held-out messages, so it was not published.");
    view = await viewOf();
    assert.deepEqual([view.status, view.inFlight, view.proposal, view.digest, view.error], ["failed", false, null, null, "The manual could not be checked against the held-out messages, so it was not published."]);
    await setRun("status = 'cancelled', error = null");
    assert.deepEqual([(await viewOf()).status, (await viewOf()).proposal, (await viewOf()).error], ["cancelled", null, null]);

    // The source's counts are numbers only.
    const source = await pool.query<{ id: string }>(
      "insert into evidence_sources (agent_id, skill_id, kind, status, counters) values ($1, $2, 'import', 'acquired', $3::jsonb) returning id",
      [agent.id, reviewed.skill.id, JSON.stringify({ listed: 12, accepted: 10, excluded: 2, excludedBy: { duplicate: 1, empty: 1, odd: "x" }, importedBytes: 2048, note: "text", nested: { a: 1 }, bad: null })],
    );
    await setRun("status = 'ready_for_review', source_id = $2", source.rows[0]!.id);
    view = await viewOf();
    assert.deepEqual(view.source, { kind: "import", status: "acquired", counters: { listed: 12, accepted: 10, excluded: 2, importedBytes: 2048 }, excludedBy: { duplicate: 1, empty: 1 } });
  });
});

test("an approved run shows its version and offers nothing more to approve", { skip }, async () => {
  await withApi(async ({ pool, alice }) => {
    const agent = await ensurePersonalAgent(pool, alice.user.id);
    const reviewed = await seedReviewedRun(pool, agent);
    const version = await approveRun(pool, agent, reviewed);
    const view = await researchView(pool, agent, (await getResearchRun(pool, agent.id, reviewed.skill.id, reviewed.runId))!);
    assert.deepEqual([view.approvedVersion, view.digest, view.approvable], [1, null, false]);

    const fresh = (await listVersions(pool, agent.id, reviewed.skill.id))[0]!;
    const shown = versionView(fresh, { versionId: version.id });
    assert.deepEqual([shown.id, shown.version, shown.digest, shown.isActive, shown.recipients[0]?.address, shown.rules.length, shown.evaluatorVersion, shown.capabilityRevision], [version.id, 1, version.digest, true, "finance@example.com", 3, version.evaluatorVersion, version.capabilityRevision]);
    assert.equal(versionView(fresh, null).isActive, false);
    assert.equal(versionView(fresh, { versionId: randomUUID() }).isActive, false);
    assert.equal(typeof shown.approvedAt, "string");
    assert.ok(!("skillMd" in shown) && !("manual" in shown) && !("approvedBy" in shown), "no rendered file, no internal actor");
  });
});

test("the binding view says whether a whole group can be a feed and counts recent mail that matched no feed", { skip }, async () => {
  await withApi(async ({ pool, alice }) => {
    const agent = await ensurePersonalAgent(pool, alice.user.id);
    const { skill } = await seedApproved(pool, { agent });
    const event = (status: string, reason: string | null, address: string, ageDays: number, withAgent = false) =>
      pool.query(
        `insert into inbound_events (delivery_key, shared_address, status, content_hash, review_reason, received_at)
         values ($1, $2, $3, $4, $5, now() - $6 * interval '1 day')`,
        [randomUUID(), address, status, "0".repeat(64), reason, ageDays],
      );
    await event("unassigned", "no_binding", "agent@agents.example.com", 1);
    await event("unassigned", "no_binding", "agent@agents.example.com", 6);
    await event("unassigned", "no_binding", "agent@agents.example.com", 8); // Older than a week.
    await event("unassigned", "enrollment_test", "agent@agents.example.com", 1); // A test message is not a silent drop.
    await event("unassigned", "no_binding", "other@agents.example.com", 1); // Another address.
    await event("rejected", "wrong_recipient", "agent@agents.example.com", 1);

    await withEnv({ AQD_AGENT_EMAIL_ADDRESS: "agent@agents.example.com", AQD_TRUSTED_LIST_RELAY_DOMAINS: undefined }, async () => {
      const view = await bindingView(pool, agent.id, skill.id);
      assert.equal(view.groupFeeds, false, "no relay is trusted, so a feed is one sender");
      assert.equal(view.unmatchedRecent, 2);
    });
    await withEnv({ AQD_AGENT_EMAIL_ADDRESS: "agent@agents.example.com", AQD_TRUSTED_LIST_RELAY_DOMAINS: "googlegroups.com" }, async () => {
      assert.equal((await bindingView(pool, agent.id, skill.id)).groupFeeds, true);
    });
    await withEnv({ AQD_AGENT_EMAIL_ADDRESS: "agent@agents.example.com", AQD_TRUSTED_LIST_RELAY_DOMAINS: "not a domain" }, async () => {
      assert.equal((await bindingView(pool, agent.id, skill.id)).groupFeeds, false, "a broken setting reads as no group feeds");
    });
    await withEnv({ AQD_AGENT_EMAIL_ADDRESS: undefined }, async () => {
      assert.equal((await bindingView(pool, agent.id, skill.id)).unmatchedRecent, 0, "with no address there is nothing to count");
    });
  });
});

test("an activation view carries the version's number and the generation", { skip }, async () => {
  await withApi(async ({ pool, alice }) => {
    const agent = await ensurePersonalAgent(pool, alice.user.id);
    const { skill, version } = await seedApproved(pool, { agent });
    const activation: Activation = { skillId: skill.id, agentId: agent.id, versionId: version.id, mode: "shadow", generation: 4, allowedRecipients: ["finance@example.com"], dailyCap: 10, updatedBy: "owner:x", updatedAt: at };
    assert.deepEqual(await activationView(pool, agent.id, activation), { skillId: skill.id, versionId: version.id, version: 1, mode: "shadow", generation: 4, allowedRecipients: ["finance@example.com"], dailyCap: 10, updatedAt: at.toISOString() });
  });
});

test("bindings, imports, effects, and the detail of a skill that is not the agent's find nothing", { skip }, async () => {
  await withApi(async ({ pool, alice, bob }) => {
    const agent = await ensurePersonalAgent(pool, alice.user.id);
    const other = await ensurePersonalAgent(pool, bob.user.id);
    const { skill } = await seedApproved(pool, { agent });

    assert.deepEqual(await capturedMessages(pool, agent.id, "not-an-id"), []);
    assert.deepEqual(await capturedMessages(pool, agent.id, randomUUID()), []);
    assert.deepEqual(await importsView(pool, agent.id, skill.id), { open: null });
    assert.equal(await effectView(pool, agent.id, "not-an-id"), null);
    assert.equal(await effectView(pool, agent.id, randomUUID()), null);

    await assert.rejects(emailSkillDetail(pool, other, skill.id), SkillNotFoundError, "another agent's skill");
    await assert.rejects(emailSkillDetail(pool, agent, randomUUID()), SkillNotFoundError);
    await assert.rejects(emailSkillDetail(pool, agent, "not-an-id"), SkillNotFoundError);
    const [mirrored] = await syncLegacySkills(pool, agent.id, [{ id: "session-views-browser-1", title: "Renew licence", goal: "" }]);
    const browser = mirrored!.id;
    await assert.rejects(emailSkillDetail(pool, agent, browser), SkillNotFoundError, "a browser skill has no email detail");

    // With no shared address configured the steps say so, and the code is still given.
    await withEnv({ AQD_AGENT_EMAIL_ADDRESS: undefined }, async () => {
      const view = await bindingView(pool, agent.id, skill.id);
      assert.equal(view.sharedAddress, null);
      assert.equal(view.enrollmentCode, enrollmentCode(agent.id, skill.id));
      assert.match(view.instructions[0]!, /AQD_AGENT_EMAIL_ADDRESS/);
      assert.ok(view.instructions[2]!.includes("the shared agent address"));
    });
    const profile = await agentView(pool, agent, { isOperator: false, browserProcedureIds: ["session-views-browser-1"] });
    assert.deepEqual([profile.counts.browserSkills, profile.counts.emailSkills], [1, 1]);
    assert.equal((await agentView(pool, agent, { isOperator: false, browserProcedureIds: [] })).counts.browserSkills, 0, "only procedures the caller verified are counted");
    assert.equal(profile.createdAt, agent.createdAt.toISOString());
  });
});

// ---------------------------------------------------------------------------------------------------------------
// What the research found, and what a new manual changes

const finding = (id: string, support: number, extra: Partial<{ description: string; evidenceIds: string[] }> = {}) => ({
  id,
  description: extra.description ?? `Description of ${id}`,
  evidenceIds: extra.evidenceIds ?? ["e1", "e2", "e3", "e4"],
  counterexampleIds: [],
  support,
});

test("findingsView merges every batch into patterns, exceptions, gaps and caveats, strongest first, without repeating one", () => {
  assert.equal(findingsView([]), null, "before any batch there is nothing to show");
  const view = findingsView([
    { patterns: [finding("vendor-invoices", 5), finding("statements", 2)], exceptions: [finding("bank-change", 3)], gaps: [], outcomeNotes: ["Most forwards here are inferred, not confirmed."] },
    { patterns: [finding("vendor-invoices", 5), finding("receipts", 9)], exceptions: [], gaps: [finding("no-examples-of-refunds", 1)], outcomeNotes: ["Most forwards here are inferred, not confirmed.", "Few labelled examples."] },
  ])!;
  assert.deepEqual(view.patterns.map((entry) => entry.id), ["receipts", "vendor-invoices", "statements"], "strongest first, the same finding once");
  assert.deepEqual(view.exceptions.map((entry) => entry.id), ["bank-change"]);
  assert.deepEqual(view.gaps.map((entry) => entry.id), ["no-examples-of-refunds"]);
  assert.deepEqual(view.outcomeNotes, ["Most forwards here are inferred, not confirmed.", "Few labelled examples."]);
  assert.deepEqual(view.patterns[0]!.evidenceIds, ["e1", "e2", "e3"], "at most three example messages per finding");
  const many = findingsView([{ patterns: Array.from({ length: 30 }, (_, index) => finding(`p${index}`, index)), exceptions: [], gaps: [], outcomeNotes: [] }])!;
  assert.equal(many.patterns.length, 20, "bounded");
});

test("diffManuals says which rules and destinations a proposed manual adds, drops and changes against the running one", () => {
  const rule = (id: string, extra: Record<string, unknown> = {}) => ({ id, priority: 50, all: [{ type: "from_domain" as const, domains: ["vendor.example.com"] }], action: "forward" as const, recipientId: "finance", rationale: "Because.", evidenceIds: [], counterexampleIds: [], support: 0, ...extra });
  const finance = { id: "finance", address: "finance@example.com", label: "Finance", source: "owner" as const };
  const current = { version: 2, rules: [rule("keep"), rule("drop"), rule("retarget"), rule("repriority"), rule("reword"), rule("rewire")], recipients: [finance] };
  const audit = { id: "audit", address: "audit@example.com", label: "Audit", source: "owner" as const };
  const next = diffManuals(current, {
    rules: [
      rule("keep"),
      rule("new-rule"),
      rule("retarget", { action: "review", recipientId: undefined }),
      rule("repriority", { priority: 90 }),
      rule("reword", { all: [{ type: "from_domain" as const, domains: ["other.example.com"] }] }),
      rule("rewire", { recipientId: "audit" }),
    ] as never,
    recipients: [finance, audit],
  });
  assert.equal(next.fromVersion, 2);
  assert.deepEqual([next.rulesAdded, next.rulesRemoved], [["new-rule"], ["drop"]]);
  assert.deepEqual(next.rulesChanged, [
    { id: "retarget", what: ["action", "destination"] },
    { id: "repriority", what: ["priority"] },
    { id: "reword", what: ["conditions"] },
    { id: "rewire", what: ["destination"] },
  ]);
  assert.deepEqual([next.destinationsAdded, next.destinationsRemoved, next.destinationsChanged], [["Audit <audit@example.com>"], [], []]);
  assert.equal(next.unchanged, false);

  // A destination whose address changed moves every rule that forwards to it, and is said once as a destination.
  const moved = diffManuals({ version: 2, rules: [rule("keep")], recipients: [finance] }, { rules: [rule("keep")] as never, recipients: [{ ...finance, address: "finance+new@example.com" }] });
  assert.deepEqual(moved.destinationsChanged, ["Finance <finance+new@example.com>"]);
  assert.deepEqual(moved.rulesChanged, [{ id: "keep", what: ["destination"] }]);

  const same = diffManuals({ version: 1, rules: [rule("keep")], recipients: [finance] }, { rules: [rule("keep")] as never, recipients: [finance] });
  assert.equal(same.unchanged, true);
  assert.deepEqual(diffManuals({ version: 1, rules: [rule("keep")], recipients: [finance] }, { rules: [rule("keep")] as never, recipients: [] }).destinationsRemoved, ["Finance <finance@example.com>"]);
});
