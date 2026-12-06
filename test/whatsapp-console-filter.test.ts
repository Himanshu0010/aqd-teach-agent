// libsignal, under Baileys, prints its session bookkeeping straight to the console, and some releases print the whole session entry
// with it (chain keys, the root key, the ratchet's private key). The WhatsApp process drops those lines before they print
// (lib/whatsapp/console-filter.ts) and leaves everything else alone; Baileys' own logger is silent (lib/whatsapp/transport.ts).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { captureLogs } from "../lib/log";
import { installSignalConsoleFilter, SIGNAL_DECRYPT_FAILURE_PREFIXES, SIGNAL_SESSION_PREFIXES, signalSessionPrefix } from "../lib/whatsapp/console-filter";
import { baileysLogger } from "../lib/whatsapp/transport";

/** A console whose every call is recorded, as the real one would print it. */
function recordingConsole() {
  const printed: { method: string; args: unknown[] }[] = [];
  const method = (name: string) => (...args: unknown[]) => void printed.push({ method: name, args });
  return { printed, target: { log: method("log"), info: method("info"), warn: method("warn"), error: method("error"), debug: method("debug") } };
}

// What an older libsignal prints on a send: the entry itself, keys and all.
const KEY = "BQ3k9mXy2vLq8wN0rT5uZ1aC4eG7iK0nP3sV6yB9dF2h";
const sessionEntry = {
  registrationId: 1234,
  currentRatchet: { ephemeralKeyPair: { pubKey: Buffer.from(KEY, "base64"), privKey: Buffer.from(KEY, "base64") }, rootKey: Buffer.from(KEY, "base64"), previousCounter: 0 },
  indexInfo: { baseKey: Buffer.from(KEY, "base64"), baseKeyType: 1, closed: -1, used: 1796400000000, created: 1796400000000, remoteIdentityKey: Buffer.from(KEY, "base64") },
  _chains: { [KEY]: { chainKey: { counter: 0, key: Buffer.from(KEY, "base64") }, chainType: 1, messageKeys: {} } },
};

test("libsignal's session lines are dropped, key-looking dumps included, on every console method", () => {
  const { printed, target } = recordingConsole();
  const uninstall = installSignalConsoleFilter(target);
  try {
    target.info("Closing session:", sessionEntry);
    target.info("Closing session");
    target.info("Opening session:", sessionEntry);
    target.info("Removing old closed session:", sessionEntry);
    target.warn("Session already closed", sessionEntry);
    target.warn("Session already open");
    target.warn("Closing open session in favor of incoming prekey bundle");
    target.info("Migrating session to:", 2);
    target.warn("Decrypted message with closed session.");
    target.error("Failed to decrypt message with any known session...");
    target.error(`Session error:Error: Bad MAC ${KEY}`, `Error: Bad MAC\n    at ${KEY}`);
    target.error("V1 session storage migration error: registrationId", undefined, "for open session version", 1);
    target.log("Closing session:", sessionEntry);
    target.debug("Opening session:", sessionEntry);
  } finally {
    uninstall();
  }
  assert.deepEqual(printed, [], "nothing of a session reaches the console");
});

test("every other console line passes through unchanged, the bot's own and other warnings alike", () => {
  const { printed, target } = recordingConsole();
  const uninstall = installSignalConsoleFilter(target);
  const error = new Error("Connection Closed");
  try {
    target.log('{"ts":"2026-12-06T09:00:00.000Z","severity":"INFO","service":"whatsapp","event":"whatsapp.ready"}');
    target.warn("(node:123) Warning: something else entirely");
    target.error(error);
    target.info({ "Closing session": true });
    target.info("Not a session line: Closing session");
    target.log("closing session in lower case is not libsignal's");
    target.info();
  } finally {
    uninstall();
  }
  assert.deepEqual(printed, [
    { method: "log", args: ['{"ts":"2026-12-06T09:00:00.000Z","severity":"INFO","service":"whatsapp","event":"whatsapp.ready"}'] },
    { method: "warn", args: ["(node:123) Warning: something else entirely"] },
    { method: "error", args: [error] },
    { method: "info", args: [{ "Closing session": true }] },
    { method: "info", args: ["Not a session line: Closing session"] },
    { method: "log", args: ["closing session in lower case is not libsignal's"] },
    { method: "info", args: [] },
  ]);
});

