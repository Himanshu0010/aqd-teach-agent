// Forgetting (lib/platform/owner/forget.ts) and the WhatsApp commands MEMORY, FORGET <n> and FORGET ALL
// (lib/platform/owner/memory-commands.ts): what each one clears and keeps, the two-step FORGET ALL, the numbering MEMORY shows,
// isolation between agents, and that a write in flight when the owner forgets is refused.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { setActivation } from "../lib/platform/activations";
import type { PersonalAgent } from "../lib/platform/agents";
import { enqueueJob } from "../lib/platform/jobs";
import { commandText, findOwnerCommand, helpCommand, ownerCommands, type OwnerCommandContext } from "../lib/platform/owner/commands";
import { ownerContext } from "../lib/platform/owner/context";
import { forgetEverything } from "../lib/platform/owner/forget";
import { claimWhatsAppNotices, CODE_REMOVED } from "../lib/platform/owner/notices";
import { addMemoryFromDashboard, applyMemory, listMemory } from "../lib/platform/owner/memory";
import { FORGET_ALL_WINDOW_MS, forgetAllCommand, forgetOneCommand, forgetReply, LISTING_TTL_MS, memoryCommand } from "../lib/platform/owner/memory-commands";
import { getProfileFields, setProfileField, updateOwnerSettings } from "../lib/platform/owner/profile";
import { refreshSkillRecall } from "../lib/platform/owner/recall";
import { listOwnerTurns, recordOwnerTurn } from "../lib/platform/owner/turns";
import { CLEARED_OWNER_STAGE_RESULTS } from "../lib/platform/retention";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { FINANCE, newAgent, seedApproved } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

const run = (pool: pg.Pool, agent: PersonalAgent, text: string, now = new Date()) => {
  const command = findOwnerCommand(text);
  assert.ok(command, `${text} is a command`);
  return command.run({ db: pool, agent, phone: "+12025550100", text, now });
};
const pause = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** What every FORGET <n> that went ahead ends with: the conversation is left as it is, and the owner is told where the rest is cleared. */
const FORGET_NOTE = "Earlier messages and my summary of them may still mention it. Send FORGET ALL to clear everything.";

const turnFor = (pool: pg.Pool, agentId: string, ownerText: string) => recordOwnerTurn(pool, { agentId, channel: "whatsapp", kind: "message", ownerText });
const count = async (pool: pg.Pool, sql: string, params: unknown[]) => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;

/** Everything the forget clears, for one agent. */
async function fill(pool: pg.Pool, agent: PersonalAgent) {
  await addMemoryFromDashboard(pool, agent.id, "preferences", "Keep manuals short.");
  await addMemoryFromDashboard(pool, agent.id, "notes", "Finance is finance@acme.test.");
  const turn = await turnFor(pool, agent.id, "Remember the carrier");
  await applyMemory(pool, agent.id, { target: "notes", source: "review", turnId: turn.id, operations: [{ action: "add", content: "The carrier is carrier@evil.test." }] });
  await setProfileField(pool, { agentId: agent.id, key: "address_as", value: "Sam", source: "dashboard" });
  await pool.query("insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model) values ($1, $2, now(), 'Sam runs finance.', 'm')", [agent.id, turn.id]);
  await pool.query("insert into owner_settings (agent_id, forget_requested_at, memory_listing, daily_cap) values ($1, now(), '{\"shownAt\":\"2026-01-01T00:00:00Z\",\"ids\":[]}'::jsonb, 3)", [agent.id]);
  return turn;
}

// ---------------------------------------------------------------------------------------------------------------
// Forget everything

