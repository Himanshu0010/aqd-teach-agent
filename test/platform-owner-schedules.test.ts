// Schedules (lib/platform/owner/schedules.ts) over PostgreSQL: the default schedules, the due sweep (an occurrence runs exactly once, even
// with two workers sweeping at the same moment, and next times keep the owner's wall clock across daylight saving and their weekend),
// and the `schedule.run` handler (quiet hours, the daily cap, who a notice is for, and what each kind says).
import "./helpers/runs-dir";
import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { ensurePersonalAgent } from "../lib/platform/agents";
import { enqueueJob, leaseJobs } from "../lib/platform/jobs";
import { shadowReadiness } from "../lib/platform/owner/digest";
import { insertNotice } from "../lib/platform/owner/notices";
import { updateOwnerSettings, updateProfileFromDashboard } from "../lib/platform/owner/profile";
import {
  ensureDefaultSchedules,
  ensureDefaultSchedulesForAll,
  handleScheduleRun,
  listSchedules,
  MISSED_AFTER_MS,
  recurrenceOf,
  sweepDueSchedules,
  SYSTEM_KINDS,
  updateSystemSchedule,
  ScheduleError,
} from "../lib/platform/owner/schedules";
import { localMinutes, nextOccurrence } from "../lib/platform/owner/time";
import { setActivation } from "../lib/platform/activations";
import { provisionTestUsers, findUserByPhone } from "../lib/auth";
import { testWorker, settle } from "./fixtures/platform-inbox/worker-harness";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent, seedApproved, seedReviewedRun } from "./helpers/platform-fixtures";
import { insertSchedule, noticesOf, otherPool, runOccurrence } from "./helpers/platform-updates";
import { seedDecision, seedEmailSkill } from "./helpers/whatsapp-platform";

const skip = !testDatabaseUrl();
// What a developer's shell may carry that these tests must not see.
process.env.AQD_AGENT_EMAIL_ADDRESS = "agent@agents.example.com";
process.env.AQD_PUBLIC_URL = "https://example.com/";
delete process.env.AQD_OUTBOUND_DISABLED;
const ALICE = "+12025550100";
const BOB = "+12025550101";
await provisionTestUsers([ALICE, BOB]);
const alice = (await findUserByPhone(ALICE))!;
const bob = (await findUserByPhone(BOB))!;

const iso = (text: string) => new Date(text);
/** An agent for a signed-in account, in Dubai (no daylight saving) unless a zone is given, with quiet hours off so the clock does not decide. */
async function ownerOf(pool: pg.Pool, user: { id: string }, options: { zone?: string; quiet?: boolean } = {}) {
  const agent = await ensurePersonalAgent(pool, user.id);
  await updateProfileFromDashboard(pool, agent.id, { timezone: options.zone ?? "Asia/Dubai" });
  if (options.quiet !== true) await updateOwnerSettings(pool, agent.id, { quietStart: 0, quietEnd: 0 });
  return agent;
}
/**
 * Moves a skill's activation back in time, as if it had been started that many days ago. The shadow facts of the digest read it from the
 * audit trail of the activation (a changed limit does not start the clock again) and fall back to the activation's own time.
 */
async function backdateActivation(pool: pg.Pool, skillId: string, days: number): Promise<void> {
  await pool.query("update activations set updated_at = now() - $2 * interval '1 day' where skill_id = $1", [skillId, days]);
  await pool.query("update audit_events set created_at = now() - $2 * interval '1 day' where target = $1 and operation = 'activation.set'", [skillId, days]);
}
const scheduleRow = async (pool: pg.Pool, id: string) => (await pool.query("select * from agent_schedules where id = $1", [id])).rows[0];

// ---------------------------------------------------------------------------------------------------------------
// The default schedules

test("an agent gets its default schedules when a skill is running, at the documented times, and not before", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = iso("2026-11-09T07:00:00Z"); // Monday 11:00 in Dubai
    assert.deepEqual(await ensureDefaultSchedules(pool, agent.id, { now }), [], "no skill is running yet");
    const seed = await seedEmailSkill(pool, agent, { mode: "paused" });
    assert.deepEqual(await ensureDefaultSchedules(pool, agent.id, { now }), [], "a paused skill is not running");
    await setActivation(pool, { agentId: agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "shadow", actor: "test" });

    assert.deepEqual(await ensureDefaultSchedules(pool, agent.id, { now }), SYSTEM_KINDS);
    const schedules = await listSchedules(pool, agent.id);
    assert.deepEqual(schedules.map((schedule) => schedule.kind), ["daily_digest", "weekly_review", "review_reminder", "shadow_check"]);
    const by = Object.fromEntries(schedules.map((schedule) => [schedule.kind, schedule]));
    assert.deepEqual([by.daily_digest!.repeat, by.daily_digest!.localTime], ["weekdays", 540]);
    assert.deepEqual([by.weekly_review!.repeat, by.weekly_review!.localTime, by.weekly_review!.weekday], ["weekly", 570, 1]);
    assert.deepEqual([by.review_reminder!.repeat, by.review_reminder!.localTime], ["weekdays", 840]);
    assert.deepEqual([by.shadow_check!.repeat, by.shadow_check!.localTime], ["daily", 600]);
    for (const schedule of schedules) assert.deepEqual([schedule.createdBy, schedule.status, schedule.exact], ["system", "active", false]);
    // Monday 11:00 has passed: the daily digest is next at Tuesday 09:00, the weekly review the next Monday at 09:30, the shadow check today at 14:00 (10:00 Dubai is 06:00Z, already past).
    assert.equal(by.daily_digest!.nextRunAt!.toISOString(), "2026-11-10T05:00:00.000Z");
    assert.equal(by.weekly_review!.nextRunAt!.toISOString(), "2026-11-16T05:30:00.000Z");
    assert.equal(by.review_reminder!.nextRunAt!.toISOString(), "2026-11-09T10:00:00.000Z");
    assert.equal(by.shadow_check!.nextRunAt!.toISOString(), "2026-11-10T06:00:00.000Z");
  });
});

test("the defaults are made once, an owner's changes to them survive, and one agent's schedules are never another's", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const other = await ownerOf(pool, bob);
    await seedEmailSkill(pool, agent);
    await ensureDefaultSchedules(pool, agent.id);
    const digest = (await listSchedules(pool, agent.id)).find((schedule) => schedule.kind === "daily_digest")!;
    await updateSystemSchedule(pool, agent.id, digest.id, { enabled: false, localTime: 8 * 60 });
    assert.deepEqual(await ensureDefaultSchedules(pool, agent.id), [], "nothing is created twice");
    const kept = (await listSchedules(pool, agent.id)).find((schedule) => schedule.kind === "daily_digest")!;
    assert.deepEqual([kept.status, kept.localTime], ["paused", 480], "paused and moved, and still so");
    assert.equal((await pool.query("select count(*)::int as n from agent_schedules where agent_id = $1", [agent.id])).rows[0].n, 4);
    assert.deepEqual(await listSchedules(pool, other.id), []);
    assert.deepEqual(await ensureDefaultSchedules(pool, other.id), [], "the other agent has no running skill");
  });
});

