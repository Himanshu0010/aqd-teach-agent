import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTIVATION_MODES,
  activationChip,
  activityQuery,
  attentionActivityFilters,
  attentionItems,
  buildAnswers,
  capabilityText,
  changedAnswers,
  coverageItems,
  defaultGmailWindow,
  DECISION_TONE,
  describeAction,
  describeConditions,
  describeFeedScope,
  HELD_STATUS_VALUE,
  HELD_TEXT,
  describeIdentity,
  describeReason,
  describePredicate,
  decisionLabel,
  EFFECT_STATUSES,
  EFFECT_TEXT,
  effectChip,
  effectStatusValue,
  formatDate,
  formatDateTime,
  gmailScope,
  humanBytes,
  humanizeId,
  importSelectionProblem,
  initialRecipientRows,
  isEmailAddress,
  isKebabId,
  joinWords,
  liveProblem,
  missingDestinations,
  MODE_TEXT,
  newerVersionText,
  NO_SPEECH_TEXT,
  observedText,
  parseDailyCap,
  parseStatusFilter,
  percent,
  permittedActionsText,
  plural,
  pollIntervalMs,
  recipientFor,
  recipientsChanged,
  relativeTime,
  RESEARCH_STATUSES,
  RESEARCH_TEXT,
  researchProgress,
  RULE_ACTION_TEXT,
  ruleEvidence,
  ruleEvidenceText,
  runStatusValue,
  ruleName,
  safeHttpsUrl,
  skillStatusChip,
  skillSteps,
  sourceCounterItems,
  subagentScopeText,
  suggestRecipientId,
  toRecipientInput,
  transcriptProblem,
  usableGmailConnections,
  validateGmailScope,
  validateRecipients,
  type RecipientRow,
} from "../app/components/agent/format";
import { ActivationMode, DecisionAction, EffectStatus, ResearchStatus, type Predicate } from "../lib/platform/contracts";
import type { ConnectionView } from "../lib/platform/views";

const row = (over: Partial<RecipientRow> = {}): RecipientRow => ({ key: "k", id: "legal", address: "legal@example.test", label: "Legal", locked: false, ...over });

test("skillStatusChip uses the five authoring labels, and says so when examples are missing or research stopped", () => {
  const label = (authoringState: Parameters<typeof skillStatusChip>[0]["authoringState"], stage: Parameters<typeof skillStatusChip>[0]["stage"] = null) => skillStatusChip({ authoringState, stage })?.label;
  assert.equal(label("draft"), "Drafting");
  assert.equal(label("researching"), "Researching");
  assert.equal(label("needs_answers"), "Needs answers");
  assert.equal(label("ready_for_review"), "Ready for review");
  assert.equal(label("approved"), "Approved");
  assert.equal(label("researching", "choose_examples"), "Needs examples");
  assert.equal(label("draft", "failed"), "Research failed");
  assert.equal(skillStatusChip({ authoringState: "draft", stage: "failed" })?.tone, "bad");
  assert.equal(label("draft", "cancelled"), "Cancelled");
  assert.equal(skillStatusChip({ authoringState: null, stage: null }), null, "a browser skill has no authoring chip");
});

test("activationChip names the mode, and nothing for a skill that never started", () => {
  assert.deepEqual(activationChip({ mode: "paused" }), { label: "Paused", tone: "muted" });
  assert.equal(activationChip({ mode: "shadow" })?.label, "Shadow");
  assert.equal(activationChip({ mode: "live" })?.label, "Live");
  assert.equal(activationChip(null), null);
});

test("decisionLabel never says a shadow decision was carried out", () => {
  assert.equal(decisionLabel("forward", "shadow"), "Would forward");
  assert.equal(decisionLabel("review", "shadow"), "Would flag for review");
  assert.equal(decisionLabel("skip", "shadow"), "Would skip");
  assert.equal(decisionLabel("forward", "paused"), "Would forward");
  assert.equal(decisionLabel("forward", "live"), "Forwarded");
  assert.equal(decisionLabel("review", "live"), "Flagged for review");
  assert.equal(decisionLabel("skip", "live"), "Skipped");
});

test("effectChip: a send of unknown outcome asks for attention, a sent one is ok", () => {
  assert.deepEqual(effectChip("unknown"), { label: "Outcome unknown", tone: "warn" });
  assert.equal(effectChip("sent").tone, "ok");
  assert.equal(effectChip("failed").tone, "bad");
});

test("plural, humanBytes, percent, joinWords, humanizeId", () => {
  assert.equal(plural(1, "message"), "1 message");
  assert.equal(plural(0, "message"), "0 messages");
  assert.equal(plural(2, "batch", "batches"), "2 batches");
  assert.equal(humanBytes(0), "0 B");
  assert.equal(humanBytes(512), "512 B");
  assert.equal(humanBytes(2048), "2.0 KB");
  assert.equal(humanBytes(50 * 1024), "50 KB");
  assert.equal(humanBytes(10 * 1024 * 1024), "10.0 MB");
  assert.equal(humanBytes(Number.NaN), "0 B");
  assert.equal(percent(0.8734), "87%");
  assert.equal(percent(1), "100%");
  assert.equal(percent(0), "0%");
  assert.equal(percent(null), "n/a");
  assert.equal(percent(undefined), "n/a");
  assert.equal(joinWords([]), "");
  assert.equal(joinWords(["a"]), "a");
  assert.equal(joinWords(["a", "b"]), "a or b");
  assert.equal(joinWords(["a", "b", "c"], "and"), "a, b and c");
  assert.equal(humanizeId("vendor-invoices"), "Vendor invoices");
  assert.equal(humanizeId("-"), "-");
});

