// Activity's filters and research rows (app/components/agent/format.ts), after the live run: one Status list mixed send
// statuses with research statuses, and a research run that had produced version 1 still read "Ready for review". No React,
// no DOM, no fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTIVITY_KIND_CHOICES,
  activityKindOf,
  activityQuery,
  activityStatusChoices,
  attentionActivityFilters,
  EFFECT_STATUSES,
  effectStatusValue,
  HELD_STATUS_VALUE,
  normalizeActivityFilters,
  RESEARCH_STATUSES,
  researchActivityText,
  runStatusValue,
  withActivityKind,
  type ActivityFilters,
} from "../app/components/agent/format";
import { ACTIVITY_STATUSES, RUN_APPROVED_STATUS } from "../lib/platform/activity";

const NONE: ActivityFilters = { skill: "", mode: "", status: "", action: "", kind: "" };

test("the status filter offers only the statuses of the kind of row chosen", () => {
  // Live run: one Status list mixed "Queued to send" and "Sent" with "Reading your description" and "Needs your answers".
  assert.deepEqual(ACTIVITY_KIND_CHOICES.map((choice) => choice.value), ["", "decision", "held", "research"]);
  assert.deepEqual(activityStatusChoices(""), [], "everything at once: no status of one kind");
  assert.deepEqual(activityStatusChoices("held"), [], "held mail has no status");
  assert.deepEqual(activityStatusChoices("decision").map((choice) => choice.value), EFFECT_STATUSES.map(effectStatusValue));
  assert.deepEqual(activityStatusChoices("research").map((choice) => choice.value), [...RESEARCH_STATUSES.map(runStatusValue), "run:approved"]);
  assert.ok(activityStatusChoices("decision").every((choice) => choice.value.startsWith("effect:")));
  assert.ok(activityStatusChoices("research").every((choice) => choice.value.startsWith("run:")));
  // Every value is one the route accepts once its prefix is read.
  for (const choice of [...activityStatusChoices("decision"), ...activityStatusChoices("research")]) {
    assert.ok((ACTIVITY_STATUSES as readonly string[]).includes(choice.value.slice(choice.value.indexOf(":") + 1)), choice.value);
  }
  assert.equal(RUN_APPROVED_STATUS, "approved");
});

test("choosing a kind clears what does not apply to it, and the query names the kind", () => {
  const sent = { ...NONE, kind: "decision", status: effectStatusValue("sent"), action: "forward", mode: "live" };
  assert.deepEqual(withActivityKind(sent, "research"), { ...NONE, kind: "research" }, "a send status, an outcome and a mode do not apply to research");
  assert.deepEqual(withActivityKind(sent, "held"), { ...NONE, kind: "held", mode: "live" }, "held mail has a mode, no status or outcome");
  assert.deepEqual(withActivityKind(sent, "decision"), sent, "the same kind keeps everything");
  assert.deepEqual(withActivityKind(sent, ""), { ...sent, kind: "", status: "" }, "everything at once has no status");
  assert.equal(activityQuery({ ...NONE, kind: "research" }), "kind=research&limit=50");
  assert.equal(activityQuery({ ...NONE, kind: "research", status: runStatusValue("ready_for_review") }), "status=ready_for_review&kind=research&limit=50");
  assert.equal(activityQuery({ ...NONE, kind: "research", status: "run:approved" }), "status=approved&kind=research&limit=50");
  // Filters the tab is opened with, old or new, start with their kind explicit.
  assert.deepEqual(normalizeActivityFilters({ ...NONE, status: HELD_STATUS_VALUE }), { ...NONE, kind: "held" });
  assert.deepEqual(normalizeActivityFilters({ ...NONE, ...attentionActivityFilters("effects") }), { ...NONE, kind: "decision", status: "effect:unknown" });
  assert.equal(activityKindOf({ status: runStatusValue("failed") }), "research");
  assert.equal(activityKindOf({ status: "", kind: "bogus" }), "");
});

test("a research row whose manual was approved says so instead of Ready for review", () => {
  // Live run: "Research: Ready for review · revision 2" after version 1 was approved from it.
  assert.deepEqual(researchActivityText({ status: "ready_for_review", approvedVersion: 1 }), { title: "Research: approved as version 1", tone: "ok" });
  assert.deepEqual(researchActivityText({ status: "ready_for_review", approvedVersion: null }), { title: "Research: Ready for review", tone: "muted" });
  assert.deepEqual(researchActivityText({ status: "failed", approvedVersion: null }), { title: "Research: Failed", tone: "bad" });
});