test("the weekly review is on the first working day of the owner's week, which follows their weekend", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await updateOwnerSettings(pool, agent.id, { weekend: ["mon", "tue"] });
    await seedEmailSkill(pool, agent);
    await ensureDefaultSchedules(pool, agent.id, { now: iso("2026-11-05T07:00:00Z") });
    const review = (await listSchedules(pool, agent.id)).find((schedule) => schedule.kind === "weekly_review")!;
    assert.equal(review.weekday, 3, "Wednesday when Monday and Tuesday are the weekend");
    assert.equal(review.nextRunAt!.toISOString(), "2026-11-11T05:30:00.000Z");
    // The weekend changes later: the weekly review moves with it without anyone touching the schedule.
    await updateOwnerSettings(pool, agent.id, { weekend: ["fri", "sat"] });
    const settings = { weekend: ["fri", "sat"] as const };
    assert.equal(recurrenceOf(review, settings.weekend)!.weekday, 1, "Monday again");
  });
});

test("agents that were already running before schedules existed get theirs from the sweep, and only those", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const running = await ownerOf(pool, alice);
    const idle = await ownerOf(pool, bob);
    await seedEmailSkill(pool, running);
    await seedEmailSkill(pool, idle, { mode: "paused" });
    assert.equal(await ensureDefaultSchedulesForAll(pool), SYSTEM_KINDS.length);
    assert.equal((await listSchedules(pool, running.id)).length, SYSTEM_KINDS.length);
    assert.equal((await listSchedules(pool, idle.id)).length, 0);
    assert.equal(await ensureDefaultSchedulesForAll(pool), 0, "and not again");
  });
});

test("only the agent's own system schedules can be paused or moved, and a bad time or id is refused", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const other = await ownerOf(pool, bob);
    await seedEmailSkill(pool, agent);
    await ensureDefaultSchedules(pool, agent.id);
    const [first] = await listSchedules(pool, agent.id);
    const reminder = await insertSchedule(pool, agent.id, { next: iso("2027-01-01T00:00:00Z") });
    await assert.rejects(updateSystemSchedule(pool, agent.id, reminder.id, { enabled: false }), (error: unknown) => error instanceof ScheduleError && error.code === "not_system");
    await assert.rejects(updateSystemSchedule(pool, other.id, first!.id, { enabled: false }), (error: unknown) => error instanceof ScheduleError && error.code === "not_found");
    await assert.rejects(updateSystemSchedule(pool, agent.id, "not-an-id", { enabled: false }), (error: unknown) => error instanceof ScheduleError && error.code === "not_found");
    await assert.rejects(updateSystemSchedule(pool, agent.id, first!.id, { localTime: 1440 }), (error: unknown) => error instanceof ScheduleError && error.code === "invalid_time");
    await assert.rejects(updateSystemSchedule(pool, agent.id, first!.id, { localTime: 9.5 }), (error: unknown) => error instanceof ScheduleError && error.code === "invalid_time");
    // Resuming works out the next time again from now; moving a running schedule does too.
    await updateSystemSchedule(pool, agent.id, first!.id, { enabled: false });
    const resumed = await updateSystemSchedule(pool, agent.id, first!.id, { enabled: true, localTime: 8 * 60 }, { now: iso("2026-11-09T07:00:00Z") });
    assert.deepEqual([resumed.status, resumed.localTime, resumed.nextRunAt!.toISOString()], ["active", 480, "2026-11-10T04:00:00.000Z"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The due sweep

test("an occurrence runs exactly once, even when two workers sweep at the same moment", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const second = await otherPool(pool);
    const third = await otherPool(pool);
    try {
      const agent = await ownerOf(pool, alice);
      const now = iso("2026-11-09T07:00:00Z");
      // Thirty schedules, half one-off and half daily, all due; four sweepers on three connections, ten at a time.
      for (let index = 0; index < 30; index++) {
        const due = new Date(now.getTime() - (index + 1) * 60_000);
        await insertSchedule(pool, agent.id, index % 2 === 0 ? { next: due, note: `One-off ${index}` } : { next: due, repeat: "daily", localTime: 540, note: `Daily ${index}` });
      }
      let enqueued = 0;
      for (let round = 0; round < 10; round++) {
        const counts = await Promise.all([sweepDueSchedules(pool, { now, limit: 10 }), sweepDueSchedules(second, { now, limit: 10 }), sweepDueSchedules(third, { now, limit: 10 }), sweepDueSchedules(pool, { now, limit: 10 })]);
        const found = counts.reduce((sum, count) => sum + count.enqueued, 0);
        enqueued += found;
        if (found === 0) break;
      }
      assert.equal(enqueued, 30, "every schedule was queued once between them");
      const jobs = (await pool.query<{ ref_id: string }>("select ref_id from jobs where kind = 'schedule.run'")).rows;
      assert.equal(jobs.length, 30);
      assert.equal(new Set(jobs.map((job) => job.ref_id)).size, 30, "one job per occurrence");
      const runs = (await pool.query<{ runs: number; status: string; repeat: string | null }>("select runs, status, repeat from agent_schedules")).rows;
      assert.ok(runs.every((row) => row.runs === 1), "each schedule was moved on once");
      assert.ok(runs.filter((row) => row.repeat === null).every((row) => row.status === "done"), "a one-off is done once its occurrence is queued");
      assert.ok((await pool.query("select 1 from agent_schedules where repeat is not null and next_run_at <= $1", [now])).rowCount === 0, "a series is next due after now");
      // Nothing more is due, and sweeping again at the same moment queues nothing.
      assert.deepEqual(await sweepDueSchedules(pool, { now }), { enqueued: 0, skipped: 0 });
    } finally {
      await second.end();
      await third.end();
    }
  });
});

test("one schedule swept by four workers at once is queued once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const pools = [pool, await otherPool(pool), await otherPool(pool), await otherPool(pool)];
    try {
      const agent = await ownerOf(pool, alice);
      const now = iso("2026-11-09T07:00:00Z");
      const due = iso("2026-11-09T05:00:00Z");
      const schedule = await insertSchedule(pool, agent.id, { next: due, repeat: "daily", localTime: 540 });
      const counts = await Promise.all(pools.map((one) => sweepDueSchedules(one, { now })));
      assert.equal(counts.reduce((sum, count) => sum + count.enqueued, 0), 1);
      const jobs = (await pool.query("select ref_id, payload from jobs where kind = 'schedule.run'")).rows;
      assert.deepEqual(jobs.map((job) => job.ref_id), [`${schedule.id}:2026-11-09T05:00:00.000Z`]);
      assert.deepEqual(jobs[0].payload, { scheduleId: schedule.id, occurrence: "2026-11-09T05:00:00.000Z" });
      assert.equal((await scheduleRow(pool, schedule.id)).runs, 1);
      // The job's ref_id is the second lock: the same occurrence queued again by anyone is the job that is there.
      const again = await enqueueJob(pool, { kind: "schedule.run", agentId: agent.id, refId: jobs[0].ref_id, payload: jobs[0].payload });
      assert.equal((await pool.query("select count(*)::int as n from jobs where kind = 'schedule.run'")).rows[0].n, 1);
      assert.equal(again.refId, jobs[0].ref_id);
    } finally {
      await Promise.all(pools.slice(1).map((one) => one.end()));
    }
  });
});