test("relativeTime reads as a person would say it", () => {
  const now = new Date("2026-06-10T12:00:00.000Z");
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  assert.equal(relativeTime(ago(10_000), now), "just now");
  assert.equal(relativeTime(ago(5 * 60_000), now), "5 min ago");
  assert.equal(relativeTime(ago(3 * 3_600_000), now), "3 h ago");
  assert.equal(relativeTime(ago(2 * 86_400_000), now), "2 d ago");
  assert.match(relativeTime(ago(30 * 86_400_000), now), /2026/, "after a week it is a date");
  assert.equal(relativeTime("not a date", now), "");
});

test("formatDateTime and formatDate give text for a real time and nothing for one that is not", () => {
  const iso = "2026-06-10T12:34:56.000Z";
  assert.notEqual(formatDateTime(iso), "");
  assert.match(formatDateTime(iso), /2026/);
  assert.notEqual(formatDate(iso), "");
  assert.match(formatDate(iso), /2026/);
  assert.doesNotMatch(formatDate(iso), /:/, "a date has no time of day");
  for (const bad of ["", "not a date", "2026-13-45T99:99:99Z"]) {
    assert.equal(formatDateTime(bad), "", `formatDateTime(${JSON.stringify(bad)})`);
    assert.equal(formatDate(bad), "", `formatDate(${JSON.stringify(bad)})`);
  }
});

test("recipientFor finds the destination a forward rule names, and nothing for other rules or unknown ids", () => {
  const destinations = [
    { id: "legal", label: "Legal team", address: "legal@example.test" },
    { id: "ops", label: "Ops", address: "ops@example.test" },
  ];
  assert.deepEqual(recipientFor({ recipientId: "ops" }, destinations), destinations[1]);
  assert.equal(recipientFor({ recipientId: undefined }, destinations), undefined, "review and skip rules name no destination");
  assert.equal(recipientFor({ recipientId: "finance" }, destinations), undefined, "an id that is not a known destination");
  assert.equal(recipientFor({ recipientId: "legal" }, []), undefined);
});

test("describePredicate puts every condition kind in plain words", () => {
  const cases: [Predicate, string][] = [
    [{ type: "from_domain", domains: ["acme.test"] }, "Sent from the domain acme.test"],
    [{ type: "from_domain", domains: ["a.test", "b.test"] }, "Sent from the domains a.test or b.test"],
    [{ type: "from_address", addresses: ["x@a.test", "y@a.test", "z@a.test"] }, "Sent by x@a.test, y@a.test or z@a.test"],
    [{ type: "subject_contains", terms: ["invoice", "receipt"] }, 'The subject contains "invoice" or "receipt"'],
    [{ type: "body_contains", terms: ["contract"] }, 'The message text contains "contract"'],
    [{ type: "has_attachment", value: true }, "Has an attachment"],
    [{ type: "has_attachment", value: false }, "Has no attachment"],
    [{ type: "header_present", name: "list-id" }, "Has a List-Id header (it came through a mailing list)"],
    [{ type: "auto_generated" }, "Looks automatically generated (a notification or a bot)"],
  ];
  for (const [predicate, words] of cases) assert.equal(describePredicate(predicate), words);
});

test("describePredicate names a category by its description, or by its id when it is not known", () => {
  const predicate: Predicate = { type: "category", id: "supplier-invoices" };
  assert.equal(describePredicate(predicate, [{ id: "supplier-invoices", description: "Invoices from suppliers" }]), "Looks like: Invoices from suppliers");
  assert.equal(describePredicate(predicate, []), "Looks like: Supplier invoices");
});

test("describeConditions lists every predicate of a rule", () => {
  const all: Predicate[] = [{ type: "from_domain", domains: ["a.test"] }, { type: "has_attachment", value: true }];
  assert.deepEqual(describeConditions({ all }), ["Sent from the domain a.test", "Has an attachment"]);
});

test("describeAction names the destination of a forward rule, and has words for review and skip", () => {
  const destinations = [{ id: "legal", label: "Legal team", address: "legal@example.test" }];
  assert.equal(describeAction({ action: "forward", recipientId: "legal" }, destinations), "Forward to Legal team (legal@example.test)");
  assert.equal(describeAction({ action: "forward", recipientId: "unknown-team" }, destinations), "Forward to Unknown team");
  assert.equal(describeAction({ action: "forward" }, destinations), "Forward");
  assert.equal(describeAction({ action: "review" }, destinations), "Flag for a person to review");
  assert.equal(describeAction({ action: "skip" }, destinations), "Skip it");
});

test("ruleEvidence counts support, cited examples and counterexamples", () => {
  const rule = { support: 12, evidenceIds: ["a", "b"], counterexampleIds: ["c"] };
  assert.deepEqual(ruleEvidence(rule), { support: 12, cited: 2, against: 1 });
  assert.equal(ruleEvidenceText(rule), "12 messages, 1 against");
  assert.equal(ruleEvidenceText({ support: 1, evidenceIds: [], counterexampleIds: [] }), "1 message");
});

