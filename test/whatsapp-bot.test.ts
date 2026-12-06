import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createWhatsAppBot } from "../lib/whatsapp/bot";
import { WhatsAppBackendError, type ChatContext, type ChatDecision, type IncomingMessage, type RunControl, type WhatsAppBackend, type WhatsAppIntent, type WhatsAppMessenger, type WhatsAppRun, type WhatsAppSkill } from "../lib/whatsapp/contracts";

const first = "+12025550100";
const second = "+12025550101";
const unknown = "+12025550102";
const task: WhatsAppSkill = { id: "test-skill", title: "Check shipping status", goal: "Look up the package.", inputs: [] };
const dashboardUrl = "https://test.example/app";
const input = { name: "order_number", description: "Order reference", source: "ask_person" as const };
const baseRun: WhatsAppRun = { id: "run-1", skillId: task.id, status: "running", dashboardUrl };

function message(text: string, id: string, phone = first, quotedId?: string): IncomingMessage {
  return { text, phone, target: { id, jid: phone.slice(1) + "@s.whatsapp.net" }, quotedId };
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail("Condition was not met");
}

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "aqd-wa-chat-"));
  const log: { id: string; text: string; target: string; relayId?: string }[] = [];
  const reactions: { id: string; emoji: string }[] = [];
  const reads: string[] = [];
  const calls: { phone: string; skillId: string; inputs: Record<string, string>; requestId: string; intent?: WhatsAppIntent }[] = [];
  const controls: { phone: string; runId: string; control: RunControl }[] = [];
  const conversations: { phone: string; context: ChatContext }[] = [];
  const state = { skills: [task], run: { ...baseRun }, connected: true };
  let decide = (phone: string, context: ChatContext): ChatDecision => {
    const { message: text, pending } = context;
    if (text === "skills") return { kind: "reply", text: phone === first ? "You can use Check shipping status." : "You have no saved skills." };
    if (text === "Check where my parcel is" && state.skills[0].inputs.length) {
      return { kind: "reply", text: "What’s the order number?", clarification: true, pending: { skillId: task.id, request: text, inputs: {} } };
    }
    if (text === "The reference is PK_001") {
      return { kind: "start", skillId: task.id, inputs: { order_number: "PK_001" }, intent: { request: pending!.request } };
    }
    if (text === "Go ahead and submit the order") return { kind: "control", action: "approve" };
    if (text === "It’s going to the North office") return { kind: "control", action: "answer", text: "North office" };
    if (text === "I’m done in the browser") return { kind: "control", action: "answer", text };
    return { kind: "start", skillId: text === "Open the portal for me" ? "locked" : task.id, inputs: { extra: "ignore" }, intent: { request: text } };
  };
  const backend: WhatsAppBackend = {
    authorize: async (phone) => phone === first || phone === second,
    listSkills: async (phone) => phone === first ? state.skills : [],
    getSkill: async (phone, id) => phone === first ? state.skills.find((skill) => skill.id === id) : undefined,
    selectSkill: async () => assert.fail("The worker should use the Flue conversation backend"),
    respond: async (phone, context) => {
      conversations.push({ phone, context });
      return decide(phone, context);
    },
    startRun: async (phone, skillId, inputs, requestId, intent) => {
      calls.push({ phone, skillId, inputs, requestId, intent });
      return state.run;
    },
    getRun: async () => state.run,
    controlRun: async (phone, runId, control) => {
      controls.push({ phone, runId, control });
      state.run = { ...baseRun, status: control.action === "stop" ? "stopped" : "running" };
      return true;
    },
    claimNotices: async () => [],
    ackNotice: async () => false,
  };
  const messenger: WhatsAppMessenger = {
    markRead: async (target) => { reads.push(target.id); },
    react: async (target, emoji) => {
      if (!state.connected) throw new Error("Disconnected");
      reactions.push({ id: target.id, emoji });
    },
    reply: async (target, text, relayId) => {
      if (!state.connected) throw new Error("Disconnected");
      const id = "reply-" + (log.length + 1);
      log.push({ id, text, target: target.id, relayId });
      return id;
    },
  };
  const bots: ReturnType<typeof createWhatsAppBot>[] = [];
  function makeBot() {
    const bot = createWhatsAppBot(backend, { messenger, stateDirectory: directory, pollIntervalMs: 10, workingDelayMs: 20 });
    bots.push(bot);
    return bot;
  }
  async function close() {
    await Promise.all(bots.map((bot) => bot.close()));
    await delay(25);
    await rm(directory, { recursive: true, force: true });
  }
  return { makeBot, close, backend, state, log, reactions, reads, calls, controls, conversations, decide: (next: typeof decide) => { decide = next; } };
}

