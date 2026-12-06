// A `schedule.run` job that is already running when the owner forgets or cancels their reminders (docs/platform/PERSONAL_LAYER.md, "A
// forget gates in-flight writes"). The job read the schedule and its note some round trips before it records the notice, and FORGET ALL
// and CANCEL REMINDERS do not take the notices lock, so what the job holds can be stale. The notice carries the owner's own note: it must
// not be recorded once the schedule was cancelled or its note cleared, however the two interleave.
import "./helpers/runs-dir";
import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { provisionTestUsers, findUserByPhone } from "../lib/auth";
import { ensurePersonalAgent } from "../lib/platform/agents";
import { forgetEverything } from "../lib/platform/owner/forget";
import { queueOwnerNotice } from "../lib/platform/owner/notices";
import { updateOwnerSettings, updateProfileFromDashboard } from "../lib/platform/owner/profile";
import { cancelOwnerReminders } from "../lib/platform/owner/reminders";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { insertSchedule, noticesOf, runOccurrence } from "./helpers/platform-updates";

const skip = !testDatabaseUrl();
process.env.AQD_AGENT_EMAIL_ADDRESS = "agent@agents.example.com";
const ALICE = "+12025550100";
await provisionTestUsers([ALICE]);
const alice = (await findUserByPhone(ALICE))!;

const NOW = new Date("2026-11-10T08:00:00Z"); // midday in Dubai
const NOTE = "Call Sam about the secret bonus";

async function owner(pool: pg.Pool) {
  const agent = await ensurePersonalAgent(pool, alice.id);
  await updateProfileFromDashboard(pool, agent.id, { timezone: "Asia/Dubai" });
  await updateOwnerSettings(pool, agent.id, { quietStart: 0, quietEnd: 0 });
  return agent;
}

/** Runs `during` in a transaction that is not committed, lets `work` start (it reads the world as it was and then waits on the locks), and commits. */
async function whileHeld(pool: pg.Pool, during: (client: pg.PoolClient) => Promise<unknown>, work: () => Promise<unknown>): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await during(client);
    const started = work();
    // Long enough for the job to have read the schedule and reached its insert, which is where it must wait for the forget.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await client.query("commit");
    await started;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

test("a reminder job that read its note before FORGET ALL does not say it after the forget", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await owner(pool);
    const schedule = await insertSchedule(pool, agent.id, { next: NOW, note: NOTE, exact: true });
    await whileHeld(pool, (client) => forgetEverything(client, agent.id, `owner:${agent.ownerId}`), () => runOccurrence(pool, schedule, NOW, NOW));
    assert.deepEqual(await noticesOf(pool, agent.id), [], "nothing was recorded for a reminder the owner had just forgotten");
    const row = (await pool.query("select status, note from agent_schedules where id = $1", [schedule.id])).rows[0];
    assert.deepEqual(row, { status: "cancelled", note: null });
    assert.ok(!JSON.stringify((await pool.query("select * from owner_notices")).rows).includes("secret bonus"));
  });
});

test("a reminder job that read its note before CANCEL REMINDERS does not say it after the cancel", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await owner(pool);
    const schedule = await insertSchedule(pool, agent.id, { next: NOW, note: NOTE, exact: true });
    await whileHeld(pool, (client) => cancelOwnerReminders(client, agent.id), () => runOccurrence(pool, schedule, NOW, NOW));
    assert.deepEqual(await noticesOf(pool, agent.id), []);
  });
});

test("a reminder that nobody cancelled is still said, and a digest is not held to the check a reminder has", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await owner(pool);
    const schedule = await insertSchedule(pool, agent.id, { next: NOW, note: NOTE, exact: true });
    await runOccurrence(pool, schedule, NOW, NOW);
    assert.deepEqual((await noticesOf(pool, agent.id)).map((notice) => [notice.kind, notice.status, notice.body]), [["reminder", "queued", `Reminder: ${NOTE}`]]);

    // A digest holds counts and subjects, not the owner's words: it is not held up by, or stopped by, the check a reminder has.
    const digest = await queueOwnerNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: "digest-one", subject: "s", body: "b", destination: { channel: "whatsapp", destination: ALICE }, now: NOW });
    assert.equal(digest.status, "queued");
  });
});

test("a reminder notice for a schedule that is not the agent's own, or is gone, is never recorded", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await owner(pool);
    const other = await ensurePersonalAgent(pool, "someone-else");
    const theirs = await insertSchedule(pool, other.id, { next: NOW, note: "Their note", exact: true });
    const destination = { channel: "whatsapp" as const, destination: ALICE };
    const input = { agentId: agent.id, kind: "reminder" as const, subject: "s", body: "Reminder: x", destination, now: NOW };
    assert.deepEqual(await queueOwnerNotice(pool, { ...input, scheduleId: theirs.id, dedupeKey: "k1" }), { status: "gone" }, "another agent's schedule");
    assert.deepEqual(await queueOwnerNotice(pool, { ...input, scheduleId: "00000000-0000-4000-8000-000000000000", dedupeKey: "k2" }), { status: "gone" }, "no such schedule");
    const cleared = await insertSchedule(pool, agent.id, { next: NOW, note: null, exact: true, status: "active" });
    assert.deepEqual(await queueOwnerNotice(pool, { ...input, scheduleId: cleared.id, dedupeKey: "k3" }), { status: "gone" }, "no note");
    assert.deepEqual(await noticesOf(pool, agent.id), []);
  });
});
