// The dashboard helpers behind what the first live run showed the owner wrongly (app/components/agent/format.ts): answers
// blocked by a destination the owner removed, guard skips reported as reviews, stage labels, captured test messages that
// could not be told apart, CSV rows called files, and the email channel without its address (Activity's filter: agent-ui-activity.test.ts).
// No React, no DOM, no fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cancelRunLabel,
  canSubmitAnswers,
  capturedMessageText,
  destinationsEmptied,
  importResultText,
  manualRewriteFailed,
  missingDestinations,
  missingDestinationsText,
  notifyChannelChoices,
  notifyEmailNote,
  rewritingManual,
  runFailedText,
  skillStatusChip,
  skillSteps,
  stageText,
  STAGE_TEXT,
  toRecipientInput,
  undecidedText,
  validateRecipients,
  type RecipientRow,
} from "../app/components/agent/format";
import { ResearchStatus } from "../lib/platform/contracts";

// ---------------------------------------------------------------------------------------------------------------
// D2: the owner replaces the destination the history suggested

test("answers can be sent after the owner removes the destination the history suggested and adds their own under a new id", () => {
  // The draft forwards to the address seen in history; the owner removed that row and added the inbox they named.
  const rules = [{ action: "forward" as const, recipientId: "finance-example" }, { action: "review" as const, recipientId: undefined }];
  const rows: RecipientRow[] = [{ key: "new-1", id: "finance-inbox", label: "Finance inbox", address: "himanshu+finance@aqd.law", locked: false }];
  const recipients = toRecipientInput(rows);
  const validation = validateRecipients(rows);
  assert.equal(validation.ok, true);
  assert.deepEqual(missingDestinations(rules, recipients), ["finance-example"], "the draft still names the removed id");
  // Live run: Submit stayed disabled with "6 answers ready." until the new row took the old id.
  assert.equal(canSubmitAnswers({ status: "needs_answers", answered: 6, recipients: recipients.length, recipientsValid: validation.ok, missing: missingDestinations(rules, recipients) }), true);
});

test("sending answers still needs something to send, valid destinations, and a run that is waiting for answers", () => {
  const ok = { status: "needs_answers" as const, answered: 1, recipients: 0, recipientsValid: true, missing: [] as string[] };
  assert.equal(canSubmitAnswers(ok), true);
  assert.equal(canSubmitAnswers({ ...ok, answered: 0, recipients: 1 }), true, "a destination alone is something to send");
  assert.equal(canSubmitAnswers({ ...ok, answered: 0 }), false, "nothing to send");
  assert.equal(canSubmitAnswers({ ...ok, recipientsValid: false }), false, "a destination row with a problem");
  for (const status of ResearchStatus.options.filter((candidate) => candidate !== "needs_answers")) assert.equal(canSubmitAnswers({ ...ok, status }), false, status);
  assert.equal(canSubmitAnswers({ ...ok, status: undefined }), false);
  // Review D2: the list emptied while a draft rule forwards (the platform would keep the removed destinations).
  assert.equal(canSubmitAnswers({ ...ok, answered: 6, missing: ["finance"] }), false, "no destinations listed, a rule forwards");
  assert.equal(canSubmitAnswers({ ...ok, answered: 6, recipients: 1, missing: ["finance"] }), true, "a replacement listed");
  assert.equal(destinationsEmptied(0, ["finance"]), true);
  assert.equal(destinationsEmptied(1, ["finance"]), false);
  assert.equal(destinationsEmptied(0, []), false, "no rule forwards");
});

