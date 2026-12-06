import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { errorFields, log, withoutLogContext } from "../log";
import type { ChatContext, MessageTarget, WhatsAppIntent } from "./contracts";

type RunRequest = {
  target: MessageTarget;
  requestId: string;
  receivedAt: number;
  skillId: string;
  title: string;
  /**
   * The trace of the message that started the run (lib/log.ts): the bot's polling of the run, its prompts and its final reply are logged
   * under it, and its calls to the app carry it. A run saved before this field existed has none, and is polled under no trace.
   */
  traceId?: string;
};

export type ActiveRun = RunRequest & (
  | { phase: "starting"; inputs: Record<string, string>; intent?: WhatsAppIntent }
  | { phase: "running"; runId: string; prompt?: { checkpoint: string; messageId?: string; sentAt?: number; approvalPrompt?: string } }
  | { phase: "finishing"; text: string; reaction: "✅" | "⚠️"; replied?: true; runId?: string }
);

/**
 * A turn of the short history with when the bot wrote it (epoch milliseconds). The owner's forget names a time, and what the bot wrote
 * at or before it goes. A turn saved before this field existed has none, and counts as written when the history was last updated.
 */
export type HistoryTurn = ChatContext["history"][number] & { at?: number };

export type ChatState = {
  phone: string;
  seen: string[];
  pending?: NonNullable<ChatContext["pending"]> & { expiresAt: number };
  history?: { updatedAt: number; turns: HistoryTurn[] };
  /** The newest forget (epoch milliseconds) this chat has already erased for, so a later message does not repeat it. */
  forgotAppliedAt?: number;
  active?: ActiveRun;
};

const validPhone = /^\+[1-9]\d{1,14}$/;

export type ChatStore = {
  ready(): Promise<void>;
  read(phone: string): Promise<ChatState>;
  save(state: ChatState, turns?: ChatContext["history"]): Promise<void>;
  /**
   * Saves `state`, which the caller has already cut down after the owner's forget, and deletes the turns kept for the chat that were
   * recorded at or before `forgotAt` (epoch milliseconds): the bot's own copy of the conversation, which the app's forget cannot reach.
   */
  erase(state: ChatState, forgotAt: number): Promise<void>;
  /** The phones whose short history was last written before `before` (epoch milliseconds): it is of no use to the model any more. */
  phonesWithHistoryBefore(before: number): Promise<string[]>;
  /** Deletes every kept turn recorded before `before` (epoch milliseconds). Nothing reads the kept turns back, so this is the whole of their retention. */
  purgeTurns(before: number): Promise<number>;
  activePhones(): Promise<string[]>;
  close(): Promise<void>;
};

const chatOwnerKey = (phone: string) => createHash("sha256").update(phone).digest("hex");

function validChatState(value: unknown): value is ChatState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<ChatState>;
  return typeof state.phone === "string" && validPhone.test(state.phone) && Array.isArray(state.seen);
}

async function readLegacyChatStates(directory: string, tolerateInvalid = false): Promise<ChatState[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const states = await Promise.all(entries.filter((entry) => entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name)).map(async ({ name }) => {
    try {
      const state: unknown = JSON.parse(await readFile(path.join(directory, name), "utf8"));
      if (validChatState(state) && name === `${chatOwnerKey(state.phone)}.json`) return state;
    } catch {
      // The database import reports invalid source data without including private contents.
    }
    if (!tolerateInvalid) throw new Error("Invalid saved WhatsApp chat state.");
  }));
  return states.filter((state) => state !== undefined);
}