test("observedText says what a person did, and how sure we are", () => {
  assert.equal(observedText({ action: null, destination: null, basis: "unknown" }), "What was done with it is not known");
  assert.equal(observedText({ action: "forward", destination: "legal@example.test", basis: "sent_copy" }), "Forwarded to legal@example.test");
  assert.equal(observedText({ action: "review", destination: null, basis: "labelled" }), "Kept for review");
  assert.equal(observedText({ action: "skip", destination: null, basis: "owner_verified" }), "Skipped");
  assert.equal(observedText({ action: "skip", destination: null, basis: "inferred" }), "Skipped (guessed from context)");
  assert.equal(observedText({ action: "forward", destination: null, basis: "unknown" }), "Forwarded (unconfirmed)");
});

test("permittedActionsText and subagentScopeText and capabilityText", () => {
  assert.equal(permittedActionsText(["forward", "review", "skip"]), "forward to a destination you approved, flag for a person to review and skip");
  assert.equal(permittedActionsText(["review"]), "flag for a person to review");
  assert.equal(subagentScopeText({ allSkills: true, skills: [] }), "All your email skills");
  assert.equal(subagentScopeText({ allSkills: false, skills: [] }), "No skills yet");
  assert.equal(subagentScopeText({ allSkills: false, skills: [{ id: "1", title: "Legal" }, { id: "2", title: "Billing" }] }), "Legal and Billing");
  assert.equal(capabilityText("read_evidence"), "Read the example messages your rules cite.");
  assert.equal(capabilityText("other_thing"), 'Uses the "other_thing" capability.');
});

test("researchProgress: a label always, a percentage once batches are planned", () => {
  assert.deepEqual(researchProgress({ status: "researching", progress: null }), { percent: null, label: "Studying the examples" });
  assert.deepEqual(researchProgress({ status: "researching", progress: { batches: 0, done: 0 } }), { percent: null, label: "Studying the examples" });
  assert.deepEqual(researchProgress({ status: "researching", progress: { batches: 4, done: 1 } }), { percent: 25, label: "Studying the examples: 1 of 4 batches done" });
  assert.equal(researchProgress({ status: "researching", progress: { batches: 3, done: 9 } }).percent, 100, "never past the end");
  assert.equal(researchProgress({ status: "synthesizing", progress: { batches: 1, done: 1 } }).label, "Writing the manual: 1 of 1 batch done");
});

test("sourceCounterItems labels the known counters in a fixed order and skips the rest", () => {
  const items = sourceCounterItems({ counters: { accepted: 40, listed: 55, fetched: 50, mystery: 9, importedBytes: 2048, excluded: 10 } });
  assert.deepEqual(
    items.map((item) => [item.label, item.value]),
    [["Messages found", "55"], ["Messages read", "50"], ["Kept as examples", "40"], ["Left out", "10"], ["Imported size", "2.0 KB"]],
  );
  assert.deepEqual(sourceCounterItems(null), []);
  assert.deepEqual(sourceCounterItems({ counters: {} }), []);
});

test("coverageItems gives five labelled counts", () => {
  const items = coverageItems({ acquired: 100, eligible: 90, labelled: 70, unmatched: 12, excluded: 10 });
  assert.deepEqual(items.map((item) => item.value), [100, 90, 70, 12, 10]);
  assert.equal(items[3]!.label, "No known outcome");
});

test("skillSteps: the current step moves with the stage", () => {
  const states = (stage: Parameters<typeof skillSteps>[0]["stage"], feeds = 0, research: Parameters<typeof skillSteps>[0]["research"] = null) =>
    skillSteps({ stage, research, feeds }).map((step) => step.state).join(",");
  assert.equal(states("not_started"), "current,upcoming,upcoming,upcoming,upcoming,upcoming,upcoming");
  assert.equal(states("interpreting"), "current,upcoming,upcoming,upcoming,upcoming,upcoming,upcoming");
  assert.equal(states("choose_examples"), "done,current,upcoming,upcoming,upcoming,upcoming,upcoming");
  assert.equal(states("researching"), "done,done,current,upcoming,upcoming,upcoming,upcoming");
  assert.equal(states("answer_questions"), "done,done,done,current,upcoming,upcoming,upcoming");
  assert.equal(states("review"), "done,done,done,done,current,upcoming,upcoming");
  assert.equal(states("cancelled"), "current,upcoming,upcoming,upcoming,upcoming,upcoming,upcoming");
  assert.deepEqual(skillSteps({ stage: "review", research: null, feeds: 0 }).map((step) => step.label), ["Goal", "Examples", "Research", "Questions", "Manual", "Connect the feed", "Run"]);
});

test("skillSteps: once approved, connecting the feed is the one current step until a feed is enrolled, and the run step is open beside it", () => {
  for (const stage of ["ready_to_start", "shadow", "live", "paused"] as const) {
    // Live run: after approval both "Connect the feed" and "Run" were marked as the current step.
    const running = stage === "shadow" || stage === "live";
    assert.equal(skillSteps({ stage, research: null, feeds: 0 }).map((step) => step.state).join(","), `done,done,done,done,done,current,${running ? "done" : "available"}`, stage);
    assert.equal(skillSteps({ stage, research: null, feeds: 0 }).filter((step) => step.state === "current").length, 1, stage);
    assert.equal(skillSteps({ stage, research: null, feeds: 2 }).map((step) => step.state).join(","), "done,done,done,done,done,done,current", stage);
  }
});

