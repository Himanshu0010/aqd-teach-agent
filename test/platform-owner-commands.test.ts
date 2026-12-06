// The owner's WhatsApp commands (lib/platform/owner/commands.ts): the registry, what a message must look like to be a command,
// HELP and PROFILE, and that registering twice is one command. The tests find their own entries by name and never pin the
// whole list or the whole HELP text, because other features register into the same registry. The "before any model call"
// side is tested through whatsappServer.respond in whatsapp-platform.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commandText,
  findOwnerCommand,
  helpCommand,
  loggedReply,
  ownerCommands,
  profileCommand,
  registerOwnerCommand,
  type OwnerCommand,
  type OwnerCommandContext,
} from "../lib/platform/owner/commands";
// Registered when they are imported: MEMORY, FORGET <n>, FORGET ALL, REMINDERS and CANCEL REMINDERS.
import "../lib/platform/owner/memory-commands";
import "../lib/platform/owner/reminders";
import { updateOwnerSettings, updateProfileFromDashboard } from "../lib/platform/owner/profile";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

const named = (name: string) => ownerCommands().find((command) => command.name === name);

test("HELP and PROFILE are registered, under their names, and a message matches them wherever it is a command", () => {
  assert.equal(named("help"), helpCommand);
  assert.equal(named("profile"), profileCommand);
  for (const text of ["HELP", "help", "Help", "  help  ", "/help", "help.", "Help!", "HELP\n"]) assert.equal(findOwnerCommand(text)?.name, "help", JSON.stringify(text));
  for (const text of ["PROFILE", "profile", " /Profile ", "profile!"]) assert.equal(findOwnerCommand(text)?.name, "profile", JSON.stringify(text));
});

test("a message that only contains a command word is a message for the model, not a command", () => {
  for (const text of ["help me with invoices", "can you help", "what is my profile", "profile of the vendor", "HELP PROFILE", "helpful", "help?", "", "   ", "/", "//help", "please HELP", "help\nme", "x".repeat(300), `help${" ".repeat(250)}`]) {
    assert.equal(findOwnerCommand(text)?.name === "help" || findOwnerCommand(text)?.name === "profile", false, JSON.stringify(text.slice(0, 30)));
  }
});

test("a command is looked up as the whole message in normal form: trimmed, upper case, one slash and trailing stops dropped", () => {
  assert.equal(commandText("  /forget   all. "), "FORGET ALL");
  assert.equal(commandText("Help!!"), "HELP");
  assert.equal(commandText("memory"), "MEMORY");
  assert.equal(commandText("ｈｅｌｐ"), "HELP", "fullwidth letters");
  assert.equal(commandText("/ help"), "/ HELP", "a slash then a space is not a command prefix");
});

test("registering a command twice is one command, and the first registration stays", () => {
  const first: OwnerCommand = { name: "test-duplicate", match: (text) => text === "DUPLICATE TEST", help: "DUPLICATE TEST: the first.", run: async () => "first" };
  const second: OwnerCommand = { name: "test-duplicate", match: (text) => text === "DUPLICATE TEST", help: "DUPLICATE TEST: the second.", run: async () => "second" };
  registerOwnerCommand(first);
  registerOwnerCommand(second);
  registerOwnerCommand(first);
  assert.equal(ownerCommands().filter((command) => command.name === "test-duplicate").length, 1);
  assert.equal(findOwnerCommand("duplicate test"), first);
  assert.equal(ownerCommands().filter((command) => command.name === "help").length, 1);
  registerOwnerCommand({ ...helpCommand, help: "HELP: replaced" });
  assert.equal(named("help")?.help, helpCommand.help, "a built-in cannot be replaced by registering its name again");
});

test("HELP lists the help line of every registered command, including ones registered later", async () => {
  const context = {} as OwnerCommandContext;
  const before = await helpCommand.run(context);
  assert.ok(before.includes(helpCommand.help) && before.includes(profileCommand.help));
  for (const command of ownerCommands()) assert.ok(before.includes(command.help), command.name);
  registerOwnerCommand({ name: "test-late", match: (text) => text === "LATE", help: "LATE: a command that arrived after the others.", run: async () => "late" });
  const after = await helpCommand.run(context);
  assert.ok(after.includes("LATE: a command that arrived after the others."));
  assert.ok(after.indexOf(helpCommand.help) < after.indexOf("LATE: a command"), "in the order they were registered");
  assert.match(after, /Anything else I read as a message to me\.$/);
  // One line each, so the list reads on a phone.
  for (const command of ownerCommands()) assert.ok(!command.help.includes("\n"), command.name);
});

test("a command whose match throws is skipped, not fatal: the lookup goes on and the log names the command and never the message", async () => {
  registerOwnerCommand({ name: "test-match-throws", match: () => { throw new Error("boom: the secret value is hunter22"); }, help: "BREAKS: a command whose match throws.", run: async () => "never" });
  registerOwnerCommand({ name: "test-after-the-broken-one", match: (text) => text === "AFTER THE BROKEN ONE", help: "AFTER THE BROKEN ONE: registered after it.", run: async () => "found" });
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
  try {
    assert.equal(findOwnerCommand("help")?.name, "help", "a command registered before it is still found");
    assert.equal(findOwnerCommand("after the broken one")?.name, "test-after-the-broken-one", "and one registered after it");
    assert.equal(findOwnerCommand("hunter22 is my password"), undefined, "a message for the model stays one");
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 2, "once for every lookup that went past it");
  for (const line of warnings) {
    assert.match(line, /^The WhatsApp command test-match-throws failed to match a message and was skipped\.$/);
    assert.ok(!/hunter22|boom|after the broken/i.test(line), "the command's name, nothing of the message or the error");
  }
});