export function chatStore(directory: string, databaseUrl = process.env.AQD_WHATSAPP_DATABASE_URL): ChatStore {
  if (databaseUrl) return postgresChatStore(directory, databaseUrl);
  function file(phone: string) {
    return path.join(directory, chatOwnerKey(phone) + ".json");
  }

  async function save(state: ChatState): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const destination = file(state.phone);
    const temporary = path.join(directory, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  return {
    async ready() {},
    async read(phone: string): Promise<ChatState> {
      try {
        const state: unknown = JSON.parse(await readFile(file(phone), "utf8"));
        if (!validChatState(state) || state.phone !== phone) throw new Error("Invalid WhatsApp chat state.");
        return state;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return { phone, seen: [] };
      }
    },
    save,
    // The file keeps only the short history, which is part of the state itself, so there are no further turns to delete.
    erase: (state: ChatState) => save(state),
    async phonesWithHistoryBefore(before: number): Promise<string[]> {
      return (await readLegacyChatStates(directory, true)).flatMap((state) => state.history && state.history.updatedAt < before ? [state.phone] : []);
    },
    async purgeTurns() {
      return 0;
    },
    async activePhones(): Promise<string[]> {
      return (await readLegacyChatStates(directory, true)).flatMap((state) => state.active ? [state.phone] : []);
    },
    async close() {},
  };
}

function postgresChatStore(directory: string, connectionString: string): ChatStore {
  const pool = new pg.Pool({
    connectionString, application_name: "teach-agent-whatsapp", max: 4, connectionTimeoutMillis: 5_000, statement_timeout: 10_000,
  });
  // pg emits an error on the pool if an idle connection closes unexpectedly, in the log context the connection was opened in (some
  // earlier message's trace): it is logged outside any. The class and code only: a database error's message can quote what was being written.
  pool.on("error", (error) => withoutLogContext(() => log.error("whatsapp.store_connection_failed", errorFields(error))));
  let setup: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  async function transaction<T>(use: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await use(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function appendTurns(client: pg.PoolClient, owner: string, turns: ChatContext["history"], recordedAt: Date) {
    if (!turns.length) return;
    await client.query(`
      INSERT INTO teach_whatsapp_turns (owner_key, role, message_text, recorded_at)
      SELECT $1, turn->>'role', turn->>'text', $3::timestamptz
      FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS item(turn, sequence)
      ORDER BY sequence
    `, [owner, JSON.stringify(turns), recordedAt]);
  }

  async function initialize() {
    const states = await readLegacyChatStates(directory);
    await transaction(async (client) => {
      // The lock serializes schema creation and the one-time import during worker restarts.
      await client.query("SELECT pg_advisory_xact_lock(795401229)");
      await client.query(`
        CREATE TABLE IF NOT EXISTS teach_whatsapp_chats (
          owner_key text PRIMARY KEY,
          state jsonb NOT NULL
        );
        CREATE TABLE IF NOT EXISTS teach_whatsapp_turns (
          turn_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          owner_key text NOT NULL REFERENCES teach_whatsapp_chats(owner_key),
          role text NOT NULL CHECK (role IN ('user', 'assistant')),
          message_text text NOT NULL,
          recorded_at timestamptz NOT NULL
        );
        CREATE INDEX IF NOT EXISTS teach_whatsapp_turns_by_owner ON teach_whatsapp_turns(owner_key, turn_id);
      `);
      for (const state of states) {
        const owner = chatOwnerKey(state.phone);
        const inserted = await client.query(`
          INSERT INTO teach_whatsapp_chats (owner_key, state) VALUES ($1, $2::jsonb)
          ON CONFLICT (owner_key) DO NOTHING RETURNING owner_key
        `, [owner, JSON.stringify(state)]);
        if (inserted.rowCount && state.history?.turns.length) {
          await appendTurns(client, owner, state.history.turns, new Date(state.history.updatedAt));
        }
      }
    });
  }

  const ready = () => (setup ??= initialize());
  return {
    ready,
    async read(phone) {
      await ready();
      const { rows } = await pool.query<{ state: unknown }>("SELECT state FROM teach_whatsapp_chats WHERE owner_key = $1", [chatOwnerKey(phone)]);
      if (!rows.length) return { phone, seen: [] };
      const state = rows[0].state;
      if (!validChatState(state) || state.phone !== phone) throw new Error("Invalid WhatsApp chat state.");
      return state;
    },
    async save(state, turns = []) {
      await ready();
      const owner = chatOwnerKey(state.phone);
      await transaction(async (client) => {
        await client.query(`
          INSERT INTO teach_whatsapp_chats (owner_key, state) VALUES ($1, $2::jsonb)
          ON CONFLICT (owner_key) DO UPDATE SET state = EXCLUDED.state
        `, [owner, JSON.stringify(state)]);
        await appendTurns(client, owner, turns, new Date());
      });
    },
    async erase(state, forgotAt) {
      await ready();
      const owner = chatOwnerKey(state.phone);
      await transaction(async (client) => {
        await client.query(`
          INSERT INTO teach_whatsapp_chats (owner_key, state) VALUES ($1, $2::jsonb)
          ON CONFLICT (owner_key) DO UPDATE SET state = EXCLUDED.state
        `, [owner, JSON.stringify(state)]);
        await client.query("DELETE FROM teach_whatsapp_turns WHERE owner_key = $1 AND recorded_at <= to_timestamp($2::double precision / 1000)", [owner, forgotAt]);
      });
    },
    async phonesWithHistoryBefore(before) {
      await ready();
      const { rows } = await pool.query<{ phone: string }>(
        "SELECT state->>'phone' AS phone FROM teach_whatsapp_chats WHERE (state->'history'->>'updatedAt')::double precision < $1",
        [before],
      );
      return rows.map(({ phone }) => phone).filter((phone) => validPhone.test(phone));
    },
    async purgeTurns(before) {
      await ready();
      const deleted = await pool.query("DELETE FROM teach_whatsapp_turns WHERE recorded_at < to_timestamp($1::double precision / 1000)", [before]);
      return deleted.rowCount ?? 0;
    },
    async activePhones() {
      await ready();
      const { rows } = await pool.query<{ phone: string }>("SELECT state->>'phone' AS phone FROM teach_whatsapp_chats WHERE state->'active'->>'phase' IS NOT NULL");
      return rows.map(({ phone }) => phone).filter((phone) => validPhone.test(phone));
    },
    close() {
      return (closing ??= pool.end());
    },
  };
}
