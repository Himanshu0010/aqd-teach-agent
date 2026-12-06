// The whole loop through the owner APIs, as the dashboard drives it: create a skill, add examples, confirm the scope,
// answer the questions in one go, approve, shadow, live, pause, enroll a feed from a captured message, and read the
// activity. The platform worker is played by the research handlers over fake stages.
import { formOf, seedDecision, seedProcedure, send, testDatabaseUrl, withApi, worker, type Api } from "./helpers/platform-api";
import { TEST_RUNS_DIR } from "./helpers/runs-dir";
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import * as agentRoute from "../app/api/agent/route";
import * as activityRoute from "../app/api/agent/activity/route";
import * as activationRoute from "../app/api/agent/skills/[id]/activation/route";
import * as answersRoute from "../app/api/agent/skills/[id]/answers/route";
import * as approveRoute from "../app/api/agent/skills/[id]/approve/route";
import * as bindingsRoute from "../app/api/agent/skills/[id]/bindings/route";
import * as importsRoute from "../app/api/agent/skills/[id]/imports/route";
import * as researchRoute from "../app/api/agent/skills/[id]/research/route";
import * as skillRoute from "../app/api/agent/skills/[id]/route";
import * as skillsRoute from "../app/api/agent/skills/route";
import * as subagentsRoute from "../app/api/agent/subagents/route";
import { enrollmentCode } from "../lib/platform/activations";
import type { ActivationView, ActivityResponse, AgentView, EmailSkillDetail, ResearchView, SkillListResponse, VersionView } from "../lib/platform/views";
import { invoiceCsv } from "./fixtures/research-data";
import { captureTestMessage, newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

const QUESTION_ANSWERS = { "q-bank-changes": "always", "q-attachments": "review", "q-new-vendors": "review" };
const FINANCE_INPUT = { id: "finance", address: "Finance@Example.com", label: "Finance" };

async function createSkill(api: Api, body: Record<string, unknown> = { title: "Invoice triage", goal: "Forward vendor invoices to Finance and hold anything about bank details." }) {
  const created = await send(skillsRoute.POST, api.alice, "POST", "/api/agent/skills", { body });
  assert.equal(created.status, 201, created.text);
  return created.body as EmailSkillDetail;
}

const detailOf = async (api: Api, id: string): Promise<EmailSkillDetail> => {
  const reply = await send(skillRoute.GET, api.alice, "GET", `/api/agent/skills/${id}`, { id });
  assert.equal(reply.status, 200, reply.text);
  return reply.body;
};

test("the owner APIs carry a skill from a description to a live, auditable skill", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice } = api;
    const { drain, stages } = worker(pool);

    // The profile provisions the agent and reports what the deployment can do.
    const profile = await send(agentRoute.GET, alice, "GET", "/api/agent");
    assert.equal(profile.status, 200);
    const agent = profile.body as AgentView;
    assert.equal(profile.headers.get("cache-control"), "no-store");
    assert.deepEqual(agent.platform, { configured: true, sharedAddress: "agent@agents.example.com", outboundDisabled: false, gmailAvailable: false, narrationAvailable: false, isOperator: false });
    assert.deepEqual(agent.counts, { browserSkills: 0, emailSkills: 0, shadowSkills: 0, liveSkills: 0, awaitingOwner: 0, unknownEffects: 0, heldMail: 0, reviewMail: 0, subagents: 0, connections: 0 });
    assert.equal((await send(agentRoute.GET, alice, "GET", "/api/agent")).body.id, agent.id, "the same agent on the next visit");
    assert.equal((await pool.query("select count(*)::int as n from personal_agents where owner_id = $1", [alice.user.id])).rows[0].n, 1);

    // Create: the agent starts interpreting at once, and the narration is kept as the owner's intent.
    const created = await createSkill(api, { title: "Invoice triage", goal: "Forward vendor invoices to Finance and hold anything about bank details.", narration: "This is my inbox. Invoices go to Finance." });
    const skillId = created.skill.id;
    assert.equal(created.skill.authoringState, "researching");
    assert.equal(created.stage, "interpreting");
    assert.equal(created.skill.intent.narration, "This is my inbox. Invoices go to Finance.");
    assert.equal(created.research?.status, "queued");
    assert.equal(created.research?.revision, 1);
    assert.equal(created.research?.proposal, null);
    assert.equal(created.versions.length, 0);
    assert.equal(created.activation, null);
    assert.equal((await pool.query("select count(*)::int as n from jobs where kind = 'research.interpret' and agent_id = $1", [agent.id])).rows[0].n, 1);

    // Examples: a CSV in one upload.
    const upload = await send(importsRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/imports`, { id: skillId, form: formOf([{ name: "examples.csv", content: invoiceCsv(40), type: "text/csv" }], "file") });
    assert.equal(upload.status, 200, upload.text);
    assert.deepEqual([upload.body.kind, upload.body.accepted, upload.body.excluded], ["csv", 40, []]);
    assert.equal((await detailOf(api, skillId)).imports.open?.examples, 40);

    // The agent reads the goal and waits for the owner to choose the examples.
    await drain();
    let detail = await detailOf(api, skillId);
    assert.equal(detail.stage, "choose_examples");
    assert.equal(detail.research?.status, "awaiting_scope");
    assert.equal(detail.research?.brief?.objective, "Forward vendor invoices to Finance and hold anything about bank details.");
    assert.equal(stages.interpretInputs[0]?.narration, "This is my inbox. Invoices go to Finance.");

    // Scope, then research and a first manual with its questions, asked in one batch.
    const runId = detail.research!.id;
    const scoped = await send(researchRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/research`, { id: skillId, body: { action: "confirm_scope", runId, scope: { source: { kind: "import" } } } });
    assert.equal(scoped.status, 200, scoped.text);
    assert.equal((scoped.body as ResearchView).status, "acquiring");
    await drain();
    detail = await detailOf(api, skillId);
    assert.equal(detail.stage, "answer_questions");
    const first = detail.research!;
    assert.equal(first.status, "needs_answers");
    assert.equal(first.questions.length, 3);
    assert.equal(first.digest, null, "nothing to approve while questions are open");
    assert.equal(first.approvable, false);
    assert.deepEqual(first.coverage, { acquired: 40, eligible: 32, labelled: 32, unmatched: 0, excluded: 0 });
    assert.deepEqual(first.progress, { batches: 2, done: 2 });
    assert.equal(first.source?.kind, "import");
    assert.equal(first.source?.status, "acquired");
    assert.equal(first.metrics?.revision, 1);
    assert.equal(first.metrics?.items, 8);
    assert.equal(first.proposal?.rules.length, 2);
    const cited = first.proposal!.rules[0]!.evidenceIds[0]!;
    assert.match(first.evidence[cited]?.subject ?? "", /^(Updated bank details|Invoice INV-|Newsletter)/, "evidence links name the message");
    assert.ok(first.evidence[cited]!.from.includes("@"));
    assert.ok(!JSON.stringify(detail).includes("Please find invoice"), "no mail text reaches the owner");

    // Approving before the questions are answered is refused.
    const early = await send(approveRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/approve`, { id: skillId, body: { runId, revision: 1, digest: "0".repeat(64) } });
    assert.equal(early.status, 409);

    // Answers: refused when malformed, unknown, or empty; accepted all together.
    const answersUrl = `/api/agent/skills/${skillId}/answers`;
    assert.equal((await send(answersRoute.POST, alice, "POST", answersUrl, { id: skillId, body: { answers: { "q-nope": "x" } } })).status, 400);
    assert.equal((await send(answersRoute.POST, alice, "POST", answersUrl, { id: skillId, body: { answers: {} } })).status, 400);
    assert.equal((await send(answersRoute.POST, alice, "POST", answersUrl, { id: skillId, body: { answers: QUESTION_ANSWERS, extra: true } })).status, 400, "unknown fields are refused");
    const answered = await send(answersRoute.POST, alice, "POST", answersUrl, { id: skillId, body: { answers: QUESTION_ANSWERS, recipients: [FINANCE_INPUT] } });
    assert.equal(answered.status, 200, answered.text);
    const writing = answered.body as ResearchView;
    assert.equal(writing.status, "synthesizing");
    assert.equal(writing.revision, 2);
    assert.equal(writing.proposal, null, "a revision being written is not shown");
    assert.deepEqual(writing.questions, []);
    assert.deepEqual(writing.recipients, [{ id: "finance", address: "finance@example.com", label: "Finance", source: "owner" }]);
    assert.equal((await send(answersRoute.POST, alice, "POST", answersUrl, { id: skillId, body: { answers: QUESTION_ANSWERS } })).status, 409);

    await drain();
    detail = await detailOf(api, skillId);
    const review = detail.research!;
    assert.equal(detail.stage, "review");
    assert.equal(review.status, "ready_for_review");
    assert.equal(review.revision, 2);
    assert.deepEqual(review.questions, []);
    assert.equal(review.proposal?.recipients[0]?.source, "owner");
    assert.match(review.digest ?? "", /^[0-9a-f]{64}$/);
    assert.equal(review.approvable, true);
    assert.equal(review.metrics?.revision, 2);

    // The agent's capabilities change after the owner looked: the digest the page showed is stale.
    const attached = await send(subagentsRoute.POST, alice, "POST", "/api/agent/subagents", { body: { templateId: "evidence-reviewer", displayName: "Reviewer", allowedStages: ["research", "synthesis"] } });
    assert.equal(attached.status, 201, attached.text);
    const approveUrl = `/api/agent/skills/${skillId}/approve`;
    const stale = await send(approveRoute.POST, alice, "POST", approveUrl, { id: skillId, body: { runId, revision: 2, digest: review.digest } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "stale_approval");
    const fresh = (await detailOf(api, skillId)).research!;
    assert.notEqual(fresh.digest, review.digest);

    // Other stale or foreign approvals.
    assert.equal((await send(approveRoute.POST, alice, "POST", approveUrl, { id: skillId, body: { runId, revision: 1, digest: fresh.digest } })).status, 409, "a revision the owner did not review");
    assert.equal((await send(approveRoute.POST, alice, "POST", approveUrl, { id: skillId, body: { runId, revision: 2, digest: "0".repeat(64) } })).status, 409, "a digest that is not the manual's");
    assert.equal((await send(approveRoute.POST, alice, "POST", approveUrl, { id: skillId, body: { runId: "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b", revision: 2, digest: fresh.digest } })).status, 404);
    assert.equal((await send(approveRoute.POST, alice, "POST", approveUrl, { id: skillId, body: { runId, revision: 2 } })).status, 400);

    // Sign-off.
    const approved = await send(approveRoute.POST, alice, "POST", approveUrl, { id: skillId, body: { runId, revision: 2, digest: fresh.digest } });
    assert.equal(approved.status, 201, approved.text);
    const version = approved.body as VersionView;
    assert.equal(version.version, 1);
    assert.equal(version.isActive, false);
    assert.deepEqual(version.recipients, [{ id: "finance", address: "finance@example.com", label: "Finance", source: "owner" }]);
    assert.ok(version.rules.length > 0 && version.manualMarkdown.length > 0);
    assert.equal((await send(approveRoute.POST, alice, "POST", approveUrl, { id: skillId, body: { runId, revision: 2, digest: fresh.digest } })).status, 409, "a replayed approval does not mint a second version");
    const freshJobs = await pool.query("select payload from jobs where kind = 'replay.fresh' and agent_id = $1", [agent.id]);
    assert.deepEqual(freshJobs.rows.map((row) => row.payload), [{ versionId: version.id }], "approval queues exactly one fresh simulation for the new version");
    detail = await detailOf(api, skillId);
    assert.equal(detail.stage, "ready_to_start");
    assert.equal(detail.skill.authoringState, "approved");
    assert.equal(detail.versions.length, 1);
    assert.equal(detail.research?.approvedVersion, 1);
    assert.equal(detail.research?.digest, null);
    assert.equal(detail.research?.approvable, false);

    // Activation: live needs confirmed recipients the version approved; shadow only logs.
    const activate = (body: Record<string, unknown>) => send(activationRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/activation`, { id: skillId, body });
    assert.equal((await activate({ mode: "live", versionId: version.id })).status, 400);
    assert.equal((await activate({ mode: "live", versionId: version.id, allowedRecipients: [] })).status, 400);
    const outside = await activate({ mode: "live", versionId: version.id, allowedRecipients: ["stranger@example.com"] });
    assert.equal(outside.status, 400);
    assert.match(outside.body.error, /did not approve stranger@example\.com/);
    assert.equal((await activate({ mode: "live", versionId: version.id, allowedRecipients: ["agent@agents.example.com"] })).status, 400, "never the shared address");
    assert.equal((await activate({ mode: "live", versionId: "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b", allowedRecipients: ["finance@example.com"] })).status, 404);
    assert.equal((await activate({ mode: "shadow", versionId: "nope" })).status, 400);
    assert.equal((await activate({ mode: "weekly", versionId: version.id })).status, 400);

    const shadow = await activate({ mode: "shadow", versionId: version.id });
    assert.equal(shadow.status, 200, shadow.text);
    assert.deepEqual(shadow.body satisfies ActivationView, { skillId, versionId: version.id, version: 1, mode: "shadow", generation: 1, allowedRecipients: [], dailyCap: 10, updatedAt: shadow.body.updatedAt });
    assert.equal((await activate({ mode: "shadow", versionId: version.id })).body.generation, 1, "saving the same thing changes nothing");
    assert.equal((await detailOf(api, skillId)).stage, "shadow");
    const live = await activate({ mode: "live", versionId: version.id, allowedRecipients: ["Finance@Example.com"], dailyCap: 5 });
    assert.deepEqual([live.status, live.body.mode, live.body.generation, live.body.dailyCap, live.body.allowedRecipients], [200, "live", 2, 5, ["finance@example.com"]]);
    assert.equal((await detailOf(api, skillId)).stage, "live");
    const paused = await activate({ mode: "paused", versionId: version.id });
    assert.deepEqual([paused.body.mode, paused.body.generation, paused.body.allowedRecipients], ["paused", 3, ["finance@example.com"]]);
    assert.equal((await detailOf(api, skillId)).stage, "paused");
    assert.equal((await activate({ mode: "shadow", versionId: version.id })).body.generation, 4);
    assert.equal((await detailOf(api, skillId)).versions[0]?.isActive, true);

    // Bindings: the address and code to use, then a captured test message to enroll the feed from.
    const bindingsUrl = `/api/agent/skills/${skillId}/bindings`;
    const code = enrollmentCode(agent.id, skillId);
    const before = (await send(bindingsRoute.GET, alice, "GET", bindingsUrl, { id: skillId })).body;
    assert.equal(before.sharedAddress, "agent@agents.example.com");
    assert.equal(before.enrollmentCode, code);
    assert.equal(before.instructions.length, 4);
    assert.ok(before.instructions[0].includes("agent@agents.example.com") && before.instructions[1].includes(code));
    assert.deepEqual([before.captured, before.bindings], [[], []]);

    const stranger = await newAgent(pool);
    const eventId = await captureTestMessage(pool, { agent, skill: { id: skillId } }, { sourceIdentity: "list:invoices.example.com" });
    const unauthenticated = await captureTestMessage(pool, { agent, skill: { id: skillId } }, { sourceIdentity: null });
    await captureTestMessage(pool, { agent, skill: { id: skillId } }, { code: null });
    await captureTestMessage(pool, { agent, skill: { id: skillId } }, { code: enrollmentCode(stranger.id, skillId) });
    const captured = (await send(bindingsRoute.GET, alice, "GET", bindingsUrl, { id: skillId })).body.captured as { eventId: string; enrollable: boolean; identity: string | null; problem: string | null; from: string }[];
    assert.deepEqual(captured.map((message) => message.eventId).sort(), [eventId, unauthenticated].sort(), "only messages carrying this skill's code");
    const good = captured.find((message) => message.eventId === eventId)!;
    assert.deepEqual([good.enrollable, good.identity, good.problem, good.from.includes("@")], [true, "list:invoices.example.com", null, true]);
    assert.deepEqual(Object.keys(good).sort(), ["enrollable", "eventId", "from", "identity", "problem", "receivedAt", "sharedAddress"], "metadata only, no text");
    const bad = captured.find((message) => message.eventId === unauthenticated)!;
    assert.deepEqual([bad.enrollable, bad.identity], [false, null]);

    const refused = await send(bindingsRoute.POST, alice, "POST", bindingsUrl, { id: skillId, body: { eventId: unauthenticated } });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "not_enrollable");
    const enrolled = await send(bindingsRoute.POST, alice, "POST", bindingsUrl, { id: skillId, body: { eventId } });
    assert.equal(enrolled.status, 201, enrolled.text);
    assert.deepEqual([enrolled.body.sourceKind, enrolled.body.sourceIdentity, enrolled.body.enabled, enrolled.body.enrolledFromEvent, enrolled.body.sharedAddress], ["list", "list:invoices.example.com", true, eventId, "agent@agents.example.com"]);
    assert.equal((await send(bindingsRoute.POST, alice, "POST", bindingsUrl, { id: skillId, body: { eventId } })).body.id, enrolled.body.id, "enrolling again returns the same binding");
    const afterEnroll = (await send(bindingsRoute.GET, alice, "GET", bindingsUrl, { id: skillId })).body;
    assert.deepEqual(afterEnroll.captured.map((message: { eventId: string }) => message.eventId), [unauthenticated], "an enrolled feed's test message is not offered again");
    assert.equal(afterEnroll.bindings.length, 1);
    assert.equal((await send(bindingsRoute.POST, alice, "POST", bindingsUrl, { id: skillId, body: { eventId: "nope" } })).status, 400);

    // Activity: decisions with who and what, no text; research status entries; filters and paging.
    const generation = (await detailOf(api, skillId)).activation!.generation;
    const seed = { agentId: agent.id, skillId, versionId: version.id, bindingId: enrolled.body.id as string, generation };
    await seedDecision(pool, seed, { mode: "shadow", action: "review", subject: "Updated bank details", from: "accounts@vendor.example.com", reason: "matched:bank-change" });
    await seedDecision(pool, seed, { mode: "shadow", action: "forward", subject: "Invoice INV-9", reason: "matched:invoice-to-finance" });
    const activity = await send(activityRoute.GET, alice, "GET", "/api/agent/activity");
    assert.equal(activity.status, 200, activity.text);
    const items = (activity.body as ActivityResponse).items;
    assert.equal(items.filter((item) => item.kind === "decision").length, 2);
    const research = items.find((item) => item.kind === "research");
    assert.ok(research && research.kind === "research" && research.status === "ready_for_review" && research.revision === 2);
    assert.equal(research.approvedVersion, 1, "the run version 1 was approved from says so");
    const decision = items.find((item) => item.kind === "decision" && item.action === "review");
    assert.ok(decision && decision.kind === "decision");
    assert.deepEqual([decision.from.address, decision.subject, decision.reason, decision.versionNumber, decision.mode, decision.skillTitle], ["accounts@vendor.example.com", "Updated bank details", "matched:bank-change", 1, "shadow", "Invoice triage"]);
    assert.ok(!activity.text.includes("must never be returned"), "mail text never appears");
    assert.equal(Number.isNaN(Date.parse(decision.at)), false);

    const page = await send(activityRoute.GET, alice, "GET", "/api/agent/activity?limit=2");
    assert.equal(page.body.items.length, 2);
    assert.match(page.body.next, /\|/);
    const rest = await send(activityRoute.GET, alice, "GET", `/api/agent/activity?limit=2&before=${encodeURIComponent(page.body.next)}`);
    assert.equal(rest.body.items.length, 1);
    assert.equal(rest.body.next, null);
    assert.equal((await send(activityRoute.GET, alice, "GET", `/api/agent/activity?skill=${skillId}&mode=shadow`)).body.items.length, 2);
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?mode=live")).body.items.length, 0);
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?status=approved&kind=research")).body.items.length, 1);
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?status=ready_for_review")).body.items.length, 0, "an approved run is no longer waiting for review");
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?kind=decision")).body.items.length, 2);
    assert.deepEqual((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?kind=research")).body.items.map((item: { kind: string }) => item.kind), ["research"]);
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?status=approved&kind=decision")).body.items.length, 0);
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?kind=")).body.items.length, 3, "an empty kind is ignored");
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?kind=send")).status, 400);
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?skill=&mode=&status=&before=")).body.items.length, 3, "empty filters are ignored");
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?mode=sometimes")).status, 400);
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?before=yesterday")).status, 400);
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?limit=0")).status, 400);
    assert.equal((await send(activityRoute.GET, alice, "GET", "/api/agent/activity?color=blue")).status, 400);
    assert.equal(((await detailOf(api, skillId)).recentDecisions).length, 2);

    // Retiring the feed pauses the skill so nothing keeps acting, and the feed can be enrolled again.
    const retired = await send(bindingsRoute.DELETE, alice, "DELETE", bindingsUrl, { id: skillId, body: { bindingId: enrolled.body.id } });
    assert.equal(retired.status, 200, retired.text);
    assert.equal(retired.body.enabled, false);
    detail = await detailOf(api, skillId);
    assert.deepEqual([detail.activation?.mode, detail.activation?.generation, detail.stage], ["paused", 5, "paused"]);
    assert.deepEqual(detail.bindings.bindings, []);
    const again = await captureTestMessage(pool, { agent, skill: { id: skillId } }, { sourceIdentity: "list:invoices.example.com" });
    const reenrolled = await send(bindingsRoute.POST, alice, "POST", bindingsUrl, { id: skillId, body: { eventId: again } });
    assert.equal(reenrolled.status, 201);
    assert.notEqual(reenrolled.body.id, enrolled.body.id);
    assert.equal((await send(bindingsRoute.DELETE, alice, "DELETE", `${bindingsUrl}?bindingId=${reenrolled.body.id}`, { id: skillId })).status, 200, "the id may come in the query");
    assert.equal((await send(bindingsRoute.DELETE, alice, "DELETE", bindingsUrl, { id: skillId, body: { bindingId: "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b" } })).status, 404);
    assert.equal((await send(bindingsRoute.DELETE, alice, "DELETE", bindingsUrl, { id: skillId, body: { bindingId: "nope" } })).status, 404);

    // The audit trail records the owner's acts, never mail.
    const operations = (await pool.query<{ operation: string }>("select operation from audit_events where agent_id = $1", [agent.id])).rows.map((row) => row.operation);
    for (const expected of ["skill.create", "research.start", "research.scope", "research.answers", "skill.approve", "activation.set", "binding.enroll", "binding.disable", "subagent.attach"]) {
      assert.ok(operations.includes(expected), expected);
    }
    assert.ok((await pool.query("select 1 from audit_events where actor = $1 limit 1", [`owner:${alice.user.id}`])).rowCount);
  });
});

