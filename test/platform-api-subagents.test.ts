// Subagents through the owner APIs: the vetted templates, attaching one with its stages and the skills it serves,
// changing or disabling it, and removing it. Every change moves the agent's revision, so a stale approval is refused.
import { send, testDatabaseUrl, withApi } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as agentRoute from "../app/api/agent/route";
import * as skillsRoute from "../app/api/agent/skills/route";
import * as subagentRoute from "../app/api/agent/subagents/[id]/route";
import * as subagentsRoute from "../app/api/agent/subagents/route";
import type { AgentView, EmailSkillDetail, SubagentView, SubagentsResponse } from "../lib/platform/views";

const skip = !testDatabaseUrl();

test("an owner attaches, scopes, disables, and removes a subagent, and each real change moves the agent's revision", { skip }, async () => {
  await withApi(async (api) => {
    const { alice } = api;
    const skill = ((await send(skillsRoute.POST, alice, "POST", "/api/agent/skills", { body: { title: "Invoice triage", goal: "Forward invoices." } })).body as EmailSkillDetail).skill;
    const revision = async () => ((await send(agentRoute.GET, alice, "GET", "/api/agent")).body as AgentView).revision;
    const list = async () => (await send(subagentsRoute.GET, alice, "GET", "/api/agent/subagents")).body as SubagentsResponse;
    const patch = (id: string, body: unknown) => send(subagentRoute.PATCH, alice, "PATCH", `/api/agent/subagents/${id}`, { id, body });
    const start = await revision();

    // What can be attached.
    const before = await list();
    assert.deepEqual(before.attachments, []);
    assert.equal(before.templates.length, 1);
    assert.deepEqual(before.templates[0], {
      id: "evidence-reviewer", version: 1, name: "Evidence reviewer",
      description: "Checks contradictions, missing example types, and weak rules during research.",
      capabilities: ["read_evidence"], allowedStages: ["research", "synthesis"], defaultScope: { evidence: "cited_by_rules" }, attached: false,
    });

    // Attach: for every skill unless told otherwise.
    const attach = await send(subagentsRoute.POST, alice, "POST", "/api/agent/subagents", { body: { templateId: "evidence-reviewer", displayName: "  Reviewer  ", allowedStages: ["research", "synthesis"] } });
    assert.equal(attach.status, 201, attach.text);
    const view = attach.body as SubagentView;
    assert.deepEqual(
      [view.displayName, view.templateName, view.capabilities, view.stages, view.allSkills, view.skills, view.enabled, view.revision, view.scope],
      ["Reviewer", "Evidence reviewer", ["read_evidence"], ["research", "synthesis"], true, [], true, 1, { evidence: "cited_by_rules" }],
    );
    assert.equal(await revision(), start + 1);
    const after = await list();
    assert.equal(after.templates[0]?.attached, true);
    assert.equal(after.attachments.length, 1);
    assert.equal(((await send(agentRoute.GET, alice, "GET", "/api/agent")).body as AgentView).counts.subagents, 1);

    // Refused: the same template twice, an unknown one, a stage it cannot run in, skills that are not the owner's, junk.
    const refuse = async (body: unknown, status: number) => assert.equal((await send(subagentsRoute.POST, alice, "POST", "/api/agent/subagents", { body })).status, status, JSON.stringify(body));
    await refuse({ templateId: "evidence-reviewer", displayName: "Again", allowedStages: ["research"] }, 409);
    await refuse({ templateId: "mind-reader", displayName: "X", allowedStages: ["research"] }, 400);
    await refuse({ templateId: "evidence-reviewer", displayName: "X", allowedStages: ["classify"] }, 400);
    await refuse({ templateId: "evidence-reviewer", displayName: "X", allowedStages: [] }, 400);
    await refuse({ templateId: "evidence-reviewer", displayName: "X", allowedStages: ["research"], skillIds: [randomUUID()] }, 400);
    await refuse({ templateId: "evidence-reviewer", allowedStages: ["research"] }, 400);
    await refuse({ templateId: "evidence-reviewer", displayName: "X", allowedStages: ["research"], enabled: false }, 400);
    assert.equal(await revision(), start + 1, "refused attachments change nothing");

    // Change: name and the skills it serves.
    const scoped = await patch(view.id, { displayName: "Careful reviewer", skillIds: [skill.id] });
    assert.equal(scoped.status, 200, scoped.text);
    assert.deepEqual([scoped.body.displayName, scoped.body.allSkills, scoped.body.skills, scoped.body.revision], ["Careful reviewer", false, [{ id: skill.id, title: "Invoice triage" }], 2]);
    assert.equal(await revision(), start + 2);
    assert.equal((await patch(view.id, { skillIds: [skill.id] })).body.revision, 2, "saving the same thing changes nothing");
    assert.equal(await revision(), start + 2);

    // Stages, enabling and disabling, and back to every skill.
    assert.deepEqual((await patch(view.id, { allowedStages: ["synthesis"] })).body.stages, ["synthesis"]);
    const disabled = await patch(view.id, { enabled: false });
    assert.deepEqual([disabled.status, disabled.body.enabled], [200, false]);
    assert.equal(((await send(agentRoute.GET, alice, "GET", "/api/agent")).body as AgentView).counts.subagents, 0, "a disabled subagent is not counted");
    assert.equal((await patch(view.id, { enabled: true, skillIds: null })).body.allSkills, true);
    assert.equal((await patch(view.id, {})).status, 400);
    assert.equal((await patch(view.id, { allowedStages: ["classify"] })).status, 400);
    assert.equal((await patch(view.id, { skillIds: [randomUUID()] })).status, 400);
    assert.equal((await patch(view.id, { name: "x" })).status, 400);

    // Remove: gone from the list, the template can be attached again, and a removed one cannot be changed.
    const removed = await send(subagentRoute.DELETE, alice, "DELETE", `/api/agent/subagents/${view.id}`, { id: view.id });
    assert.deepEqual([removed.status, removed.body], [200, { ok: true }]);
    const gone = await list();
    assert.deepEqual([gone.attachments, gone.templates[0]?.attached], [[], false]);
    assert.equal((await send(subagentRoute.DELETE, alice, "DELETE", `/api/agent/subagents/${view.id}`, { id: view.id })).status, 404);
    assert.equal((await patch(view.id, { enabled: true })).status, 404);
    assert.equal((await patch("not-an-id", { enabled: true })).status, 404);
    const again = await send(subagentsRoute.POST, alice, "POST", "/api/agent/subagents", { body: { templateId: "evidence-reviewer", displayName: "Reviewer", allowedStages: ["research"], skillIds: [skill.id] } });
    assert.equal(again.status, 201, again.text);
    assert.notEqual(again.body.id, view.id);

    // Every change is audited under its own verb.
    const operations = (await api.pool.query<{ operation: string }>("select operation from audit_events where operation like 'subagent.%'")).rows.map((row) => row.operation);
    for (const expected of ["subagent.attach", "subagent.update", "subagent.remove"]) assert.ok(operations.includes(expected), expected);
  });
});