test("skillSteps: a new run on a skill that already runs keeps its feed and run steps reachable", () => {
  const states = (input: Partial<Parameters<typeof skillSteps>[0]>) =>
    skillSteps({ stage: "researching", research: null, feeds: 1, ...input }).map((step) => step.state).join(",");
  assert.equal(states({}), "done,done,current,upcoming,upcoming,upcoming,upcoming", "a skill with no version is not running");
  assert.equal(states({ hasVersion: true }), "done,done,current,upcoming,upcoming,done,upcoming", "approved but never started: the feed can be connected, nothing runs yet");
  assert.equal(states({ hasVersion: true, activated: true }), "done,done,current,upcoming,upcoming,done,done", "running: Pause stays in reach");
  assert.equal(states({ stage: "answer_questions", hasVersion: true, activated: true }), "done,done,done,current,upcoming,done,done");
  assert.equal(states({ stage: "failed", hasVersion: true, activated: true }).split(",").at(-1), "done", "a failed rerun does not hide the running skill");
  // The new flags change nothing once the skill is operating: running in shadow with no feed, the run step has started.
  assert.equal(skillSteps({ stage: "shadow", research: null, feeds: 0, hasVersion: true, activated: true }).map((step) => step.state).join(","), "done,done,done,done,done,current,done");
  assert.equal(skillSteps({ stage: "paused", research: null, feeds: 0, hasVersion: true, activated: true }).map((step) => step.state).join(","), "done,done,done,done,done,current,available");
});

test("skillSteps: a failed run marks the step where it stopped", () => {
  const failedAt = (research: Parameters<typeof skillSteps>[0]["research"]) =>
    skillSteps({ stage: "failed", research, feeds: 0 }).findIndex((step) => step.state === "failed");
  const brief = { objective: "x" } as NonNullable<Parameters<typeof skillSteps>[0]["research"]>["brief"];
  const source = { kind: "import" } as NonNullable<Parameters<typeof skillSteps>[0]["research"]>["source"];
  assert.equal(failedAt(null), 0);
  assert.equal(failedAt({ brief: null, source: null }), 0);
  assert.equal(failedAt({ brief, source: null }), 1);
  assert.equal(failedAt({ brief, source }), 2);
  const steps = skillSteps({ stage: "failed", research: { brief, source }, feeds: 0 });
  assert.equal(steps.slice(0, 2).every((step) => step.state === "done"), true);
  assert.equal(steps.slice(3).every((step) => step.state === "upcoming"), true);
});

test("pollIntervalMs: fast while the agent works, slow while mail or a test message may arrive, never while it is the owner's turn", () => {
  const detail = (stage: Parameters<typeof pollIntervalMs>[0]["stage"], research: { status: Parameters<typeof researchProgress>[0]["status"]; inFlight: boolean } | null, feeds = 1) => ({
    stage,
    research,
    bindings: { bindings: Array.from({ length: feeds }, () => ({ enabled: true })) },
  });
  assert.equal(pollIntervalMs(detail("researching", { status: "researching", inFlight: true })), 2500);
  assert.equal(pollIntervalMs(detail("interpreting", { status: "queued", inFlight: true })), 2500);
  assert.equal(pollIntervalMs(detail("choose_examples", { status: "awaiting_scope", inFlight: true })), null, "waiting for the owner");
  assert.equal(pollIntervalMs(detail("answer_questions", { status: "needs_answers", inFlight: false })), null);
  assert.equal(pollIntervalMs(detail("review", { status: "ready_for_review", inFlight: false })), null);
  assert.equal(pollIntervalMs(detail("shadow", { status: "ready_for_review", inFlight: false })), 6000);
  assert.equal(pollIntervalMs(detail("live", null)), 6000);
  assert.equal(pollIntervalMs(detail("shadow", null, 0)), 6000, "mail is decided in shadow and live whatever the feeds");
  assert.equal(pollIntervalMs(detail("shadow", { status: "synthesizing", inFlight: true })), 2500, "a rerun in flight on a running skill");
  assert.equal(pollIntervalMs(detail("failed", { status: "failed", inFlight: false })), null);
});

test("pollIntervalMs: a paused or not yet started skill goes idle once a feed is connected, and waits for its test message before that", () => {
  const detail = (stage: Parameters<typeof pollIntervalMs>[0]["stage"], feeds: { enabled: boolean }[]) => ({ stage, research: null, bindings: { bindings: feeds } });
  for (const stage of ["paused", "ready_to_start"] as const) {
    assert.equal(pollIntervalMs(detail(stage, [{ enabled: true }])), null, `${stage} with a feed: nothing can arrive`);
    assert.equal(pollIntervalMs(detail(stage, [{ enabled: true }, { enabled: false }])), null);
    assert.equal(pollIntervalMs(detail(stage, [])), 6000, `${stage} without a feed: the test message that enrolls one arrives from outside`);
    assert.equal(pollIntervalMs(detail(stage, [{ enabled: false }])), 6000, "a feed that is off does not count");
  }
  assert.equal(pollIntervalMs({ stage: "paused", research: { status: "researching", inFlight: true }, bindings: { bindings: [{ enabled: true }] } }), 2500, "a rerun in flight still polls fast");
});

test("newerVersionText says how the older version runs, and never calls a paused one running", () => {
  assert.equal(newerVersionText({ mode: "paused", version: 1 }, 3), "Version 1 is paused, but version 3 is newer. Choose Shadow or Live to start version 3.");
  assert.equal(newerVersionText({ mode: "shadow", version: 2 }, 3), "Version 2 is running in shadow mode, but version 3 is newer. Choose Shadow or Live to switch to version 3.");
  assert.equal(newerVersionText({ mode: "live", version: 2 }, 4), "Version 2 is live, but version 4 is newer. Choose Shadow or Live to switch to version 4.");
  assert.doesNotMatch(newerVersionText({ mode: "paused", version: 1 }, 2), /running/);
});