// What each repeat does across a clock change and over the owner's weekend. `due` is the occurrence that fires; `next` is the one after it.
type Case = { name: string; zone: string; repeat: "daily" | "weekdays" | "weekly"; localTime: number; weekday?: number; weekend?: ("mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun")[]; due: string; next: string };
const CASES: Case[] = [
  // Europe/London springs forward on Sunday 29 March 2026 (01:00 to 02:00 UTC+0 to +1) and falls back on Sunday 25 October.
  { name: "daily at 09:00 keeps 09:00 across the spring change", zone: "Europe/London", repeat: "daily", localTime: 540, due: "2026-03-28T09:00:00Z", next: "2026-03-29T08:00:00Z" },
  { name: "daily at 09:00 keeps 09:00 across the autumn change", zone: "Europe/London", repeat: "daily", localTime: 540, due: "2026-10-24T08:00:00Z", next: "2026-10-25T09:00:00Z" },
  { name: "daily at 01:30 in the hour the clock skips moves forward by the gap", zone: "Europe/London", repeat: "daily", localTime: 90, due: "2026-03-28T01:30:00Z", next: "2026-03-29T01:30:00Z" },
  { name: "daily at 01:30 in the hour the clock repeats takes the first of the two", zone: "Europe/London", repeat: "daily", localTime: 90, due: "2026-10-24T00:30:00Z", next: "2026-10-25T00:30:00Z" },
  { name: "weekdays at 09:00 skips the weekend and the spring change", zone: "Europe/London", repeat: "weekdays", localTime: 540, due: "2026-03-27T09:00:00Z", next: "2026-03-30T08:00:00Z" },
  { name: "weekdays at 09:00 skips the weekend and the autumn change", zone: "Europe/London", repeat: "weekdays", localTime: 540, due: "2026-10-23T08:00:00Z", next: "2026-10-26T09:00:00Z" },
  { name: "weekly on Monday at 09:00 keeps the hour across the spring change", zone: "Europe/London", repeat: "weekly", weekday: 1, localTime: 540, due: "2026-03-23T09:00:00Z", next: "2026-03-30T08:00:00Z" },
  { name: "weekly on Monday at 09:00 keeps the hour across the autumn change", zone: "Europe/London", repeat: "weekly", weekday: 1, localTime: 540, due: "2026-10-19T08:00:00Z", next: "2026-10-26T09:00:00Z" },
  // New York's change is on 8 March and 1 November: a different date and a different offset, the same rule.
  { name: "daily at 09:00 in New York across the spring change", zone: "America/New_York", repeat: "daily", localTime: 540, due: "2026-03-07T14:00:00Z", next: "2026-03-08T13:00:00Z" },
  { name: "weekly on Sunday at 02:30 in New York in the skipped hour", zone: "America/New_York", repeat: "weekly", weekday: 0, localTime: 150, due: "2026-03-01T07:30:00Z", next: "2026-03-08T07:30:00Z" },
  // Weekends: Dubai has no daylight saving, so only the owner's own days matter. 9 November 2026 is a Monday.
  { name: "weekdays with the default weekend goes from Friday to Monday", zone: "Asia/Dubai", repeat: "weekdays", localTime: 540, due: "2026-11-13T05:00:00Z", next: "2026-11-16T05:00:00Z" },
  { name: "weekdays with a Friday and Saturday weekend goes from Thursday to Sunday", zone: "Asia/Dubai", repeat: "weekdays", localTime: 540, weekend: ["fri", "sat"], due: "2026-11-12T05:00:00Z", next: "2026-11-15T05:00:00Z" },
  { name: "weekdays with no weekend is every day", zone: "Asia/Dubai", repeat: "weekdays", localTime: 540, weekend: [], due: "2026-11-13T05:00:00Z", next: "2026-11-14T05:00:00Z" },
  { name: "weekdays when every day is a weekend day is every day too", zone: "Asia/Dubai", repeat: "weekdays", localTime: 540, weekend: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], due: "2026-11-09T05:00:00Z", next: "2026-11-10T05:00:00Z" },
  { name: "daily ignores the weekend", zone: "Asia/Dubai", repeat: "daily", localTime: 540, due: "2026-11-14T05:00:00Z", next: "2026-11-15T05:00:00Z" },
  { name: "weekly ignores the weekend", zone: "Asia/Dubai", repeat: "weekly", weekday: 6, localTime: 540, due: "2026-11-14T05:00:00Z", next: "2026-11-21T05:00:00Z" },
];

for (const scenario of CASES) {
  test(`the sweep moves a schedule on: ${scenario.name}`, { skip }, async () => {
    await withTestSchema(async (pool) => {
      const agent = await ownerOf(pool, alice, { zone: scenario.zone });
      if (scenario.weekend !== undefined) await updateOwnerSettings(pool, agent.id, { weekend: scenario.weekend });
      const due = iso(scenario.due);
      const schedule = await insertSchedule(pool, agent.id, { next: due, repeat: scenario.repeat, localTime: scenario.localTime, weekday: scenario.weekday ?? null });
      const counts = await sweepDueSchedules(pool, { now: new Date(due.getTime() + 60_000) });
      assert.deepEqual(counts, { enqueued: 1, skipped: 0 });
      assert.equal((await scheduleRow(pool, schedule.id)).next_run_at.toISOString(), new Date(scenario.next).toISOString());
      const [job] = (await pool.query("select payload from jobs where kind = 'schedule.run'")).rows;
      assert.equal(job.payload.occurrence, due.toISOString(), "the job is for the occurrence that was due");
    });
  });
}

test("a system weekly review follows the owner's weekend when it moves on, not the weekday it was created with", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await updateOwnerSettings(pool, agent.id, { weekend: ["mon", "tue"] });
    const due = iso("2026-11-04T05:30:00Z"); // Wednesday
    const schedule = await insertSchedule(pool, agent.id, { kind: "weekly_review", next: due, repeat: "weekly", localTime: 570, weekday: 1, createdBy: "system" });
    await sweepDueSchedules(pool, { now: new Date(due.getTime() + 60_000) });
    assert.equal((await scheduleRow(pool, schedule.id)).next_run_at.toISOString(), "2026-11-11T05:30:00.000Z", "Wednesday, not Monday");
  });
});

test("a one-off is queued late, a series that missed its time by more than six hours is skipped, and what is not due is left alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = iso("2026-11-09T07:00:00Z");
    const lateOneOff = await insertSchedule(pool, agent.id, { next: new Date(now.getTime() - 3 * 24 * 3_600_000) });
    const lateSeries = await insertSchedule(pool, agent.id, { next: new Date(now.getTime() - MISSED_AFTER_MS - 60_000), repeat: "daily", localTime: 540, note: "Stale" });
    const slightlyLate = await insertSchedule(pool, agent.id, { next: new Date(now.getTime() - MISSED_AFTER_MS + 60_000), repeat: "daily", localTime: 540, note: "Recent" });
    const later = await insertSchedule(pool, agent.id, { next: new Date(now.getTime() + 60_000) });
    const paused = await insertSchedule(pool, agent.id, { next: new Date(now.getTime() - 60_000), status: "paused" });
    const cancelled = await insertSchedule(pool, agent.id, { next: new Date(now.getTime() - 60_000), status: "cancelled" });
    assert.deepEqual(await sweepDueSchedules(pool, { now }), { enqueued: 2, skipped: 1 });
    const queued = (await pool.query<{ payload: { scheduleId: string } }>("select payload from jobs where kind = 'schedule.run'")).rows.map((row) => row.payload.scheduleId);
    assert.deepEqual(new Set(queued), new Set([lateOneOff.id, slightlyLate.id]));
    assert.equal((await scheduleRow(pool, lateOneOff.id)).status, "done");
    const skipped = await scheduleRow(pool, lateSeries.id);
    assert.deepEqual([skipped.runs, skipped.status, skipped.next_run_at > now], [0, "active", true], "moved on without being run");
    for (const untouched of [later, paused, cancelled]) assert.equal((await scheduleRow(pool, untouched.id)).runs, 0);
  });
});