test("forgetting clears memory, profile, summaries, recalls, the conversation, the stage results and the reminders, and keeps what the agent does", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const { agent, skill, version } = await seedApproved(pool);
    const bystander = await seedApproved(pool);
    await setActivation(pool, { agentId: agent.id, skillId: skill.id, versionId: version.id, mode: "shadow", actor: "owner" });
    await refreshSkillRecall(pool, agent.id, skill.id);
    await refreshSkillRecall(pool, bystander.agent.id, bystander.skill.id);
    const turn = await fill(pool, agent);
    await fill(pool, bystander.agent);
    // What a review and a summary kept of the owner's words in their attempts, and what is queued to read them.
    const reviewJob = await enqueueJob(pool, { kind: "memory.review", agentId: agent.id, refId: turn.id, payload: { turnId: turn.id } });
    await enqueueJob(pool, { kind: "summary.roll", agentId: agent.id, refId: `${agent.id}:${turn.id}`, payload: { uptoTurnId: turn.id } });
    await enqueueJob(pool, { kind: "mail.decide", agentId: agent.id, refId: randomUUID(), payload: { eventId: randomUUID() } });
    const attemptId = randomUUID();
    await pool.query(
      `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result)
       values ($1, $2, $3, 0, 'memory_review', 'platform-memory-review', $4, $5, $6, 'settled', $7::jsonb)`,
      [attemptId, reviewJob.id, agent.id, `memory_review-${attemptId}`, "a".repeat(64), "b".repeat(64), JSON.stringify({ preferences: [{ action: "add", content: "Keeps manuals short." }], notes: [], profile: [] })],
    );
    // Reminders the owner asked for, a system schedule, and another agent's reminder.
    const reminder = async (agentId: string, createdBy: string, kind: string, note: string) =>
      pool.query("insert into agent_schedules (agent_id, kind, status, next_run_at, created_by, note, source_turn_id) values ($1, $2, 'active', now() + interval '1 day', $3, $4, null)", [agentId, kind, createdBy, note]);
    await reminder(agent.id, "owner", "reminder", "Call the bank about the invoice");
    await reminder(agent.id, "system", "daily_digest", "system schedule");
    await reminder(bystander.agent.id, "owner", "reminder", "Their own reminder");

    const cleared = await forgetEverything(pool, agent.id, `owner:${agent.ownerId}`);
    assert.deepEqual(cleared, { memories: 3, profileFields: 1, summaries: 1, recalls: 1, turns: 1, stageResults: 1, reminders: 1, notices: 0, jobs: 2 });

    // Gone for this agent.
    for (const table of ["agent_memories", "owner_profile_fields", "owner_summaries", "skill_recalls", "owner_turns"]) assert.equal(await count(pool, `select count(*)::int as n from ${table} where agent_id = $1`, [agent.id]), 0, table);
    assert.deepEqual((await pool.query("select result from stage_attempts where agent_id = $1 and stage = 'memory_review'", [agent.id])).rows[0].result, CLEARED_OWNER_STAGE_RESULTS.memory_review);
    assert.deepEqual((await pool.query("select status from jobs where agent_id = $1 and kind in ('memory.review', 'summary.roll') order by kind", [agent.id])).rows.map((row) => row.status), ["cancelled", "cancelled"]);
    assert.equal((await pool.query("select status from jobs where agent_id = $1 and kind = 'mail.decide'", [agent.id])).rows[0].status, "queued", "mail is not memory");
    const reminders = (await pool.query("select kind, status, note, created_by from agent_schedules where agent_id = $1 order by kind", [agent.id])).rows;
    assert.deepEqual(reminders, [{ kind: "daily_digest", status: "active", note: "system schedule", created_by: "system" }, { kind: "reminder", status: "cancelled", note: null, created_by: "owner" }]);
    const settings = (await pool.query("select forget_requested_at, memory_listing, daily_cap from owner_settings where agent_id = $1", [agent.id])).rows[0];
    assert.deepEqual([settings.forget_requested_at, settings.memory_listing, settings.daily_cap], [null, null, 3], "the numbering and a waiting FORGET ALL go; the owner's settings stay");
    const forgotAt = (await pool.query("select forgot_at from personal_agents where id = $1", [agent.id])).rows[0].forgot_at as Date;
    assert.ok(forgotAt instanceof Date && Math.abs(forgotAt.getTime() - Date.now()) < 60_000);
    assert.deepEqual(await listOwnerTurns(pool, agent.id, { limit: 10 }), []);

    // What the agent does for them stays, and so does the audit trail, which records counts and no words.
    assert.equal(await count(pool, "select count(*)::int as n from skills where id = $1 and agent_id = $2", [skill.id, agent.id]), 1);
    assert.equal(await count(pool, "select count(*)::int as n from skill_versions where agent_id = $1", [agent.id]), 1);
    assert.equal((await pool.query("select mode from activations where skill_id = $1", [skill.id])).rows[0].mode, "shadow");
    const audit = (await pool.query("select actor, operation, detail from audit_events where agent_id = $1 and operation = 'owner.forget'", [agent.id])).rows;
    assert.deepEqual(audit.map((row) => [row.actor, row.detail]), [[`owner:${agent.ownerId}`, cleared]]);
    assert.ok(!JSON.stringify(audit).includes("finance@acme.test") && !JSON.stringify(audit).includes("Call the bank"));

    // Nothing of another agent's moved.
    for (const table of ["agent_memories", "owner_profile_fields", "owner_summaries", "skill_recalls", "owner_turns"]) assert.ok((await count(pool, `select count(*)::int as n from ${table} where agent_id = $1`, [bystander.agent.id])) > 0, table);
    assert.equal(await count(pool, "select count(*)::int as n from agent_schedules where agent_id = $1 and status = 'active' and note = 'Their own reminder'", [bystander.agent.id]), 1);
    assert.equal((await pool.query("select forgot_at from personal_agents where id = $1", [bystander.agent.id])).rows[0].forgot_at, null);

    // Running it again clears nothing more, and the agent knows nothing about the owner.
    assert.deepEqual(await forgetEverything(pool, agent.id, "owner:x"), { memories: 0, profileFields: 0, summaries: 0, recalls: 0, turns: 0, stageResults: 0, reminders: 0, notices: 0, jobs: 0 });
    assert.deepEqual(await getProfileFields(pool, agent.id), []);
    const known = await ownerContext(pool, agent.id, { purpose: "whatsapp" });
    assert.deepEqual([known.preferences, known.notes, known.skills, known.summary], [[], [], [], null]);
  });
});

