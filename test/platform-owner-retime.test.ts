// A change of the owner's time zone re-times their repeating schedules (lib/platform/owner/retime.ts, called by the profile in the
// transaction that changes the zone): "09:00 every working day" stays 09:00, in the new zone, from the next occurrence on, instead
// of keeping the instant that was worked out for the old one until it has run once.
import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import type { PersonalAgent } from "../lib/platform/agents";
import { forgetEverything } from "../lib/platform/owner/forget";
import { clearProfileField, setProfileField, updateOwnerSettings, updateProfileFromDashboard } from "../lib/platform/owner/profile";
import { retimeSchedules } from "../lib/platform/owner/retime";
import { ensureDefaultSchedules, listSchedules } from "../lib/platform/owner/schedules";
import { isWeekend, localMinutes, localParts, zoneFor } from "../lib/platform/owner/time";
import { recordOwnerTurn } from "../lib/platform/owner/turns";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";
import { insertSchedule } from "./helpers/platform-updates";
import { seedEmailSkill } from "./helpers/whatsapp-platform";

const skip = !testDatabaseUrl();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** An agent whose owner is in `zone`, with a skill running (so it has its four system schedules). */
async function runningAgent(pool: pg.Pool, zone: string): Promise<PersonalAgent> {
  const agent = await newAgent(pool);
  await updateProfileFromDashboard(pool, agent.id, { timezone: zone });
  await seedEmailSkill(pool, agent, { mode: "shadow" });
  await ensureDefaultSchedules(pool, agent.id);
  return agent;
}

const rows = async (pool: pg.Pool, agentId: string) =>
  new Map((await pool.query<{ id: string; kind: string; next_run_at: Date | null; updated_at: Date }>("select id, kind, next_run_at, updated_at from agent_schedules where agent_id = $1", [agentId])).rows.map((row) => [row.id, row] as const));