test("at most twenty schedules are taken in one pass", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = iso("2026-11-09T07:00:00Z");
    for (let index = 0; index < 25; index++) await insertSchedule(pool, agent.id, { next: new Date(now.getTime() - 60_000 - index) });
    assert.deepEqual(await sweepDueSchedules(pool, { now }), { enqueued: 20, skipped: 0 });
    assert.deepEqual(await sweepDueSchedules(pool, { now }), { enqueued: 5, skipped: 0 });
  });
});

test("a schedule moved on after an owner's zone change uses the new zone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice, { zone: "Asia/Kolkata" });
    const due = iso("2026-11-09T03:30:00Z"); // 09:00 in Kolkata
    const schedule = await insertSchedule(pool, agent.id, { next: due, repeat: "daily", localTime: 540 });
    await sweepDueSchedules(pool, { now: new Date(due.getTime() + 1000) });
    assert.equal((await scheduleRow(pool, schedule.id)).next_run_at.toISOString(), nextOccurrence({ repeat: "daily", localTime: 540 }, new Date(due.getTime() + 1000), "Asia/Kolkata").toISOString());
    assert.equal((await scheduleRow(pool, schedule.id)).next_run_at.toISOString(), "2026-11-10T03:30:00.000Z");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The handler: quiet hours, the cap, and where it goes

test("quiet hours move an occurrence that is not exact to where they end, without spending an attempt, and leave an exact one alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice, { quiet: true }); // 21:00 to 09:00 by default
    const evening = iso("2026-11-09T18:30:00Z"); // Monday 22:30 in Dubai
    const flexible = await insertSchedule(pool, agent.id, { next: evening, exact: false, note: "Flexible" });
    const held = await runOccurrence(pool, flexible, evening, evening);
    assert.deepEqual(await noticesOf(pool, agent.id), [], "nothing was said in the quiet hours");
    assert.equal(held.after.status, "queued");
    assert.equal(held.after.run_after.toISOString(), "2026-11-10T05:00:00.000Z", "Tuesday 09:00 in Dubai, when quiet hours end");
    assert.equal(held.after.attempts, 0, "waiting is not a failed attempt");

    // The same job, run again when quiet hours are over, says it.
    const [again] = await leaseJobs(pool, { owner: "test", kinds: ["schedule.run"], limit: 1, leaseMs: 60_000 });
    assert.equal(again!.id, held.job.id, "the held occurrence is the same job");
    await handleScheduleRun(pool, again!, { now: () => iso("2026-11-10T05:00:00Z") });
    const notices = await noticesOf(pool, agent.id);
    assert.deepEqual(notices.map((notice) => [notice.kind, notice.status, notice.body]), [["reminder", "queued", "Reminder: Flexible (it was due Mon 9 Nov 2026, 22:30 (Asia/Dubai))"]]);

    // An exact one (what the owner asked for by the minute) is said at the minute they asked for.
    const exact = await insertSchedule(pool, agent.id, { next: evening, exact: true, note: "Exactly now" });
    const run = await runOccurrence(pool, exact, evening, evening);
    assert.equal(run.job.attempts, 1);
    assert.ok((await noticesOf(pool, agent.id)).some((notice) => notice.body === "Reminder: Exactly now"));
  });
});

test("a window that wraps midnight, and one that does not, both hold an occurrence inside them and not outside", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await updateOwnerSettings(pool, agent.id, { quietStart: 13 * 60, quietEnd: 14 * 60 }); // 13:00 to 14:00, a window inside the day
    const schedule = await insertSchedule(pool, agent.id, { next: iso("2026-11-09T09:30:00Z"), exact: false });
    const inside = iso("2026-11-09T09:30:00Z"); // 13:30 in Dubai
    const held = await runOccurrence(pool, schedule, inside, inside);
    assert.equal(held.after.run_after.toISOString(), "2026-11-09T10:00:00.000Z", "14:00");
    assert.equal((await noticesOf(pool, agent.id)).length, 0);
    const outside = iso("2026-11-09T10:00:00Z"); // exactly 14:00: the end is not inside
    const [job] = await leaseJobs(pool, { owner: "test", kinds: ["schedule.run"], limit: 1, leaseMs: 60_000 });
    await handleScheduleRun(pool, job!, { now: () => outside });
    assert.equal((await noticesOf(pool, agent.id)).length, 1);
  });
});

test("the daily cap moves a one-off to tomorrow at quiet end, and skips a series occurrence", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await updateOwnerSettings(pool, agent.id, { quietStart: 21 * 60, quietEnd: 9 * 60, dailyCap: 2 });
    const now = iso("2026-11-09T07:00:00Z"); // Monday 11:00 in Dubai
    for (const key of ["a", "b"]) {
      await insertNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: `earlier:${key}`, subject: "Earlier", body: "Earlier today", channel: "whatsapp", destination: ALICE, status: "queued", lastError: null, now: iso("2026-11-09T05:00:00Z") });
    }
    // A series occurrence is skipped: nothing is queued for it again (its job stays leased, as there is no worker here to complete it).
    const series = await insertSchedule(pool, agent.id, { next: now, repeat: "daily", localTime: 600, note: "Series" });
    const skipped = await runOccurrence(pool, series, now, now);
    assert.equal(skipped.after.status, "leased", "the occurrence is over: nothing is queued for it");
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.body.includes("Series")).length, 0);

    const oneOff = await insertSchedule(pool, agent.id, { next: now, note: "One-off" });
    const held = await runOccurrence(pool, oneOff, now, now);
    assert.equal(held.after.status, "queued");
    assert.equal(held.after.run_after.toISOString(), "2026-11-10T05:00:00.000Z", "tomorrow at the minute quiet hours end");
    assert.equal(held.after.attempts, 0);
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "reminder").length, 0);

    // Tomorrow, with the day's count back at zero, the one-off is said.
    const [job] = await leaseJobs(pool, { owner: "test", kinds: ["schedule.run"], limit: 1, leaseMs: 60_000 });
    assert.equal(job!.id, held.job.id);
    await handleScheduleRun(pool, job!, { now: () => iso("2026-11-10T05:00:00Z") });
    assert.deepEqual((await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "reminder").map((notice) => notice.status), ["queued"]);
  });
});

test("the cap counts the owner's local day, and only notices that are on their way, sent or unknown", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await updateOwnerSettings(pool, agent.id, { dailyCap: 1 });
    const now = iso("2026-11-09T07:00:00Z"); // Monday 11:00 in Dubai; local midnight is 20:00Z the day before
    const put = (key: string, status: "queued" | "suppressed", at: string, kind: "daily_digest" | "email_code" = "daily_digest") =>
      insertNotice(pool, { agentId: agent.id, kind, dedupeKey: key, subject: "x", body: "x", channel: kind === "email_code" ? "email" : "whatsapp", destination: kind === "email_code" ? "a@acme.test" : ALICE, status, lastError: null, now: iso(at) });
    await put("yesterday", "queued", "2026-11-08T19:59:00Z"); // 23:59 yesterday in Dubai
    await put("suppressed", "suppressed", "2026-11-09T01:00:00Z");
    await put("code", "queued", "2026-11-09T01:00:00Z", "email_code");
    const schedule = await insertSchedule(pool, agent.id, { next: now, note: "Counts" });
    await runOccurrence(pool, schedule, now, now);
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "reminder").length, 1, "yesterday's, a suppressed one and a code do not use today's place");
    const second = await insertSchedule(pool, agent.id, { next: now, repeat: "daily", localTime: 540, note: "Over" });
    await runOccurrence(pool, second, now, now);
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.body.includes("Over")).length, 0, "the one place is used");
  });
});

