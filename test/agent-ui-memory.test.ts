// The pure helpers behind the Memory tab and the remembered answers (app/components/agent/format.ts): what a remembered choice
// preselects, the note beside a question, which destinations are offered as chips and the row one becomes, the memory form's
// limits and words, and where an entry says it came from (lib/platform/views.ts). No React, no DOM, no fetch.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Question } from "../lib/platform/contracts";
import { memoryOrigin, type KnownDestination } from "../lib/platform/views";
import {
  buildAnswers,
  clearedText,
  DELETE_ENTRY_NOTE,
  initialAnswerDrafts,
  MEMORY_OUTCOME_TEXT,
  MEMORY_TARGET_TEXT,
  memoryDraftProblem,
  memoryUsageText,
  offeredDestinations,
  PENDING_MEMORY_TEXT,
  rememberedNote,
  rowFromKnown,
  suggestRecipientId,
  validateRecipients,
  type RecipientRow,
} from "../app/components/agent/format";

const question = (id: string, overrides: Partial<Question> = {}): Question => ({
  id,
  prompt: `How should ${id} be handled?`,
  tradeoff: "Review is safe.",
  defaultOutcome: "review",
  choices: [{ id: "review", label: "Send to me" }, { id: "forward", label: "Forward" }],
  affectsRules: [],
  ...overrides,
});

test("a remembered choice is preselected, and only a choice the question really has", () => {
  const memoryId = randomUUID();
  const questions = [
    question("bank-details", { remembered: { memoryId, choiceId: "review", note: "You asked for bank changes to come to you." } }),
    question("attachments", { remembered: { memoryId, choiceId: "wire-it", note: "A choice this question does not have." } }),
    question("distribution", { remembered: { memoryId, note: "Only a note." } }),
    question("plain"),
  ];
  assert.deepEqual(initialAnswerDrafts(questions), { "bank-details": { choice: "review" } });
  assert.deepEqual(initialAnswerDrafts([]), {});
  // They still submit the batch: the preselected choice is an answer like any other, and a skipped question is still skipped.
  assert.deepEqual(buildAnswers(questions, initialAnswerDrafts(questions)), { "bank-details": "review" });
  assert.deepEqual(buildAnswers(questions, { ...initialAnswerDrafts(questions), "bank-details": { text: "Only after Finance has seen it" } }), { "bank-details": "Only after Finance has seen it" });
  assert.deepEqual(buildAnswers(questions, { ...initialAnswerDrafts(questions), "bank-details": {} }), {}, "pressing it again clears it");
});

test("the note beside a question is the one the agent wrote, or none", () => {
  assert.equal(rememberedNote(question("a", { remembered: { skillId: randomUUID(), note: "For Invoice triage you chose: always review" } })), "For Invoice triage you chose: always review");
  assert.equal(rememberedNote(question("b")), null);
});

const known = (label: string, address: string, skillTitle = "Invoice triage"): KnownDestination => ({ label, address, skillTitle });
const row = (address: string, id = "x", label = "X"): RecipientRow => ({ key: `k-${id}`, id, address, label, locked: false });

test("a destination from another skill is offered until it is listed, by address and whatever the case", () => {
  const offers = [known("Finance", "finance@acme.test"), known("Legal", "legal@acme.test", "Contract triage")];
  assert.deepEqual(offeredDestinations(offers, []), offers);
  assert.deepEqual(offeredDestinations(offers, [row("FINANCE@acme.test ")]), [offers[1]]);
  assert.deepEqual(offeredDestinations(offers, [row("finance@acme.test"), row("legal@acme.test", "y")]), []);
  assert.deepEqual(offeredDestinations([], [row("a@b.test")]), []);
});

test("adding an offered destination makes a plain row with a free id that passes the same checks as one the owner typed", () => {
  const taken = [row("a@acme.test", "finance", "Finance"), row("b@acme.test", "finance-2", "Finance two")];
  const added = rowFromKnown(known("Finance", "Finance@Acme.Test"), taken, "key-1");
  assert.deepEqual(added, { key: "key-1", id: "finance-3", address: "finance@acme.test", label: "Finance", locked: false });
  assert.equal(rowFromKnown(known("Legal team", "legal@acme.test"), [], "key-2").id, "legal-team");
  assert.equal(rowFromKnown(known("!!!", "x@acme.test"), [], "key-3").id, suggestRecipientId("!!!", new Set()));
  assert.equal(validateRecipients([...taken, added]).ok, true);
});