test("importSelectionProblem: .eml files or one .csv, within the limits, never both", () => {
  const file = (name: string, size = 1000) => ({ name, size });
  assert.match(importSelectionProblem([])!, /Choose/);
  assert.equal(importSelectionProblem([file("a.eml"), file("b.EML")]), null);
  assert.equal(importSelectionProblem([file("examples.csv")]), null);
  assert.match(importSelectionProblem([file("a.csv"), file("b.csv")])!, /not both/);
  assert.match(importSelectionProblem([file("a.csv"), file("b.eml")])!, /not both/);
  assert.match(importSelectionProblem(Array.from({ length: 201 }, (_, i) => file(`${i}.eml`)))!, /at most 200/);
  assert.equal(importSelectionProblem(Array.from({ length: 200 }, (_, i) => file(`${i}.eml`))), null);
  assert.match(importSelectionProblem([file("big.eml", 11 * 1024 * 1024)])!, /at most 10.0 MB/);
});

test("defaultGmailWindow is the last 90 days up to today, as UTC dates", () => {
  assert.deepEqual(defaultGmailWindow(new Date("2026-06-10T23:30:00.000Z")), { after: "2026-03-12", before: "2026-06-10" });
  assert.deepEqual(defaultGmailWindow(new Date("2026-01-05T00:00:00.000Z")), { after: "2025-10-07", before: "2026-01-05" });
});

test("validateGmailScope and gmailScope", () => {
  const draft = { connectionId: "c1", query: " in:inbox ", after: "2026-01-01", before: "2026-02-01", maxMessages: "200" };
  assert.deepEqual(validateGmailScope(draft), {});
  assert.deepEqual(gmailScope(draft), { source: { kind: "gmail", connectionId: "c1", query: "in:inbox", after: "2026-01-01", before: "2026-02-01", maxMessages: 200 } });
  assert.ok(validateGmailScope({ ...draft, connectionId: "" }).connectionId);
  assert.ok(validateGmailScope({ ...draft, query: "   " }).query);
  assert.ok(validateGmailScope({ ...draft, query: "x".repeat(501) }).query);
  assert.ok(validateGmailScope({ ...draft, after: "" }).after);
  assert.ok(validateGmailScope({ ...draft, before: "soon" }).before);
  assert.ok(validateGmailScope({ ...draft, after: "2026-02-01", before: "2026-02-01" }).before, "the window must have length");
  assert.ok(validateGmailScope({ ...draft, after: "2026-03-01", before: "2026-02-01" }).before);
  for (const maxMessages of ["0", "501", "2.5", "", "abc", "-1"]) assert.ok(validateGmailScope({ ...draft, maxMessages }).maxMessages, maxMessages);
  assert.deepEqual(validateGmailScope({ ...draft, maxMessages: "500" }), {});
});

test("usableGmailConnections keeps active Gmail connections that have a mailbox", () => {
  const base = { id: "1", vendor: "composio_connect", accountLabel: "x", mailbox: "me@example.test", status: "active", createdAt: "", updatedAt: "", revokedAt: null } as ConnectionView;
  const list: ConnectionView[] = [
    base,
    { ...base, id: "2", status: "pending", mailbox: null },
    { ...base, id: "3", status: "revoked" },
    { ...base, id: "4", vendor: "import" },
    { ...base, id: "5", mailbox: null },
  ];
  assert.deepEqual(usableGmailConnections(list).map((connection) => connection.id), ["1"]);
});

test("buildAnswers sends the free text if there is any, else the chosen button, and leaves skipped questions out", () => {
  const questions = [{ id: "q-one" }, { id: "q-two" }, { id: "q-three" }, { id: "q-four" }];
  assert.deepEqual(
    buildAnswers(questions, {
      "q-one": { choice: "yes" },
      "q-two": { text: "  Only on Fridays.  " },
      "q-three": { choice: "no", text: "   " },
      "q-four": {},
      unknown: { choice: "x" },
    }),
    { "q-one": "yes", "q-two": "Only on Fridays.", "q-three": "no" },
  );
  assert.deepEqual(buildAnswers(questions, {}), {});
});

test("isKebabId and isEmailAddress", () => {
  for (const ok of ["legal", "finance-team", "a1-b2"]) assert.equal(isKebabId(ok), true, ok);
  for (const bad of ["", "Legal", "two words", "-lead", "trail-", "double--hyphen", "x".repeat(65)]) assert.equal(isKebabId(bad), false, bad);
  for (const ok of ["a@b.test", "first.last+tag@sub.example.test"]) assert.equal(isEmailAddress(ok), true, ok);
  for (const bad of ["", "no-at", "a@b", "a b@c.test", "<a@b.test>", "a@b.test, c@d.test"]) assert.equal(isEmailAddress(bad), false, bad);
});

test("initialRecipientRows starts from what the owner approved, else from what the manual proposes, with ids locked", () => {
  const owner = [{ id: "legal", address: "legal@example.test", label: "Legal", source: "owner" as const }];
  const proposed = [{ id: "ops", address: "ops@example.test", label: "Ops", source: "historical" as const }];
  assert.deepEqual(initialRecipientRows({ recipients: owner, proposal: { recipients: proposed } }).map((r) => [r.id, r.locked]), [["legal", true]]);
  assert.deepEqual(initialRecipientRows({ recipients: [], proposal: { recipients: proposed } }).map((r) => [r.id, r.address, r.label, r.locked]), [["ops", "ops@example.test", "Ops", true]]);
  assert.deepEqual(initialRecipientRows({ recipients: [], proposal: null }), []);
});

