// The WhatsApp bot process: `npm run whatsapp` (docs/platform/ARCHITECTURE.md, "Processes"). Its log lines are from the service
// `whatsapp`, and each incoming message is handled under a trace of its own, which the bot passes to the app on every call it
// makes for that message (lib/whatsapp/backend.ts), so the turn, the reminder or memory it leads to, and the jobs after it share it.
// libsignal's own console lines about sessions ("Closing session: SessionEntry {...}", which can carry key material) are dropped
// before they print (lib/whatsapp/console-filter.ts); Baileys' logger is silent (lib/whatsapp/transport.ts).
import path from "node:path";
import { listWhatsAppPhones } from "../lib/auth";
import { errorFields, log, newTraceId, setLogService, withLogContext } from "../lib/log";
import { RUNS_DIR } from "../lib/store";
import { createWhatsAppBackend } from "../lib/whatsapp/backend";
import { createWhatsAppBot } from "../lib/whatsapp/bot";
import { installSignalConsoleFilter } from "../lib/whatsapp/console-filter";
import { createWhatsAppTransport } from "../lib/whatsapp/transport";

process.umask(0o077);
setLogService("whatsapp");
installSignalConsoleFilter();

async function main() {
  const backend = createWhatsAppBackend();
  let bot: ReturnType<typeof createWhatsAppBot>;
  const transport = await createWhatsAppTransport({
    directory: path.resolve(process.env.AQD_WHATSAPP_DIR || path.join(RUNS_DIR, ".whatsapp")),
    approvedPhones: listWhatsAppPhones,
    handle: (message) => withLogContext({ traceId: newTraceId() }, () => bot.handle(message)),
    connected: () => bot.resume(),
    terminal: requestStop,
  });
  bot = createWhatsAppBot(backend, { messenger: transport.messenger });

  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    try {
      await bot.close();
    } finally {
      await transport.close();
    }
  }

  function requestStop() {
    log.info("whatsapp.stopping", {});
    void stop().catch((error: unknown) => {
      log.error("whatsapp.shutdown_failed", errorFields(error));
      process.exitCode = 1;
    });
  }
  try {
    await bot.ready();
  } catch (error) {
    await stop();
    log.error("whatsapp.store_init_failed", errorFields(error));
    throw new Error("WhatsApp conversation storage could not be initialized.");
  }
  process.once("SIGINT", requestStop);
  process.once("SIGTERM", requestStop);
  transport.start();
  log.info("whatsapp.ready", {});
}

void main().catch((error: unknown) => {
  // Check the conversation database, the authentication storage and the backend configuration (AQD_WHATSAPP_RPC_TOKEN).
  log.error("whatsapp.start_failed", errorFields(error));
  process.exitCode = 1;
});
