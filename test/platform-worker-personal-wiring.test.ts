// Two wirings of the personal layer in the platform worker that no other test would notice losing (found by removing each and running
// the suites): the hourly-ish purge of spent reminders, which hold the owner's own words, and the settling of a `notice.send` job that
// the handler hands back (held by the outbound stop) as `released`, not `lost`.
import "./helpers/runs-dir";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { captureLogs, log } from "../lib/log";
import { ensurePersonalAgent } from "../lib/platform/agents";
import { setOutboundDisabled } from "../lib/platform/controls";
import { enqueueNoticeSend, insertNotice } from "../lib/platform/owner/notices";
import { insertSchedule } from "./helpers/platform-updates";
import { settle, testWorker } from "./fixtures/platform-inbox/worker-harness";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();
process.env.AQD_AGENT_EMAIL_ADDRESS = "agent@agents.example.com";
delete process.env.AQD_OUTBOUND_DISABLED;

const count = async (pool: import("pg").Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rowCount ?? 0;

test("the worker purges a reminder that was said or cancelled more than the notices' retention ago, with the pace of the default-schedules sweep, and keeps the rest", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, `owner-${randomUUID()}`);
    const old = await insertSchedule(pool, agent.id, { kind: "reminder", status: "cancelled", next: null, note: "Call Sam about the secret bonus" });
    const done = await insertSchedule(pool, agent.id, { kind: "reminder", status: "done", next: null, note: "Said long ago" });
    const recent = await insertSchedule(pool, agent.id, { kind: "reminder", status: "cancelled", next: null, note: "Cancelled last week" });
    const active = await insertSchedule(pool, agent.id, { kind: "reminder", next: new Date(Date.now() + 3_600_000), note: "Still to come" });
    const pointedAt = await insertSchedule(pool, agent.id, { kind: "reminder", status: "done", next: null, note: "Its notice is still in the ledger" });
    await pool.query("update agent_schedules set updated_at = now() - interval '91 days' where id in ($1, $2, $3)", [old.id, done.id, pointedAt.id]);
    await pool.query("update agent_schedules set updated_at = now() - interval '7 days' where id = $1", [recent.id]);
    await insertNotice(pool, { agentId: agent.id, scheduleId: pointedAt.id, kind: "reminder", dedupeKey: `kept:${randomUUID()}`, subject: "s", body: "(forgotten)", channel: "none", destination: null, status: "suppressed", lastError: "forgotten", now: new Date() });

    await testWorker(pool).tickOnce();

    const left = new Set((await pool.query<{ id: string }>("select id from agent_schedules")).rows.map((row) => row.id));
    assert.deepEqual([old.id, done.id].map((id) => left.has(id)), [false, false], "the spent reminders, whose words are the owner's, went");
    assert.deepEqual([recent.id, active.id, pointedAt.id].map((id) => left.has(id)), [true, true, true], "a recent one, a waiting one and one whose notice is still kept stay");
  });
});

test("a notice.send job that the outbound stop holds is settled by the worker as released, not lost: the handler handed it back to the queue itself", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, `owner-${randomUUID()}`);
    // No quiet hours, so that the clock the test runs at does not decide whether the notice goes out once the stop is lifted.
    await pool.query("insert into owner_settings (agent_id, notify_channel, notify_email, notify_email_verified_at, quiet_start, quiet_end) values ($1, 'email', 'owner@acme.test', now(), 0, 0)", [agent.id]);
    const notice = await insertNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: `held:${randomUUID()}`, subject: "Your update", body: "Nothing happened.", channel: "email", destination: "owner@acme.test", status: "queued", lastError: null, now: new Date() });
    await enqueueNoticeSend(pool, notice!);
    await setOutboundDisabled(pool, true, "operator");

    const worker = testWorker(pool);
    const result = await worker.tickOnce();
    assert.deepEqual([result.leased, result.released, result.lost, result.failed], [1, 1, 0, 0], "held and handed back, which is not a lost lease");
    assert.deepEqual(worker.transport.calls, [], "nothing was sent while the stop was on");
    assert.equal((await pool.query("select status from owner_notices where id = $1", [notice!.id])).rows[0].status, "queued");
    assert.equal(await count(pool, "select 1 from jobs where kind = 'notice.send' and status = 'queued' and attempts = 0"), 1, "the job is back in the queue, no attempt spent");

    // The stop lifted, the job (due in a minute) is leased again and the notice goes out once.
    await setOutboundDisabled(pool, false, "operator");
    await pool.query("update jobs set run_after = now() where kind = 'notice.send'");
    await settle(worker);
    assert.equal((await pool.query("select status from owner_notices where id = $1", [notice!.id])).rows[0].status, "sent");
  });
});

test("a notice the outbound stop holds is logged at info when it becomes held and when it goes, and its rechecks every minute only at debug", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ensurePersonalAgent(pool, `owner-${randomUUID()}`);
    await pool.query("insert into owner_settings (agent_id, notify_channel, notify_email, notify_email_verified_at, quiet_start, quiet_end) values ($1, 'email', 'owner@acme.test', now(), 0, 0)", [agent.id]);
    const notice = await insertNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: `held:${randomUUID()}`, subject: "Your update", body: "Nothing happened.", channel: "email", destination: "owner@acme.test", status: "queued", lastError: null, now: new Date() });
    await enqueueNoticeSend(pool, notice!);
    await setOutboundDisabled(pool, true, "operator");

    const logs = captureLogs({ level: "debug" });
    const worker = testWorker(pool, { logger: log });
    // Five leases of the held job, a minute apart in the real world: each recheck finds the stop still on.
    for (let lease = 0; lease < 5; lease++) {
      await pool.query("update jobs set run_after = now() where kind = 'notice.send'");
      assert.equal((await logs.run(() => worker.tickOnce())).released, 1);
    }
    await setOutboundDisabled(pool, false, "operator");
    await pool.query("update jobs set run_after = now() where kind = 'notice.send'");
    await logs.run(() => settle(worker));
    assert.equal((await pool.query("select status from owner_notices where id = $1", [notice!.id])).rows[0].status, "sent");

    const levels = (event: string) => logs.named(event).map((line) => line.severity);
    assert.deepEqual(levels("notice.held"), ["INFO", "DEBUG", "DEBUG", "DEBUG", "DEBUG"], "held once at info, then rechecks at debug");
    assert.deepEqual(levels("job.started"), ["INFO", "DEBUG", "DEBUG", "DEBUG", "DEBUG", "DEBUG"]);
    assert.deepEqual(levels("job.settled"), ["INFO", "DEBUG", "DEBUG", "DEBUG", "DEBUG", "INFO"], "the lease that sent it is a line again");
    assert.equal(levels("notice.send_started")[0], "INFO");
    const info = logs.records.filter((record) => record.severity !== "DEBUG" && /^(job|notice)\./.test(record.event));
    assert.ok(info.length <= 7, `a held notice is a few lines for the whole hold, not three a minute: ${info.map((record) => record.event).join(", ")}`);
  });
});