test("Flue interprets a natural follow-up with original request context and starts only once", async () => {
  const f = await fixture();
  try {
    f.state.skills = [{ ...task, inputs: [input] }];
    const bot = f.makeBot();
    await bot.handle(message("skills", "stranger", unknown));
    assert.equal(f.log.length, 0);
    assert.equal(f.reads.length, 0);
    await bot.handle(message("skills", "empty", second));
    assert.match(f.log.at(-1)?.text || "", /no saved skills/);
    await bot.handle(message("skills", "list"));
    assert.match(f.log.at(-1)?.text || "", /Check shipping status/);
    await bot.handle(message("Check where my parcel is", "select"));
    assert.match(f.log.at(-1)?.text || "", /order number/);
    await bot.handle(message("The reference is PK_001", "provide"));
    await bot.handle({ ...message("The reference is PK_001", "provide"), target: { jid: "800000000000@lid", id: "provide" } });
    await bot.handle(message("The reference is PK_001", "provide"));
    await until(() => f.calls.length === 1);
    assert.equal(f.calls[0].phone, first);
    assert.equal(f.calls[0].skillId, task.id);
    assert.deepEqual(f.calls[0].inputs, { order_number: "PK_001" });
    assert.equal(f.calls[0].intent?.request, "Check where my parcel is");
    assert.match(f.calls[0].requestId, /^[0-9a-f]{32}$/);
    assert.deepEqual(f.reads, ["empty", "list", "select", "provide"]);
    assert.equal(f.conversations.length, 4);
    assert.equal(f.conversations.at(-1)?.context.pending?.request, "Check where my parcel is");
    assert.ok(f.conversations.at(-1)?.context.history.some(({ text }) => text.includes("order number")));
    assert.equal(f.reactions[0].emoji, "👀");
  } finally {
    await f.close();
  }
});