test("the hint about a destination a rule names informs while answering, unless no destination is listed, and blocks before approval", () => {
  assert.equal(missingDestinationsText([], "draft"), null);
  assert.equal(missingDestinationsText([], "approval"), null);
  const draft = missingDestinationsText(["finance-example"], "draft")!;
  assert.match(draft, /A rule in the draft manual forwards to “finance-example”, which is not in this list\. You can still send this/);
  assert.match(draft, /before you approve, every rule that forwards must have its destination here/);
  assert.doesNotMatch(draft, /cannot be approved/);
  assert.equal(missingDestinationsText(["finance-example"], "approval"), "A rule forwards to “finance-example”, which is not in this list. Add a destination with that id, or the manual cannot be approved.");
  assert.match(missingDestinationsText(["a", "b"], "approval")!, /^Rules forward to “a” and “b”, which are not in this list\./);
  // With a replacement listed the draft hint informs; with none listed it says why nothing can be sent yet.
  assert.equal(missingDestinationsText(["finance-example"], "draft", 1), draft);
  const emptied = missingDestinationsText(["finance"], "draft", 0)!;
  assert.equal(emptied, "A rule in the draft manual forwards to “finance”, and no destinations are listed. Add the destination this mail should go to before you send this: an empty list does not clear the destinations, so the agent would keep the ones it had before.");
  assert.doesNotMatch(emptied, /You can still send this|these destinations/);
  assert.match(missingDestinationsText(["a", "b"], "draft", 0)!, /^Rules in the draft manual forward to “a” and “b”, and no destinations are listed\./);
  assert.equal(missingDestinationsText(["finance"], "approval", 0), missingDestinationsText(["finance"], "approval"), "before approval it always blocks");
});

// ---------------------------------------------------------------------------------------------------------------
// D4: the loop guard skips

test("messages the loop guard decided are reported as skipped, the rest of the undecided as reviews, as the panel counts them", () => {
  // Live run: undecidedBy {loop: 2} with wouldSkip 2 was shown as "No rule decided 2 messages; those would go to review."
  assert.deepEqual(undecidedText({ loop: 2 }), ["The loop guard skipped 2 messages before any rule: bounces, automatic replies or the agent’s own mail."]);
  assert.deepEqual(undecidedText({ no_rule: 1 }), ["No rule decided 1 message; it would go to review."]);
  assert.deepEqual(undecidedText({ loop: 1, no_rule: 2, conflict: 1, attachment_only: 1 }), [
    "The loop guard skipped 1 message before any rule: bounces, automatic replies or the agent’s own mail.",
    "No rule decided 4 messages; those would go to review.",
  ]);
  assert.deepEqual(undecidedText({}), []);
  assert.deepEqual(undecidedText({ loop: 0, no_rule: Number.NaN }), [], "nothing counted, nothing said");
});

// ---------------------------------------------------------------------------------------------------------------
// D8: stage labels

test("while the goal is read, the chip and the header say so, and the button does not offer to cancel research", () => {
  // Live run: "Reading your description / Researching / Cancel research".
  assert.deepEqual(skillStatusChip({ authoringState: "researching", stage: "interpreting" }), { label: "Reading your description", tone: "info" });
  assert.equal(stageText("interpreting", { status: "interpreting", revision: 1 }), STAGE_TEXT.interpreting);
  assert.equal(cancelRunLabel("interpreting"), "Stop reading the description");
  assert.equal(cancelRunLabel("queued"), "Stop reading the description");
  assert.equal(cancelRunLabel("awaiting_scope"), "Cancel this run");
  assert.equal(cancelRunLabel("acquiring"), "Cancel research");
  assert.equal(cancelRunLabel("researching"), "Cancel research");
  assert.equal(cancelRunLabel("synthesizing"), "Stop writing the manual");
  assert.deepEqual(skillStatusChip({ authoringState: "researching", stage: "researching" }), { label: "Researching", tone: "info" }, "studying the examples is research");
});

test("after answers are sent, the questions stay done and the manual is the step being written", () => {
  const rewriting = { brief: null, source: null, status: "synthesizing" as const, revision: 2 };
  assert.equal(rewritingManual(rewriting), true);
  assert.equal(rewritingManual({ status: "synthesizing", revision: 1 }), false, "the first manual is written straight after the research");
  assert.equal(rewritingManual({ status: "needs_answers", revision: 2 }), false);
  assert.equal(rewritingManual(null), false);
  // Live run: after submitting, "3 Research, current step" and "4 Questions, not reached yet".
  const states = skillSteps({ stage: "researching", research: rewriting, feeds: 0 }).map((step) => `${step.id}:${step.state}`);
  assert.deepEqual(states, ["goal:done", "examples:done", "research:done", "questions:done", "manual:current", "feed:upcoming", "run:upcoming"]);
  assert.equal(skillSteps({ stage: "researching", research: { ...rewriting, revision: 1 }, feeds: 0 }).find((step) => step.state === "current")?.id, "research");
  assert.equal(stageText("researching", rewriting), "Rewriting the manual with your answers");
  assert.equal(stageText("researching", { status: "researching", revision: 1 }), STAGE_TEXT.researching);
  assert.deepEqual(skillStatusChip({ authoringState: "researching", stage: "researching", research: rewriting }), { label: "Rewriting the manual", tone: "info" });
});

