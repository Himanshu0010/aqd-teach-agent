import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setProvider } from "@flue/runtime";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ChatContext, WhatsAppSkill } from "../lib/whatsapp/contracts";

test("Flue executes the WhatsApp conversation tool", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "aqd-wa-flue-"));
  process.env.AQD_RUNS_DIR = directory;
  process.env.FLUE_DB = ":memory:";
  process.env.WHATSAPP_SELECTOR_MODEL = "faux/test";
  try {
    const { respondToWhatsApp, selectOwnedSkill } = await import("../lib/whatsapp/selection");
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

    const invoices: WhatsAppSkill = {
      id: "email-skill-1", title: "Invoice triage", goal: "Route invoices to Finance.", inputs: [], kind: "email",
      status: "Live (it handles mail on its own), version 2. Last 24 hours: 3 forwarded, 1 flagged for review, 8 skipped.", dashboardUrl: "https://example.com/?skill=email-skill-1",
    };
    const browser: WhatsAppSkill = {
      id: "browser-skill-1", title: "Check shipping", goal: "Look up a parcel.",
      inputs: [{ name: "order_number", description: "Order reference", source: "ask_person" }],
    };
    const statusReply = [
      "*Invoice triage* is an email skill.",
      invoices.status,
      "Setup, approval, starting and pausing happen in the dashboard, not over WhatsApp.",
      "Open it here: https://example.com/?skill=email-skill-1",
    ].join("\n");
    /** The catalog the model was handed, read back from the JSON envelope it received. */
    const catalogSeen = (context: unknown): Record<string, unknown>[] => {
      const { messages } = context as { messages: { role: string; content: { text?: string }[] }[] };
      const user = messages.filter(({ role }) => role === "user").at(-1)!;
      return JSON.parse(user.content.map(({ text }) => text ?? "").join("")).catalog;
    };

    await t.test("an email skill reaches the model as a status-only entry beside browser skills", async () => {
      let catalog: Record<string, unknown>[] = [];
      provider.setResponses([(context) => {
        catalog = catalogSeen(context);
        return fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "reply", text: "You have two skills.", clarify: false })], { stopReason: "toolUse" });
      }]);
      await respondToWhatsApp({ message: "What can you do?", history: [] }, [browser, invoices]);
      assert.deepEqual(catalog, [
        { id: "browser-skill-1", number: 1, title: "Check shipping", goal: "Look up a parcel.", needsDashboard: false, inputs: [{ name: "order_number", description: "Order reference" }] },
        {
          id: "email-skill-1", number: 2, title: "Invoice triage", goal: "Route invoices to Finance.", dashboardUrl: "https://example.com/?skill=email-skill-1",
          needsDashboard: true, inputs: [], kind: "email", status: invoices.status,
        },
      ]);
    });
    await t.test("an email skill's inputs are never offered, even if a caller supplies some", async () => {
      let catalog: Record<string, unknown>[] = [];
      provider.setResponses([(context) => {
        catalog = catalogSeen(context);
        return fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "reply", text: "Ok.", clarify: false })], { stopReason: "toolUse" });
      }]);
      await respondToWhatsApp({ message: "Hello", history: [] }, [{ ...invoices, inputs: [{ name: "subject", description: "Email subject", source: "ask_person" }] }]);
      assert.deepEqual(catalog[0]!.inputs, []);
    });
    await t.test("long email skill titles and status lines are bounded before they reach the model", async () => {
      let catalog: Record<string, unknown>[] = [];
      provider.setResponses([(context) => {
        catalog = catalogSeen(context);
        return fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "reply", text: "Ok.", clarify: false })], { stopReason: "toolUse" });
      }]);
      await respondToWhatsApp({ message: "Hello", history: [] }, [{ ...invoices, title: "T".repeat(500), goal: "G".repeat(900), status: "S".repeat(900) }]);
      assert.equal((catalog[0]!.title as string).length, 200);
      assert.equal((catalog[0]!.goal as string).length, 600);
      assert.equal((catalog[0]!.status as string).length, 400);
    });
    await t.test("starting an email skill replies with its status and never starts a browser run", async () => {
      provider.setResponses([fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", {
        kind: "start", skillId: "email-skill-1", emailRecipient: "the clerk",
        values: [{ name: "subject", value: "Hello" }, { name: "question", value: "Is it received?" }],
      })], { stopReason: "toolUse" })]);
      assert.deepEqual(await respondToWhatsApp({ message: "How is invoice triage doing? Tell the clerk.", history: [] }, [browser, invoices]), { kind: "reply", text: statusReply });
    });
    await t.test("the status reply says to open the dashboard when no link is available", async () => {
      provider.setResponses([fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "start", skillId: "email-skill-1", values: [] })], { stopReason: "toolUse" })]);
      const { dashboardUrl: _omitted, ...withoutLink } = invoices;
      const decision = await respondToWhatsApp({ message: "Status?", history: [] }, [withoutLink]);
      assert.deepEqual(decision, {
        kind: "reply",
        text: ["*Invoice triage* is an email skill.", invoices.status, "Setup, approval, starting and pausing happen in the dashboard, not over WhatsApp.", "Open the Teach Agent dashboard to manage it."].join("\n"),
      });
    });
    await t.test("the status reply leaves whether the skill handles mail to its status, so a paused one is never said to", async () => {
      provider.setResponses([fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "start", skillId: "email-skill-1", values: [] })], { stopReason: "toolUse" })]);
      const paused = "Paused (it is not handling mail), version 1. Last 24 hours, before it was paused: would have forwarded 2, flagged 1 for review and skipped 0 (shadow mode, nothing sent).";
      const decision = await respondToWhatsApp({ message: "What did my invoice skill do today?", history: [] }, [{ ...invoices, status: paused }]);
      assert.deepEqual(decision, {
        kind: "reply",
        text: ["*Invoice triage* is an email skill.", paused, "Setup, approval, starting and pausing happen in the dashboard, not over WhatsApp.", "Open it here: https://example.com/?skill=email-skill-1"].join("\n"),
      });
      assert.doesNotMatch((decision as { text: string }).text, /handles mail on its own/);
    });
    await t.test("an email skill without a status line says so rather than inventing one", async () => {
      provider.setResponses([fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "start", skillId: "email-skill-1", values: [] })], { stopReason: "toolUse" })]);
      const decision = await respondToWhatsApp({ message: "Status?", history: [] }, [{ ...invoices, status: undefined }]);
      assert.equal(decision.kind, "reply");
      assert.match((decision as { text: string }).text, /^\*Invoice triage\* is an email skill\.\nI can't read its status right now\.\n/);
    });
    await t.test("a browser skill still starts as before when email skills are in the catalog", async () => {
      provider.setResponses([fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", {
        kind: "start", skillId: "browser-skill-1", values: [{ name: "order_number", value: "PK-1" }],
      })], { stopReason: "toolUse" })]);
      assert.deepEqual(await respondToWhatsApp({ message: "Where is parcel PK-1?", history: [] }, [invoices, browser]), {
        kind: "start", skillId: "browser-skill-1", inputs: { order_number: "PK-1" },
        intent: { request: "Where is parcel PK-1?", emailRecipient: undefined },
      });
    });
    await t.test("selecting an email skill returns its status reply and no skill id, and a browser skill is selected as before", async () => {
      provider.setResponses([fauxAssistantMessage([fauxToolCall("select_saved_skill", { skillId: "email-skill-1", values: [{ name: "subject", value: "x" }], clarification: "" })], { stopReason: "toolUse" })]);
      assert.deepEqual(await selectOwnedSkill("How is invoice triage?", [browser, invoices]), { inputs: {}, clarification: statusReply });

      provider.setResponses([fauxAssistantMessage([fauxToolCall("select_saved_skill", { skillId: "browser-skill-1", values: [{ name: "order_number", value: "PK-1" }], clarification: "" })], { stopReason: "toolUse" })]);
      assert.deepEqual(await selectOwnedSkill("Parcel PK-1", [browser, invoices]), { skillId: "browser-skill-1", inputs: { order_number: "PK-1" } });
    });
    await t.test("an email skill locked out of the selection is not offered", async () => {
      let catalog: Record<string, unknown>[] = [];
      provider.setResponses([(context) => {
        catalog = catalogSeen(context);
        return fauxAssistantMessage([fauxToolCall("select_saved_skill", { skillId: null, values: [], clarification: "Which one?" })], { stopReason: "toolUse" });
      }]);
      assert.deepEqual(await selectOwnedSkill("Run it", [browser, invoices], "browser-skill-1"), { inputs: {}, clarification: "Which one?" });
      assert.deepEqual(catalog.map(({ id }) => id), ["browser-skill-1"]);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
