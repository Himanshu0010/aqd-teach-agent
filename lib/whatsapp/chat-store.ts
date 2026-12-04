import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChatContext, MessageTarget, WhatsAppIntent } from "./contracts";

type RunRequest = {
  target: MessageTarget;
  requestId: string;
  receivedAt: number;
  skillId: string;
  title: string;
};

export type ActiveRun = RunRequest & (
  | { phase: "starting"; inputs: Record<string, string>; intent?: WhatsAppIntent }
  | { phase: "running"; runId: string; prompt?: { checkpoint: string; messageId?: string } }
  | { phase: "finishing"; text: string; reaction: "✅" | "⚠️"; replied?: true; runId?: string }
);

export type ChatState = {
  phone: string;
  seen: string[];
  pending?: NonNullable<ChatContext["pending"]> & { expiresAt: number };
  history?: { updatedAt: number; turns: ChatContext["history"] };
  active?: ActiveRun;
};

const validPhone = /^\+[1-9]\d{1,14}$/;

export function chatStore(directory: string) {
  function file(phone: string) {
    return path.join(directory, createHash("sha256").update(phone).digest("hex") + ".json");
  }

  return {
    async read(phone: string): Promise<ChatState> {
      try {
        const state = JSON.parse(await readFile(file(phone), "utf8")) as ChatState;
        if (state.phone !== phone || !Array.isArray(state.seen)) throw new Error("Invalid WhatsApp chat state.");
        return state;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return { phone, seen: [] };
      }
    },
    async save(state: ChatState): Promise<void> {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const destination = file(state.phone);
      const temporary = path.join(directory, `.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
        await rename(temporary, destination);
      } finally {
        await rm(temporary, { force: true });
      }
    },
    async activePhones(): Promise<string[]> {
      const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const states = await Promise.all(
        names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).map(async (name) => {
          const text = await readFile(path.join(directory, name), "utf8").catch(() => "");
          try {
            return JSON.parse(text) as ChatState;
          } catch {
            return undefined;
          }
        }),
      );
      return states.flatMap((state) => state?.active && validPhone.test(state.phone) ? [state.phone] : []);
    },
  };
}