test("when rewriting the manual after answers fails, the manual is the step that failed and the research and questions stay done", () => {
  // Review D8: a rewrite that failed (stageFailed keeps revision 2) fell back to "Research failed", with Questions and Manual
  // "not reached yet", although the owner had answered and only writing the manual failed.
  const brief = { objective: "x" } as NonNullable<Parameters<typeof skillSteps>[0]["research"]>["brief"];
  const source = { kind: "import" } as NonNullable<Parameters<typeof skillSteps>[0]["research"]>["source"];
  const failedRewrite = { brief, source, status: "failed" as const, revision: 2 };
  assert.equal(manualRewriteFailed(failedRewrite), true);
  assert.equal(manualRewriteFailed({ status: "failed", revision: 1 }), false, "the first manual is part of the research");
  assert.equal(manualRewriteFailed({ status: "synthesizing", revision: 2 }), false, "still being written");
  assert.equal(manualRewriteFailed(null), false);
  const states = skillSteps({ stage: "failed", research: failedRewrite, feeds: 0 }).map((step) => `${step.id}:${step.state}`);
  assert.deepEqual(states, ["goal:done", "examples:done", "research:done", "questions:done", "manual:failed", "feed:upcoming", "run:upcoming"]);
  assert.equal(stageText("failed", failedRewrite), "Rewriting the manual with your answers failed");
  assert.deepEqual(skillStatusChip({ authoringState: "researching", stage: "failed", research: failedRewrite }), { label: "Rewriting the manual failed", tone: "bad" });
  assert.equal(runFailedText(failedRewrite), "The manual was not rewritten with your answers");
  // A run that failed before any answers is still a research failure, where it stopped.
  const firstPass = { brief, source, status: "failed" as const, revision: 1 };
  assert.equal(skillSteps({ stage: "failed", research: firstPass, feeds: 0 }).find((step) => step.state === "failed")?.id, "research");
  assert.equal(stageText("failed", firstPass), STAGE_TEXT.failed);
  assert.deepEqual(skillStatusChip({ authoringState: "researching", stage: "failed", research: firstPass }), { label: "Research failed", tone: "bad" });
  assert.equal(runFailedText(firstPass), "The research did not finish");
  // A rerun on a skill that already runs keeps the running skill's steps reachable after a failed rewrite too.
  const rerun = skillSteps({ stage: "failed", research: failedRewrite, feeds: 1, hasVersion: true, activated: true }).map((step) => step.state).join(",");
  assert.equal(rerun, "done,done,done,done,failed,done,done");
});

test("a skill running in shadow or live with no feed connected shows its run step as started, not as something to do now", () => {
  // Review D8: shadow with no feed gave "run:available", shown as "Ready" and ", can be done now", while the chip said Shadow.
  for (const stage of ["shadow", "live"] as const) {
    const steps = skillSteps({ stage, research: null, feeds: 0, hasVersion: true, activated: true });
    assert.deepEqual(steps.slice(-2).map((step) => `${step.id}:${step.state}`), ["feed:current", "run:done"], stage);
    assert.equal(steps.filter((step) => step.state === "current").length, 1, stage);
  }
  // Only a skill that is not running offers the run step beside connecting the feed.
  for (const stage of ["ready_to_start", "paused"] as const) {
    const run = skillSteps({ stage, research: null, feeds: 0, hasVersion: true, activated: stage === "paused" }).at(-1)!;
    assert.equal(run.state, "available", stage);
  }
  // With a feed connected, the run step is the current one whatever the mode.
  for (const stage of ["ready_to_start", "shadow", "live", "paused"] as const) assert.equal(skillSteps({ stage, research: null, feeds: 1 }).at(-1)!.state, "current", stage);
});

// ---------------------------------------------------------------------------------------------------------------
// D9: captured test messages

