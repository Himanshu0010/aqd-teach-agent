import assert from "node:assert/strict";
import { test } from "node:test";
import { browserTools } from "../lib/browser-tools";
import { isEmailSendButton } from "../lib/email-authorization";
import { emailDraftDigest, type Composer } from "../lib/email-composer";
import { buildSystemPrompt } from "../lib/run-prompt";
import { clearWaiting } from "../lib/run-state";
import { controlTools } from "../lib/run-tools";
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
    evaluate: async (_fn: unknown, _arg: unknown, options: { timeout: number }) =>
      options.timeout === 5000 ? { own: "Send", form: "", editable: false } : {},
  };
  const run = {
    whatsappIntent: { request: "Follow the notification workflow" },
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

test("a generic action can request approval during an unrelated email workflow", async () => {
  const run = {
    whatsappIntent: { request: "Check the mailbox and send an update in the project tracker", emailRecipient: "the clerk" },
    status: "running",
    events: [],
    secrets: {},
  } as unknown as Run;
  const tool = controlTools(run).find(({ name }) => name === "request_approval");
  assert.ok(tool);
  const invoke = tool.run as unknown as (args: { data: { action: string; reason: string } }) => Promise<unknown>;
  await invoke({ data: { action: "Click Send update to the project team", reason: "Post the verified case status to the project tracker." } });
  assert.deepEqual(run.waiting, {
    kind: "approval", action: "Click Send update to the project team", reason: "Post the verified case status to the project tracker.",
  });
});

test("browser clicks distinguish routine actions, unrelated send controls, and exact email drafts", async () => {
  const attempted: string[] = [];
  const url = "https://example.com/workspace";
  let label = "Open profile";
  let composer: { draft?: Composer } | undefined;
  const locator = {
    evaluate: async (_fn: unknown, _arg: unknown, options: { timeout: number }) =>
      options.timeout === 5000 ? { own: label, form: "", editable: false } : composer,
    click: async () => { attempted.push(label); },
  };
  const run = {
    whatsappIntent: { request: "Complete the team handoff", emailRecipient: "the clerk" },
    status: "running",
    events: [],
    actions: 0,
    secrets: {},
    page: {
      getByRef: () => locator,
      url: () => url,
      isClosed: () => false,
      waitForLoadState: async () => {},
    },
  } as unknown as Run;
  const click = browserTools(run).find(({ name }) => name === "browser_click");
  assert.ok(click);
  const invoke = click.run as unknown as (args: { data: { ref: string; why: string } }) => Promise<unknown>;
  const perform = () => invoke({ data: { ref: "e12", why: "Continue the handoff" } });
  await perform();
  assert.deepEqual(attempted, ["Open profile"]);

  label = "Send";
  const first = { address: "clerk@example.invalid", subject: "Handoff", body: "Case received." };
  run.approval = { action: "Click Send to email clerk@example.invalid", counted: 0, emailDigest: emailDraftDigest(url, first) };
  await assert.rejects(perform(), /request_approval/);
  run.approval = { action: "Click Send on the project tracker", counted: 0 };
  await perform();
  assert.deepEqual(attempted, ["Open profile", "Send"]);

  run.approval = { action: "Click Send on the project tracker", counted: 0 };
  composer = {};
  await assert.rejects(perform(), /cannot read the full email draft/);
  assert.deepEqual(attempted, ["Open profile", "Send"]);

  composer = { draft: first };
  await perform();
  assert.deepEqual(run.waiting, {
    kind: "approval", action: "Click Send to email clerk@example.invalid", reason: "Send the exact draft shown to the user.",
    draft: { to: first.address, subject: first.subject, body: first.body },
  });
  const digest = run.emailDraftDigest;
  clearWaiting(run);
  run.approval = { action: "Click Send to email clerk@example.invalid", counted: 0, emailDigest: digest };
  await perform();
  assert.deepEqual(attempted, ["Open profile", "Send", "Send"]);
  await assert.rejects(perform(), /already attempted for this draft/);

  composer = { draft: { ...first, subject: "A separate update" } };
  await perform();
  assert.equal(run.status, "waiting_approval");
  assert.notEqual(run.emailDraftDigest, digest);
  assert.deepEqual(attempted, ["Open profile", "Send", "Send"]);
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
  assert.match(prompt, /Proceed directly with routine navigation, lookup, comparison, and local preparation/);
  assert.match(prompt, /update it and request approval of the new version/);
  assert.match(prompt, /Resolve from the request, skill, or site/);
});