test("natural routing and approval checkpoints keep a running request tied to its chat", async () => {
  const f = await fixture();
  try {
    const bot = f.makeBot();
    await bot.handle(message("track the parcel please", "request"));
    await until(() => f.calls.length === 1 && f.reactions.some((reaction) => reaction.emoji === "⏳"));
    assert.deepEqual(f.calls[0].inputs, {});
    f.state.run = { ...baseRun, status: "waiting_approval", checkpoint: "approval-1", waiting: { kind: "approval", action: "Submit form", reason: "This sends the order." } };
    await until(() => f.log.some((row) => row.text.includes("Approval needed")));
    const approval = f.log.find((row) => row.text.includes("Approval needed"))!;
    assert.match(approval.text, /Submit form[\s\S]*This sends the order/);
    await bot.handle(message("Go ahead and submit the order", "stale-quote", first, "older-approval"));
    await bot.handle(message("Go ahead and submit the order", "wrong-owner", second));
    assert.equal(f.controls.length, 0);
    await bot.handle(message("Go ahead and submit the order", "decision", first));
    assert.deepEqual(f.controls, [{ phone: first, runId: baseRun.id, control: { action: "approve", checkpoint: "approval-1" } }]);
    assert.equal(f.conversations.at(-1)?.context.run?.approvalPrompt, approval.text);
    assert.equal(f.conversations.at(-1)?.context.run?.quotesPrompt, false);

    f.state.run = { ...baseRun, status: "waiting_person", checkpoint: "person-1", waiting: { kind: "person", question: "Enter your password", takeOver: true } };
    await until(() => f.log.some((row) => row.text.includes("help is needed in the browser")));
    const takeover = f.log.find((row) => row.text.includes("help is needed in the browser"))!;
    assert.ok(takeover.text.includes(dashboardUrl));
    assert.doesNotMatch(takeover.text, /password/i);
    await bot.handle(message("my password is secret-value", "bad-answer", first, takeover.id));
    assert.equal(f.controls.length, 1);
    assert.ok(!f.conversations.some(({ context }) => context.message.includes("secret-value")));
    await bot.handle(message("I’m done in the browser", "done", first, takeover.id));
    assert.equal(f.controls.length, 1);
    assert.match(f.log.at(-1)?.text || "", /Open the Teach Agent dashboard/);

    f.state.run = { ...baseRun, status: "waiting_person", checkpoint: "person-2", waiting: { kind: "person", question: "Which delivery address should I use?", takeOver: false } };
    await until(() => f.log.some((row) => row.text.includes("Which delivery address")));
    await bot.handle(message("It’s going to the North office", "answer"));
    assert.deepEqual(f.controls[1].control, { action: "answer", checkpoint: "person-2", text: "North office" });

    f.state.run = { ...baseRun, status: "succeeded", summary: "Package confirmed delivered." };
    await until(() => f.reactions.some((row) => row.id === "request" && row.emoji === "✅"));
    assert.equal(f.log.filter((row) => row.target === "request" && row.text.includes("Package confirmed")).length, 1);
    assert.deepEqual(f.reactions.filter((row) => row.id === "request").map((row) => row.emoji), ["👀", "⏳", "✅"]);
  } finally {
    await f.close();
  }
});

test("refuses secret inputs and resumes a run after restart or disconnected delivery", async () => {
  const f = await fixture();
  try {
    const locked: WhatsAppSkill = { ...task, id: "locked", title: "Open portal", dashboardUrl, inputs: [{ name: "portal_password", source: "secret", description: "Password" }] };
    f.state.skills = [task, locked];
    const bot = f.makeBot();
    await bot.handle(message("Open the portal for me", "secret"));
    assert.match(f.log.at(-1)?.text || "", /continue securely/);
    assert.match(f.log.at(-1)?.text || "", /test\.example/);
    assert.equal(f.calls.length, 0);
    await bot.handle(message("run Check shipping status", "launch"));
    await until(() => f.calls.length === 1 && f.reactions.some((row) => row.id === "launch" && row.emoji === "⏳"));
    await bot.close();
    f.state.run = { ...baseRun, status: "succeeded", summary: "Restored successfully." };
    f.state.connected = false;
    const restored = f.makeBot();
    restored.resume();
    await delay(70);
    assert.equal(f.log.filter((row) => row.target === "launch").length, 0);
    f.state.connected = true;
    await until(() => f.reactions.some((row) => row.id === "launch" && row.emoji === "✅"));
    await restored.handle(message("run Check shipping status", "launch"));
    assert.equal(f.calls.length, 1);
    const results = f.log.filter((row) => row.target === "launch");
    assert.equal(results.length, 1);
    assert.ok(results[0].relayId);
    assert.match(results[0].text, /Restored successfully/);
  } finally {
    await f.close();
  }
});

test("a definitive launch failure gets a warning reaction and a clear reply", async () => {
  const f = await fixture();
  try {
    f.backend.startRun = async () => { throw new WhatsAppBackendError(409, "Close the active teaching browser and try again."); };
    await f.makeBot().handle(message("run Check shipping status", "fail"));
    await until(() => f.reactions.some((row) => row.id === "fail" && row.emoji === "⚠️"));
    assert.match(f.log.at(-1)?.text || "", /Close the active teaching browser/);
  } finally {
    await f.close();
  }
});

