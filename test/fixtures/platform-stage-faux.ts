// A scripted model for the platform stage tests: a faux provider registered as `faux/test`, helpers to script its
// answers, and helpers to read what the model was shown (its system prompt and the tools it was offered).
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { setProvider } from "@flue/runtime";

/** Points every platform stage at `faux/test` and registers the provider. Call before the runtime boots. */
export function installFauxModel(): FauxProviderHandle {
  process.env.PLATFORM_MODEL = "faux/test";
  delete process.env.PLATFORM_SYNTH_MODEL;
  delete process.env.PLATFORM_CLASSIFY_MODEL;
  delete process.env.PLATFORM_MEMORY_MODEL;
  delete process.env.PLATFORM_SUMMARY_MODEL;
  const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
  setProvider(faux.provider);
  return faux;
}

/** The model calls a tool. `terminate`-style result tools end the turn; other tools get another model turn. */
export const callTool = (name: string, args: unknown) => fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });
export const say = (text: string) => fauxAssistantMessage(text);

/** What the model sees. Loosely typed on purpose: the transcript shape is Flue's, and tests only read from it. */
export type SeenContext = { messages: readonly { role: string; content?: unknown; toolsAdded?: unknown; toolsRemoved?: unknown }[] };

const nameOfTool = (tool: unknown): string | undefined =>
  typeof tool === "string" ? tool : typeof (tool as { name?: unknown } | null)?.name === "string" ? (tool as { name: string }).name : undefined;

/** The tools offered to the model, as the system messages announce them (added minus removed). */
export function toolsOf(context: SeenContext): string[] {
  const names = new Set<string>();
  for (const message of context.messages) {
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
  return [...names].sort();
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n") : "";

/** The instruction document (system prompt) of a model call. */
export const systemOf = (context: SeenContext): string => context.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n");

/** Everything the model was shown, as one string, for "was this in front of the model" checks. */
export const everythingIn = (context: SeenContext): string => JSON.stringify(context.messages);

/** Text of the tool results the model has been shown so far (what its tools told it). */
export const toolResultsIn = (context: SeenContext): string[] =>
  context.messages.filter((m) => m.role === "toolResult").map((m) => textOf(m.content));

/** A promise opened from outside, to hold a scripted model answer until a test says go. */
export function gate(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

export { fauxAssistantMessage, fauxToolCall };
