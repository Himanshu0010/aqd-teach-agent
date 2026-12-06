// The owner's own handles on their agent over WhatsApp, answered by code (docs/platform/PERSONAL_LAYER.md, `commands.ts`).
//
// A command is the whole message, in any case: `HELP`, `PROFILE`, and the commands the memory and notices work register
// (`MEMORY`, `FORGET <n>`, `REMINDERS`, ...). `whatsappServer.respond` looks a message up here BEFORE any model call and, on a
// match, replies with the command's own text. A model is never asked, so what a command says cannot be talked into
// anything, and a command works when the model is down. A message that matches nothing goes to the model as usual.
//
// Changing skills (pausing, approving, going live) is never a command: it stays a dashboard action.
//
// The registry is module-level and ignores a duplicate name, so registering a feature twice is one command. A feature
// registers at the bottom of its own module (this file registers HELP and PROFILE); nothing pins the whole list, and HELP
// is built from whatever is registered.
import { log } from "../../log";
import type { PersonalAgent } from "../agents";
import type { Queryable } from "../db";
import { dashboardHomeUrl } from "../whatsapp";
import { getOwnerSettings, getProfileFields, ownerZone, PROFILE_KEYS, PROFILE_LABELS } from "./profile";
import { formatMinutes } from "./time";

export type OwnerCommandContext = {
  db: Queryable;
  agent: PersonalAgent;
  /** The verified WhatsApp number of the sender (international format). */
  phone: string;
  /** The message as sent, trimmed. */
  text: string;
  now: Date;
};

export type OwnerCommand = {
  /** Unique. A second command with the same name is ignored. */
  name: string;
  /** Whether the message is this command. Receives the message in `commandText` form: trimmed, upper case, no leading slash, no trailing full stop. */
  match(text: string): boolean;
  /** One line for HELP: the command, a colon, what it does. */
  help: string;
  /** The reply. Deterministic: no model. */
  run(context: OwnerCommandContext): Promise<string>;
  /**
   * What the conversation log keeps as the reply, in place of the reply itself: a short marker such as "[memory list shown]". A command
   * whose reply echoes what the agent stored about the owner (MEMORY, PROFILE, REMINDERS, FORGET <n>) must set it. The reply is a view the
   * system renders, so the log has no need of it, and a copy there would outlive the entry the owner later forgets. A function may keep the
   * reply as it is by answering undefined (a refusal that echoes nothing stored). Absent: the reply is kept as it is, which is right only
   * for a command whose reply holds nothing of the owner's (HELP).
   */
  logAs?: string | ((context: { text: string; reply: string }) => string | undefined);
};

/** The reply as the conversation log keeps it: the command's marker when it has one, else the reply itself. */
export function loggedReply(command: OwnerCommand, context: { text: string; reply: string }): string {
  const marker = typeof command.logAs === "function" ? command.logAs(context) : command.logAs;
  return marker ?? context.reply;
}

/** A message as a command sees it: whitespace collapsed, upper case, one leading "/" and trailing "." or "!" dropped. */
export function commandText(text: string): string {
  return text.normalize("NFKC").trim().replace(/^\/(?=\S)/, "").replace(/[.!]+$/, "").replace(/\s+/g, " ").toUpperCase();
}

const registry = new Map<string, OwnerCommand>();

/** Registers a command. A command whose name is already registered is ignored, so registering a feature twice is harmless. */
export function registerOwnerCommand(command: OwnerCommand): void {
  if (!registry.has(command.name)) registry.set(command.name, command);
}

/** Every registered command, in the order they were registered. */
export function ownerCommands(): readonly OwnerCommand[] {
  return [...registry.values()];
}

/**
 * The command a message is, or undefined when it is a message for the model. A message longer than a command can be never matches.
 * A command whose `match` throws is not a match, and the lookup goes on: one feature's bug must not stop the owner's HELP, or turn every
 * message they send into a failure. Only the command's name is logged, never the message.
 */
export function findOwnerCommand(message: string): OwnerCommand | undefined {
  if (message.length > 200) return undefined;
  const text = commandText(message);
  if (text === "") return undefined;
  for (const command of registry.values()) {
    try {
      if (command.match(text)) return command;
    } catch {
      log.warn("owner.command_match_failed", { command: command.name, outcome: "skipped" });
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// HELP

export const helpCommand: OwnerCommand = {
  name: "help",
  match: (text) => text === "HELP",
  help: "HELP: show this list.",
  async run() {
    return [
      "You can send me these at any time, on their own:",
      ...ownerCommands().map((command) => command.help),
      "Anything else I read as a message to me.",
    ].join("\n");
  },
};

// ---------------------------------------------------------------------------------------------------------------
// PROFILE

const WEEKDAY_TEXT: Record<string, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
const NOTIFY_TEXT = { whatsapp: "WhatsApp", email: "email", none: "nowhere (no messages of my own)" } as const;

export const profileCommand: OwnerCommand = {
  name: "profile",
  match: (text) => text === "PROFILE",
  help: "PROFILE: show what I know about you and how I reach you.",
  logAs: "[profile shown]",
  async run({ db, agent }) {
    const [fields, settings, zone] = await Promise.all([getProfileFields(db, agent.id), getOwnerSettings(db, agent.id), ownerZone(db, agent.id)]);
    const known = new Map(fields.map((field) => [field.key, field.value] as const));
    const lines: string[] = [];
    if (fields.length === 0) lines.push("I don't know anything about you yet.");
    else {
      lines.push("This is what I know about you:");
      for (const key of PROFILE_KEYS) if (known.has(key)) lines.push(`${PROFILE_LABELS[key]}: ${known.get(key)}`);
    }
    lines.push(
      "",
      `Time zone I use: ${zone}${known.has("timezone") ? "" : " (the default until you set one)"}`,
      `I reach you on: ${NOTIFY_TEXT[settings.notifyChannel]}`,
      `Quiet hours: ${formatMinutes(settings.quietStart)} to ${formatMinutes(settings.quietEnd)}${settings.quietStart === settings.quietEnd ? " (none)" : ""}`,
      `Weekend: ${settings.weekend.length === 0 ? "none" : settings.weekend.map((day) => WEEKDAY_TEXT[day]).join(", ")}`,
      `Most messages of my own per day: ${settings.dailyCap}`,
      "",
    );
    const url = dashboardHomeUrl();
    lines.push(url ? `Change any of this in the You tab of your dashboard: ${url}` : "Change any of this in the You tab of your dashboard.");
    return lines.join("\n");
  },
};

registerOwnerCommand(helpCommand);
registerOwnerCommand(profileCommand);