test("accepts Flue-drafted email fields and passes the requested recipient", async () => {
  const f = await fixture();
  try {
    const request = "Email the clerk to ask whether case 123's filing was received.";
    f.state.skills = [{
      ...task,
      title: "Email the clerk",
      inputs: [
        { ...input, name: "subject", description: "Email subject" },
        { ...input, name: "question", description: "What to ask the clerk" },
        { ...input, name: "clerk_email", description: "Find the clerk’s address in the browser" },
      ],
    }];
    f.decide((_phone, context) => {
      assert.equal(context.message, request);
      return {
        kind: "start",
        skillId: task.id,
        inputs: {
          subject: "Filing receipt confirmation for case 123",
          question: "Could you please confirm whether the filing for case 123 was received?",
          unrelated: "Ignore me",
        },
        intent: { request, emailRecipient: "the clerk" },
      };
    });
    await f.makeBot().handle(message(request, "clerk-request"));
    await until(() => f.calls.length === 1);
    assert.deepEqual(f.calls[0].inputs, {
      subject: "Filing receipt confirmation for case 123",
      question: "Could you please confirm whether the filing for case 123 was received?",
    });
    assert.deepEqual(f.calls[0].intent, { request, emailRecipient: "the clerk" });
    assert.equal(f.log.length, 0, "the user is neither asked to draft copy nor sent a start notification");
  } finally {
    await f.close();
  }
});

test("shows the actual email draft and accepts WhatsApp choices only for the delivered checkpoint", async () => {
  const f = await fixture();
  const draft = { to: "clerk@example.com", subject: "Filing received?", body: "Could you confirm receipt of the filing for case 123?" };
  const waiting = (checkpoint: string, body = draft.body): WhatsAppRun => ({
    ...baseRun,
    status: "waiting_approval",
    checkpoint,
    waiting: { kind: "approval", action: "Send email", reason: "Check the draft", draft: { ...draft, body } },
  });
  try {
    f.decide((_, { message: text }) => {
      if (text === "Email the clerk about case 123") return { kind: "start", skillId: task.id, inputs: {}, intent: { request: text } };
      if (text === "Maybe, when is the deadline?") return { kind: "reply", text: "What deadline should I check?", clarification: true };
      if (text === "Add the case ID to the subject and send it") return { kind: "control", action: "revise", text: "Add the case ID to the subject" };
      if (text === "Keep it as a draft, please") return { kind: "control", action: "decline" };
      return { kind: "control", action: "approve" };
    });
    const bot = f.makeBot();
    await bot.handle(message("Email the clerk about case 123", "draft-request"));
    await until(() => f.calls.length === 1);
    f.state.connected = false;
    f.state.run = waiting("draft-1");
    await bot.handle(message("yes", "before-delivery"));
    assert.equal(f.controls.length, 0);

    f.state.connected = true;
    await until(() => f.log.some(({ text }) => text.includes("To: clerk@example.com")));
    const prompt = f.log.find(({ text }) => text.includes("To: clerk@example.com"))!;
    assert.match(prompt.text, /To: clerk@example\.com\nSubject: Filing received\?/);
    assert.ok(prompt.text.includes(draft.body));
    assert.match(prompt.text, /1 — Proceed\n2 — Decline/);
    await bot.handle(message("yes", "stale", first, "previous-prompt"));
    assert.equal(f.controls.length, 0);
    await bot.handle({ ...message("yes", "provider-delayed"), timestamp: Math.floor(Date.now() / 1000) - 60 });
    assert.equal(f.controls.length, 0);
    await bot.handle(message("Maybe, when is the deadline?", "question", first, prompt.id));
    assert.equal(f.controls.length, 0);
    await bot.handle(message("Add the case ID to the subject and send it", "revise", first, prompt.id));
    assert.deepEqual(f.controls[0].control, { action: "revise", checkpoint: "draft-1", text: "Add the case ID to the subject" });

    f.state.run = waiting("draft-2", "Clarification in the updated draft.");
    await until(() => f.log.some(({ text }) => text.includes("Clarification in the updated draft.")));
    await bot.handle(message("Keep it as a draft, please", "no"));
    assert.deepEqual(f.controls[1].control, { action: "decline", checkpoint: "draft-2" });
    assert.equal(f.log.at(-1)?.text, "I won’t send this draft.");

    f.state.run = waiting("draft-3", "The reviewed draft is ready.");
    await until(() => f.log.some(({ text }) => text.includes("The reviewed draft is ready.")));
    await bot.handle(message("1 approve to send", "numbered-approve"));
    assert.deepEqual(f.controls[2].control, { action: "approve", checkpoint: "draft-3" });
    assert.equal(f.log.at(-1)?.text, "I’ll send the email.");

    f.state.run = waiting("draft-4", "x".repeat(3600));
    assert.equal(f.conversations.at(-1)?.context.message, "1 approve to send");
    assert.equal(f.conversations.at(-1)?.context.run?.promptDelivered, true);
    await until(() => f.log.some(({ text }) => text.includes("review the full action")));
    await bot.handle(message("yes", "truncated-preview"));
    assert.equal(f.controls.length, 3);
    assert.match(f.log.at(-1)?.text || "", /review the full action/);
  } finally {
    await f.close();
  }
});