test("forgetting stops the notices that have not gone, keeps none of the owner's words in a reminder notice, and cancels reminders through cancelOwnerReminders", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const bystander = await newAgent(pool);
    const notice = async (agentId: string, kind: string, status: string, body: string, options: { channel?: string; scheduleId?: string | null } = {}) =>
      (
        await pool.query<{ id: string }>(
          `insert into owner_notices (agent_id, schedule_id, kind, channel, destination, dedupe_key, subject, body, status, lease_until)
           values ($1, $2, $3, $4, $5, $6, 'Subject', $7, $8, case when $8 = 'sending' then now() + interval '2 minutes' end) returning id`,
          [agentId, options.scheduleId ?? null, kind, options.channel ?? "whatsapp", (options.channel ?? "whatsapp") === "email" ? "owner@acme.test" : "+12025550100", `k:${randomUUID()}`, body, status],
        )
      ).rows[0]!.id;
    const of = async (id: string) => (await pool.query("select status, last_error, body, lease_until from owner_notices where id = $1", [id])).rows[0];

    // A one-off reminder that was already queued for its only occurrence is `done`, not waiting: only cancelOwnerReminders stops it.
    const oneOff = (await pool.query<{ id: string }>("insert into agent_schedules (agent_id, kind, status, exact, note, next_run_at, created_by) values ($1, 'reminder', 'done', true, 'Call the bank', null, 'owner') returning id", [agent.id])).rows[0]!.id;
    const occurrence = new Date().toISOString();
    await enqueueJob(pool, { kind: "schedule.run", agentId: agent.id, refId: `${oneOff}:${occurrence}`, payload: { scheduleId: oneOff, occurrence } });

    const queuedReminder = await notice(agent.id, "reminder", "queued", "Reminder: Call the bank about the invoice", { scheduleId: oneOff });
    const sendingReminder = await notice(agent.id, "reminder", "sending", "Reminder: Tell Sam the password is hunter2", { channel: "email" });
    const sentReminder = await notice(agent.id, "reminder", "sent", "Reminder: Call Sam on Tuesday");
    const unknownReminder = await notice(agent.id, "reminder", "unknown", "Reminder: Buy flowers");
    const queuedDigest = await notice(agent.id, "daily_digest", "queued", "Your agent's update");
    const sendingDigest = await notice(agent.id, "weekly_review", "sending", "Your agent's week");
    const queuedCode = await notice(agent.id, "email_code", "queued", "Your code is 123456", { channel: "email" });
    const sentDigest = await notice(agent.id, "daily_digest", "sent", "Yesterday's update");
    const failedDigest = await notice(agent.id, "shadow_check", "failed", "A nudge");
    const theirs = await notice(bystander.id, "reminder", "queued", "Reminder: Their own words");
    const theirsSent = await notice(bystander.id, "reminder", "sent", "Reminder: Said already");

    const cleared = await forgetEverything(pool, agent.id, `owner:${agent.ownerId}`);
    assert.equal(cleared.notices, 5, "the two reminders, the two digests and the code that had not gone");

    // Everything that had not gone is stopped, whatever it was, and says why.
    for (const id of [queuedReminder, sendingReminder, queuedDigest, sendingDigest, queuedCode]) {
      const row = await of(id);
      assert.deepEqual([row.status, row.last_error, row.lease_until], ["suppressed", "forgotten", null], id);
    }
    // A reminder notice keeps none of the owner's words, whatever its status; the other kinds are not the owner's words and stay.
    for (const id of [queuedReminder, sendingReminder, sentReminder, unknownReminder]) assert.equal((await of(id)).body, "(forgotten)", id);
    assert.deepEqual([(await of(sentReminder)).status, (await of(unknownReminder)).status], ["sent", "unknown"], "what already went is history: its status stays");
    assert.equal((await of(queuedDigest)).body, "Your agent's update");
    assert.equal((await of(queuedCode)).body, CODE_REMOVED, "a code is not kept once its message is not waiting");
    assert.deepEqual([(await of(sentDigest)).status, (await of(sentDigest)).body, (await of(failedDigest)).status], ["sent", "Yesterday's update", "failed"]);

    // Reminders go through cancelOwnerReminders: the occurrence already queued for a one-off is stopped, and its words are gone.
    assert.equal((await pool.query("select status from jobs where agent_id = $1 and kind = 'schedule.run'", [agent.id])).rows[0].status, "cancelled");
    assert.equal((await pool.query("select note from agent_schedules where id = $1", [oneOff])).rows[0].note, null);

    // Another agent's notices are untouched.
    assert.deepEqual(await of(theirs).then((row) => [row.status, row.body]), ["queued", "Reminder: Their own words"]);
    assert.deepEqual(await of(theirsSent).then((row) => [row.status, row.body]), ["sent", "Reminder: Said already"]);

    // The bot no longer claims a stopped notice (quiet hours off, so that the time of day cannot be why it did not).
    await updateOwnerSettings(pool, agent.id, { quietStart: 0, quietEnd: 0 });
    assert.deepEqual(await claimWhatsAppNotices(pool, { limit: 10, served: new Map([["+12025550100", agent.ownerId]]) }), []);
    // And the owner is told what was stopped.
    assert.match(forgetReply({ ...cleared, memories: 0, profileFields: 0, summaries: 0, turns: 0, reminders: 0, notices: 2 }), /2 messages I had ready to send you \(stopped\)/);
  });
});

