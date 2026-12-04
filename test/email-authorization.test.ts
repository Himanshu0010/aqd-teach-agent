import assert from "node:assert/strict";
import { test } from "node:test";
import { browserTools } from "../lib/browser-tools";
import { isEmailSendButton } from "../lib/email-authorization";
import { emailDraftDigest } from "../lib/email-composer";
import { buildSystemPrompt } from "../lib/run-prompt";
import type { Run } from "../lib/runs";

test("an approval fingerprint binds the page and every field of the email draft", () => {
  const draft = { address: "clerk@example.com", subject: "Receipt", body: "Did the application arrive?" };
  const url = "https://example.com/compose";
  const approved = emailDraftDigest(url, draft);
  assert.equal(emailDraftDigest(url, { ...draft }), approved);
  assert.notEqual(emailDraftDigest(url, { ...draft, address: "other@example.com" }), approved);
  assert.notEqual(emailDraftDigest(url, { ...draft, subject: "Changed subject" }), approved);
  assert.notEqual(emailDraftDigest(url, { ...draft, body: "A different question" }), approved);
  assert.notEqual(emailDraftDigest("https://example.com/compose?tab=2", draft), approved);
});

test("draft review is restricted to an email send control", () => {
  assert.equal(isEmailSendButton("Send (Ctrl+Enter) | Send"), true);
  assert.equal(isEmailSendButton("Resend"), false);
  assert.equal(isEmailSendButton("Send payment"), false);
  assert.equal(isEmailSendButton("Send feedback"), false);
});

test("WhatsApp email approval cannot be bypassed with a keyboard send", async () => {
  const entered: string[] = [];
  const send = {
    count: async () => 1,
    evaluate: async () => ({ own: "Send", form: "", editable: false }),
  };
  const run = {
    whatsappIntent: { request: "Email the clerk", emailRecipient: "the clerk" },
    status: "running",
    events: [],
    actions: 0,
    secrets: {},
    autoApprove: true,
    page: {
      isClosed: () => false,
      frames: () => [{ locator: () => ({ first: () => send }) }],
      keyboard: { press: async (key: string) => { entered.push(key); } },
    },
  } as unknown as Run;
  const press = browserTools(run).find((tool) => tool.name === "browser_press");
  assert.ok(press);
  const invoke = press.run as unknown as (args: { data: { key: string; why: string } }) => Promise<unknown>;
  for (const key of ["Enter", "Space", "Control+Enter", "Meta+Enter", "ControlOrMeta+Enter", "Alt+s"]) {
    await assert.rejects(invoke({ data: { key, why: "Try the keyboard action" } }), /Use the Send button/);
  }
  assert.deepEqual(entered, []);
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
    whatsappIntent: { request: "Send an email to the clerk asking whether the application arrived.", emailRecipient: "clerk" },
  });
  assert.match(prompt, /whether the application arrived/);
  assert.match(prompt, /Wait for the user to approve that exact draft/);
  assert.match(prompt, /call ask_person with one specific question/);
  assert.match(prompt, /Resolve from the request, skill, or site/);
});
