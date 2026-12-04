import assert from "node:assert/strict";
import { test } from "node:test";
import { explicitlyAuthorizedRecipient, isEmailSendButton, matchesEmailRecipient } from "../lib/email-authorization";
import { buildSystemPrompt } from "../lib/run-prompt";

test("an explicit single email request carries the recipient from the conversation", () => {
  assert.equal(explicitlyAuthorizedRecipient({
    request: "Please send an email to the clerk asking if the application was received.",
    authorizeEmail: { recipient: "the clerk" },
  }), "the clerk");
  assert.equal(explicitlyAuthorizedRecipient({
    request: "Email clerk@example.com and ask whether the application is ready.",
    authorizeEmail: { recipient: "clerk@example.com" },
  }), "clerk@example.com");
  assert.equal(explicitlyAuthorizedRecipient({
    request: "Please send an email to the demo clerk asking whether the draft application was received.",
    authorizeEmail: { recipient: "the demo clerk" },
  }), "the demo clerk");
  for (const request of [
    "Draft an email to the clerk.",
    "How do I send an email to the clerk?",
    "If the application is late, send an email to the clerk.",
    "Email the clerk tomorrow.",
    "Please send an email to the clerk.\n\nUser follow-up: Don't send it yet.",
    "Please send an email to the coordinator.",
  ]) {
    assert.equal(explicitlyAuthorizedRecipient({ request, authorizeEmail: { recipient: "clerk" } }), undefined, request);
  }
});

test("the automatic send is restricted to a send control and a verified recipient", () => {
  assert.equal(isEmailSendButton("Send (Ctrl+Enter) | Send"), true);
  assert.equal(isEmailSendButton("Resend"), false);
  assert.equal(isEmailSendButton("Send payment"), false);
  assert.equal(isEmailSendButton("Send feedback"), false);
  assert.equal(matchesEmailRecipient("court@example.com", "", "the clerk", "Court Clerk: court@example.com"), true);
  assert.equal(matchesEmailRecipient("court@example.com", "Court Clerk", "the clerk", ""), true);
  assert.equal(matchesEmailRecipient("clerk@example.com", "", "the clerk", ""), true);
  assert.equal(matchesEmailRecipient("court@example.com", "Court Clerk", "new@example.com", ""), false);
  assert.equal(matchesEmailRecipient("other@example.com", "", "the clerk", "Court Clerk: court@example.com"), false);
});

test("the WhatsApp runner receives the original task and resolves missing writing inputs", () => {
  const prompt = buildSystemPrompt({
    procedureId: "teach-email-test",
    task: {
      title: "Send to clerk", goal: "Email the clerk", start_url: "https://example.com/", instructions: "Compose and send.",
      inputs: [{ name: "subject", source: "ask_person", description: "Email subject", example: "" }],
      approval_before: ["Send"], done_when: [], questions: [], stop_and_ask_if: [],
    },
    inputs: {},
    trail: "",
    whatsappIntent: { request: "Send an email to the clerk asking whether the application arrived.", authorizeEmail: { recipient: "clerk" } },
  });
  assert.match(prompt, /whether the application arrived/);
  assert.match(prompt, /authorized one email/);
  assert.match(prompt, /Resolve from the request, skill, or site/);
});