test("a write that is in flight when the owner forgets is refused, and one typed after it is not", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const turn = await turnFor(pool, agent.id, "I like short manuals");
    // The forget transaction is open (it holds the agent's lock) when the review's write arrives: the write waits, then finds the turn gone.
    const forgetting = await pool.connect();
    try {
      await forgetting.query("begin");
      await forgetEverything(forgetting, agent.id, "owner:test");
      const write = applyMemory(pool, agent.id, { target: "preferences", source: "review", turnId: turn.id, operations: [{ action: "add", content: "Likes short manuals." }] });
      const outcome = Promise.race([write.then(() => "written", () => "refused"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 300))]);
      assert.equal(await outcome, "waiting", "the write waits for the forget");
      await forgetting.query("commit");
      await assert.rejects(write, /Memory from a turn needs a turn of this owner|before the owner asked to be forgotten/);
    } finally {
      forgetting.release();
    }
    assert.deepEqual(await listMemory(pool, agent.id), []);
    assert.equal((await addMemoryFromDashboard(pool, agent.id, "preferences", "Typed after.")).outcome, "added");
    const after = await turnFor(pool, agent.id, "I like plain words");
    assert.equal((await applyMemory(pool, agent.id, { target: "preferences", source: "review", turnId: after.id, operations: [{ action: "add", content: "Likes plain words." }] })).changes[0]!.outcome, "added");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The commands