test("a new run of an approved skill keeps the earlier version running and shows where it stands", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice } = api;
    const { drain } = worker(pool);
    const created = await createSkill(api);
    const skillId = created.skill.id;
    await send(importsRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/imports`, { id: skillId, form: formOf([{ name: "examples.csv", content: invoiceCsv(40), type: "text/csv" }]) });
    await drain();
    const runId = created.research!.id;
    // The bare source is accepted as a scope too.
    const scoped = await send(researchRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/research`, { id: skillId, body: { action: "confirm_scope", runId, scope: { kind: "import" } } });
    assert.equal(scoped.status, 200, scoped.text);
    await drain();
    await send(answersRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/answers`, { id: skillId, body: { answers: QUESTION_ANSWERS, recipients: [FINANCE_INPUT] } });
    await drain();
    const ready = (await detailOf(api, skillId)).research!;
    const approved = await send(approveRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/approve`, { id: skillId, body: { runId, revision: ready.revision, digest: ready.digest } });
    await send(activationRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/activation`, { id: skillId, body: { mode: "shadow", versionId: approved.body.id } });

    // Starting again while the run is finished is a new run; starting twice is refused.
    const started = await send(researchRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/research`, { id: skillId, body: { action: "start" } });
    assert.equal(started.status, 201, started.text);
    assert.equal((started.body as ResearchView).status, "queued");
    assert.notEqual(started.body.id, runId);
    assert.equal((await send(researchRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/research`, { id: skillId, body: { action: "start" } })).status, 409);
    let detail = await detailOf(api, skillId);
    assert.equal(detail.stage, "interpreting");
    assert.equal(detail.activation?.mode, "shadow", "the earlier version keeps running");
    assert.equal(detail.skill.authoringState, "researching");

    // Cancelling stops the run; the skill goes back to showing how it runs.
    const cancelled = await send(researchRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/research`, { id: skillId, body: { action: "cancel", runId: started.body.id } });
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal(cancelled.body.status, "cancelled");
    detail = await detailOf(api, skillId);
    assert.equal(detail.stage, "shadow");
    assert.equal((await send(researchRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/research`, { id: skillId, body: { action: "cancel", runId: started.body.id } })).status, 200, "cancelling twice changes nothing");
    assert.equal((await send(researchRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/research`, { id: skillId, body: { action: "pause" } })).status, 400);
    assert.equal((await send(researchRoute.POST, alice, "POST", `/api/agent/skills/${skillId}/research`, { id: skillId, body: { action: "confirm_scope", runId: started.body.id, scope: { source: { kind: "import" } } } })).status, 409);
  });
});

