// libsignal, under Baileys, writes its session bookkeeping straight to the console ("Closing session: SessionEntry {...}"). Some
// releases print the whole session entry with it: chain keys, the root key and the ratchet's private key. None of that may reach
// stdout or the journal, so the WhatsApp process drops those lines before the console prints them. The filter is narrow: only a
// console call whose first argument is a string that starts with one of libsignal's session messages is dropped; the process's own
// structured lines (lib/log.ts writes to stdout directly, never through the console) and every other warning pass as they were.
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

const METHODS = ["log", "info", "warn", "error", "debug"] as const;
type ConsoleMethod = (typeof METHODS)[number];
type ConsoleLike = Pick<Console, ConsoleMethod>;

/** The libsignal message a console call starts with, or undefined when the call is anything else. */
export function signalSessionPrefix(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (typeof first !== "string") return undefined;
  return SIGNAL_SESSION_PREFIXES.find((prefix) => first.startsWith(prefix));
}

const installed = new WeakMap<ConsoleLike, () => void>();

/** A dropped line's message as a slug for the debug event (`closing_session`): a fixed name, never what followed it. */
const slug = (prefix: string) => prefix.toLowerCase().replace(/[^a-z0-9]+/g, "_");

/**
 * Wraps `log`, `info`, `warn`, `error` and `debug` of `target` (the global console by default) so that libsignal's session lines are
 * dropped. Each dropped line is counted in a `whatsapp.signal_console_dropped` debug event that names the message it started with (as
 * a slug) and the running count, never what came after it. Installing twice on one console keeps the first filter. Returns the uninstall.
 */
export function installSignalConsoleFilter(target: ConsoleLike = console, logger: Pick<Logger, "debug"> = log): () => void {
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
      logger.debug("whatsapp.signal_console_dropped", { signalEvent: slug(prefix), method, dropped });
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
