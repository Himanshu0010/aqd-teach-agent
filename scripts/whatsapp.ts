import path from "node:path";
import { listWhatsAppPhones } from "../lib/auth";
import { RUNS_DIR } from "../lib/store";
import { createWhatsAppBackend } from "../lib/whatsapp/backend";
import { createWhatsAppBot } from "../lib/whatsapp/bot";
import { createWhatsAppTransport } from "../lib/whatsapp/transport";

process.umask(0o077);

async function main() {
  const backend = createWhatsAppBackend();
  let bot: ReturnType<typeof createWhatsAppBot>;
  const transport = await createWhatsAppTransport({
    directory: path.resolve(process.env.AQD_WHATSAPP_DIR || path.join(RUNS_DIR, ".whatsapp")),
    approvedPhones: listWhatsAppPhones,
    handle: (message) => bot.handle(message),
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
    void stop().catch(() => {
      console.error("WhatsApp worker could not finish shutting down.");
      process.exitCode = 1;
    });
  }
  try {
    await bot.ready();
  } catch {
    await stop();
    throw new Error("WhatsApp conversation storage could not be initialized.");
  }
  process.once("SIGINT", requestStop);
  process.once("SIGTERM", requestStop);
  transport.start();
}

void main().catch(() => {
  console.error("WhatsApp worker could not start. Check its conversation database, authentication storage, and backend configuration.");
  process.exitCode = 1;
});
