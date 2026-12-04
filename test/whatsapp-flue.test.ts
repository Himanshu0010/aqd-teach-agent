import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setProvider } from "@flue/runtime";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ChatContext } from "../lib/whatsapp/contracts";

test("Flue executes the WhatsApp conversation tool", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "aqd-wa-flue-"));
  process.env.AQD_RUNS_DIR = directory;
  process.env.FLUE_DB = ":memory:";
  process.env.WHATSAPP_SELECTOR_MODEL = "faux/test";
  try {
    const { respondToWhatsApp } = await import("../lib/whatsapp/selection");
    const provider = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
    let modelSawOwnedSkill = false;
    provider.setResponses([(context) => {
      modelSawOwnedSkill = JSON.stringify(context).includes("clerk-email-skill");
      return fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", {
        kind: "start",
        skillId: "clerk-email-skill",
        emailRecipient: "the clerk",
        values: [
          { name: "subject", value: "Checking receipt of application 42" },
          { name: "question", value: "Could you confirm that application 42 was received?" },
          { name: "password", value: "unsafe test value" },
        ],
      })], { stopReason: "toolUse" });
    }]);
    setProvider(provider.provider);

    const request = "Send an email to the clerk asking whether application 42 was received.";
    const result = await respondToWhatsApp({ message: request, history: [] }, [{
      id: "clerk-email-skill", title: "Email the clerk", goal: "Follow up on court applications",
      inputs: [
        { name: "subject", description: "Email subject", source: "ask_person" },
        { name: "question", description: "Email question", source: "ask_person" },
      ],
    }]);
    assert.ok(modelSawOwnedSkill);
    assert.deepEqual(result, {
      kind: "start", skillId: "clerk-email-skill",
      inputs: { subject: "Checking receipt of application 42", question: "Could you confirm that application 42 was received?" },
      intent: { request, emailRecipient: "the clerk" },
    });

    const run: NonNullable<ChatContext["run"]> = {
      title: "Reserve a meeting room",
      status: "waiting_approval",
      waiting: { kind: "approval", action: "Reserve Room 5 at 14:00", reason: "This blocks the room for an hour." },
      approvalPrompt: "I can reserve Room 5 at 14:00 for one hour. Should I reserve it?",
      promptDelivered: true,
      quotesPrompt: false,
    };
    await t.test("the model sees the actual proposed action and may return approval in natural language", async () => {
      const message = "Room 5 works for me, lock it in.";
      provider.setResponses([(context) => {
        const modelInput = JSON.stringify(context);
        assert.ok(modelInput.includes(message));
        assert.ok(modelInput.includes(run.approvalPrompt!));
        return fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "control", action: "approve" })], { stopReason: "toolUse" });
      }]);
      assert.deepEqual(await respondToWhatsApp({ message, history: [], run }, []), { kind: "control", action: "approve", text: "" });
    });
    await t.test("a model approval cannot apply without a delivered prompt", async () => {
      provider.setResponses([fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "control", action: "approve" })], { stopReason: "toolUse" })]);
      const decision = await respondToWhatsApp({ message: "Go ahead", history: [], run: { ...run, promptDelivered: false } }, []);
      assert.equal(decision.kind, "reply");
    });
    await t.test("model requests to change the proposal carry the requested revision", async () => {
      const edit = "Reserve it at 15:00 instead.";
      provider.setResponses([fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "control", action: "revise", text: edit })], { stopReason: "toolUse" })]);
      const decision = await respondToWhatsApp({ message: "Make it 15:00 and go ahead.", history: [], run }, []);
      assert.deepEqual(decision, { kind: "control", action: "revise", text: edit });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