test("suggestRecipientId makes a kebab id from the label and keeps it unique", () => {
  assert.equal(suggestRecipientId("Legal Team!", new Set()), "legal-team");
  assert.equal(suggestRecipientId("Legal Team", new Set(["legal-team"])), "legal-team-2");
  assert.equal(suggestRecipientId("Legal Team", new Set(["legal-team", "legal-team-2"])), "legal-team-3");
  assert.equal(suggestRecipientId("???", new Set()), "destination");
  assert.equal(isKebabId(suggestRecipientId("A".repeat(200), new Set())), true);
});

test("validateRecipients: per-row problems, duplicates, blank rows ignored, a ceiling", () => {
  assert.deepEqual(validateRecipients([row()]), { ok: true, errors: [{}] });
  assert.deepEqual(validateRecipients([row({ id: "", address: "", label: "" })]), { ok: true, errors: [{}] }, "a blank row is ignored");
  assert.deepEqual(validateRecipients([]), { ok: true, errors: [] });

  const bad = validateRecipients([row({ id: "Legal Team", address: "nope", label: "  " })]);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors[0]!.id && bad.errors[0]!.address && bad.errors[0]!.label);

  const duplicate = validateRecipients([row({ key: "a" }), row({ key: "b", id: "legal", address: "other@example.test" }), row({ key: "c", id: "ops", address: "LEGAL@example.test" })]);
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.errors[1]!.id!, /already used/);
  assert.match(duplicate.errors[2]!.address!, /already listed/);

  const many = Array.from({ length: 21 }, (_, i) => row({ key: `r${i}`, id: `team-${i}`, address: `t${i}@example.test`, label: `T${i}` }));
  const tooMany = validateRecipients(many);
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.message!, /At most 20/);
});

test("toRecipientInput trims, lowercases addresses, and drops blank rows", () => {
  assert.deepEqual(
    toRecipientInput([row({ id: " legal ", address: " Legal@Example.TEST ", label: " Legal " }), row({ key: "blank", id: "", address: "", label: "" })]),
    [{ id: "legal", address: "legal@example.test", label: "Legal" }],
  );
});

test("missingDestinations lists the ids forward rules need that are not confirmed, once each", () => {
  const rules = [
    { action: "forward" as const, recipientId: "legal" },
    { action: "forward" as const, recipientId: "ops" },
    { action: "forward" as const, recipientId: "ops" },
    { action: "review" as const },
    { action: "skip" as const },
  ];
  assert.deepEqual(missingDestinations(rules, []), ["legal", "ops"]);
  assert.deepEqual(missingDestinations(rules, [{ id: "legal" }]), ["ops"]);
  assert.deepEqual(missingDestinations(rules, [{ id: "legal" }, { id: "ops" }]), []);
  assert.deepEqual(missingDestinations([{ action: "review" }], []), []);
});

test("changedAnswers sends only the answers the owner really changed, and a blank box keeps the old answer", () => {
  const current = { "q-one": "forward-legal", "q-two": "Only on Fridays.", "q-three": "skip" };
  assert.deepEqual(changedAnswers(current, {}), {});
  assert.deepEqual(changedAnswers(current, { ...current }), {}, "nothing changed");
  assert.deepEqual(changedAnswers(current, { ...current, "q-two": "  Every day.  " }), { "q-two": "Every day." });
  assert.deepEqual(changedAnswers(current, { ...current, "q-one": "forward-ops", "q-three": "review" }), { "q-one": "forward-ops", "q-three": "review" });
  assert.deepEqual(changedAnswers(current, { ...current, "q-one": "   " }), {}, "answers are never removed: blank keeps the earlier one");
  assert.deepEqual(changedAnswers(current, { ...current, "q-two": "Only on Fridays.  " }), {}, "the same text with spaces is not a change");
  assert.deepEqual(changedAnswers(current, { "q-unknown": "x" }), {}, "only answers on record can be changed");
});

test("recipientsChanged compares what the owner approved with the editor, ignoring order and the case of addresses", () => {
  const approved = [
    { id: "legal", address: "legal@example.test", label: "Legal" },
    { id: "ops", address: "ops@example.test", label: "Ops" },
  ];
  assert.equal(recipientsChanged(approved, [...approved].reverse()), false);
  assert.equal(recipientsChanged(approved, [{ id: "legal", address: "LEGAL@example.test", label: "Legal" }, approved[1]!]), false);
  assert.equal(recipientsChanged(approved, [approved[0]!, { ...approved[1]!, address: "ops2@example.test" }]), true, "a new address");
  assert.equal(recipientsChanged(approved, [approved[0]!, { ...approved[1]!, label: "Operations" }]), true, "a new name");
  assert.equal(recipientsChanged(approved, [approved[0]!]), true, "one removed");
  assert.equal(recipientsChanged(approved, [...approved, { id: "hr", address: "hr@example.test", label: "HR" }]), true, "one added");
  assert.equal(recipientsChanged(approved, []), false, "an empty list never replaces the approved one");
  assert.equal(recipientsChanged([], approved), true, "the first destinations");
});