test("a one-off the cap has held back for three days is recorded as suppressed instead of waiting for ever, and a cap of zero suppresses at once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await updateOwnerSettings(pool, agent.id, { dailyCap: 1 });
    await insertNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: "used", subject: "x", body: "x", channel: "whatsapp", destination: ALICE, status: "sent", lastError: null, now: iso("2026-11-09T07:00:00Z") });
    const now = iso("2026-11-09T08:00:00Z");
    const old = await insertSchedule(pool, agent.id, { next: new Date(now.getTime() - 4 * 24 * 3_600_000), note: "Old" });
    await runOccurrence(pool, old, new Date(now.getTime() - 4 * 24 * 3_600_000), now);
    const [suppressed] = (await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "reminder");
    assert.deepEqual([suppressed!.status, suppressed!.channel, suppressed!.destination, suppressed!.last_error], ["suppressed", "none", null, "daily_cap"]);

    await updateOwnerSettings(pool, agent.id, { dailyCap: 0 });
    const off = await insertSchedule(pool, agent.id, { next: now, note: "Off" });
    await runOccurrence(pool, off, now, now);
    const offNotice = (await noticesOf(pool, agent.id)).find((notice) => notice.body.includes("Off"))!;
    assert.deepEqual([offNotice.status, offNotice.last_error], ["suppressed", "cap_zero"], "the owner turned the agent's own messages off");
  });
});

test("where a notice goes: the account phone for WhatsApp, the verified address for email, and nowhere (recorded as suppressed) otherwise", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = iso("2026-11-09T07:00:00Z");
    const say = async (note: string) => {
      const schedule = await insertSchedule(pool, agent.id, { next: now, note });
      await runOccurrence(pool, schedule, now, now);
      return (await noticesOf(pool, agent.id)).find((notice) => notice.body === `Reminder: ${note}`)!;
    };
    const whatsapp = await say("To WhatsApp");
    assert.deepEqual([whatsapp.channel, whatsapp.destination, whatsapp.status], ["whatsapp", ALICE, "queued"]);
    assert.equal((await pool.query("select count(*)::int as n from jobs where kind = 'notice.send'")).rows[0].n, 0, "WhatsApp notices are claimed by the bot, not sent by a job");

    // Email that was typed but never proved reaches nobody, even when the channel says email.
    await pool.query("update owner_settings set notify_channel = 'email', notify_email = 'typed@acme.test' where agent_id = $1", [agent.id]);
    const unverified = await say("Unverified");
    assert.deepEqual([unverified.channel, unverified.destination, unverified.status, unverified.last_error], ["none", null, "suppressed", "no_verified_email"]);

    await pool.query("update owner_settings set notify_email_verified_at = now() where agent_id = $1", [agent.id]);
    const email = await say("To email");
    assert.deepEqual([email.channel, email.destination, email.status], ["email", "typed@acme.test", "queued"]);
    const jobs = (await pool.query("select ref_id, payload from jobs where kind = 'notice.send'")).rows;
    assert.deepEqual(jobs.map((job) => job.payload), [{ noticeId: email.id }]);

    await pool.query("update owner_settings set notify_channel = 'none' where agent_id = $1", [agent.id]);
    const none = await say("Nowhere");
    assert.deepEqual([none.channel, none.destination, none.status, none.last_error], ["none", null, "suppressed", "channel_off"]);

    // An account that has no phone on record has no WhatsApp handle either.
    const stranger = await newAgent(pool);
    const lost = await insertSchedule(pool, stranger.id, { next: now, note: "Lost" });
    await runOccurrence(pool, lost, now, now);
    assert.deepEqual((await noticesOf(pool, stranger.id)).map((notice) => [notice.channel, notice.status, notice.last_error]), [["none", "suppressed", "no_phone"]]);
  });
});

test("an occurrence that runs again records nothing more, and a schedule that was paused or cancelled says nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = iso("2026-11-09T07:00:00Z");
    const schedule = await insertSchedule(pool, agent.id, { next: now, note: "Once" });
    const first = await runOccurrence(pool, schedule, now, now);
    await handleScheduleRun(pool, first.job, { now: () => now });
    await handleScheduleRun(pool, first.job, { now: () => new Date(now.getTime() + 60_000) });
    assert.equal((await noticesOf(pool, agent.id)).length, 1, "the dedupe key is the occurrence");

    for (const status of ["paused", "cancelled"] as const) {
      const stopped = await insertSchedule(pool, agent.id, { next: now, status, note: `Was ${status}` });
      await runOccurrence(pool, stopped, now, now);
    }
    // A one-off that was queued is `done`, and still says its occurrence; a system schedule that is `done` never does.
    const queued = await insertSchedule(pool, agent.id, { next: now, status: "done", note: "Queued" });
    await runOccurrence(pool, queued, now, now);
    const digest = await insertSchedule(pool, agent.id, { kind: "daily_digest", next: now, status: "done", repeat: "weekdays", localTime: 540 });
    await runOccurrence(pool, digest, now, now);
    assert.deepEqual((await noticesOf(pool, agent.id)).map((notice) => notice.body).sort(), ["Reminder: Once", "Reminder: Queued"]);
  });
});

test("another agent's schedule is never run for this agent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const other = await ownerOf(pool, bob);
    const now = iso("2026-11-09T07:00:00Z");
    const theirs = await insertSchedule(pool, other.id, { next: now, note: "Bob's" });
    await runOccurrence(pool, { id: theirs.id, agentId: agent.id }, now, now);
    assert.deepEqual(await noticesOf(pool, agent.id), []);
    assert.deepEqual(await noticesOf(pool, other.id), []);
  });
});

test("a reminder whose words were taken out (the owner forgot) says nothing, not 'Reminder: (no note)'", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = iso("2026-11-09T07:00:00Z");
    const emptied = await insertSchedule(pool, agent.id, { next: now, status: "done", note: null });
    const run = await runOccurrence(pool, emptied, now, now);
    assert.deepEqual(await noticesOf(pool, agent.id), []);
    assert.deepEqual([run.after.status, run.after.attempts], ["leased", 1], "the handler is finished with it: not handed back for later, for the worker to complete");
  });
});

