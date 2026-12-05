// The scripted model served through Pi's faux provider, so the real stage runner and the real Flue runtime can run the
// platform's four agents end to end with no network and no key. Each model turn is answered from what the turn was shown:
// the stage input in the signal, the tools on offer, and what the tools have said so far. When an Evidence reviewer is on
// the roster (the owner attached one), the research and synthesis turns delegate one check to it first, as their prompts
// ask, and the reviewer reads a few of the cited items and answers in text.
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { setProvider } from "@flue/runtime";
import type { Classification, EvidenceFindings, GoalBrief, ManualProposal } from "../../../lib/platform/contracts";
import type { ClassifyInput, EvidenceBatchInput, InterpretInput, SynthesisInput } from "../../../lib/platform/stage-io";
import { scriptedBrief, scriptedClassification, scriptedFindings, scriptedManual } from "./scripted";

type Context = Parameters<FauxResponseFactory>[0];
type Block = { type?: string; text?: string; name?: string };
type Message = { role: string; content?: string | Block[]; toolsAdded?: unknown; toolsRemoved?: unknown };

/** One answered model turn, for the run's summary and for tests that want to know what was asked. */
export type ModelTurn = { task: string; delegated: boolean };

export type ScriptedModel = {
  faux: FauxProviderHandle;
  /** Every stage turn answered, in order (reviewer turns are counted under `reviewer`). */
  turns: ModelTurn[];
  reviewerTurns: number;
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const SIGNAL = /<signal type="aqd\.stage"[^>]*>\s*([\s\S]*?)\s*<\/signal>/;
const QUEUE_DEPTH = 256;

const textOf = (content: Message["content"]): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n") : "";

const nameOfTool = (tool: unknown): string | undefined =>
  typeof tool === "string" ? tool : typeof (tool as { name?: unknown } | null)?.name === "string" ? (tool as { name: string }).name : undefined;

/** The tools offered to the model: those the system messages added, minus those they removed. */
function toolsOffered(messages: readonly Message[]): Set<string> {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const tool of (message.toolsAdded as unknown[] | undefined) ?? []) {
      const name = nameOfTool(tool);
      if (name) names.add(name);
    }
    for (const tool of (message.toolsRemoved as unknown[] | undefined) ?? []) {
      const name = nameOfTool(tool);
      if (name) names.delete(name);
    }
  }
  return names;
}

/** The JSON body of the stage signal the platform sent, or null in a context that has none (a delegated reviewer). */
function stageBody(messages: readonly Message[]): Record<string, unknown> | null {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const match = SIGNAL.exec(textOf(message.content));
    if (match) return JSON.parse(match[1]!) as Record<string, unknown>;
  }
  return null;
}

const toolResults = (messages: readonly Message[]) => messages.filter((message) => message.role === "toolResult").map((message) => textOf(message.content));
const callTool = (name: string, args: unknown) => fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });

/** One short line of the reviewer's answer, quoted into the manual's notes the way a parent stage validates and keeps it. */
function reviewerNotesFrom(answer: string): string | undefined {
  const line = answer.split("\n").map((entry) => entry.trim()).find((entry) => /missing example types?/i.test(entry));
  return line ? line.slice(0, 600) : undefined;
}

/**
 * Registers the faux provider as `faux/test`, points every platform stage at it (PLATFORM_MODEL), and answers every turn from
 * the stage input. Call before the platform Flue runtime boots. The answer queue refills itself, so there is no limit on
 * how many turns a run takes.
 */
export function installScriptedModel(): ScriptedModel {
  process.env.PLATFORM_MODEL = "faux/test";
  delete process.env.PLATFORM_SYNTH_MODEL;
  delete process.env.PLATFORM_CLASSIFY_MODEL;
  const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
  setProvider(faux.provider);
  const model: ScriptedModel = { faux, turns: [], reviewerTurns: 0 };

  const respond: FauxResponseFactory = (context: Context) => {
    // Keep the queue full: the provider takes one answer per call, before it runs the factory.
    faux.appendResponses([respond]);
    const messages = (context as unknown as { messages: Message[] }).messages;
    const system = messages.filter((message) => message.role === "system").map((message) => textOf(message.content)).join("\n");

    if (/Evidence reviewer for a personal email assistant/.test(system)) return reviewerTurn(model, messages);
    const body = stageBody(messages);
    if (body === null) return fauxAssistantMessage("I have no stage input to work from.");
    const results = toolResults(messages);
    const mayDelegate = toolsOffered(messages).has("task");
    const task = String(body.task);

    switch (task) {
      case "interpret_goal":
        model.turns.push({ task, delegated: false });
        return callTool("save_brief", scriptedBrief(body as unknown as InterpretInput) satisfies GoalBrief);
      case "research_batch": {
        const input = body as unknown as EvidenceBatchInput;
        if (mayDelegate && results.length === 0) {
          model.turns.push({ task, delegated: true });
          return delegate(`Check the pattern "ordinary invoices were forwarded" against ${input.items.slice(0, 3).map((item) => item.id).join(", ")} and say which kinds of mail the batch has no example of.`);
        }
        model.turns.push({ task, delegated: false });
        return callTool("save_findings", scriptedFindings(input) satisfies EvidenceFindings);
      }
      case "synthesize_manual": {
        const input = body as unknown as SynthesisInput;
        if (mayDelegate && results.length === 0) {
          model.turns.push({ task, delegated: true });
          const cited = input.evidenceIndex.filter((entry) => entry.observed.action === "forward").slice(0, 3).map((entry) => entry.id);
          return delegate(`Check these draft rules against ${cited.join(", ")}: forward ordinary invoices, review bank-detail changes, skip delivery reports. List contradictions, missing example types and weak rules.`);
        }
        model.turns.push({ task, delegated: false });
        const notes = results.length > 0 ? reviewerNotesFrom(results.join("\n")) : undefined;
        return callTool("save_manual", scriptedManual(input, { ...(notes === undefined ? {} : { reviewerNotes: notes }) }) satisfies ManualProposal);
      }
      case "classify_message":
        model.turns.push({ task, delegated: false });
        return callTool("save_classification", scriptedClassification(body as unknown as ClassifyInput) satisfies Classification);
      default:
        return fauxAssistantMessage(`I do not know the task "${task}".`);
    }
  };

  faux.setResponses(Array.from({ length: QUEUE_DEPTH }, () => respond));
  return model;
}

/** The parent's one delegation to the reviewer. */
const delegate = (prompt: string) => callTool("task", { agent: "evidence-reviewer", description: "Check the draft against the evidence", prompt });

/** The reviewer: read the items the brief names with its one tool, then answer in plain text. */
function reviewerTurn(model: ScriptedModel, messages: readonly Message[]) {
  model.reviewerTurns++;
  const read = toolResults(messages);
  if (read.length === 0) {
    const prompt = messages.filter((message) => message.role === "user").map((message) => textOf(message.content)).join("\n");
    const ids = [...new Set(prompt.match(UUID) ?? [])].slice(0, 3);
    return callTool("read_evidence", { ids: ids.length > 0 ? ids : ["none"] });
  }
  return fauxAssistantMessage(
    [
      "Contradictions: none found in the items read.",
      "Missing example types: no invoice that arrives only as an attachment, and no statement bundled with an invoice.",
      "Weak rules: the invoice rule rests on senders seen before; a new sender would not match.",
    ].join("\n"),
  );
}