test("each dropped line is counted in an event that names the message only, never what followed it", () => {
  const { target } = recordingConsole();
  const capture = captureLogs({ level: "debug" });
  capture.run(() => {
    const uninstall = installSignalConsoleFilter(target);
    try {
      target.info("Closing session:", sessionEntry);
      target.error(`Session error:Error: Bad MAC ${KEY}`, `stack ${KEY}`);
    } finally {
      uninstall();
    }
  });
  const shape = ({ severity, event, signalEvent, method, dropped: count }: Record<string, unknown>) => ({ severity, event, signalEvent, method, count });
  assert.deepEqual(capture.records.map(shape), [
    { severity: "DEBUG", event: "whatsapp.signal_console_dropped", signalEvent: "closing_session", method: "info", count: 1 },
    { severity: "WARNING", event: "whatsapp.signal_decrypt_failed", signalEvent: "session_error", method: "error", count: 2 },
  ]);
  assert.ok(!capture.lines.join("\n").includes(KEY), "no key reaches the log");
  // At the default level the count is not written at all.
  const quiet = captureLogs({ level: "info" });
  quiet.run(() => {
    const uninstall = installSignalConsoleFilter(target);
    try {
      target.info("Closing session:", sessionEntry);
    } finally {
      uninstall();
    }
  });
  assert.deepEqual(quiet.lines, []);
});

test("a decrypt failure is a warning at the default level, its text dropped; session bookkeeping stays at debug", () => {
  // Baileys' own "failed to decrypt message" goes to its silent logger and the transport ignores the undecryptable stub at debug, so
  // libsignal's decrypt-failure lines are the only sign that an owner's message could not be read. Their text is still dropped.
  const { printed, target } = recordingConsole();
  const capture = captureLogs({ level: "info" });
  capture.run(() => {
    const uninstall = installSignalConsoleFilter(target);
    try {
      target.info("Closing session:", sessionEntry);
      target.warn("Decrypted message with closed session.");
      target.error("Failed to decrypt message with any known session...");
      target.error(`Session error:Error: Bad MAC ${KEY}`, `Error: Bad MAC\n    at ${KEY}`);
      target.error(`Session error:MessageCounterError: Key used already or never filled ${KEY}`, `stack ${KEY}`);
      target.info("Opening session:", sessionEntry);
    } finally {
      uninstall();
    }
  });
  assert.deepEqual(printed, [], "nothing of a session reaches the console");
  assert.deepEqual(
    capture.records.map(({ severity, event, signalEvent, method, dropped }) => ({ severity, event, signalEvent, method, dropped })),
    [
      { severity: "WARNING", event: "whatsapp.signal_decrypt_failed", signalEvent: "failed_to_decrypt_message_with_any_known_session", method: "error", dropped: 3 },
      { severity: "WARNING", event: "whatsapp.signal_decrypt_failed", signalEvent: "session_error", method: "error", dropped: 4 },
      { severity: "WARNING", event: "whatsapp.signal_decrypt_failed", signalEvent: "session_error", method: "error", dropped: 5 },
    ],
    "only the decrypt failures are written at the default level",
  );
  for (const record of capture.records) assert.deepEqual(Object.keys(record).filter((key) => !["ts", "severity", "service", "event"].includes(key)).sort(), ["dropped", "method", "signalEvent"]);
  const written = capture.lines.join("\n");
  for (const secret of [KEY, "Bad MAC", "Key used already", "stack"]) assert.ok(!written.includes(secret), secret);
  assert.deepEqual([...SIGNAL_DECRYPT_FAILURE_PREFIXES], ["Failed to decrypt message with any known session", "Session error"]);
  for (const prefix of SIGNAL_DECRYPT_FAILURE_PREFIXES) assert.ok((SIGNAL_SESSION_PREFIXES as readonly string[]).includes(prefix), prefix);
});

test("installing twice keeps one filter, and uninstalling gives the console back as it was", () => {
  const { printed, target } = recordingConsole();
  const original = target.info;
  const uninstall = installSignalConsoleFilter(target);
  assert.equal(installSignalConsoleFilter(target), uninstall, "the second install is the first");
  target.info("Closing session:", sessionEntry);
  uninstall();
  assert.equal(target.info, original);
  target.info("Closing session:", "after uninstall");
  assert.deepEqual(printed, [{ method: "info", args: ["Closing session:", "after uninstall"] }]);
});

