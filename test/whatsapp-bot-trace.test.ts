// The bot's background work and trace ids (lib/whatsapp/bot.ts, docs/platform/ARCHITECTURE.md "Logs and traces"): a run is polled under
// the trace of the message that started it, whichever owner's message woke the poll, and the notice poll runs under a trace of its own.
// Without that, one owner's message trace would be carried into another owner's calls to the app (and onto their lines there).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { captureLogs, currentTraceId, newTraceId, withLogContext } from "../lib/log";
import { createWhatsAppBot } from "../lib/whatsapp/bot";
import type { IncomingMessage, WhatsAppBackend, WhatsAppMessenger, WhatsAppRun, WhatsAppSkill } from "../lib/whatsapp/contracts";

const A = "+12025550100";
const B = "+12025550101";
const skill: WhatsAppSkill = { id: "test-skill", title: "Check shipping status", goal: "Look up the package.", inputs: [] };

const message = (phone: string, id: string): IncomingMessage => ({ text: "track the parcel please", phone, target: { id, jid: `${phone.slice(1)}@s.whatsapp.net` } });

async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting for ${what}`);
}

test("each run is polled under its own message's trace, never under the trace of the message that woke the poll; a notice poll has a trace of its own", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "aqd-wa-bot-trace-"));
  const calls: { op: string; phone: string | null; traceId: string | null }[] = [];
  const record = (op: string, phone: string | null) => calls.push({ op, phone, traceId: currentTraceId() });
  let release = false;
  const backend: WhatsAppBackend = {
    authorize: async (phone) => (record("authorize", phone), phone === A || phone === B),
    listSkills: async () => [skill],
    getSkill: async (phone) => (record("getSkill", phone), skill),
    selectSkill: async () => assert.fail("not used"),
    respond: async (phone, context) => (record("respond", phone), { kind: "start", skillId: skill.id, inputs: {}, intent: { request: context.message } }),
    startRun: async (phone) => (record("startRun", phone), { id: `run-${phone.slice(-4)}`, skillId: skill.id, status: "running" } satisfies WhatsAppRun),
    // Both runs stay running until both owners have started theirs, so the second message's turn finds the first run still active.
    getRun: async (phone, runId) => (record("getRun", phone), { id: runId, skillId: skill.id, status: release ? "succeeded" : "running", summary: "Done." } satisfies WhatsAppRun),
    controlRun: async () => false,
    claimNotices: async () => (record("claimNotices", null), []),
    ackNotice: async () => false,
  };
  const sent: string[] = [];
  const messenger: WhatsAppMessenger = {
    ready: () => true,
    markRead: async () => undefined,
    react: async () => undefined,
    reply: async (_target, text) => (sent.push(text), `reply-${sent.length}`),
  };
  const bot = createWhatsAppBot(backend, { messenger, stateDirectory: directory, pollIntervalMs: 10, noticePollMs: 15, workingDelayMs: 60_000 });
  const logs = captureLogs({ level: "debug" });
  const traceA = newTraceId();
  const traceB = newTraceId();
  try {
    await bot.ready();
    // The connection comes up first, outside any message (scripts/whatsapp.ts calls resume() on connect).
    logs.run(() => bot.resume());
    await logs.run(() => withLogContext({ traceId: traceB }, () => bot.handle(message(B, "MSG-B"))));
    await until(() => calls.some((call) => call.op === "startRun" && call.phone === B), "B's run to start");
    await logs.run(() => withLogContext({ traceId: traceA }, () => bot.handle(message(A, "MSG-A"))));
    await until(() => calls.some((call) => call.op === "startRun" && call.phone === A), "A's run to start");
    // A's turn woke the poll; let it tick B's run a few times before the runs finish.
    await until(() => calls.filter((call) => call.op === "getRun" && call.phone === B).length >= 3, "B's run to be polled");
    release = true;
    await until(() => sent.filter((text) => text.startsWith("*Completed")).length === 2, "both runs' final replies");
    await until(() => calls.filter((call) => call.op === "claimNotices").length >= 3, "a few notice polls");
  } finally {
    await bot.close();
    await rm(directory, { recursive: true, force: true });
  }

  for (const call of calls.filter((call) => call.phone === B)) assert.equal(call.traceId, traceB, `${call.op} for B carries B's trace`);
  for (const call of calls.filter((call) => call.phone === A)) assert.equal(call.traceId, traceA, `${call.op} for A carries A's trace`);
  const claims = calls.filter((call) => call.op === "claimNotices");
  for (const claim of claims) {
    assert.match(claim.traceId ?? "", /^[0-9a-f]{32}$/, "a notice poll runs under a trace of its own");
    assert.ok(claim.traceId !== traceA && claim.traceId !== traceB, "and never under a message's");
  }
  assert.equal(new Set(claims.map((claim) => claim.traceId)).size, claims.length, "each poll has its own");

  // The bot's own lines for each run (its final reply) are under the trace of the message that started it.
  const finals = logs.named("whatsapp.reply_sent").filter((line) => line.purpose === "run_final");
  assert.deepEqual(finals.map((line) => line.traceId).sort(), [traceA, traceB].sort());
});