test("a late one-off says when it was due", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const due = iso("2026-11-09T05:00:00Z");
    const now = iso("2026-11-09T09:00:00Z");
    const schedule = await insertSchedule(pool, agent.id, { next: due, note: "Pay the rent" });
    await runOccurrence(pool, schedule, due, now);
    assert.equal((await noticesOf(pool, agent.id))[0]!.body, "Reminder: Pay the rent (it was due Mon 9 Nov 2026, 09:00 (Asia/Dubai))");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// What each kind says

test("the daily digest says what happened, by subject and sender's domain, and a day with nothing records nothing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    await seedEmailSkill(pool, agent, { mode: "live", decisions: [{ action: "forward", mode: "live", ago: "2 hours" }, { action: "review", mode: "live", ago: "1 hour" }] });
    await pool.query(`update inbound_events set mail = mail || jsonb_build_object('from', jsonb_build_object('address', 'vendor@vendor.example.com', 'name', 'Vendor'))`);
    // The digest covers the time since the one before it, so it is timed twelve hours from now on the owner's clock, and the one before was yesterday's.
    const schedule = await insertSchedule(pool, agent.id, { kind: "daily_digest", next: now, repeat: "daily", localTime: (localMinutes(now, "Asia/Dubai") + 720) % 1440 });
    await runOccurrence(pool, schedule, now, now);
    const [notice] = await noticesOf(pool, agent.id);
    assert.deepEqual([notice!.kind, notice!.status, notice!.schedule_id], ["daily_digest", "queued", schedule.id]);
    assert.match(notice!.body, /Invoice triage/);
    assert.match(notice!.body, /1 forwarded/);
    assert.match(notice!.body, /vendor\.example\.com/);
    assert.doesNotMatch(notice!.body, /vendor@vendor/, "a sender's address is never in a digest");
    assert.doesNotMatch(notice!.body, /Never shown/, "nor a mail body");
    assert.ok(notice!.body.length <= 1500);

    // Nothing decided since, nothing waiting: the digest is quiet and records nothing.
    await pool.query("delete from decisions where agent_id = $1", [agent.id]);
    const next = new Date(now.getTime() + 24 * 3_600_000);
    await runOccurrence(pool, schedule, next, next);
    assert.equal((await noticesOf(pool, agent.id)).length, 1);
  });
});

test("the weekly review needs activity in the week, even when something waits on the owner", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    const schedule = await insertSchedule(pool, agent.id, { kind: "weekly_review", next: now, repeat: "weekly", localTime: 570, weekday: 1 });
    // A skill waiting for review and nothing decided: the daily digest would say so, the weekly review does not.
    await seedReviewedRun(pool, agent);
    await runOccurrence(pool, schedule, now, now);
    assert.equal((await noticesOf(pool, agent.id)).length, 0);
    // With a decision in the week, it is sent.
    await seedEmailSkill(pool, agent, { mode: "shadow", decisions: [{ action: "review", mode: "shadow", ago: "2 days" }] });
    const next = new Date(now.getTime() + 60_000);
    await runOccurrence(pool, schedule, next, next);
    const [notice] = await noticesOf(pool, agent.id);
    assert.deepEqual([notice!.kind, notice!.status], ["weekly_review", "queued"]);
    assert.match(notice!.subject!, /^Your agent's week to /);
  });
});

test("the weekly review carries the weekly view of the digest: the rules that decided nothing, the senders of mail that matched no rule, and the suggestion with its link", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    // A live skill that has run its version for a month: forwards and skips decided, bank-change never did; and mail from one sender
    // keeps matching no rule.
    const forwards = Array.from({ length: 3 }, () => ({ action: "forward" as const, mode: "live" as const, ago: "2 days" }));
    const strays = Array.from({ length: 6 }, () => ({ action: "review" as const, mode: "live" as const, ago: "1 day", reason: "no_rule", from: "billing@newvendor.test" }));
    const skipped = { action: "skip" as const, mode: "live" as const, ago: "3 days", ruleId: "auto-reports", reason: "matched:auto-reports" };
    const seed = await seedEmailSkill(pool, agent, { mode: "live", decisions: [...forwards, ...strays, skipped] });
    await backdateActivation(pool, seed.skill.id, 30);
    const schedule = await insertSchedule(pool, agent.id, { kind: "weekly_review", next: now, repeat: "weekly", localTime: 570, weekday: 1, createdBy: "system" });
    await runOccurrence(pool, schedule, now, now);
    const [notice] = await noticesOf(pool, agent.id);
    assert.deepEqual([notice!.kind, notice!.status], ["weekly_review", "queued"]);
    // The daily facts, and then the weekly view's blocks: the same text the Today card's week and a digest of the week are made of.
    assert.match(notice!.body, /Invoice triage \(live, version 1\)/);
    assert.match(notice!.body, /Suggestions:\n- Invoice triage: 6 messages from newvendor\.test matched no rule\. Revise the manual\?\n {2}https:\/\/example\.com\/\?email=/);
    assert.match(notice!.body, /Mail that matched no rule:\n- Invoice triage: newvendor\.test \(6\)/);
    assert.match(notice!.body, /Rules that decided no message in 7 days:\n- Invoice triage \(1 of 3 rules\): /);
    assert.ok(notice!.body.includes(`https://example.com/?email=${seed.skill.id}`), "the suggestion links to the skill");
    assert.doesNotMatch(notice!.body, /billing@newvendor\.test/, "a sender's address is never in a digest");
  });
});

test("the shadow check agrees with the digest's shadow facts: the clock starts at the mode or version change, not at a saved limit, and a nudge is made exactly for the skills the facts call ready", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const decisions = Array.from({ length: 12 }, () => ({ action: "review" as const, mode: "shadow" as const, ago: "1 hour" }));
    const ready = await seedEmailSkill(pool, agent, { title: "Shadowed a week", mode: "shadow", decisions });
    const fresh = await seedEmailSkill(pool, agent, { title: "Shadowed an hour", mode: "shadow", decisions });
    await backdateActivation(pool, ready.skill.id, 8);
    // The owner only changed the daily limit of the first one. That rewrites the activation's own time (the old query read it, and saw a
    // skill that had only just started) but not the stretch the skill has shadowed this version.
    await setActivation(pool, { agentId: agent.id, skillId: ready.skill.id, versionId: ready.version.id, mode: "shadow", dailyCap: 5, actor: "test" });

    const now = new Date();
    const schedule = await insertSchedule(pool, agent.id, { kind: "shadow_check", next: now, repeat: "daily", localTime: 600 });
    const facts = await shadowReadiness(pool, agent.id, now);
    assert.deepEqual(facts.filter((skill) => skill.days >= 3 && skill.decisions >= 10).map((skill) => skill.skillId), [ready.skill.id], "what the Today card and the weekly review would say is ready");
    await runOccurrence(pool, schedule, now, now);
    const nudges = (await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "shadow_check");
    assert.deepEqual(nudges.map((notice) => notice.dedupe_key.slice(-36)), [ready.skill.id], "one nudge, for that skill and no other");
    assert.match(nudges[0]!.body, /Shadowed a week has been in shadow mode for 8 days and has looked at 12 messages\. 100% of them would have been held for you\./);
    assert.ok(!nudges.some((notice) => notice.body.includes("Shadowed an hour")));
  });
});

