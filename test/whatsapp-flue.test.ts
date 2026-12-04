import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setProvider } from "@flue/runtime";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

test("Flue executes the WhatsApp conversation tool and returns composed fields", async () => {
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
      intent: { request, authorizeEmail: { recipient: "the clerk" } },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