test("the catalog lists browser skills with their link and email skills together, and the profile counts them", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice, bob } = api;
    await seedProcedure(alice.user.id, "session-alice-licence", { title: "Renew licence", goal: "Renew the trade licence." });
    await seedProcedure(bob.user.id, "session-bob-private-1", { title: "Bob's private task", goal: "Not for Alice." });
    const email = await createSkill(api, { title: "Inbox triage", goal: "Triage the finance inbox." });

    const list = await send(skillsRoute.GET, alice, "GET", "/api/agent/skills");
    assert.equal(list.status, 200, list.text);
    const skills = (list.body as SkillListResponse).skills;
    assert.deepEqual(skills.map((skill) => [skill.kind, skill.title]).sort(), [["browser_legacy", "Renew licence"], ["email_triage", "Inbox triage"]]);
    const browser = skills.find((skill) => skill.kind === "browser_legacy")!;
    assert.deepEqual([browser.procedureId, browser.href, browser.stage, browser.authoringState, browser.activation, browser.latestRun, browser.goal], ["session-alice-licence", "/?skill=session-alice-licence", null, null, null, null, "Renew the trade licence."]);
    assert.equal(browser.createdAt, new Date(1_700_000_000_000).toISOString(), "dated by when it was taught");
    const emailItem = skills.find((skill) => skill.kind === "email_triage")!;
    assert.deepEqual([emailItem.id, emailItem.procedureId, emailItem.href, emailItem.stage, emailItem.authoringState, emailItem.latestRun?.status, emailItem.versions], [email.skill.id, null, null, "interpreting", "researching", "queued", 0]);
    assert.ok(!JSON.stringify(skills).includes("Bob"), "another owner's procedure is not listed");

    // Mirrored once per procedure and owner: reading again does not duplicate.
    await send(skillsRoute.GET, alice, "GET", "/api/agent/skills");
    const mirrors = async () => (await pool.query("select count(*)::int as n from skills where kind = 'browser_legacy'")).rows[0].n as number;
    assert.equal(await mirrors(), 1);
    await seedProcedure(alice.user.id, "session-alice-other-2", { title: "File a notary request", goal: "Notarize." });
    const profile = (await send(agentRoute.GET, alice, "GET", "/api/agent")).body as AgentView;
    assert.equal(profile.counts.browserSkills, 2);
    assert.equal(profile.counts.emailSkills, 1);
    assert.equal((await send(agentRoute.GET, bob, "GET", "/api/agent")).body.counts.browserSkills, 1);
    assert.equal(await mirrors(), 3);

    // A renamed procedure refreshes its mirror; one that is gone from disk is no longer shown (the mirror is never deleted).
    const task = { title: "Renew trade licence", goal: "Renew the trade licence.", start_url: "https://example.com", inputs: [], instructions: "1. Go", approval_before: [], done_when: [], stop_and_ask_if: [], questions: [] };
    await writeFile(path.join(TEST_RUNS_DIR, "session-alice-licence", "task.json"), JSON.stringify(task));
    await rm(path.join(TEST_RUNS_DIR, "session-alice-other-2"), { recursive: true });
    const later = (await send(skillsRoute.GET, alice, "GET", "/api/agent/skills")).body as SkillListResponse;
    assert.deepEqual(later.skills.map((skill) => skill.title).sort(), ["Inbox triage", "Renew trade licence"]);
    assert.equal((await send(agentRoute.GET, alice, "GET", "/api/agent")).body.counts.browserSkills, 1);
    assert.equal(await mirrors(), 3);

    // A browser skill has no email detail, and cannot be edited as one.
    assert.equal((await send(skillRoute.GET, alice, "GET", `/api/agent/skills/${browser.id}`, { id: browser.id })).status, 404);
    assert.equal((await send(skillRoute.PATCH, alice, "PATCH", `/api/agent/skills/${browser.id}`, { id: browser.id, body: { title: "x" } })).status, 404);
  });
});