test("transcriptProblem tells a blank transcript from one with words", () => {
  assert.equal(transcriptProblem("This is the legal inbox."), null);
  assert.equal(transcriptProblem("  hi  "), null);
  for (const blank of ["", "   ", "\n\t", null, undefined]) assert.equal(transcriptProblem(blank), NO_SPEECH_TEXT, JSON.stringify(blank));
  assert.match(NO_SPEECH_TEXT, /could not hear anything/);
});

test("parseDailyCap accepts whole numbers from 1 to 100 only", () => {
  assert.equal(parseDailyCap("10"), 10);
  assert.equal(parseDailyCap(" 100 "), 100);
  for (const bad of ["", "0", "101", "-3", "2.5", "abc", "1e2", "1000"]) assert.equal(parseDailyCap(bad), null, bad);
});

test("liveProblem: live needs the version's own destinations and a valid cap", () => {
  const version = { recipients: [{ id: "legal", address: "Legal@Example.test", label: "Legal", source: "owner" as const }] };
  assert.equal(liveProblem(version, ["legal@example.test"], "10"), null);
  assert.match(liveProblem({ recipients: [] }, [], "10")!, /only run in shadow/);
  assert.match(liveProblem(version, [], "10")!, /at least one destination/);
  assert.match(liveProblem(version, ["other@example.test"], "10")!, /not one this version approved/);
  assert.match(liveProblem(version, ["legal@example.test"], "0")!, /whole number from 1 to 100/);
  assert.match(liveProblem(version, ["legal@example.test"], "")!, /whole number/);
});

test("describeReason turns every engine code into a sentence and never shows the code, while an unknown reason is shown as written", () => {
  const cases: [string, RegExp][] = [
    ["matched:vendor-invoice-forward", /^The rule “Vendor invoice forward” matched\.$/],
    ["no_rule", /^No rule matched this message, so it was held for you\.$/],
    ["loop", /mail loop/],
    ["attachment_only", /mostly an attachment/],
    ["truncated", /too long to read in full/],
    ["malformed", /two From lines/],
    ["conflict:rule-a,rule-b", /disagree \(Rule a, Rule b\)/],
    ["unknown_recipient:finance", /not approved/],
    ["classification_unavailable:bank-change", /“Bank change” needs the agent to recognise the kind of mail/],
    ["live_check:recipient_is_source", /same address the mail came from/],
    ["live_check:recipient_is_shared_address", /agent’s own address/],
    ["live_check:recipient_not_allowed", /allowed list/],
    ["live_check:paused", /paused/],
    ["live_check:generation_changed", /settings changed/],
    ["live_check:something_new", /last check before sending failed/],
    ["decide_failed", /internal error/],
  ];
  for (const [code, pattern] of cases) {
    const text = describeReason(code);
    assert.match(text, pattern, code);
    assert.ok(!/live_check|no_rule|attachment_only|classification_unavailable|decide_failed/.test(text), `${code} leaks into ${text}`);
  }
  assert.equal(describeReason("something the engine says later"), "something the engine says later");
  assert.equal(ruleName("vendor-invoice_forward"), "Vendor invoice forward");
  assert.equal(ruleName(""), "");
});

test("describeReason says in plain words why the safety screen held a forward, for every signal, and never shows the code", () => {
  const cases: [string, string][] = [
    ["safety:payment_change", "Held for you: it announces a change of bank or payment details. Check it with the sender on a number you already know before anyone pays."],
    ["safety:credentials", "Held for you: it asks for a password, a one-time code or login details, or contains one."],
    ["safety:instruction_to_agent", "Held for you: it contains instructions aimed at the agent, not at you. The agent never follows them; read it before acting on it."],
    // The brief holds topics the model inferred as well as the owner's own, so the sentence does not say the owner named it.
    ["safety:sensitive_topic", "Held for you: it touches one of the sensitive topics in this skill’s brief."],
    // A signal added later, or none, still reads as a sentence rather than as a code.
    ["safety:a_signal_added_later", "Held for you: a safety check stopped it from being forwarded."],
    ["safety", "Held for you: a safety check stopped it from being forwarded."],
  ];
  for (const [code, sentence] of cases) {
    const text = describeReason(code);
    assert.equal(text, sentence, code);
    assert.ok(!/safety:|_/.test(text), `${code} leaks into ${text}`);
  }
});

test("describeFeedScope says what a feed will and will not match, so a one-sender feed is never mistaken for a whole group", () => {
  const sender = describeFeedScope("sender:boss@example.test");
  assert.match(sender, /Only mail sent by boss@example\.test reaches this skill/);
  assert.match(sender, /Mail from other senders in the group, such as vendors or colleagues, does not/);
  assert.match(describeFeedScope("list:team@groups.example.test"), /Every message the mailing list team@groups\.example\.test delivers/);
  assert.equal(describeFeedScope(null), "");
  assert.equal(describeFeedScope("odd"), "");
});

test("describeIdentity says what kind of feed an identity is", () => {
  assert.equal(describeIdentity("list:team@groups.example.test"), "Mailing list team@groups.example.test");
  assert.equal(describeIdentity("sender:boss@example.test"), "Sender boss@example.test");
  assert.equal(describeIdentity(null), "Not identified");
  assert.equal(describeIdentity("odd"), "odd");
});

test("safeHttpsUrl lets only plain https links through", () => {
  assert.equal(safeHttpsUrl("https://connect.example.test/link?x=1"), "https://connect.example.test/link?x=1");
  for (const bad of ["http://example.test", "javascript:alert(1)", "data:text/html,hi", "https://user:pw@example.test/", "not a url", "", null, undefined]) {
    assert.equal(safeHttpsUrl(bad), null, String(bad));
  }
});

