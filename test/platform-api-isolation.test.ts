// Owner isolation: every route that takes an id answers a second owner exactly as it answers an id that never existed
// (404, same body), whether the foreign id is in the path or in the body, and nothing of the first owner changes.
import { formOf, send, testDatabaseUrl, withApi, type Reply } from "./helpers/platform-api";
import { activate, approvedSkill } from "./helpers/platform-api-skills";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as activityRoute from "../app/api/agent/activity/route";
import * as agentRoute from "../app/api/agent/route";
import * as connectionRoute from "../app/api/agent/connections/[id]/route";
import * as connectionsRoute from "../app/api/agent/connections/route";
import * as effectRoute from "../app/api/agent/effects/[id]/route";
import * as activationRoute from "../app/api/agent/skills/[id]/activation/route";
import * as answersRoute from "../app/api/agent/skills/[id]/answers/route";
import * as approveRoute from "../app/api/agent/skills/[id]/approve/route";
import * as bindingsRoute from "../app/api/agent/skills/[id]/bindings/route";
import * as importsRoute from "../app/api/agent/skills/[id]/imports/route";
import * as templateRoute from "../app/api/agent/skills/[id]/imports/template/route";
import * as narrationRoute from "../app/api/agent/skills/[id]/narration/route";
import * as researchRoute from "../app/api/agent/skills/[id]/research/route";
import * as skillRoute from "../app/api/agent/skills/[id]/route";
import * as skillsRoute from "../app/api/agent/skills/route";
import * as subagentRoute from "../app/api/agent/subagents/[id]/route";
import * as subagentsRoute from "../app/api/agent/subagents/route";
import { enrollmentCode } from "../lib/platform/activations";
import { createConnection } from "../lib/platform/connections";
import type { ActivityResponse, AgentView, EmailSkillDetail, SkillListResponse, SubagentsResponse } from "../lib/platform/views";
import { captureTestMessage } from "./helpers/platform-fixtures";
import { seedEffect, type LiveSeed } from "./platform-outbox-fixtures";

const skip = !testDatabaseUrl();

type Ids = { skill: string; run: string; version: string; binding: string; event: string; attachment: string; connection: string; effect: string };
const randomIds = (): Ids => ({ skill: randomUUID(), run: randomUUID(), version: randomUUID(), binding: randomUUID(), event: randomUUID(), attachment: randomUUID(), connection: randomUUID(), effect: randomUUID() });