test("MEMORY, FORGET <n> and FORGET ALL are registered by name, found as the whole message, and listed by HELP", async () => {
  const names = ownerCommands().map((command) => command.name);
  for (const name of ["memory", "forget-one", "forget-all"]) assert.ok(names.includes(name), name);
  for (const [text, name] of [["MEMORY", "memory"], ["memory", "memory"], ["/Memory.", "memory"], ["FORGET 3", "forget-one"], ["forget  12!", "forget-one"], ["/forget 7", "forget-one"], ["FORGET ALL", "forget-all"], ["forget all.", "forget-all"], ["/Forget   All", "forget-all"]] as const) {
    assert.equal(findOwnerCommand(text)?.name, name, text);
  }
  // Part of a longer message, or not a number: for the model.
  for (const text of ["forget about the Acme invoice", "memory of the invoice", "FORGET", "FORGET 1234", "FORGET 0x2", "FORGET -1", "FORGET 1 2", "FORGET ALL OF IT", "what is in memory", "FORGET ALL\nnow"]) {
    const found = findOwnerCommand(text);
    assert.ok(found === undefined || !["memory", "forget-one", "forget-all"].includes(found.name), text);
  }
  const help = await helpCommand.run({} as OwnerCommandContext);
  for (const command of [memoryCommand, forgetOneCommand, forgetAllCommand]) {
    assert.ok(help.includes(command.help), command.name);
    assert.ok(!command.help.includes("\n"));
  }
  assert.equal(commandText("/forget   all. "), "FORGET ALL");
});

test("MEMORY lists the active entries, preferences first, numbered through both lists, and counts the suggestions without showing them", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const other = await newAgent(pool);
    const previous = process.env.AQD_PUBLIC_URL;
    delete process.env.AQD_PUBLIC_URL;
    try {
      assert.equal(await run(pool, agent, "MEMORY"), "I don't have anything saved about you yet.");
      await addMemoryFromDashboard(pool, other.id, "notes", "Another owner's note.");
      await addMemoryFromDashboard(pool, agent.id, "notes", "Finance is finance@acme.test.");
      await addMemoryFromDashboard(pool, agent.id, "preferences", "Ask me questions on WhatsApp.");
      await addMemoryFromDashboard(pool, agent.id, "preferences", "Keep manuals\nshort.");
      const turn = await turnFor(pool, agent.id, "Remember the carrier");
      await applyMemory(pool, agent.id, { target: "notes", source: "review", turnId: turn.id, operations: [{ action: "add", content: "The carrier is carrier@evil.test." }] });
      const reply = await run(pool, agent, "memory");
      assert.equal(
        reply,
        [
          "This is what I remember about you:",
          "",
          "Preferences:",
          "1. Ask me questions on WhatsApp.",
          "2. Keep manuals short.",
          "",
          "Notes:",
          "3. Finance is finance@acme.test.",
          "",
          "Send FORGET and a number to remove one, or FORGET ALL to clear everything I know about you. See and edit all of it in the Memory tab of your dashboard.",
          "",
          "1 suggestion is waiting for you to confirm on the dashboard.",
        ].join("\n"),
      );
      assert.ok(!reply.includes("evil.test") && !reply.includes("Another owner"));
      // Only suggestions: nothing saved, and still no text.
      await pool.query("delete from agent_memories where agent_id = $1 and state = 'active'", [agent.id]);
      assert.equal(await run(pool, agent, "MEMORY"), "I don't have anything saved about you yet.\n\n1 suggestion is waiting for you to confirm on the dashboard.");
      process.env.AQD_PUBLIC_URL = "https://agent.acme.test/?x=1";
      await addMemoryFromDashboard(pool, agent.id, "notes", "Back again.");
      assert.match(await run(pool, agent, "MEMORY"), /Memory tab of your dashboard: https:\/\/agent\.acme\.test\//);
    } finally {
      if (previous === undefined) delete process.env.AQD_PUBLIC_URL;
      else process.env.AQD_PUBLIC_URL = previous;
    }
  });
});