test("attentionItems says what needs the owner, and nothing when nothing does", () => {
  assert.deepEqual(attentionItems({ awaitingOwner: 0, unknownEffects: 0 }), []);
  assert.deepEqual(attentionItems({ awaitingOwner: 1, unknownEffects: 0 }), [{ key: "awaiting", text: "1 email skill waiting for you", tone: "warn", target: "skills" }]);
  const both = attentionItems({ awaitingOwner: 2, unknownEffects: 3 });
  assert.deepEqual(both.map((item) => [item.key, item.target, item.text]), [
    ["awaiting", "skills", "2 email skills waiting for you"],
    ["effects", "activity", "3 sends to check: did the mail go out?"],
  ]);
});

test("activityQuery leaves empty filters out and always limits", () => {
  assert.equal(activityQuery({ skill: "", mode: "", status: "" }), "limit=50");
  assert.equal(activityQuery({ skill: "abc", mode: "shadow", status: "unknown" }, "2026-01-01T00:00:00.000000Z|id", 20), "skill=abc&mode=shadow&status=unknown&before=2026-01-01T00%3A00%3A00.000000Z%7Cid&limit=20");
  assert.equal(activityQuery({ skill: "", mode: "live", status: "" }, null), "mode=live&limit=50");
});

test("a status that sends and research runs share is told apart by its kind", () => {
  assert.equal(effectStatusValue("failed"), "effect:failed");
  assert.equal(runStatusValue("failed"), "run:failed");
  assert.notEqual(effectStatusValue("failed"), runStatusValue("failed"), "two options never share a value");
  assert.deepEqual(parseStatusFilter(effectStatusValue("cancelled")), { status: "cancelled", kind: "decision" });
  assert.deepEqual(parseStatusFilter(runStatusValue("cancelled")), { status: "cancelled", kind: "research" });
  assert.deepEqual(parseStatusFilter("sent"), { status: "sent" }, "a bare status means either kind");
  assert.deepEqual(parseStatusFilter(""), {});
  assert.equal(activityQuery({ skill: "", mode: "", status: effectStatusValue("failed") }), "status=failed&kind=decision&limit=50");
  assert.equal(activityQuery({ skill: "", mode: "", status: runStatusValue("failed") }), "status=failed&kind=research&limit=50");
  assert.equal(activityQuery({ skill: "abc", mode: "live", status: effectStatusValue("unknown") }, null, 10), "skill=abc&mode=live&status=unknown&kind=decision&limit=10");
});

test("held mail and live reviews are counted for the owner and each opens Activity on exactly those items", () => {
  assert.deepEqual(attentionItems({ awaitingOwner: 0, unknownEffects: 0, heldMail: 0, reviewMail: 0 }), []);
  const items = attentionItems({ awaitingOwner: 0, unknownEffects: 0, heldMail: 3, reviewMail: 1 });
  assert.deepEqual(items.map((item) => [item.key, item.target]), [["review", "activity"], ["held", "activity"]]);
  assert.match(items[0]!.text, /^1 live message flagged for you to review this week$/);
  assert.match(items[1]!.text, /^3 messages kept without a decision this week/);
  assert.deepEqual(attentionActivityFilters("review"), { kind: "decision", mode: "live", action: "review" });
  assert.deepEqual(attentionActivityFilters("held"), { kind: "held" });
  assert.equal(activityQuery({ skill: "", mode: "", status: "", ...attentionActivityFilters("review") }), "mode=live&action=review&kind=decision&limit=50");
  assert.equal(activityQuery({ skill: "", mode: "", status: "", ...attentionActivityFilters("held") }), "kind=held&limit=50");
  assert.deepEqual(parseStatusFilter(HELD_STATUS_VALUE), { kind: "held" });
  assert.ok(HELD_TEXT.arrived_while_paused.includes("does not process it") && HELD_TEXT.message_id_reused);
});

test("the sends-to-check attention opens Activity on sends of unknown outcome, and the other items open it unfiltered", () => {
  assert.deepEqual(attentionActivityFilters("effects"), { kind: "decision", status: "effect:unknown" });
  assert.equal(attentionActivityFilters("awaiting"), undefined);
  assert.equal(activityQuery({ skill: "", mode: "", status: "", ...attentionActivityFilters("effects") }), "status=unknown&kind=decision&limit=50");
});

test("every status option of the Activity filter has its own value, and the values cover what the platform can send", () => {
  const values = [...EFFECT_STATUSES.map(effectStatusValue), ...RESEARCH_STATUSES.map(runStatusValue)];
  assert.equal(new Set(values).size, values.length);
  assert.deepEqual([...EFFECT_STATUSES].sort(), [...EffectStatus.options].sort());
  assert.deepEqual([...RESEARCH_STATUSES].sort(), [...ResearchStatus.options].sort());
  assert.deepEqual([...ACTIVATION_MODES].sort(), [...ActivationMode.options].sort());
  for (const status of EffectStatus.options) assert.ok(EFFECT_TEXT[status], status);
  for (const status of ResearchStatus.options) assert.ok(RESEARCH_TEXT[status], status);
  for (const mode of ActivationMode.options) assert.ok(MODE_TEXT[mode], mode);
  for (const action of DecisionAction.options) assert.ok(RULE_ACTION_TEXT[action] && DECISION_TONE[action], action);
});

