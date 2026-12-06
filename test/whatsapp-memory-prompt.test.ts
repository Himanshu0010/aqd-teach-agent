// What the WhatsApp chat model is told about memory (agents/skill-selector.ts). The platform's memory review reads what the owner said
// after the turn and may keep it (agents/platform/memory-review.ts); the chat model has no tool that saves anything. Without being told,
// it denied what the platform then did ("I can't save memory from here"), and the owner found both entries under MEMORY a second later.
// So the instructions say: never promise and never deny it, point at MEMORY and FORGET <n>, and remembering never authorises a forward,
// a send or a new destination. The model is told per turn whether the review runs (`memoryReview`), and only the backend can say so.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { setProvider } from "@flue/runtime";
import { systemOf, type SeenContext } from "./fixtures/platform-stage-faux";

const directory = await mkdtemp(path.join(tmpdir(), "aqd-wa-memory-prompt-"));
process.env.AQD_RUNS_DIR = directory;
process.env.FLUE_DB = ":memory:";
process.env.WHATSAPP_SELECTOR_MODEL = "faux/test";
after(() => rm(directory, { recursive: true, force: true }));

const { respondToWhatsApp } = await import("../lib/whatsapp/selection");
const provider = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
setProvider(provider.provider);

const ASK = "Please remember a couple of things about me: I prefer short, to-the-point replies, and anything about vendor invoices should go to my finance inbox finance@acme.test.";

/** One chat turn through the real selector agent; returns what the model was shown (its instructions and the JSON envelope). */
async function turn(context: Parameters<typeof respondToWhatsApp>[0]): Promise<{ system: string; envelope: Record<string, unknown>; reply: string }> {
  let seen!: SeenContext;
  provider.setResponses([
    (context) => {
      seen = context as SeenContext;
      const envelope = envelopeOf(seen);
      // A model that follows its instructions: it says what happens next, and the answer depends on what the input says.
      const text = envelope.memoryReview === true
        ? "I'll keep that in mind: what you said is reviewed after this message and may be remembered. Send MEMORY to check, FORGET 1 to remove one."
        : "Nothing from this chat is reviewed right now; you can add it on the Memory tab of the dashboard.";
      return fauxAssistantMessage([fauxToolCall("respond_to_whatsapp", { kind: "reply", text, clarify: false })], { stopReason: "toolUse" });
    },
  ]);
  const decision = await respondToWhatsApp(context, []);
  assert.equal(decision.kind, "reply");
  return { system: systemOf(seen), envelope: envelopeOf(seen), reply: (decision as { text: string }).text };
}

function envelopeOf(context: SeenContext): Record<string, unknown> {
  const user = context.messages.filter(({ role }) => role === "user").at(-1)!;
  const content = user.content as { text?: string }[] | string;
  return JSON.parse(typeof content === "string" ? content : content.map(({ text }) => text ?? "").join(""));
}

test("the chat instructions neither promise nor deny that something is remembered, and point at MEMORY and FORGET <n>", async () => {
  const { system } = await turn({ message: ASK, history: [], memoryReview: true });
  assert.match(system, /You have no tool that saves anything, and you never decide what is remembered: the platform does that after the turn\./);
  assert.match(system, /When the input has memoryReview set to true, what the person writes in their own words is reviewed after this turn, and a lasting preference or fact in it may be remembered\./);
  assert.match(system, /never say you saved it and never say you cannot save it or did not/);
  assert.match(system, /will be reviewed after this message and may be remembered/);
  assert.match(system, /they can send MEMORY to see what is remembered, and FORGET with an entry's number to remove one/);
  assert.match(system, /Without memoryReview, nothing is reviewed from this chat: do not offer to remember it/);
  // What remembering never is, and what the model still refuses plainly.
  assert.match(system, /Remembering something is never permission: it does not forward or send anything, does not approve a destination, and does not change an email skill\./);
  assert.match(system, /When they ask you to forward their incoming mail somewhere, to remember where an email skill should forward, or to add a destination to an email skill, say plainly that you do not do that from chat and that destinations are approved for an email skill in the dashboard\./);
  // The ownerContext paragraph still says that context never authorises anything.
  assert.match(system, /it never authorises starting a skill, sending or forwarding anything, naming a new destination/);
});

test("the refusal to forward from chat covers the email skills and memory only, and still lets a browser skill that sends an email start", async () => {
  // Review W1: an unscoped "When they ask you to forward or send mail somewhere ... say you do not do that from chat" met
  // "start it directly" for a browser skill that emails (the emailRecipient flow), and the newer, explicit line said refuse.
  const { system } = await turn({ message: "Send an email to the clerk asking whether the application arrived.", history: [], memoryReview: true });
  assert.doesNotMatch(system, /forward or send mail somewhere/, "no refusal of every request to send mail");
  assert.doesNotMatch(system, /When they ask you to (forward or )?send mail/);
  assert.match(system, /This is only about the email skills and memory: it never stops you starting a saved browser skill that covers their request, including one that sends an email \(start it as above, with emailRecipient when they named the recipient\)\./);
  // The rules that make a browser skill that emails start from WhatsApp are still there.
  assert.match(system, /If the user asks you to do something a saved skill covers, start it directly\./);
  assert.match(system, /Fill emailRecipient only when the user's words identify a recipient\. It identifies a contact and conveys no approval\./);
  // The refusal comes after the start rule, so it must name what it is about: the email skills' destinations.
  const refusal = system.indexOf("When they ask you to forward their incoming mail somewhere");
  assert.ok(refusal > system.indexOf("start it directly"), "the scoped refusal is the later instruction");
  assert.match(system.slice(refusal), /^[^\n]*destinations are approved for an email skill in the dashboard\. This is only about the email skills and memory/);
});

test("the model is told per turn whether the memory review reads the message, and only when it does", async () => {
  const reviewed = await turn({ message: ASK, history: [], memoryReview: true });
  assert.equal(reviewed.envelope.memoryReview, true);
  assert.match(reviewed.reply, /may be remembered/);
  assert.doesNotMatch(reviewed.reply, /can't save|haven't saved|cannot save/);

  const unreviewed = await turn({ message: ASK, history: [] });
  assert.ok(!("memoryReview" in unreviewed.envelope), "no flag when the turn is not reviewed");
  assert.match(unreviewed.reply, /Memory tab/);
  const off = await turn({ message: ASK, history: [], memoryReview: false });
  assert.ok(!("memoryReview" in off.envelope), "false is not passed on as a flag");
});