test("a skill can be renamed and re-worded, and a bad edit is refused", { skip }, async () => {
  await withApi(async (api) => {
    const { alice } = api;
    const { skill } = await createSkill(api);
    const url = `/api/agent/skills/${skill.id}`;
    const patched = await send(skillRoute.PATCH, alice, "PATCH", url, { id: skill.id, body: { title: "  Finance inbox  ", goal: "Only forward invoices." } });
    assert.equal(patched.status, 200, patched.text);
    assert.deepEqual([patched.body.skill.title, patched.body.skill.goal], ["Finance inbox", "Only forward invoices."]);
    assert.equal(patched.body.skill.intent.text, "Forward vendor invoices to Finance and hold anything about bank details.", "the first description is kept as intent");
    assert.equal((await send(skillRoute.PATCH, alice, "PATCH", url, { id: skill.id, body: {} })).status, 400);
    assert.equal((await send(skillRoute.PATCH, alice, "PATCH", url, { id: skill.id, body: { title: "" } })).status, 400);
    assert.equal((await send(skillRoute.PATCH, alice, "PATCH", url, { id: skill.id, body: { color: "red" } })).status, 400);
    assert.equal((await send(skillRoute.PATCH, alice, "PATCH", url, { id: skill.id, body: "{ not json" })).status, 400);
    assert.equal((await send(skillsRoute.POST, alice, "POST", "/api/agent/skills", { body: { title: "No goal" } })).status, 400);
    assert.equal((await send(skillsRoute.POST, alice, "POST", "/api/agent/skills", { body: { title: "x", goal: "y", status: "approved" } })).status, 400);
    assert.equal((await send(skillsRoute.POST, alice, "POST", "/api/agent/skills", { body: { title: "x".repeat(121), goal: "y" } })).status, 400);
    const huge = await send(skillsRoute.POST, alice, "POST", "/api/agent/skills", { body: JSON.stringify({ title: "x", goal: "y".repeat(300 * 1024) }) });
    assert.equal(huge.status, 413);
    assert.equal((await send(skillsRoute.GET, alice, "GET", "/api/agent/skills")).body.skills.length, 1, "a refused create leaves nothing behind");
  });
});