const wall = (at: Date | null, zone: string) => {
  assert.ok(at, "has a next run");
  const parts = localParts(at, zone);
  return `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
};

test("changing the time zone on the dashboard moves every repeating schedule to its wall time in the new zone, and leaves one-offs, paused, done and due ones alone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await runningAgent(pool, "Asia/Dubai");
    const bystander = await runningAgent(pool, "Asia/Dubai");
    const at = (hours: number) => new Date(Date.now() + hours * HOUR);
    const daily = await insertSchedule(pool, agent.id, { kind: "reminder", repeat: "daily", localTime: 17 * 60, next: at(3), note: "Stand up" });
    const oneOff = await insertSchedule(pool, agent.id, { kind: "reminder", next: at(5), note: "Call Sam" });
    const done = await insertSchedule(pool, agent.id, { kind: "reminder", status: "done", next: null, note: "Said already" });
    const due = await insertSchedule(pool, agent.id, { kind: "reminder", repeat: "daily", localTime: 9 * 60, next: at(-1), note: "Due now" });
    const before = await rows(pool, agent.id);
    const bystanderBefore = await rows(pool, bystander.id);
    const digest = [...before.values()].find((row) => row.kind === "daily_digest")!;
    assert.equal(wall(digest.next_run_at, "Asia/Dubai"), "09:00", "worked out in Dubai");
    // The owner pauses one of the system schedules: they chose that, and a zone change does not turn it back on.
    const paused = [...before.values()].find((row) => row.kind === "shadow_check")!;
    await pool.query("update agent_schedules set status = 'paused' where id = $1", [paused.id]);

    await updateProfileFromDashboard(pool, agent.id, { timezone: "Europe/London" });
    const after = await rows(pool, agent.id);
    const now = Date.now();
    const byKind = (kind: string) => [...after.values()].find((row) => row.kind === kind && row.id !== daily.id && row.id !== oneOff.id && row.id !== done.id && row.id !== due.id)!;
    assert.equal(wall(byKind("daily_digest").next_run_at, "Europe/London"), "09:00", "the daily digest is 09:00 for them now");
    assert.equal(wall(byKind("weekly_review").next_run_at, "Europe/London"), "09:30");
    assert.equal(wall(byKind("review_reminder").next_run_at, "Europe/London"), "14:00");
    assert.equal(wall(after.get(daily.id)!.next_run_at, "Europe/London"), "17:00", "a series reminder the owner asked for follows them too");
    for (const id of [byKind("daily_digest").id, byKind("weekly_review").id, byKind("review_reminder").id, daily.id]) {
      const next = after.get(id)!.next_run_at!.getTime();
      assert.ok(next > now && next <= now + 8 * DAY, "the next occurrence, not one in the past or a week away");
      assert.notEqual(next, before.get(id)!.next_run_at!.getTime(), "an instant of the old zone is not kept");
    }
    // Left as they were.
    for (const id of [oneOff.id, done.id, due.id, paused.id]) assert.equal(after.get(id)!.next_run_at?.getTime() ?? null, before.get(id)!.next_run_at?.getTime() ?? null, `${id} unchanged`);
    // Another agent's schedules never move.
    const bystanderAfter = await rows(pool, bystander.id);
    for (const [id, row] of bystanderBefore) assert.equal(bystanderAfter.get(id)!.next_run_at?.getTime(), row.next_run_at?.getTime(), "the other owner's schedule");
    assert.equal(wall([...bystanderAfter.values()].find((row) => row.kind === "daily_digest")!.next_run_at, "Asia/Dubai"), "09:00");
    // The schedules the owner sees agree.
    assert.equal(wall((await listSchedules(pool, agent.id)).find((schedule) => schedule.kind === "daily_digest")!.nextRunAt, "Europe/London"), "09:00");
  });
});

test("a zone set by a memory review, cleared, or given as the same zone again re-times only when the zone really changes", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await runningAgent(pool, "Asia/Dubai");
    const digest = async () => (await pool.query<{ next_run_at: Date; updated_at: Date }>("select next_run_at, updated_at from agent_schedules where agent_id = $1 and kind = 'daily_digest'", [agent.id])).rows[0]!;
    const initial = await digest();

    // The same zone, written again and in another case: nothing is touched.
    await updateProfileFromDashboard(pool, agent.id, { timezone: "asia/dubai" });
    await setProfileField(pool, { agentId: agent.id, key: "timezone", value: "Asia/Dubai", source: "dashboard" });
    assert.deepEqual(await digest(), initial);

    // A value from a review, from words the owner said: the same re-timing.
    const turn = await recordOwnerTurn(pool, { agentId: agent.id, channel: "whatsapp", kind: "message", ownerText: "I moved to London last month" });
    await setProfileField(pool, { agentId: agent.id, key: "timezone", value: "Europe/London", source: "review", turnId: turn.id });
    const london = await digest();
    assert.equal(wall(london.next_run_at, "Europe/London"), "09:00");
    assert.notEqual(london.next_run_at.getTime(), initial.next_run_at.getTime());

    // Cleared: they are read in the deployment's default zone again, and the schedules follow.
    assert.equal(await clearProfileField(pool, agent.id, "timezone"), true);
    const fallback = zoneFor(undefined);
    assert.equal(wall((await digest()).next_run_at, fallback), "09:00");
    assert.equal(await clearProfileField(pool, agent.id, "timezone"), false, "nothing to clear the second time");
    // Clearing from the dashboard form is the same.
    await updateProfileFromDashboard(pool, agent.id, { timezone: "Europe/London" });
    assert.equal(wall((await digest()).next_run_at, "Europe/London"), "09:00");
    await updateProfileFromDashboard(pool, agent.id, { timezone: null });
    assert.equal(wall((await digest()).next_run_at, fallback), "09:00");

    // Another profile value changes no schedule.
    const settled = await digest();
    await updateProfileFromDashboard(pool, agent.id, { role: "CFO" });
    assert.deepEqual(await digest(), settled);
  });
});

test("changing the weekend moves the weekdays schedules and the weekly review off the days that are now the weekend, and only then", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const zone = "Asia/Dubai";
    const agent = await runningAgent(pool, zone);
    const bystander = await runningAgent(pool, zone);
    const next = async (id: string, kind: string) => (await pool.query<{ next_run_at: Date; updated_at: Date }>("select next_run_at, updated_at from agent_schedules where agent_id = $1 and kind = $2", [id, kind])).rows[0]!;
    const KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
    const before = { digest: await next(agent.id, "daily_digest"), reminder: await next(agent.id, "review_reminder"), weekly: await next(agent.id, "weekly_review") };
    const bystanderBefore = await next(bystander.id, "daily_digest");

    // The owner makes the day their digest and reminder were due on, and the weekly review's day, their weekend (the clock does not decide
    // which day that is: it is read from the stored times).
    const dayOf = (at: Date) => KEYS[localParts(at, zone).weekday]!;
    const weekend = [...new Set([dayOf(before.digest.next_run_at), dayOf(before.reminder.next_run_at), dayOf(before.weekly.next_run_at)])];
    await updateOwnerSettings(pool, agent.id, { weekend });
    const after = { digest: await next(agent.id, "daily_digest"), reminder: await next(agent.id, "review_reminder"), weekly: await next(agent.id, "weekly_review") };
    for (const kind of ["digest", "reminder", "weekly"] as const) {
      const at = after[kind].next_run_at;
      assert.ok(!isWeekend(at, zone, weekend), `${kind} is not on a weekend day any more`);
      assert.ok(at.getTime() > Date.now(), `${kind} is still ahead`);
      assert.notEqual(at.getTime(), before[kind].next_run_at.getTime(), `${kind} moved`);
    }
    assert.equal(wall(after.digest.next_run_at, zone), "09:00");
    assert.equal(wall(after.reminder.next_run_at, zone), "14:00");
    assert.equal(wall(after.weekly.next_run_at, zone), "09:30");
    // Another owner's schedules never move.
    assert.equal((await next(bystander.id, "daily_digest")).next_run_at.getTime(), bystanderBefore.next_run_at.getTime());

    // Nothing else about the settings moves a schedule, and neither does the same weekend written again or in another order.
    const settled = await next(agent.id, "daily_digest");
    await updateOwnerSettings(pool, agent.id, { dailyCap: 3, quietStart: 22 * 60 });
    await updateOwnerSettings(pool, agent.id, { weekend: [...weekend].reverse() });
    assert.deepEqual(await next(agent.id, "daily_digest"), settled);
    // A weekend that leaves the next day alone moves nothing either.
    const free = KEYS.find((key) => !weekend.includes(key) && key !== dayOf(settled.next_run_at))!;
    await updateOwnerSettings(pool, agent.id, { weekend: [...weekend, free] });
    assert.deepEqual((await next(agent.id, "daily_digest")).next_run_at, settled.next_run_at, "a day that was not next does not move the next one");
  });
});

test("the weekend and the re-timing are one transaction: when a schedule cannot be moved, the weekend stays as it was", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await runningAgent(pool, "Asia/Dubai");
    const before = (await pool.query("select weekend from owner_settings where agent_id = $1", [agent.id])).rows;
    const digest = (await pool.query<{ next_run_at: Date }>("select next_run_at from agent_schedules where agent_id = $1 and kind = 'daily_digest'", [agent.id])).rows[0]!.next_run_at;
    const KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
    await pool.query("create function refuse_schedule_update() returns trigger language plpgsql as $$ begin raise exception 'no schedule updates' using errcode = 'P0001'; end $$");
    await pool.query("create trigger refuse_schedule_update before update on agent_schedules for each row execute function refuse_schedule_update()");
    await assert.rejects(updateOwnerSettings(pool, agent.id, { weekend: [KEYS[localParts(digest, "Asia/Dubai").weekday]!] }), /no schedule updates/);
    assert.deepEqual((await pool.query("select weekend from owner_settings where agent_id = $1", [agent.id])).rows, before);
  });
});

test("forgetting everything takes the owner's zone with the profile, and the schedules follow to the default zone", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await runningAgent(pool, "America/New_York");
    const digest = async () => (await pool.query<{ next_run_at: Date }>("select next_run_at from agent_schedules where agent_id = $1 and kind = 'daily_digest'", [agent.id])).rows[0]!.next_run_at;
    assert.equal(wall(await digest(), "America/New_York"), "09:00");
    await forgetEverything(pool, agent.id, `owner:${agent.ownerId}`);
    assert.equal(wall(await digest(), zoneFor(undefined)), "09:00");
  });
});

test("the zone and the re-timing are one transaction: when a schedule cannot be moved, the zone stays as it was", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await runningAgent(pool, "Asia/Dubai");
    const before = await pool.query("select key, value from owner_profile_fields where agent_id = $1 and key = 'timezone'", [agent.id]);
    await pool.query("create function refuse_schedule_update() returns trigger language plpgsql as $$ begin raise exception 'no schedule updates' using errcode = 'P0001'; end $$");
    await pool.query("create trigger refuse_schedule_update before update on agent_schedules for each row execute function refuse_schedule_update()");
    await assert.rejects(updateProfileFromDashboard(pool, agent.id, { timezone: "Europe/London" }), /no schedule updates/);
    await assert.rejects(setProfileField(pool, { agentId: agent.id, key: "timezone", value: "Europe/London", source: "dashboard" }), /no schedule updates/);
    assert.deepEqual((await pool.query("select key, value from owner_profile_fields where agent_id = $1 and key = 'timezone'", [agent.id])).rows, before.rows, "the zone is not changed without its schedules");
    // A write that moves nothing is not affected by the trigger.
    await pool.query("drop trigger refuse_schedule_update on agent_schedules");
    await updateProfileFromDashboard(pool, agent.id, { timezone: "Europe/London" });
    assert.equal((await pool.query("select value from owner_profile_fields where agent_id = $1 and key = 'timezone'", [agent.id])).rows[0].value, "Europe/London");
  });
});

test("retimeSchedules works from the clock it is given, scoped to the agent, and a schedule that is already right is not rewritten", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await runningAgent(pool, "Asia/Dubai");
    // A clock a little ahead of the real one: what is due at or before it (a schedule that is waiting to be swept) is left for the sweep.
    const now = new Date(Date.now() + 60_000);
    const weekend = ["sat", "sun"] as const;
    const moved = await retimeSchedules(pool, { agentId: agent.id, zone: "Asia/Tokyo", weekend: [...weekend], now });
    assert.equal(moved, 4, "the four system schedules");
    for (const row of (await pool.query<{ kind: string; next_run_at: Date }>("select kind, next_run_at from agent_schedules where agent_id = $1", [agent.id])).rows) {
      assert.ok(row.next_run_at.getTime() > now.getTime(), `${row.kind} is after the clock it was given`);
    }
    assert.equal(await retimeSchedules(pool, { agentId: agent.id, zone: "Asia/Tokyo", weekend: [...weekend], now }), 0, "already right");
    assert.equal(await retimeSchedules(pool, { agentId: (await newAgent(pool)).id, zone: "Asia/Tokyo", weekend: [...weekend], now }), 0, "another agent has none");
    assert.equal(localMinutes(new Date((await pool.query("select next_run_at from agent_schedules where agent_id = $1 and kind = 'daily_digest'", [agent.id])).rows[0].next_run_at), "Asia/Tokyo"), 9 * 60);
  });
});