test("the prefixes are libsignal's session messages and nothing broader", () => {
  for (const prefix of SIGNAL_SESSION_PREFIXES) assert.equal(signalSessionPrefix([`${prefix}: anything`]), prefix);
  for (const other of ["Session", "Closing", "Opening the dashboard", "Error", ""]) assert.equal(signalSessionPrefix([other]), undefined, other);
  assert.equal(signalSessionPrefix([]), undefined);
  assert.equal(signalSessionPrefix([42, "Closing session"]), undefined);
});

test("the real libsignal's session lines never reach the console once the filter is installed", () => {
  // libsignal as Baileys loads it, writing to the global console.
  const baileys = createRequire(import.meta.url).resolve("@whiskeysockets/baileys");
  const { SessionRecord } = createRequire(baileys)("libsignal") as { SessionRecord: new () => { openSession(entry: unknown): void; closeSession(entry: unknown): void } };
  const printed: unknown[][] = [];
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  for (const method of Object.keys(saved) as (keyof typeof saved)[]) console[method] = (...args: unknown[]) => void printed.push(args);
  try {
    const record = new SessionRecord();
    const entry = { indexInfo: { closed: -1 } };
    // Without the filter libsignal prints, which is what reached the journal on the VM.
    record.closeSession(entry);
    assert.ok(printed.some(([first]) => typeof first === "string" && first.startsWith("Closing session")), JSON.stringify(printed));
    printed.length = 0;
    const uninstall = installSignalConsoleFilter(console);
    try {
      record.openSession(entry);
      record.closeSession(entry);
      record.closeSession(entry);
      console.warn("the bot's own warning");
    } finally {
      uninstall();
    }
    assert.deepEqual(printed, [["the bot's own warning"]]);
  } finally {
    Object.assign(console, saved);
  }
});

test("the real libsignal's failure to decrypt a message leaves a warning at the default level, and none of its text", async () => {
  const baileys = createRequire(import.meta.url).resolve("@whiskeysockets/baileys");
  const { SessionCipher, ProtocolAddress, SessionRecord } = createRequire(baileys)("libsignal") as {
    SessionCipher: new (storage: unknown, address: unknown) => { decryptWithSessions(data: Buffer, sessions: unknown[]): Promise<unknown> };
    ProtocolAddress: new (id: string, deviceId: number) => unknown;
    SessionRecord: { createEntry(): unknown };
  };
  const cipher = new SessionCipher({}, new ProtocolAddress("12025550100", 1));
  // A WhisperMessage that no known session decrypts, as on a Bad MAC.
  const undecryptable = () => cipher.decryptWithSessions(Buffer.from([0x33, 0x0a, 0x01, 0x00, 1, 2, 3, 4, 5, 6, 7, 8]), [SessionRecord.createEntry()]);
  const printed: unknown[][] = [];
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  for (const method of Object.keys(saved) as (keyof typeof saved)[]) console[method] = (...args: unknown[]) => void printed.push(args);
  try {
    // Without the filter libsignal prints the failure, with the error and its stack.
    await assert.rejects(undecryptable(), /No matching sessions found for message/);
    assert.ok(printed.some(([first]) => typeof first === "string" && first.startsWith("Failed to decrypt message with any known session")), JSON.stringify(printed));
    printed.length = 0;
    const capture = captureLogs({ level: "info" });
    await capture.run(async () => {
      const uninstall = installSignalConsoleFilter(console);
      try {
        await assert.rejects(undecryptable(), /No matching sessions found for message/);
      } finally {
        uninstall();
      }
    });
    assert.deepEqual(printed, [], "none of libsignal's text is printed");
    assert.deepEqual(
      capture.named("whatsapp.signal_decrypt_failed").map(({ severity, signalEvent }) => ({ severity, signalEvent })),
      [
        { severity: "WARNING", signalEvent: "failed_to_decrypt_message_with_any_known_session" },
        { severity: "WARNING", signalEvent: "session_error" },
      ],
    );
    assert.ok(!capture.lines.join("\n").includes("session_cipher.js"), "no stack reaches the log");
  } finally {
    Object.assign(console, saved);
  }
});

test("Baileys' own logger is silent, children included, so it never logs keys, JIDs or message content", () => {
  assert.equal(baileysLogger.level, "silent");
  for (const level of ["fatal", "error", "warn", "info", "debug", "trace"] as const) assert.equal(baileysLogger.isLevelEnabled(level), false, level);
  const child = baileysLogger.child({ class: "baileys" });
  assert.equal(child.level, "silent");
  assert.equal(child.isLevelEnabled("warn"), false);
});