const emailSkill: WhatsAppSkill = {
  id: "email-skill", title: "Invoice triage", goal: "Route invoices to Finance.", inputs: [], kind: "email",
  status: "Live (it handles mail on its own), version 1. Last 24 hours: 3 forwarded, 0 flagged for review, 1 skipped.", dashboardUrl,
};
const emailStatusReply = `*Invoice triage* is an email skill.\n${emailSkill.status}\nSetup, approval, starting and pausing happen in the dashboard, not over WhatsApp.\nOpen it here: ${dashboardUrl}`;

test("an email skill's status reply is an ordinary conversation turn: no run, no active state", async () => {
  const f = await fixture();
  try {
    f.state.skills = [task, emailSkill];
    f.decide((_phone, { message: text }) => ({ kind: "reply", text: text === "How is invoice triage?" ? emailStatusReply : "Ok." }));
    const bot = f.makeBot();
    await bot.handle(message("How is invoice triage?", "status"));
    assert.equal(f.log.length, 1);
    assert.equal(f.log[0].text, emailStatusReply);
    // The working reaction appears only if the turn is slow, so only the first and last reactions are fixed.
    const emojis = f.reactions.filter((row) => row.id === "status").map((row) => row.emoji);
    assert.equal(emojis[0], "👀");
    assert.equal(emojis.at(-1), "✅");
    assert.equal(f.calls.length, 0);
    // Nothing is active, so a follow-up is not mistaken for part of a run, and a browser run can start at once.
    f.decide((_phone, { message: text, run }) => {
      assert.equal(run, undefined);
      return { kind: "start", skillId: task.id, inputs: {}, intent: { request: text } };
    });
    await bot.handle(message("Check shipping status", "browser"));
    await until(() => f.calls.length === 1);
    assert.equal(f.calls[0].skillId, task.id);
  } finally {
    await f.close();
  }
});

test("a start the server refuses because the skill is an email skill is explained once and never retried", async () => {
  const f = await fixture();
  const refusal = "That is an email skill. It is started and paused in the Teach Agent dashboard, never over WhatsApp, and I can only report its status here.";
  try {
    f.state.skills = [emailSkill];
    let starts = 0;
    f.backend.startRun = async () => {
      starts++;
      throw new WhatsAppBackendError(400, refusal);
    };
    f.decide(() => ({ kind: "start", skillId: emailSkill.id, inputs: {}, intent: { request: "Run invoice triage" } }));
    await f.makeBot().handle(message("Run invoice triage", "refused"));
    await until(() => f.reactions.some((row) => row.id === "refused" && row.emoji === "⚠️"));
    assert.equal(f.log.at(-1)?.text, refusal);
    await delay(60);
    assert.equal(starts, 1, "a definite refusal is not retried");
    assert.equal(f.log.filter((row) => row.text === refusal).length, 1);
  } finally {
    await f.close();
  }
});