test("a command whose reply shows what the agent stored is logged as a marker, and one that shows nothing of theirs is logged as it was said", () => {
  const reply = "Forgot: Finance is finance@acme.test.\n1 entry left.";
  assert.equal(loggedReply({ ...helpCommand, logAs: undefined }, { text: "help", reply: "the list" }), "the list", "no marker: kept as sent");
  assert.equal(loggedReply({ ...helpCommand, logAs: "[shown]" }, { text: "help", reply }), "[shown]", "a fixed marker");
  const sometimes: OwnerCommand = { ...helpCommand, logAs: ({ reply: said }) => (said.startsWith("Forgot: ") ? "[forgot it]" : undefined) };
  assert.equal(loggedReply(sometimes, { text: "x", reply }), "[forgot it]");
  assert.equal(loggedReply(sometimes, { text: "x", reply: "There is no entry 9." }), "There is no entry 9.", "a refusal that echoes nothing stored is kept");

  // The commands that echo stored owner data log a marker. Each is found by name: other features register into the same registry.
  const markers: [string, string, string][] = [
    ["profile", "PROFILE", "[profile shown]"],
    ["memory", "MEMORY", "[memory list shown]"],
    ["reminders", "REMINDERS", "[reminders shown]"],
    ["forget-one", "forget  2", "[forgot entry 2]"],
  ];
  for (const [name, text, marker] of markers) {
    const command = named(name);
    assert.ok(command, name);
    assert.equal(loggedReply(command, { text, reply: "Forgot: Something the owner stored.\nThe stored list." }), marker, name);
  }
  // A FORGET <n> that was refused says what it refused, and echoes nothing stored.
  assert.equal(loggedReply(named("forget-one")!, { text: "FORGET 9", reply: "There is no entry 9 in the list I showed you." }), "There is no entry 9 in the list I showed you.");
  // HELP, FORGET ALL and CANCEL REMINDERS say nothing the owner stored.
  for (const name of ["help", "forget-all", "cancel-reminders"]) assert.equal(named(name)?.logAs, undefined, name);
});

test("changing skills is not a command: nothing registered by default pauses, approves or starts anything", () => {
  for (const text of ["PAUSE ALL", "PAUSE", "APPROVE", "GO LIVE", "START", "ACTIVATE", "FORWARD", "STOP"]) {
    const found = findOwnerCommand(text);
    assert.ok(found === undefined || (found.name !== "help" && found.name !== "profile"), text);
  }
  assert.ok(!/pause|approve|activate|go live/i.test(helpCommand.help + profileCommand.help));
});

test("PROFILE shows what the agent knows and how it reaches the owner, from this agent's own rows", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const other = await newAgent(pool);
    const context = (id = agent.id): OwnerCommandContext => ({ db: pool, agent: { ...agent, id }, phone: "+12025550100", text: "PROFILE", now: new Date() });

    const previous = { zone: process.env.AQD_DEFAULT_TIMEZONE, url: process.env.AQD_PUBLIC_URL };
    delete process.env.AQD_DEFAULT_TIMEZONE;
    delete process.env.AQD_PUBLIC_URL;
    try {
      const empty = await profileCommand.run(context());
      assert.equal(
        empty,
        [
          "I don't know anything about you yet.",
          "",
          "Time zone I use: Asia/Dubai (the default until you set one)",
          "I reach you on: WhatsApp",
          "Quiet hours: 21:00 to 09:00",
          "Weekend: Sat, Sun",
          "Most messages of my own per day: 6",
          "",
          "Change any of this in the You tab of your dashboard.",
        ].join("\n"),
      );

      await updateProfileFromDashboard(pool, other.id, { address_as: "Someone Else", organisation: "Other Corp" });
      await updateProfileFromDashboard(pool, agent.id, { address_as: "Sam", organisation: "Acme Trading", timezone: "Europe/London", language: "Arabic", reply_style: "Short" });
      await updateOwnerSettings(pool, agent.id, { notifyChannel: "none", quietStart: 22 * 60, quietEnd: 7 * 60 + 30, weekend: ["fri", "sat"], dailyCap: 3 });
      process.env.AQD_PUBLIC_URL = "https://agent.acme.test/?skill=x#frag";
      const text = await profileCommand.run(context());
      assert.equal(
        text,
        [
          "This is what I know about you:",
          "Call me: Sam",
          "Organisation: Acme Trading",
          "Time zone: Europe/London",
          "Language: Arabic",
          "Reply style: Short",
          "",
          "Time zone I use: Europe/London",
          "I reach you on: nowhere (no messages of my own)",
          "Quiet hours: 22:00 to 07:30",
          "Weekend: Fri, Sat",
          "Most messages of my own per day: 3",
          "",
          "Change any of this in the You tab of your dashboard: https://agent.acme.test/",
        ].join("\n"),
      );
      assert.ok(!text.includes("Someone Else") && !text.includes("Other Corp"), "another agent's profile is never shown");

      process.env.AQD_PUBLIC_URL = "http://insecure.acme.test/";
      assert.ok(!(await profileCommand.run(context())).includes("http"), "no link without a secure public URL");

      await updateOwnerSettings(pool, agent.id, { quietStart: 540, quietEnd: 540, weekend: [] });
      const noQuiet = await profileCommand.run(context());
      assert.ok(noQuiet.includes("Quiet hours: 09:00 to 09:00 (none)") && noQuiet.includes("Weekend: none"));
    } finally {
      if (previous.zone === undefined) delete process.env.AQD_DEFAULT_TIMEZONE;
      else process.env.AQD_DEFAULT_TIMEZONE = previous.zone;
      if (previous.url === undefined) delete process.env.AQD_PUBLIC_URL;
      else process.env.AQD_PUBLIC_URL = previous.url;
    }
  });
});