test("a second owner cannot see, change, or tell apart anything of the first", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice, bob } = api;
    const aliceAgent = await api.agentOf(alice);

    // Alice has everything an owner can have.
    const skill = await approvedSkill(api, alice);
    const activation = await activate(alice, skill, { mode: "shadow" });
    const eventId = await captureTestMessage(pool, { agent: aliceAgent, skill: { id: skill.skillId } }, { sourceIdentity: "list:invoices.example.com" });
    const spareEvent = await captureTestMessage(pool, { agent: aliceAgent, skill: { id: skill.skillId } }, { sourceIdentity: "list:spare.example.com" });
    const enrolled = await send(bindingsRoute.POST, alice, "POST", `/api/agent/skills/${skill.skillId}/bindings`, { id: skill.skillId, body: { eventId } });
    assert.equal(enrolled.status, 201, enrolled.text);
    const attached = await send(subagentsRoute.POST, alice, "POST", "/api/agent/subagents", { body: { templateId: "evidence-reviewer", displayName: "Reviewer", allowedStages: ["research"] } });
    assert.equal(attached.status, 201, attached.text);
    const connection = await createConnection(pool, aliceAgent.id, { vendor: "composio_connect", accountLabel: "Work Gmail" }, `owner:${alice.user.id}`);
    const effect = await seedEffect(pool, { agent: aliceAgent, skill: { id: skill.skillId }, version: { id: skill.version.id }, activation, bindingId: enrolled.body.id } as unknown as LiveSeed, { status: "unknown" });

    const mine: Ids = { skill: skill.skillId, run: skill.runId, version: skill.version.id, binding: enrolled.body.id, event: spareEvent, attachment: attached.body.id, connection: connection.id, effect: effect.effectId };
    const bobSkill = ((await send(skillsRoute.POST, bob, "POST", "/api/agent/skills", { body: { title: "Bob's skill", goal: "Triage Bob's inbox." } })).body as EmailSkillDetail).skill.id;

    type Case = { label: string; own?: true; call: (ids: Ids) => Promise<Reply> };
    const audioForm = () => formOf([{ name: "narration.webm", content: new Uint8Array(10), type: "audio/webm" }], "audio");
    const skillUrl = (ids: Ids, tail = "") => `/api/agent/skills/${ids.skill}${tail}`;
    const asBob = (route: Parameters<typeof send>[0], method: string, path: (ids: Ids) => string, options: (ids: Ids) => Record<string, unknown>, pick: (ids: Ids) => string) =>
      (ids: Ids) => send(route, bob, method, path(ids), { id: pick(ids), ...options(ids) });
    const onSkill = (route: Parameters<typeof send>[0], method: string, tail: string, options: (ids: Ids) => Record<string, unknown> = () => ({})) => asBob(route, method, (ids) => skillUrl(ids, tail), options, (ids) => ids.skill);
    const cases: Case[] = [
      // The skill's own id, in the path.
      { label: "skill detail", call: onSkill(skillRoute.GET, "GET", "") },
      { label: "skill edit", call: onSkill(skillRoute.PATCH, "PATCH", "", () => ({ body: { title: "Hijacked" } })) },
      { label: "narration", call: onSkill(narrationRoute.POST, "POST", "/narration", () => ({ form: audioForm() })) },
      { label: "import", call: onSkill(importsRoute.POST, "POST", "/imports", () => ({ form: formOf([{ name: "a.csv", content: "x" }]) })) },
      { label: "import template", call: onSkill(templateRoute.GET, "GET", "/imports/template") },
      { label: "research start", call: onSkill(researchRoute.POST, "POST", "/research", () => ({ body: { action: "start" } })) },
      { label: "scope", call: onSkill(researchRoute.POST, "POST", "/research", (ids) => ({ body: { action: "confirm_scope", runId: ids.run, scope: { source: { kind: "import" } } } })) },
      { label: "cancel", call: onSkill(researchRoute.POST, "POST", "/research", (ids) => ({ body: { action: "cancel", runId: ids.run } })) },
      { label: "answers", call: onSkill(answersRoute.POST, "POST", "/answers", () => ({ body: { answers: { "q-bank-changes": "always" } } })) },
      { label: "approve", call: onSkill(approveRoute.POST, "POST", "/approve", (ids) => ({ body: { runId: ids.run, revision: 2, digest: "0".repeat(64) } })) },
      { label: "activation", call: onSkill(activationRoute.POST, "POST", "/activation", (ids) => ({ body: { mode: "paused", versionId: ids.version } })) },
      { label: "bindings", call: onSkill(bindingsRoute.GET, "GET", "/bindings") },
      { label: "enroll", call: onSkill(bindingsRoute.POST, "POST", "/bindings", (ids) => ({ body: { eventId: ids.event } })) },
      { label: "retire", call: onSkill(bindingsRoute.DELETE, "DELETE", "/bindings", (ids) => ({ body: { bindingId: ids.binding } })) },
      // Bob's own skill, with ids from the body that are Alice's.
      { label: "scope with another owner's run", own: true, call: onSkill(researchRoute.POST, "POST", "/research", (ids) => ({ body: { action: "confirm_scope", runId: ids.run, scope: { source: { kind: "import" } } } })) },
      { label: "cancel another owner's run", own: true, call: onSkill(researchRoute.POST, "POST", "/research", (ids) => ({ body: { action: "cancel", runId: ids.run } })) },
      { label: "answer another owner's run", own: true, call: onSkill(answersRoute.POST, "POST", "/answers", (ids) => ({ body: { runId: ids.run, answers: { "q-bank-changes": "always" } } })) },
      { label: "approve another owner's run", own: true, call: onSkill(approveRoute.POST, "POST", "/approve", (ids) => ({ body: { runId: ids.run, revision: 2, digest: "0".repeat(64) } })) },
      { label: "activate another owner's version", own: true, call: onSkill(activationRoute.POST, "POST", "/activation", (ids) => ({ body: { mode: "shadow", versionId: ids.version } })) },
      { label: "enroll another owner's test message", own: true, call: onSkill(bindingsRoute.POST, "POST", "/bindings", (ids) => ({ body: { eventId: ids.event } })) },
      { label: "retire another owner's binding", own: true, call: onSkill(bindingsRoute.DELETE, "DELETE", "/bindings", (ids) => ({ body: { bindingId: ids.binding } })) },
      // Ids that are the resource.
      { label: "subagent edit", call: asBob(subagentRoute.PATCH, "PATCH", (ids) => `/api/agent/subagents/${ids.attachment}`, () => ({ body: { enabled: false } }), (ids) => ids.attachment) },
      { label: "subagent remove", call: asBob(subagentRoute.DELETE, "DELETE", (ids) => `/api/agent/subagents/${ids.attachment}`, () => ({}), (ids) => ids.attachment) },
      { label: "connection refresh", call: asBob(connectionRoute.GET, "GET", (ids) => `/api/agent/connections/${ids.connection}`, () => ({}), (ids) => ids.connection) },
      { label: "connection revoke", call: asBob(connectionRoute.DELETE, "DELETE", (ids) => `/api/agent/connections/${ids.connection}`, () => ({}), (ids) => ids.connection) },
      { label: "effect resolution", call: asBob(effectRoute.POST, "POST", (ids) => `/api/agent/effects/${ids.effect}`, () => ({ body: { resolution: "sent" } }), (ids) => ids.effect) },
    ];

    const nobody = randomIds();
    for (const { label, own, call } of cases) {
      const foreign = await call(own ? { ...mine, skill: bobSkill } : mine);
      const missing = await call(own ? { ...nobody, skill: bobSkill } : nobody);
      assert.equal(foreign.status, 404, `${label}: ${foreign.text}`);
      assert.deepEqual([foreign.status, foreign.body], [missing.status, missing.body], `${label}: another owner's id answers like an unknown one`);
      assert.ok(!foreign.text.includes(mine.skill) && !foreign.text.includes(aliceAgent.id), `${label}: the answer names nothing of the first owner`);
    }

    // Ids inside a body that must name one of the caller's own skills.
    const foreignSkill = await send(subagentsRoute.POST, bob, "POST", "/api/agent/subagents", { body: { templateId: "evidence-reviewer", displayName: "Mine", allowedStages: ["research"], skillIds: [mine.skill] } });
    const missingSkill = await send(subagentsRoute.POST, bob, "POST", "/api/agent/subagents", { body: { templateId: "evidence-reviewer", displayName: "Mine", allowedStages: ["research"], skillIds: [nobody.skill] } });
    assert.deepEqual([foreignSkill.status, foreignSkill.body], [missingSkill.status, missingSkill.body]);
    assert.equal(foreignSkill.status, 400);

    // Bob sees only what is his: no counts, no skills, no subagents, no connections, no activity of Alice's.
    const profile = (await send(agentRoute.GET, bob, "GET", "/api/agent")).body as AgentView;
    assert.deepEqual([profile.counts.shadowSkills, profile.counts.subagents, profile.counts.connections, profile.counts.unknownEffects, profile.counts.awaitingOwner], [0, 0, 0, 0, 0]);
    assert.deepEqual(((await send(skillsRoute.GET, bob, "GET", "/api/agent/skills")).body as SkillListResponse).skills.map((entry) => entry.id), [bobSkill]);
    assert.deepEqual(((await send(subagentsRoute.GET, bob, "GET", "/api/agent/subagents")).body as SubagentsResponse).attachments, []);
    assert.deepEqual((await send(connectionsRoute.GET, bob, "GET", "/api/agent/connections")).body.connections, []);
    const activity = await send(activityRoute.GET, bob, "GET", `/api/agent/activity?skill=${mine.skill}`);
    assert.deepEqual([activity.status, (activity.body as ActivityResponse).items], [200, []]);
    assert.ok(((await send(activityRoute.GET, bob, "GET", "/api/agent/activity")).body as ActivityResponse).items.every((item) => item.skillId === bobSkill));
    assert.ok(!(await send(bindingsRoute.GET, bob, "GET", `/api/agent/skills/${bobSkill}/bindings`)).text.includes(enrollmentCode(aliceAgent.id, mine.skill)));

    // And none of the attempts changed anything of Alice's.
    const after = (await send(skillRoute.GET, alice, "GET", `/api/agent/skills/${mine.skill}`, { id: mine.skill })).body as EmailSkillDetail;
    assert.equal(after.skill.title, "Invoice triage");
    assert.equal(after.research?.status, "ready_for_review");
    assert.deepEqual([after.activation?.mode, after.activation?.generation], ["shadow", 1]);
    assert.equal(after.bindings.bindings.length, 1);
    assert.equal(after.bindings.bindings[0]?.enabled, true);
    assert.equal(after.versions.length, 1);
    assert.equal(((await send(subagentsRoute.GET, alice, "GET", "/api/agent/subagents")).body as SubagentsResponse).attachments[0]?.enabled, true);
    assert.equal((await send(connectionsRoute.GET, alice, "GET", "/api/agent/connections")).body.connections[0]?.status, "pending");
    assert.equal((await pool.query("select status from outbox_effects where id = $1", [effect.effectId])).rows[0].status, "unknown");
    assert.equal((await pool.query("select count(*)::int as n from evidence_sources where skill_id = $1", [mine.skill])).rows[0].n, 1, "no examples were added");
    assert.equal((await pool.query("select count(*)::int as n from skills where agent_id = $1", [aliceAgent.id])).rows[0].n, 1);
  });
});