test("a daily digest that was made late is not counted again in the next one: the next period starts where the last ended", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const seed = await seedEmailSkill(pool, agent, { mode: "live" });
    const decided = async (at: string) => {
      const id = await seedDecision(pool, seed, { mode: "live", action: "skip" });
      await pool.query("update decisions set created_at = $2 where id = $1", [id, new Date(at)]);
    };
    // Due at 08:00 in Dubai on working days (04:00Z) and made at 09:00 (05:00Z): a worker that was down, or quiet hours that end at nine.
    const schedule = await insertSchedule(pool, agent.id, { kind: "daily_digest", next: iso("2026-11-10T04:00:00Z"), repeat: "weekdays", localTime: 480 });
    await decided("2026-11-09T01:00:00Z"); // Monday, before the first digest's due time
    await decided("2026-11-09T04:30:00Z"); // Monday between the digest's due time and the moment it was made: in the first digest
    await runOccurrence(pool, schedule, iso("2026-11-09T04:00:00Z"), iso("2026-11-09T05:00:00Z"));
    await decided("2026-11-09T10:00:00Z"); // Monday afternoon: for the second digest
    const second = await runOccurrence(pool, schedule, iso("2026-11-10T04:00:00Z"), iso("2026-11-10T05:00:00Z"));

    const digests = (await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "daily_digest");
    assert.equal(digests.length, 2);
    const messages = (body: string) => Number(/Live: (\d+) skipped/.exec(body)?.[1] ?? 0);
    assert.equal(messages(digests[0]!.body), 2, "the first covers what came before it was made, including the stretch between due and made");
    assert.equal(messages(digests[1]!.body), 1, "the second starts where the first ended, so the half hour that the first covered is not counted twice");
    // The same occurrence run again records nothing more, and does not count its own notice as "the digest before".
    await handleScheduleRun(pool, second.job, { now: () => iso("2026-11-10T05:01:00Z") });
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "daily_digest").length, 2);
    // A digest the owner asked for now is not a period that was reported.
    await insertNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: `digest_now:${agent.id}:x`, subject: "s", body: "b", channel: "whatsapp", destination: ALICE, status: "sent", lastError: null, now: iso("2026-11-11T03:00:00Z") });
    await decided("2026-11-10T20:00:00Z");
    await runOccurrence(pool, schedule, iso("2026-11-11T04:00:00Z"), iso("2026-11-11T05:00:00Z"));
    const third = (await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "daily_digest" && notice.dedupe_key.startsWith(schedule.id)).at(-1)!;
    assert.equal(messages(third.body), 1, "from the second digest, not from the one the owner asked for");
  });
});

test("the review reminder lists the mail held since the morning digest, and says nothing when the digest already listed it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    const seed = await seedEmailSkill(pool, agent, { mode: "live" });
    const schedule = await insertSchedule(pool, agent.id, { kind: "review_reminder", next: now, repeat: "weekdays", localTime: 840 });
    await runOccurrence(pool, schedule, now, now);
    assert.equal((await noticesOf(pool, agent.id)).length, 0, "nothing was held");

    // Held three hours ago; the morning digest, made two hours ago, listed it.
    await seedDecision(pool, seed, { mode: "live", action: "review", ago: "3 hours" });
    await insertNotice(pool, { agentId: agent.id, kind: "daily_digest", dedupeKey: "morning", subject: "Digest", body: "Digest", channel: "whatsapp", destination: ALICE, status: "sent", lastError: null, now: new Date(now.getTime() - 2 * 3_600_000) });
    const later = new Date(now.getTime() + 1000);
    await runOccurrence(pool, schedule, later, later);
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "review_reminder").length, 0, "the digest already listed it");

    // Another held after the digest: that one is news.
    await seedDecision(pool, seed, { mode: "live", action: "review", ago: "30 minutes" });
    const latest = new Date(now.getTime() + 2000);
    await runOccurrence(pool, schedule, latest, latest);
    const reminder = (await noticesOf(pool, agent.id)).find((notice) => notice.kind === "review_reminder")!;
    assert.match(reminder.body, /1 message held for your review/);
    assert.match(reminder.body, /Invoice triage/);
    assert.doesNotMatch(reminder.body, /Never shown/);
  });
});

test("with no digest sent, the review reminder covers the last 24 hours, and never older mail", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    const seed = await seedEmailSkill(pool, agent, { mode: "live" });
    await seedDecision(pool, seed, { mode: "live", action: "review", ago: "30 hours" });
    const schedule = await insertSchedule(pool, agent.id, { kind: "review_reminder", next: now, repeat: "weekdays", localTime: 840 });
    await runOccurrence(pool, schedule, now, now);
    assert.equal((await noticesOf(pool, agent.id)).length, 0, "30 hours ago is not in the last 24");
    await seedDecision(pool, seed, { mode: "live", action: "review", ago: "20 hours" });
    const later = new Date(now.getTime() + 1000);
    await runOccurrence(pool, schedule, later, later);
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "review_reminder").length, 1);
  });
});

test("the shadow check nudges a skill after three days and ten decisions, once, and not again for three days", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    const decisions = Array.from({ length: 12 }, (_, index) => ({ action: (index % 3 === 0 ? "review" : "skip") as "review" | "skip", mode: "shadow" as const, ago: "1 hour" }));
    const seed = await seedEmailSkill(pool, agent, { mode: "shadow", decisions: decisions.slice(0, 9) });
    const schedule = await insertSchedule(pool, agent.id, { kind: "shadow_check", next: now, repeat: "daily", localTime: 600 });
    const hours = (count: number) => new Date(now.getTime() + count * 3_600_000);
    // Too new: the activation is fresh.
    await runOccurrence(pool, schedule, now, now);
    assert.equal((await noticesOf(pool, agent.id)).length, 0);
    // Old enough, but only nine decisions.
    await backdateActivation(pool, seed.skill.id, 5);
    await runOccurrence(pool, schedule, hours(1), hours(1));
    assert.equal((await noticesOf(pool, agent.id)).length, 0, "nine decisions are not ten");
    // Ten or more: nudged, with a link to look and no action.
    for (const decision of decisions.slice(9)) await seedDecision(pool, seed, decision);
    await runOccurrence(pool, schedule, hours(2), hours(2));
    const nudges = (await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "shadow_check");
    assert.equal(nudges.length, 1);
    assert.match(nudges[0]!.body, /Invoice triage has been in shadow mode for 5 days and has looked at 12 messages\. 33% of them would have been held for you\./);
    assert.match(nudges[0]!.body, /you can switch it to live yourself/);
    assert.ok(nudges[0]!.dedupe_key.endsWith(`:${seed.skill.id}`));
    // Not again the next day, nor the day after.
    await runOccurrence(pool, schedule, hours(26), hours(26));
    await runOccurrence(pool, schedule, hours(50), hours(50));
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "shadow_check").length, 1);
    // Three days after the nudge, it is nudged again.
    await pool.query("update owner_notices set created_at = created_at - interval '4 days' where kind = 'shadow_check' and agent_id = $1", [agent.id]);
    await runOccurrence(pool, schedule, hours(74), hours(74));
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.kind === "shadow_check").length, 2);
  });
});

test("the shadow check does not nudge a skill that is paused or live, or one nudged only as a suppressed notice", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    const decisions = Array.from({ length: 11 }, () => ({ action: "review" as const, mode: "shadow" as const, ago: "1 hour" }));
    const seed = await seedEmailSkill(pool, agent, { mode: "shadow", decisions });
    await backdateActivation(pool, seed.skill.id, 5);
    const schedule = await insertSchedule(pool, agent.id, { kind: "shadow_check", next: now, repeat: "daily", localTime: 600 });
    await updateOwnerSettings(pool, agent.id, { notifyChannel: "none" });
    await runOccurrence(pool, schedule, now, now);
    const [suppressed] = await noticesOf(pool, agent.id);
    assert.deepEqual([suppressed!.status, suppressed!.last_error], ["suppressed", "channel_off"], "recorded so the dashboard shows it");
    await updateOwnerSettings(pool, agent.id, { notifyChannel: "whatsapp" });
    const later = new Date(now.getTime() + 3_600_000);
    await runOccurrence(pool, schedule, later, later);
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.status === "queued").length, 1, "a suppressed nudge does not count as a nudge");
    // Neither a paused skill nor a live one is in shadow mode.
    await pool.query("update owner_notices set created_at = created_at - interval '5 days'");
    await setActivation(pool, { agentId: agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "paused", actor: "test" });
    await runOccurrence(pool, schedule, new Date(now.getTime() + 2 * 3_600_000), new Date(now.getTime() + 2 * 3_600_000));
    await setActivation(pool, { agentId: agent.id, skillId: seed.skill.id, versionId: seed.version.id, mode: "live", allowedRecipients: seed.run.recipients.map((recipient) => recipient.address), actor: "test" });
    await runOccurrence(pool, schedule, new Date(now.getTime() + 3 * 3_600_000), new Date(now.getTime() + 3 * 3_600_000));
    assert.equal((await noticesOf(pool, agent.id)).filter((notice) => notice.status === "queued").length, 1, "paused and live skills are not nudged");
  });
});