test("the memory form bounds an entry, says what each list is for, and says how full it is", () => {
  assert.equal(memoryDraftProblem("", 400), "Write something to save.");
  assert.equal(memoryDraftProblem("  \n ", 400), "Write something to save.");
  assert.equal(memoryDraftProblem("Keep manuals short.", 400), null);
  assert.equal(memoryDraftProblem("x".repeat(400), 400), null);
  assert.match(memoryDraftProblem("x".repeat(401), 400)!, /At most 400 characters \(this is 401\)/);
  assert.equal(memoryDraftProblem("\u{1F600}".repeat(400), 400), null, "an emoji is one character, as the database counts it");
  assert.equal(memoryDraftProblem("a   b\n\nc", 5), null, "whitespace is collapsed first, as it is when the entry is saved");
  assert.equal(memoryUsageText(420, 1500), "420 of 1,500 characters used");
  for (const target of ["preferences", "notes"] as const) assert.ok(MEMORY_TARGET_TEXT[target].title && MEMORY_TARGET_TEXT[target].hint && MEMORY_TARGET_TEXT[target].placeholder, target);
  assert.match(PENDING_MEMORY_TEXT, /did not write yourself/);
  for (const outcome of ["added", "pending", "confirmed", "duplicate", "already_pending"] as const) assert.ok(MEMORY_OUTCOME_TEXT[outcome], outcome);
});

test("what a forget cleared is said in a sentence with only the parts that were not empty", () => {
  const none = { memories: 0, profileFields: 0, summaries: 0, recalls: 0, turns: 0, stageResults: 0, reminders: 0, notices: 0, jobs: 0 };
  assert.equal(clearedText(none), "There was nothing saved.");
  assert.equal(clearedText({ ...none, memories: 1 }), "Cleared 1 saved entry.");
  assert.equal(clearedText({ ...none, memories: 3, profileFields: 2, summaries: 1, turns: 41, reminders: 1 }), "Cleared 3 saved entries, 2 profile details, 1 summary, 41 messages of history, 1 reminder cancelled.");
  assert.equal(clearedText({ ...none, recalls: 2, stageResults: 4, jobs: 1 }), "There was nothing saved.", "what the owner never saw is not listed");
  assert.equal(clearedText({ ...none, reminders: 1, notices: 2 }), "Cleared 1 reminder cancelled, 2 messages waiting to be sent stopped.");
});

test("deleting one entry says that the conversation is left as it is, in the words FORGET <n> uses on WhatsApp", () => {
  assert.match(DELETE_ENTRY_NOTE, /Earlier messages and the summary of them may still mention it\. Forget everything clears those too\./);
});

test("an entry says where it came from in the owner's words", () => {
  assert.equal(memoryOrigin("dashboard", null, null), "added by you");
  assert.equal(memoryOrigin("dashboard", { kind: "memory", channel: "dashboard" }, null), "added by you");
  assert.equal(memoryOrigin("whatsapp", { kind: "message", channel: "whatsapp" }, null), "from WhatsApp");
  assert.equal(memoryOrigin("whatsapp", null, null), "from WhatsApp");
  assert.equal(memoryOrigin("review", { kind: "message", channel: "whatsapp" }, null), "from WhatsApp");
  assert.equal(memoryOrigin("review", { kind: "answers", channel: "dashboard" }, "Invoice triage"), "from your answers in Invoice triage");
  assert.equal(memoryOrigin("review", { kind: "answers", channel: "dashboard" }, null), "from your answers");
  assert.equal(memoryOrigin("review", { kind: "goal", channel: "dashboard" }, "Invoice triage"), "from what you asked for in Invoice triage");
  assert.equal(memoryOrigin("review", { kind: "goal", channel: "dashboard" }, null), "from what you asked for");
  assert.equal(memoryOrigin("review", null, "Invoice triage"), "picked up from something you told your agent", "the turn was deleted by retention");
});
