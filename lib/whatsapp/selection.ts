import { randomUUID } from "node:crypto";
import { init } from "@flue/runtime";
import * as v from "valibot";
import { ChatTurn, Selection } from "../../agents/skill-selector";
import { ensureFlue, registeredAgent } from "../flue";
import type { ChatContext, ChatDecision, SkillSelection, WhatsAppSkill } from "./contracts";

const normalize = (text: string) => text.normalize("NFKC").toLowerCase().trim();
const sensitive = /\b(passwords?|passcodes?|otp|pin|one[- ]time (?:code|password)|(?:security|verification|authenticator) code|api key)\b/i;
const isSensitive = ({ name, description, source }: WhatsAppSkill["inputs"][number]) =>
  source === "secret" || sensitive.test(name.replaceAll("_", " ")) || sensitive.test(description);

// An email skill is status-only: it has no inputs to fill in, it is never started from here, and everything about it
// except its status happens in the dashboard. Entries for browser skills carry no `kind`, exactly as before.
function catalogOf(skills: WhatsAppSkill[]) {
  return skills.map(({ id, title, goal, inputs, dashboardUrl, kind, status }, index) => {
    const email = kind === "email";
    return {
      id, number: index + 1, title: title.slice(0, 200), goal: goal.slice(0, 600), dashboardUrl,
      needsDashboard: email || inputs.some(isSensitive),
      inputs: email ? [] : inputs.filter((input) => !isSensitive(input)).map(({ name, description }) => ({ name, description: description.slice(0, 240) })),
      ...(email ? { kind: "email" as const, status: status?.slice(0, 400) } : {}),
    };
  });
}

/**
 * What the person is told when their request names an email skill: its stored status and where to manage it. Written
 * in code from the catalog entry, so the reply cannot claim anything the platform did not report. Whether the skill is
 * handling mail is the status's to say (paused, shadow and live each word it), never a fixed line next to it.
 */
function emailStatusReply({ title, status, dashboardUrl }: Pick<CatalogSkill, "title" | "status" | "dashboardUrl">) {
  return [
    `*${title}* is an email skill.`,
    status || "I can't read its status right now.",
    "Setup, approval, starting and pausing happen in the dashboard, not over WhatsApp.",
    dashboardUrl ? `Open it here: ${dashboardUrl}` : "Open the Teach Agent dashboard to manage it.",
  ].join("\n");
}

async function modelInput(data: object) {
  await ensureFlue();
  const selector = init(registeredAgent("teach-whatsapp-selector"), { id: `wa-select-${randomUUID()}` });
  const receipt = await selector.dispatch(JSON.stringify(data));
  return selector.read(receipt, { signal: AbortSignal.timeout(40_000) }).catch(async (error) => {
    await selector.abort().catch(() => {});
    throw error;
  });
}

type CatalogSkill = ReturnType<typeof catalogOf>[number];
type Field = { name: string; value: string };
function allowedValues(skill: CatalogSkill, values: Field[]) {
  const names = new Set(skill.inputs.map(({ name }) => name));
  return Object.fromEntries(values.filter(({ name, value }) => names.has(name) && value.trim()).map(({ name, value }) => [name, value.trim().slice(0, 4000)]));
}

export async function selectOwnedSkill(message: string, skills: WhatsAppSkill[], lockedSkillId?: string): Promise<SkillSelection> {
  const catalog = catalogOf(lockedSkillId ? skills.filter(({ id }) => id === lockedSkillId) : skills);
  if (!catalog.length) return { inputs: {} };
  const reply = await modelInput({ mode: "selection", message, catalog, lockedSkillId });
  const data = v.safeParse(Selection, reply.data.selection?.at(-1));
  if (!data.success) return { inputs: {}, clarification: "Which saved skill should I use?" };
  const skill = catalog.find(({ id }) => id === data.output.skillId);
  if (skill?.kind === "email") return { inputs: {}, clarification: emailStatusReply(skill) };
  return skill
    ? { skillId: skill.id, inputs: allowedValues(skill, data.output.values) }
    : { inputs: {}, clarification: data.output.clarification.slice(0, 500) || "Which saved skill should I use?" };
}