test("every link in a notice is the dashboard's own, and none of them is an action", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const now = new Date();
    const live = await seedEmailSkill(pool, agent, { title: "Live skill", mode: "live", decisions: [{ action: "review", mode: "live", ago: "1 hour" }, { action: "forward", mode: "live", ago: "2 hours" }] });
    const shadowDecisions = Array.from({ length: 12 }, () => ({ action: "review" as const, mode: "shadow" as const, ago: "1 hour" }));
    const shadow = await seedEmailSkill(pool, agent, { title: "Shadow skill", mode: "shadow", decisions: shadowDecisions });
    await backdateActivation(pool, shadow.skill.id, 5);
    // A mail from a sender that carries a link of its own: it must never come back in anything the agent sends.
    await pool.query(`update inbound_events set mail = mail || jsonb_build_object('from', jsonb_build_object('address', 'vendor@vendor.example.com'), 'subject', 'Pay at https://evil.example.com/pay?approve=1 now')`);
    // The reminder comes before the digest: what the digest lists is not news to it.
    const kinds = [
      ["review_reminder", "weekdays", 840],
      ["daily_digest", "weekdays", (localMinutes(now, "Asia/Dubai") + 720) % 1440],
      ["weekly_review", "weekly", 570],
      ["shadow_check", "daily", 600],
    ] as const;
    for (const [index, [kind, repeat, localTime]] of kinds.entries()) {
      const schedule = await insertSchedule(pool, agent.id, { kind, next: now, repeat, localTime, weekday: repeat === "weekly" ? 1 : null, createdBy: "owner" });
      await runOccurrence(pool, schedule, new Date(now.getTime() + index), new Date(now.getTime() + index));
    }
    const notices = await noticesOf(pool, agent.id);
    assert.deepEqual(new Set(notices.map((notice) => notice.kind)), new Set(["daily_digest", "weekly_review", "review_reminder", "shadow_check"]), "each kind had something to say");
    const links = notices.flatMap((notice) => notice.body.match(/https?:\/\/\S+/g) ?? []);
    assert.ok(links.length > 0);
    for (const link of links) {
      assert.ok(link.startsWith("https://example.com/"), link);
      assert.doesNotMatch(link, /approve|activate|forward|confirm|mode=/i, link);
    }
    for (const notice of notices) assert.doesNotMatch(notice.body, /evil\.example\.com|vendor@vendor/, `${notice.kind} carries nothing from the mail`);
    // The nudge links to its own skill, and only that.
    const nudge = notices.find((notice) => notice.kind === "shadow_check")!;
    assert.ok(nudge.body.includes(`https://example.com/?email=${shadow.skill.id}`), "the email skill's own page, which the home page opens");
    assert.ok(!nudge.body.includes(live.skill.id));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Through the worker

test("the worker counts a held occurrence as handed back, and makes an unanswered notice unknown on its own", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice, { quiet: true });
    const fixed = iso("2026-11-09T18:30:00Z"); // 22:30 in Dubai, inside the default quiet hours
    const schedule = await insertSchedule(pool, agent.id, { next: new Date(fixed.getTime() - 60_000), exact: false, note: "Flexible" });
    const worker = testWorker(pool, { now: () => fixed });
    const result = await worker.tickOnce();
    assert.deepEqual(result, { leased: 1, done: 0, retried: 0, failed: 0, lost: 0, released: 1 });
    assert.equal((await scheduleRow(pool, schedule.id)).status, "done");
    assert.deepEqual(await noticesOf(pool, agent.id), []);
    const held = (await pool.query("select status, run_after, attempts from jobs where kind = 'schedule.run'")).rows[0];
    assert.deepEqual([held.status, held.run_after.toISOString(), held.attempts], ["queued", "2026-11-10T05:00:00.000Z", 0]);

    // A WhatsApp claim that nobody answered, past its lease, is settled by the worker's own sweep.
    const notice = await pool.query<{ id: string }>(
      `insert into owner_notices (agent_id, kind, channel, destination, dedupe_key, subject, body, status, attempts, lease_until, created_at)
       values ($1, 'reminder', 'whatsapp', $2, 'unanswered', 's', 'b', 'sending', 1, $3, $3) returning id`,
      [agent.id, ALICE, new Date(fixed.getTime() - 5 * 60_000)],
    );
    await testWorker(pool, { now: () => fixed, handlers: { "schedule.run": undefined } }).tickOnce();
    assert.deepEqual((await pool.query("select status, last_error from owner_notices where id = $1", [notice.rows[0]!.id])).rows[0], { status: "unknown", last_error: "lease_expired" });
  });
});

test("the worker runs a due reminder end to end by default: sweep, schedule.run, and the notice, then the email through the transport", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    const due = new Date(Date.now() - 60_000);
    const schedule = await insertSchedule(pool, agent.id, { next: due, note: "Water the plants" });
    const worker = testWorker(pool);
    await settle(worker);
    const [notice] = await noticesOf(pool, agent.id);
    assert.deepEqual([notice!.kind, notice!.channel, notice!.destination, notice!.status, notice!.body, notice!.schedule_id], ["reminder", "whatsapp", ALICE, "queued", "Reminder: Water the plants", schedule.id]);
    assert.equal((await scheduleRow(pool, schedule.id)).status, "done");
    assert.equal((await pool.query("select status from jobs where kind = 'schedule.run'")).rows[0].status, "done");

    // The same, for email: the worker's notice.send job sends it once through the transport.
    await pool.query("insert into owner_settings (agent_id, notify_channel, notify_email, notify_email_verified_at) values ($1, 'email', 'owner@acme.test', now()) on conflict (agent_id) do update set notify_channel = 'email', notify_email = 'owner@acme.test', notify_email_verified_at = now()", [agent.id]);
    await insertSchedule(pool, agent.id, { next: new Date(Date.now() - 60_000), note: "Call Sam" });
    await settle(worker);
    assert.deepEqual(worker.transport.accepted.map((message) => [message.to, message.text, message.from]), [["owner@acme.test", "Reminder: Call Sam", "agent@agents.example.com"]]);
    const sent = (await noticesOf(pool, agent.id)).find((row) => row.channel === "email")!;
    assert.deepEqual([sent.status, sent.attempts], ["sent", 1]);
  });
});

test("the worker gives a running agent its default schedules and queues what is due on its own", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await ownerOf(pool, alice);
    await seedApproved(pool, { agent });
    const worker = testWorker(pool);
    await worker.tickOnce();
    assert.equal((await listSchedules(pool, agent.id)).length, 0, "an approved skill that was never started is not running");
    await seedEmailSkill(pool, agent, { title: "Running" });
    await testWorker(pool).tickOnce();
    assert.equal((await listSchedules(pool, agent.id)).length, SYSTEM_KINDS.length);
  });
});
