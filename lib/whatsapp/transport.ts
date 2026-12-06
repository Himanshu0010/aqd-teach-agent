import makeWASocket, {
  BufferJSON,
  DisconnectReason,
  initAuthCreds,
  jidDecode,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  proto,
  toNumber,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataTypeMap,
  type WAMessage,
  type WAMessageKey,
} from "@whiskeysockets/baileys";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import pino from "pino";
import QRCode from "qrcode";
import { errorFields, log as processLog, type Logger } from "../log";
import type { IncomingMessage, MessageTarget, WhatsAppMessenger } from "./contracts";

// Baileys' own logger stays silent: it prints message keys, JIDs and payloads. The connection's lifecycle is logged here instead, as
// structured events (docs/platform/ARCHITECTURE.md, "Logs and traces"): `whatsapp.connecting`, `whatsapp.qr_ready` (pairing needed),
// `whatsapp.connected`, `whatsapp.disconnected` (with Baileys' status code and what happens next), `whatsapp.reconnect_scheduled`
// (attempt n, delay), `whatsapp.logged_out` and `whatsapp.rejected` (both stop the process), and `whatsapp.message_ignored` (at debug:
// a message that is not a private text, by its content type only). libsignal, under Baileys, writes to the console itself; the process
// drops its session lines before they print (lib/whatsapp/console-filter.ts, installed by scripts/whatsapp.ts), and logs its decrypt
// failures there as the `whatsapp.signal_decrypt_failed` warning, since a message that could not be decrypted is ignored here at debug.
export const baileysLogger = pino({ level: "silent" });
const logger = baileysLogger;
const MAX_MESSAGE_LENGTH = 4_096;
const MAX_QUOTES = 512;
const FORWARD_LOOKUP_INTERVAL_MS = 60_000;

function privateJid(jid: string | null | undefined): string | undefined {
  if (!jid) return undefined;
  const decoded = jidDecode(jid);
  if (!decoded || !/^\d+$/.test(decoded.user)) return undefined;
  if (!["s.whatsapp.net", "lid", "hosted", "hosted.lid"].includes(decoded.server)) return undefined;
  return jidNormalizedUser(jid);
}

function phoneFromJid(jid: string | null | undefined): string | undefined {
  if (!jid) return undefined;
  const decoded = jidDecode(jid);
  if (!decoded || !["s.whatsapp.net", "hosted"].includes(decoded.server) || !/^[1-9]\d{1,14}$/.test(decoded.user)) return undefined;
  return `+${decoded.user}`;
}

export async function incomingWhatsAppText(
  type: string,
  message: WAMessage,
  resolveLid: (jid: string) => Promise<string | undefined>,
): Promise<IncomingMessage | undefined> {
  if (type !== "notify" || message.key.fromMe !== false || message.key.participant) return undefined;
  const jid = privateJid(message.key.remoteJid);
  const id = message.key.id;
  if (!jid || !id || id.length > 128) return undefined;
  const content = normalizeMessageContent(message.message ?? undefined);
  const text = (content?.conversation ?? content?.extendedTextMessage?.text)?.trim();
  if (!text || text.length > MAX_MESSAGE_LENGTH) return undefined;

  let phone = phoneFromJid(jid);
  if (!phone && (jid.endsWith("@lid") || jid.endsWith("@hosted.lid"))) {
    // This alternate comes from the authenticated direct-message envelope, not the payload or profile.
    const alternate = phoneFromJid(message.key.remoteJidAlt);
    const mapped = phoneFromJid(await resolveLid(jid).catch(() => undefined));
    if (alternate && mapped && alternate !== mapped) return undefined;
    phone = alternate ?? mapped;
  }
  if (!phone) return undefined;
  const quoted = content?.extendedTextMessage?.contextInfo;
  const quotedJid = privateJid(quoted?.remoteJid);
  const sameChat = !quoted?.remoteJid || quotedJid === jid
    || (quotedJid && (quotedJid === privateJid(message.key.remoteJidAlt) || phoneFromJid(quotedJid) === phone));
  const quotedId = sameChat ? quoted?.stanzaId : undefined;
  const timestamp = toNumber(message.messageTimestamp);
  return {
    target: { jid, id }, phone, text,
    ...(quotedId && { quotedId }),
    ...(Number.isSafeInteger(timestamp) && timestamp > 0 && { timestamp }),
  };
}