/**
 * What the model proposes when the person asks to be reminded of something: when (as they said it, for code to read in their own time
 * zone) and the words, and a repeat only if they asked for one. It is not a ChatDecision: the backend turns it into a reminder, or into a
 * reply that says why not, before anything reaches the bot (docs/platform/PERSONAL_LAYER.md, "Owner reminders").
 */
export type RemindDecision = { kind: "remind"; at: string; note: string; repeat?: "daily" | "weekdays" | "weekly" };

export async function respondToWhatsApp(context: ChatContext, skills: WhatsAppSkill[]): Promise<ChatDecision | RemindDecision> {
  const catalog = catalogOf(skills);
  // What the agent knows about the person goes to the model under its own label, as data about them and never as an instruction.
  // Their clock goes under `localTime`, so "tomorrow at nine" can be said as a time. `memoryReview` tells the model whether what they say
  // here is reviewed for memory after the turn, so it neither promises nor denies that it is remembered.
  const { owner, localTime, memoryReview, ...rest } = context;
  const reply = await modelInput({ mode: "chat", ...rest, ...(owner ? { ownerContext: owner } : {}), ...(localTime ? { localTime } : {}), ...(memoryReview ? { memoryReview: true } : {}), catalog });
  const data = v.safeParse(ChatTurn, reply.data.turn?.at(-1));
  if (!data.success) throw new Error("The model did not produce a WhatsApp decision.");

  const turn = data.output;
  if (turn.kind === "remind") {
    // The words and the time are bounded here; what they mean (a time that can be read, a note that may be kept) is code's to decide.
    return { kind: "remind", at: turn.at.trim().slice(0, 80), note: turn.note.trim().slice(0, 600), ...(turn.repeat === null ? {} : { repeat: turn.repeat }) };
  }
  if (turn.kind === "control") {
    const text = turn.text.trim().slice(0, 3000);
    if (turn.action === "approve" || turn.action === "decline" || turn.action === "revise") {
      if (context.run?.waiting?.kind !== "approval" || !context.run.promptDelivered || !context.run.approvalPrompt) {
        return { kind: "reply", text: "Please wait for the current approval request before replying.", clarification: true };
      }
      if (turn.action === "revise" && !text) {
        return { kind: "reply", text: "What would you like me to change?", clarification: true };
      }
    }
    return { kind: "control", action: turn.action, text };
  }

  const skill = catalog.find(({ id }) => id === turn.skillId);
  const request = context.pending?.request
    ? `${context.pending.request}\n\nUser follow-up: ${context.message}`.slice(-8000)
    : context.message;
  const inputs = skill ? {
    ...(context.pending?.skillId === skill.id ? allowedValues(skill, Object.entries(context.pending.inputs).map(([name, value]) => ({ name, value }))) : {}),
    ...allowedValues(skill, turn.values),
  } : {};
  if (turn.kind === "reply") {
    return {
      kind: "reply",
      text: turn.text.trim().slice(0, 2400) || "How can I help with your saved skills?",
      clarification: turn.clarify,
      pending: turn.clarify ? { skillId: skill?.id, request, inputs } : undefined,
    };
  }
  if (!skill) return { kind: "reply", text: "I couldn't find a matching skill in your account. Which saved skill should I use?", clarification: true };
  if (skill.kind === "email") return { kind: "reply", text: emailStatusReply(skill) };
  if (skill.needsDashboard) return {
    kind: "reply",
    text: `This skill uses a sensitive input. Open it in the dashboard to run it securely.${skill.dashboardUrl ? `\n${skill.dashboardUrl}` : ""}`,
  };

  const recipient = turn.emailRecipient?.trim().slice(0, 200);
  return {
    kind: "start", skillId: skill.id, inputs,
    intent: { request, emailRecipient: recipient && normalize(request).includes(normalize(recipient)) ? recipient : undefined },
  };
}