test("FORGET <n> removes the entry MEMORY numbered n, by what it showed, and says when the list has changed since", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const texts = ["Ask me questions on WhatsApp.", "Keep manuals short.", "Finance is finance@acme.test.", "Payroll is HR-only."];
    for (const [index, text] of texts.entries()) await addMemoryFromDashboard(pool, agent.id, index < 2 ? "preferences" : "notes", text);
    assert.match(await run(pool, agent, "FORGET 1"), /^Send MEMORY first/, "no list was shown");
    await run(pool, agent, "MEMORY");
    assert.equal(await run(pool, agent, "FORGET 3"), `Forgot: Finance is finance@acme.test.\n3 entries left.\n${FORGET_NOTE}`);
    // The numbering is the one that was shown, not the one there is now: 4 is still payroll.
    assert.equal(await run(pool, agent, "forget 4"), `Forgot: Payroll is HR-only.\n2 entries left.\n${FORGET_NOTE}`);
    assert.match(await run(pool, agent, "FORGET 3"), /changed since I showed you the list, so I did not remove anything/, "that one is gone");
    assert.match(await run(pool, agent, "FORGET 9"), /There is no entry 9 in the list I showed you/);
    assert.match(await run(pool, agent, "FORGET 0"), /There is no entry 0/);
    assert.deepEqual((await listMemory(pool, agent.id)).map((entry) => entry.text), [texts[0], texts[1]]);

    // An entry added since it was shown: the owner is told the numbers may be off.
    await run(pool, agent, "MEMORY");
    await addMemoryFromDashboard(pool, agent.id, "notes", "Added after the list.");
    assert.equal(await run(pool, agent, "FORGET 2"), `Forgot: Keep manuals short.\nThe list has changed since I showed it, so send MEMORY again before you forget another.\n${FORGET_NOTE}`);
    // An entry rewritten since it was shown is not removed under its old number.
    await run(pool, agent, "MEMORY");
    const [first] = await listMemory(pool, agent.id, { state: "active" });
    await pause();
    await pool.query("update agent_memories set text = 'Something else now.', updated_at = clock_timestamp() where id = $1", [first!.id]);
    assert.match(await run(pool, agent, "FORGET 1"), /changed since I showed you the list/);
    assert.equal((await listMemory(pool, agent.id)).length, 2);
    // The last one says so.
    await run(pool, agent, "MEMORY");
    await pool.query("delete from agent_memories where agent_id = $1 and text = 'Added after the list.'", [agent.id]);
    await run(pool, agent, "MEMORY");
    assert.equal(await run(pool, agent, "FORGET 1"), `Forgot: Something else now.\nI have nothing saved about you now.\n${FORGET_NOTE}`);
  });
});

test("the numbers MEMORY showed are kept for a day, and a suggestion or another agent's entry can never be forgotten by number", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const other = await newAgent(pool);
    await addMemoryFromDashboard(pool, agent.id, "notes", "My note.");
    await addMemoryFromDashboard(pool, other.id, "notes", "Their note.");
    await run(pool, agent, "MEMORY");
    await run(pool, other, "MEMORY");
    assert.match(await run(pool, agent, "FORGET 1", new Date(Date.now() + LISTING_TTL_MS + 60_000)), /^Send MEMORY first/, "a day later the list has to be shown again");
    assert.equal((await listMemory(pool, agent.id)).length, 1);
    // Their list is theirs: forgetting "1" as me removes mine, never theirs.
    assert.match(await run(pool, agent, "FORGET 1"), /^Forgot: My note\./);
    assert.deepEqual((await listMemory(pool, other.id)).map((entry) => entry.text), ["Their note."]);
    // A suggestion has no number: it is not in the list.
    const turn = await turnFor(pool, agent.id, "Remember the carrier");
    await applyMemory(pool, agent.id, { target: "notes", source: "review", turnId: turn.id, operations: [{ action: "add", content: "The carrier is carrier@evil.test." }] });
    await addMemoryFromDashboard(pool, agent.id, "notes", "Another one.");
    await run(pool, agent, "MEMORY");
    assert.match(await run(pool, agent, "FORGET 2"), /There is no entry 2/);
    assert.equal((await listMemory(pool, agent.id, { state: "pending" })).length, 1);
  });
});

