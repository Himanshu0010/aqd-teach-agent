// libsignal, under Baileys, writes its session bookkeeping straight to the console ("Closing session: SessionEntry {...}"). Some
// releases print the whole session entry with it: chain keys, the root key and the ratchet's private key. None of that may reach
// stdout or the journal, so the WhatsApp process drops those lines before the console prints them. The filter is narrow: only a
// console call whose first argument is a string that starts with one of libsignal's session messages is dropped; the process's own
// structured lines (lib/log.ts writes to stdout directly, never through the console) and every other warning pass as they were.
// A dropped decrypt failure is still logged as a warning (without its text): Baileys' own log is silent and the transport ignores the
// undecryptable message at debug, so without it an owner's message that could not be decrypted would leave nothing in the journal.
import { log, type Logger } from "../log";

/** The beginnings of libsignal's session messages (session_record.js, session_builder.js, session_cipher.js), in any of its releases. */
export const SIGNAL_SESSION_PREFIXES = [
  "Closing session",
  "Closing open session",
  "Closing stale open session",
  "Opening session",
  "Removing old closed session",
  "Session already closed",
  "Session already open",
  "Migrating session to",
  "Decrypted message with closed session",
  "Failed to decrypt message with any known session",
  "Session error",
  "V1 session storage migration",
] as const;
type SignalSessionPrefix = (typeof SIGNAL_SESSION_PREFIXES)[number];

/**
 * The messages libsignal prints when an incoming message could not be decrypted with any session (session_cipher.js): one "Failed to
 * decrypt" line, then a "Session error" line (the error and its stack) for each session it tried. They are the only sign of such a
 * message, so each drop is a warning, not a debug count. The other prefixes are session bookkeeping.
 */
export const SIGNAL_DECRYPT_FAILURE_PREFIXES: readonly SignalSessionPrefix[] = [
  "Failed to decrypt message with any known session",
  "Session error",
];

const METHODS = ["log", "info", "warn", "error", "debug"] as const;
type ConsoleMethod = (typeof METHODS)[number];
type ConsoleLike = Pick<Console, ConsoleMethod>;

/** The libsignal message a console call starts with, or undefined when the call is anything else. */
export function signalSessionPrefix(args: readonly unknown[]): SignalSessionPrefix | undefined {
  const first = args[0];
  if (typeof first !== "string") return undefined;
  return SIGNAL_SESSION_PREFIXES.find((prefix) => first.startsWith(prefix));
}

const installed = new WeakMap<ConsoleLike, () => void>();

/** A dropped line's message as a slug for its event (`closing_session`): a fixed name, never what followed it. */
const slug = (prefix: string) => prefix.toLowerCase().replace(/[^a-z0-9]+/g, "_");

/**
 * Wraps `log`, `info`, `warn`, `error` and `debug` of `target` (the global console by default) so that libsignal's session lines are
 * dropped. Each dropped line is counted in an event that names the message it started with (as a slug), the console method and the
 * running count, never what came after it: a decrypt failure as a `whatsapp.signal_decrypt_failed` warning, any other session line
 * as a `whatsapp.signal_console_dropped` debug event. Installing twice on one console keeps the first filter. Returns the uninstall.
 */
export function installSignalConsoleFilter(target: ConsoleLike = console, logger: Pick<Logger, "debug" | "warn"> = log): () => void {
  const existing = installed.get(target);
  if (existing) return existing;
  const originals = Object.fromEntries(METHODS.map((method) => [method, target[method]])) as Record<ConsoleMethod, Console[ConsoleMethod]>;
  let dropped = 0;
  for (const method of METHODS) {
    const original = originals[method];
    target[method] = (...args: unknown[]) => {
      const prefix = signalSessionPrefix(args);
      if (prefix === undefined) return original.apply(target, args);
      dropped += 1;
      const fields = { signalEvent: slug(prefix), method, dropped };
      if (SIGNAL_DECRYPT_FAILURE_PREFIXES.includes(prefix)) logger.warn("whatsapp.signal_decrypt_failed", fields);
      else logger.debug("whatsapp.signal_console_dropped", fields);
    };
  }
  const uninstall = () => {
    if (installed.get(target) !== uninstall) return;
    for (const method of METHODS) target[method] = originals[method];
    installed.delete(target);
  };
  installed.set(target, uninstall);
  return uninstall;
}
