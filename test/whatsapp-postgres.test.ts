import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { chatStore, type ChatState } from "../lib/whatsapp/chat-store";

const database = process.env.AQD_TEST_WHATSAPP_DB_URL;

test("PostgreSQL migrates existing chat state once and keeps the full transcript across restarts", { skip: !database }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "teach-agent-wa-pg-"));
  const schema = `wa_test_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(database!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const admin = new pg.Pool({ connectionString: database });
  const inspect = new pg.Pool({ connectionString: url.href });
  const initial = chatStore(directory, "");
  let current = chatStore(directory, url.href);

  const phone = "+12025550100";
  const otherPhone = "+12025550101";
  const active: ChatState = {
    phone,
    seen: ["primary-message"],
    active: {
      phase: "running", runId: "fake-run-1", title: "Example", skillId: "fake-skill",
      requestId: "request", receivedAt: 123,
      target: { jid: "12025550100@s.whatsapp.net", id: "primary-message" },
      prompt: { checkpoint: "approval", messageId: "current-approval", sentAt: 456 },
    },
    pending: { request: "Earlier request", expiresAt: 123456789, inputs: { question: "Earlier question" } },
    history: {
      updatedAt: 123456789,
      turns: [{ role: "user", text: "Legacy question" }, { role: "assistant", text: "Legacy reply" }],
    },
  };

  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await initial.save(active);
    await initial.save({ phone: otherPhone, seen: ["other-message"] });
    await current.ready();
    assert.deepEqual(await current.read(phone), active);
    assert.deepEqual(await current.activePhones(), [phone]);

    const updated: ChatState = {
      phone, seen: ["primary-message", "new-message"],
      history: { updatedAt: 234567890, turns: [{ role: "assistant", text: "Latest context only" }] },
    };
    const older = { role: "user" as const, text: "Full eligible follow-up left out of bounded model context" };
    const latest = { role: "assistant" as const, text: "Latest context only" };
    await current.save(updated, [older, latest]);
    await current.close();

    current = chatStore(directory, url.href);
    await current.ready();
    assert.deepEqual(await current.read(phone), updated);
    assert.deepEqual(await current.read(otherPhone), { phone: otherPhone, seen: ["other-message"] });
    assert.deepEqual(await current.activePhones(), []);
    const { rows } = await inspect.query("SELECT role, message_text AS text FROM teach_whatsapp_turns ORDER BY turn_id");
    assert.deepEqual(rows, [...active.history!.turns, older, latest]);
    await assert.rejects(current.save({ ...updated, seen: ["bad"] }, [{ role: "invalid", text: "invalid" }] as never));
    assert.deepEqual(await current.read(phone), updated);
  } finally {
    await Promise.all([current.close(), inspect.end()]);
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
  }
});