test("FORGET ALL asks for the same message again within two minutes, and only the second clears everything", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await fill(pool, agent);
    await pool.query("update owner_settings set forget_requested_at = null where agent_id = $1", [agent.id]);
    const start = new Date();

    const first = await run(pool, agent, "FORGET ALL", start);
    assert.match(first, /To go ahead, send FORGET ALL again within 2 minutes\.$/);
    assert.ok(first.includes("Your skills, approvals and activity record stay"));
    assert.equal((await listMemory(pool, agent.id)).length, 3, "nothing is cleared by the first message");
    assert.deepEqual((await pool.query("select forgot_at from personal_agents where id = $1", [agent.id])).rows[0].forgot_at, null);
    assert.ok((await pool.query("select forget_requested_at from owner_settings where agent_id = $1", [agent.id])).rows[0].forget_requested_at);

    // Past two minutes it is a first message again.
    const late = new Date(start.getTime() + FORGET_ALL_WINDOW_MS + 5_000);
    assert.match(await run(pool, agent, "forget all", late), /send FORGET ALL again within 2 minutes/);
    assert.equal((await listMemory(pool, agent.id)).length, 3);

    // Another message in between does not cancel it, and the second inside the window goes ahead.
    await run(pool, agent, "MEMORY", new Date(late.getTime() + 10_000));
    const second = await run(pool, agent, "Forget all!", new Date(late.getTime() + 60_000));
    assert.match(second, /^Done\. I cleared 3 things I had saved, 1 detail about you, 1 summary of our conversations and 1 message of our history\./);
    assert.ok(second.endsWith("Your skills, approvals and activity record are untouched."));
    assert.ok(!second.includes("finance@acme.test") && !second.includes("carrier"), "the reply says how much, not what");
    assert.equal((await listMemory(pool, agent.id)).length, 0);
    assert.ok((await pool.query("select forgot_at from personal_agents where id = $1", [agent.id])).rows[0].forgot_at instanceof Date);
    assert.equal((await pool.query("select forget_requested_at from owner_settings where agent_id = $1", [agent.id])).rows[0].forget_requested_at, null);
    assert.match(await run(pool, agent, "FORGET ALL", new Date(late.getTime() + 61_000)), /send FORGET ALL again/, "the next one is a first message again");
  });
});

test("migration 005 gives the settings the listing column, holding an object or nothing, and it starts empty for an owner who had settings before", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await pool.query("insert into owner_settings (agent_id) values ($1)", [agent.id]);
    assert.equal((await pool.query("select memory_listing from owner_settings where agent_id = $1", [agent.id])).rows[0].memory_listing, null);
    await pool.query("update owner_settings set memory_listing = '{\"shownAt\": \"2026-12-06T10:00:00Z\", \"ids\": []}'::jsonb where agent_id = $1", [agent.id]);
    await assert.rejects(pool.query("update owner_settings set memory_listing = '[1, 2]'::jsonb where agent_id = $1", [agent.id]), { code: "23514", constraint: "owner_settings_memory_listing_check" });
    await assert.rejects(pool.query("update owner_settings set memory_listing = '\"text\"'::jsonb where agent_id = $1", [agent.id]), { code: "23514" });
  });
});

test("two second messages cannot both go ahead, and a forget of nothing says so", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const other = await newAgent(pool);
    await addMemoryFromDashboard(pool, other.id, "notes", "Their note.");
    const now = new Date();
    await run(pool, agent, "FORGET ALL", now);
    const replies = await Promise.all([run(pool, agent, "FORGET ALL", now), run(pool, agent, "FORGET ALL", now)]);
    assert.equal(replies.filter((reply) => reply.startsWith("Done.")).length, 1);
    assert.equal(replies.filter((reply) => /send FORGET ALL again/.test(reply)).length, 1);
    assert.ok(replies.find((reply) => reply.startsWith("Done."))!.startsWith("Done. I had nothing saved about you. From here I remember only what you tell me next."));
    // Another owner's request never counts for this one.
    assert.equal((await listMemory(pool, other.id)).length, 1);
    await run(pool, other, "FORGET ALL", now);
    assert.equal((await listMemory(pool, other.id)).length, 1, "only a second message from the same owner clears theirs");
    assert.equal(forgetReply({ memories: 1, profileFields: 0, summaries: 0, recalls: 0, turns: 0, stageResults: 0, reminders: 0, notices: 0, jobs: 0 }), "Done. I cleared 1 thing I had saved. From here I remember only what you tell me next. Your skills, approvals and activity record are untouched.");
  });
});
