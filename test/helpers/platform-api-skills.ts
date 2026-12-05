// Drives a skill through the owner APIs to a given point, so a test about something later (isolation, bindings, effects)
// starts from state built the way the dashboard builds it.
import assert from "node:assert/strict";
import * as answersRoute from "../../app/api/agent/skills/[id]/answers/route";
import * as approveRoute from "../../app/api/agent/skills/[id]/approve/route";
import * as activationRoute from "../../app/api/agent/skills/[id]/activation/route";
import * as importsRoute from "../../app/api/agent/skills/[id]/imports/route";
import * as researchRoute from "../../app/api/agent/skills/[id]/research/route";
import * as skillRoute from "../../app/api/agent/skills/[id]/route";
import * as skillsRoute from "../../app/api/agent/skills/route";
import type { ActivationView, EmailSkillDetail, VersionView } from "../../lib/platform/views";
import { invoiceCsv } from "../fixtures/research-data";
import { formOf, send, worker, type Api, type Handler, type Session } from "./platform-api";

export const FINANCE_INPUT = { id: "finance", address: "finance@example.com", label: "Finance" };
export const QUESTION_ANSWERS = { "q-bank-changes": "always", "q-attachments": "review", "q-new-vendors": "review" };

export type ReviewedSkill = { skillId: string; runId: string; revision: number; digest: string; detail: EmailSkillDetail };

/** A skill created, given 40 example messages, researched, answered once, and waiting for review. */
export async function reviewedSkill(api: Api, session: Session, title = "Invoice triage"): Promise<ReviewedSkill> {
  const { drain } = worker(api.pool);
  const created = await send(skillsRoute.POST, session, "POST", "/api/agent/skills", { body: { title, goal: "Forward vendor invoices to Finance and hold anything about bank details." } });
  assert.equal(created.status, 201, created.text);
  const skillId = (created.body as EmailSkillDetail).skill.id;
  const runId = (created.body as EmailSkillDetail).research!.id;
  const post = (route: Handler, path: string, body: unknown) => send(route, session, "POST", `/api/agent/skills/${skillId}/${path}`, { id: skillId, body });
  const upload = await send(importsRoute.POST, session, "POST", `/api/agent/skills/${skillId}/imports`, { id: skillId, form: formOf([{ name: "examples.csv", content: invoiceCsv(40), type: "text/csv" }]) });
  assert.equal(upload.status, 200, upload.text);
  await drain();
  assert.equal((await post(researchRoute.POST, "research", { action: "confirm_scope", runId, scope: { source: { kind: "import" } } })).status, 200);
  await drain();
  assert.equal((await post(answersRoute.POST, "answers", { answers: QUESTION_ANSWERS, recipients: [FINANCE_INPUT] })).status, 200);
  await drain();
  const detail = (await send(skillRoute.GET, session, "GET", `/api/agent/skills/${skillId}`, { id: skillId })).body as EmailSkillDetail;
  assert.equal(detail.research?.status, "ready_for_review");
  return { skillId, runId, revision: detail.research!.revision, digest: detail.research!.digest!, detail };
}

export type ApprovedSkill = ReviewedSkill & { version: VersionView };

/** A reviewed skill, approved as version 1. */
export async function approvedSkill(api: Api, session: Session, title?: string): Promise<ApprovedSkill> {
  const reviewed = await reviewedSkill(api, session, title);
  const approved = await send(approveRoute.POST, session, "POST", `/api/agent/skills/${reviewed.skillId}/approve`, {
    id: reviewed.skillId,
    body: { runId: reviewed.runId, revision: reviewed.revision, digest: reviewed.digest },
  });
  assert.equal(approved.status, 201, approved.text);
  return { ...reviewed, version: approved.body as VersionView };
}

/** Sets the skill's activation through the API. */
export async function activate(session: Session, skill: ApprovedSkill, body: { mode: "paused" | "shadow" | "live"; allowedRecipients?: string[]; dailyCap?: number }): Promise<ActivationView> {
  const reply = await send(activationRoute.POST, session, "POST", `/api/agent/skills/${skill.skillId}/activation`, { id: skill.skillId, body: { versionId: skill.version.id, ...body } });
  assert.equal(reply.status, 200, reply.text);
  return reply.body as ActivationView;
}