/** An owner-only SQLite store preserves credentials and every Baileys v7 Signal key category. */
export async function openWhatsAppAuth(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const file = path.join(directory, "auth.sqlite");
  const handle = await open(file, "a", 0o600);
  try {
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }

  const database = new DatabaseSync(file);
  try {
    database.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS credentials (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS signal_keys (category TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (category, id));
    `);
    const stored = database.prepare("SELECT body FROM credentials WHERE id = 1").get()?.body;
    const creds = typeof stored === "string" ? JSON.parse(stored, BufferJSON.reviver) as AuthenticationCreds : initAuthCreds();
    const writeCreds = database.prepare("INSERT OR REPLACE INTO credentials(id, body) VALUES (1, ?)");
    const key = database.prepare("SELECT body FROM signal_keys WHERE category = ? AND id = ?");
    const writeKey = database.prepare("INSERT OR REPLACE INTO signal_keys(category, id, body) VALUES (?, ?, ?)");
    const deleteKey = database.prepare("DELETE FROM signal_keys WHERE category = ? AND id = ?");

    function saveCreds(update: Partial<AuthenticationCreds> = {}) {
      Object.assign(creds, update);
      writeCreds.run(JSON.stringify(creds, BufferJSON.replacer));
    }
    const state: AuthenticationState = {
      creds,
      keys: {
        async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
          const result = Object.create(null) as Record<string, SignalDataTypeMap[T]>;
          for (const id of ids) {
            const storedKey = key.get(type, id)?.body;
            if (typeof storedKey !== "string") continue;
            let value = JSON.parse(storedKey, BufferJSON.reviver);
            if (type === "app-state-sync-key") value = proto.Message.AppStateSyncKeyData.fromObject(value);
            result[id] = value;
          }
          return result;
        },
        async set(data) {
          database.exec("BEGIN IMMEDIATE");
          try {
            for (const [category, values] of Object.entries(data)) {
              for (const [id, value] of Object.entries(values ?? {})) {
                if (value == null) deleteKey.run(category, id);
                else writeKey.run(category, id, JSON.stringify(value, BufferJSON.replacer));
              }
            }
            database.exec("COMMIT");
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        },
      },
    };
    if (stored === undefined) saveCreds();
    return { state, saveCreds, close: () => database.close() };
  } catch (error) {
    database.close();
    throw error;
  }
}

type Socket = ReturnType<typeof makeWASocket>;
type TransportOptions = {
  directory: string;
  approvedPhones: () => Promise<string[]>;
  handle: (message: IncomingMessage) => Promise<void>;
  connected: () => void | Promise<void>;
  terminal: () => void;
  /** Where the lifecycle events go. Default the process logger. */
  logger?: Pick<Logger, "debug" | "info" | "warn" | "error">;
};

/** What kind of content a message carried (`imageMessage`, `reactionMessage`, ...): a protobuf field name, never the content. */
function contentType(message: WAMessage): string {
  const content = normalizeMessageContent(message.message ?? undefined);
  const type = content ? Object.keys(content).find((key) => key.endsWith("Message") || key === "conversation") : undefined;
  return type !== undefined && /^[A-Za-z]{1,40}$/.test(type) ? type : "none";
}
const keyFor = (target: MessageTarget): WAMessageKey => ({ remoteJid: target.jid, id: target.id, fromMe: false });
const targetKey = ({ jid, id }: MessageTarget) => `${jid}:${id}`;

export async function createWhatsAppTransport(options: TransportOptions) {
  const auth = await openWhatsAppAuth(options.directory);
  const log = options.logger ?? processLog;
  const qrFile = path.join(options.directory, "qr.png");
  const quotes = new Map<string, WAMessage>();
  let socket: Socket | undefined;
  let started = false;
  let ready = false;
  let stopped = false;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempts = 0;
  let qrWork = Promise.resolve();
  let inbound = Promise.resolve();
  let closeWork: Promise<void> | undefined;

  function queueQr(work: () => Promise<void>) {
    qrWork = qrWork.then(work).catch((error: unknown) => log.warn("whatsapp.qr_write_failed", errorFields(error)));
  }

  async function writeQr(qr: string) {
    const file = path.join(options.directory, `.${randomUUID()}.png`);
    try {
      await writeFile(file, await QRCode.toBuffer(qr, { type: "png", errorCorrectionLevel: "M", scale: 6 }), { mode: 0o600, flag: "wx" });
      await rename(file, qrFile);
    } finally {
      await rm(file, { force: true });
    }
  }

  function activeSocket(target: MessageTarget) {
    if (!privateJid(target.jid) || !target.id || target.id.length > 128) throw new Error("Invalid WhatsApp message target");
    if (!socket || !ready || stopped) throw new Error("WhatsApp connection is unavailable");
    return socket;
  }

  const messageKey = (target: MessageTarget) => quotes.get(targetKey(target))?.key ?? keyFor(target);
  const messenger: WhatsAppMessenger = {
    // Whether a message can go out right now: the bot holds the agent's own notices until the connection is up.
    ready: () => ready && !stopped && socket !== undefined,
    async react(target, emoji) {
      await activeSocket(target).sendMessage(target.jid, { react: { text: emoji, key: messageKey(target) } });
    },
    async markRead(target) {
      await activeSocket(target).readMessages([messageKey(target)]);
    },
    async reply(target, text, deliveryId) {
      // A message the agent starts (a notice to its owner) answers nothing, so there is nothing to quote.
      const quoted = target.unsolicited ? undefined : (quotes.get(targetKey(target)) ?? { key: keyFor(target), message: { conversation: "WhatsApp message" } });
      const messageId = deliveryId
        ? `3EB0${createHash("sha256").update(deliveryId).digest("hex").slice(0, 18).toUpperCase()}`
        : undefined;
      const sent = await activeSocket(target).sendMessage(target.jid, { text }, { ...(quoted === undefined ? {} : { quoted }), messageId });
      if (!sent?.key.id) throw new Error("WhatsApp did not return a sent message ID");
      return sent.key.id;
    },
  };

  function scheduleReconnect(immediate = false) {
    if (stopped || reconnect) return;
    const delay = immediate ? 1000 : Math.min(1000 * 2 ** reconnectAttempts++, 30_000);
    log.info("whatsapp.reconnect_scheduled", { attempt: reconnectAttempts, delayMs: delay, immediate });
    reconnect = setTimeout(() => {
      reconnect = undefined;
      connect();
    }, delay);
  }

  function connect() {
    if (stopped || socket) return;
    log.info("whatsapp.connecting", { attempt: reconnectAttempts, registered: auth.state.creds.registered === true });
    let current: Socket;
    try {
      current = makeWASocket({
        auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, logger) },
        logger,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        markOnlineOnConnect: false,
        defaultQueryTimeoutMs: 15_000,
        getMessage: async (key) => key.remoteJid && key.id
          ? quotes.get(targetKey({ jid: jidNormalizedUser(key.remoteJid), id: key.id }))?.message ?? undefined
          : undefined,
      });
    } catch (error) {
      log.error("whatsapp.open_failed", { ...errorFields(error), next: "reconnect" });
      scheduleReconnect();
      return;
    }
    socket = current;
    const mapping = current.signalRepository.lidMapping;
    let verified = new Map<string, string>();
    let queriedAt = 0;
    async function resolveLid(jid: string, queryForward: boolean): Promise<string | undefined> {
      const cached = await mapping.getPNForLID(jid);
      if (cached || !queryForward) return cached ?? undefined;
      if (Date.now() - queriedAt >= FORWARD_LOOKUP_INTERVAL_MS) {
        queriedAt = Date.now();
        const allowed = new Set((await options.approvedPhones()).filter((phone) => /^\+[1-9]\d{1,14}$/.test(phone)));
        const pairs = allowed.size
          ? await mapping.getLIDsForPNs([...allowed].map((phone) => `${phone.slice(1)}@s.whatsapp.net`))
          : [];
        verified = new Map((pairs ?? []).flatMap(({ lid, pn }) => {
          const source = privateJid(lid);
          return source && allowed.has(phoneFromJid(pn) ?? "") ? [[source, pn]] : [];
        }));
      }
      return verified.get(jid);
    }

    current.ev.on("creds.update", (update) => {
      if (stopped || socket !== current) return;
      try {
        auth.saveCreds(update);
      } catch (error) {
        log.error("whatsapp.creds_save_failed", { ...errorFields(error), next: "stop" });
        options.terminal();
      }
    });
    current.ev.on("connection.update", ({ connection, qr, lastDisconnect }) => {
      if (socket !== current || stopped) return;
      if (qr) queueQr(async () => {
        if (socket !== current || ready || stopped) return;
        await writeQr(qr);
        // Pairing is needed: the QR image is in the bot's directory (never in the log).
        log.warn("whatsapp.qr_ready", { pairingNeeded: true });
      });
      if (connection === "open") {
        ready = true;
        const attempts = reconnectAttempts;
        reconnectAttempts = 0;
        queueQr(() => rm(qrFile, { force: true }));
        log.info("whatsapp.connected", { afterAttempts: attempts });
        void Promise.resolve().then(options.connected).catch((error: unknown) => log.error("whatsapp.resume_failed", errorFields(error)));
      }
      if (connection !== "close") return;
      socket = undefined;
      ready = false;
      queueQr(() => rm(qrFile, { force: true }));
      const code = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      const reason = typeof code === "number" ? (DisconnectReason[code] ?? String(code)) : "unknown";
      const statusCode = typeof code === "number" ? code : null;
      if (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession || code === DisconnectReason.multideviceMismatch) {
        // Reset the bot's authentication deliberately and pair again.
        log.error("whatsapp.logged_out", { statusCode, reason, next: "stop" });
        options.terminal();
      } else if (code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden) {
        // Check the linked device before restarting.
        log.error("whatsapp.rejected", { statusCode, reason, next: "stop" });
        options.terminal();
      } else {
        log.warn("whatsapp.disconnected", { statusCode, reason, next: "reconnect" });
        scheduleReconnect(code === DisconnectReason.restartRequired);
      }
    });
    current.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify" || socket !== current || stopped) return;
      inbound = inbound.then(async () => {
        for (const message of messages) {
          if (socket !== current || stopped) return;
          const incoming = await incomingWhatsAppText(type, message, (jid) => resolveLid(jid, !phoneFromJid(message.key.remoteJidAlt)));
          if (!incoming) {
            // Not a private text from someone else (a group, our own message, a reaction, media, an unknown sender): nothing is handled.
            if (message.key.fromMe === false) log.debug("whatsapp.message_ignored", { reason: message.key.participant ? "group" : "not_private_text", mediaType: contentType(message) });
            continue;
          }
          if (socket !== current || stopped) continue;
          quotes.set(targetKey(incoming.target), { key: message.key, message: { conversation: incoming.text } });
          if (quotes.size > MAX_QUOTES) quotes.delete(quotes.keys().next().value!);
          void Promise.resolve().then(() => options.handle(incoming)).catch((error: unknown) => log.error("whatsapp.handle_failed", errorFields(error)));
        }
      }).catch((error: unknown) => log.error("whatsapp.read_failed", errorFields(error)));
    });
  }

  return {
    messenger,
    start() {
      if (started || stopped) return;
      started = true;
      queueQr(() => rm(qrFile, { force: true }));
      connect();
    },
    close() {
      return (closeWork ??= (async () => {
        stopped = true;
        ready = false;
        clearTimeout(reconnect);
        const current = socket;
        socket = undefined;
        await current?.end(undefined).catch(() => {});
        await inbound;
        queueQr(() => rm(qrFile, { force: true }));
        await qrWork;
        auth.close();
      })());
    },
  };
}