test("a captured test message says it carries this skill's code and when it arrived, to the second, and never its content", () => {
  const now = new Date("2026-12-06T08:20:00.000Z");
  const first = capturedMessageText({ identity: "sender:himanshu@aqd.law", from: "himanshu@aqd.law", receivedAt: "2026-12-06T08:14:05.000Z" }, now);
  const second = capturedMessageText({ identity: "sender:himanshu@aqd.law", from: "himanshu@aqd.law", receivedAt: "2026-12-06T08:14:41.000Z" }, now);
  assert.equal(first.title, "Sender himanshu@aqd.law");
  assert.equal(first.lines[0], "Carries this skill’s code in its text");
  assert.match(first.lines[1]!, /^Arrived .+ \(6 min ago\)$/);
  assert.equal(first.lines[2], "From himanshu@aqd.law");
  // Live run: two messages read "Sender ... · From ... · just now" alike. Seconds tell messages of the same minute apart.
  assert.notEqual(first.lines[1], second.lines[1]);
  const unknown = capturedMessageText({ identity: null, from: "", receivedAt: "not a date" }, now);
  assert.deepEqual(unknown, { title: "Not identified", lines: ["Carries this skill’s code in its text", "Arrival time unknown", "From an unknown sender"] });
});

// ---------------------------------------------------------------------------------------------------------------
// D10: CSV rows

test("a CSV import counts the rows it left out, an .eml import the files", () => {
  // Live run: "29 examples added. 1 file left out: row 14: Already added".
  const csv = importResultText({ kind: "csv", accepted: 29, excluded: [{ name: "row 14", reason: "duplicate" }] });
  assert.deepEqual(csv, { added: "29 examples added.", leftOut: "1 row left out:", lines: ["row 14: Already added"], more: 0 });
  const rows = importResultText({ kind: "csv", accepted: 1, excluded: [{ name: "row 3", reason: "empty" }, { name: "row 9", reason: "malformed", detail: "The date column is missing or is not a date." }] });
  assert.equal(rows.leftOut, "2 rows left out:");
  assert.deepEqual(rows.lines, ["row 3: The row is empty", "row 9: Could not be read (The date column is missing or is not a date.)"]);
  const eml = importResultText({ kind: "eml", accepted: 0, excluded: [{ name: "a.eml", reason: "malformed" }] });
  assert.deepEqual(eml, { added: "0 examples added.", leftOut: "1 file left out:", lines: ["a.eml: Could not be read as an email"], more: 0 });
  assert.equal(importResultText({ kind: "csv", accepted: 3, excluded: [] }).leftOut, null);
  const many = importResultText({ kind: "csv", accepted: 0, excluded: Array.from({ length: 11 }, (_, index) => ({ name: `row ${index + 2}`, reason: "duplicate" as const })) });
  assert.equal(many.lines.length, 8);
  assert.equal(many.more, 3);
});

// ---------------------------------------------------------------------------------------------------------------
// D11: the email channel names its address

test("the email channel choice names the verified address, and without one says where to verify it", () => {
  // Live run: the You tab's choices were "WhatsApp / Email / Nowhere" with himanshu@aqd.law verified on the Updates tab.
  const verified = notifyChannelChoices({ notifyEmail: "himanshu@aqd.law", notifyEmailVerified: true });
  assert.deepEqual(verified.find((choice) => choice.value === "email"), { value: "email", label: "Email (himanshu@aqd.law, verified)", disabled: false });
  assert.match(notifyEmailNote({ notifyEmail: "himanshu@aqd.law", notifyEmailVerified: true }), /^Email goes to himanshu@aqd\.law, which you verified\. To use another address, verify it on the Updates tab\.$/);
  for (const settings of [{ notifyEmail: null, notifyEmailVerified: false }, { notifyEmail: "new@aqd.law", notifyEmailVerified: false }]) {
    assert.deepEqual(notifyChannelChoices(settings).find((choice) => choice.value === "email"), { value: "email", label: "Email (verify an address in the Updates tab first)", disabled: true });
    assert.match(notifyEmailNote(settings), /verify your address on the Updates tab first/);
  }
  // A verified address can always be chosen, as before, even if its text is missing.
  assert.deepEqual(notifyChannelChoices({ notifyEmail: null, notifyEmailVerified: true }).find((choice) => choice.value === "email"), { value: "email", label: "Email (verified)", disabled: false });
  assert.deepEqual(verified.map((choice) => choice.value), ["whatsapp", "email", "none"]);
  assert.ok(verified.filter((choice) => choice.value !== "email").every((choice) => !choice.disabled));
});
