import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type pg from "pg";

// lib/store reads AQD_RUNS_DIR when it is first imported, and the sign-in file lives under it, so the environment is
// set before anything that imports it (the fixtures included) is loaded.
const tmp = await mkdtemp(path.join(tmpdir(), "aqd-platform-wa-"));
process.env.AQD_RUNS_DIR = tmp;
delete process.env.AQD_PLATFORM_DATABASE_URL;
process.env.AQD_PUBLIC_URL = "https://example.com/";

const { provisionTestUsers, findUserByPhone } = await import("../lib/auth");
const { closePlatformPool } = await import("../lib/platform/db");
const { getAgentByOwner, syncLegacySkills } = await import("../lib/platform/agents");
const { createEmailSkill, transitionAuthoring } = await import("../lib/platform/skills");
const { dashboardUrl, emailSkillStatus, emailSkillSummaries, emailSkillsForPhone, MAX_EMAIL_SKILLS, personalAgentForPhone } = await import("../lib/platform/whatsapp");
const { testDatabaseUrl, withTestSchema } = await import("./helpers/platform-db");
const { newAgent, seedReviewedRun, approveRun } = await import("./helpers/platform-fixtures");
const { seedDecision, seedEmailSkill } = await import("./helpers/whatsapp-platform");

after(async () => {
  await closePlatformPool();
  await rm(tmp, { recursive: true, force: true });
});

const skip = !testDatabaseUrl();
const first = "+12025550100";
const second = "+12025550101";
const stranger = "+12025550199";
await provisionTestUsers([first, second]);

/** Runs fn with AQD_PLATFORM_DATABASE_URL pointing at the pool's test schema, as the app would see a configured platform. */
async function configured(pool: pg.Pool, fn: () => Promise<void>): Promise<void> {
  const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
  const url = new URL(testDatabaseUrl()!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const previous = process.env.AQD_PLATFORM_DATABASE_URL;
  process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
    else process.env.AQD_PLATFORM_DATABASE_URL = previous;
    await closePlatformPool();
  }
}

const none = { forward: 0, review: 0, skip: 0 };
const noForwards = { sent: 0, queued: 0, unknown: 0, notSent: 0 };
const quiet = { live: none, shadow: none, liveForwards: noForwards };
/** Live forwards that were all sent, as the outbox reports them. */
const sentForwards = (sent: number) => ({ ...noForwards, sent });

// ---------------------------------------------------------------------------------------------------------------
// Without a database

test("dashboardUrl links a skill and run only under a secure public URL", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const original = process.env.AQD_PUBLIC_URL;
  try {
    assert.equal(dashboardUrl(id), `https://example.com/?skill=${id}`);
    assert.equal(dashboardUrl(id, "run-1"), `https://example.com/?skill=${id}&run=run-1`);
    process.env.AQD_PUBLIC_URL = "https://example.com/app#fragment";
    assert.equal(dashboardUrl(id), `https://example.com/app?skill=${id}`);
    for (const unusable of ["http://example.com/", "https://user:secret@example.com/", "not a url", ""]) {
      process.env.AQD_PUBLIC_URL = unusable;
      assert.equal(dashboardUrl(id), undefined, unusable);
    }
    delete process.env.AQD_PUBLIC_URL;
    assert.equal(dashboardUrl(id), undefined);
  } finally {
    process.env.AQD_PUBLIC_URL = original;
  }
});

test("emailSkillStatus words every state from stored values only", () => {
  const status = (value: Parameters<typeof emailSkillStatus>[0]) => emailSkillStatus(value);
  const done = { live: { forward: 3, review: 1, skip: 8 }, shadow: none, liveForwards: sentForwards(3) };
  const base = { authoringState: "approved" as const, mode: "live" as const, versionNumber: 2, last24h: done };
  assert.equal(status(base), "Live (it handles mail on its own), version 2. Last 24 hours: 3 forwarded, 1 flagged for review, 8 skipped.");
  assert.equal(
    status({ ...base, mode: "shadow", versionNumber: 1, last24h: quiet }),
    "Shadow mode (it logs what it would do and sends nothing), version 1. Last 24 hours: no mail decided.",
  );
  assert.equal(
    status({ ...base, mode: "paused" }),
    "Paused (it is not handling mail), version 2. Last 24 hours, before it was paused: 3 forwarded, 1 flagged for review, 8 skipped.",
  );
  assert.match(status({ ...base, authoringState: "ready_for_review" }), /^Live \(it handles mail on its own\), version 2\..* A newer revision is waiting in the dashboard\.$/);
  assert.equal(status({ ...base, mode: "paused", last24h: quiet }), "Paused (it is not handling mail), version 2. Last 24 hours: no mail decided.");
  const unstarted = { mode: null, versionNumber: null, last24h: quiet };
  assert.equal(status({ ...unstarted, authoringState: "draft" }), "Draft, not set up yet.");
  assert.equal(status({ ...unstarted, authoringState: "researching" }), "Studying your examples, not started.");
  assert.equal(status({ ...unstarted, authoringState: "needs_answers" }), "Waiting for your answers, not started.");
  assert.equal(status({ ...unstarted, authoringState: "ready_for_review" }), "Waiting for your review, not started.");
  assert.equal(status({ ...unstarted, authoringState: "approved" }), "Approved, not started.");
  // An activation without a recorded version still reads cleanly.
  assert.equal(status({ ...base, versionNumber: null, last24h: quiet }), "Live (it handles mail on its own). Last 24 hours: no mail decided.");
});

test("emailSkillStatus never words a shadow decision as done, in any mode, and names both when a day has both", () => {
  const status = (value: Parameters<typeof emailSkillStatus>[0]) => emailSkillStatus(value);
  const shadowed = { live: none, shadow: { forward: 2, review: 1, skip: 0 }, liveForwards: noForwards };
  const base = { authoringState: "approved" as const, versionNumber: 1, last24h: shadowed };
  const would = "would have forwarded 2, flagged 1 for review and skipped 0 (shadow mode, nothing sent)";
  assert.equal(status({ ...base, mode: "shadow" }), `Shadow mode (it logs what it would do and sends nothing), version 1. Last 24 hours: ${would}.`);
  // The live finding: a skill paused after a day in shadow mode. It is not handling mail, and nothing it decided was done.
  assert.equal(status({ ...base, mode: "paused" }), `Paused (it is not handling mail), version 1. Last 24 hours, before it was paused: ${would}.`);
  // Moved from shadow to live within the day: what it did and what it only would have done, each worded for its mode.
  assert.equal(
    status({ ...base, mode: "live", last24h: { live: { forward: 1, review: 0, skip: 4 }, shadow: shadowed.shadow, liveForwards: sentForwards(1) } }),
    `Live (it handles mail on its own), version 1. Last 24 hours: 1 forwarded, 0 flagged for review, 4 skipped; ${would}.`,
  );
  for (const mode of ["paused", "shadow", "live"] as const) {
    const line = status({ ...base, mode });
    assert.doesNotMatch(line, /\b2 forward|\b\d+ forwarded/, `${mode}: a shadow count never reads as done`);
    assert.match(line, /would have forwarded 2/, mode);
  }
});

test("emailSkillStatus says forwarded only for a live forward that was sent, and where the others are", () => {
  const status = (value: Parameters<typeof emailSkillStatus>[0]) => emailSkillStatus(value);
  // The review finding: three live forwards, one sent, one stopped by the daily cap, one failed. Only one email went out.
  const day = { live: { forward: 3, review: 0, skip: 0 }, shadow: none, liveForwards: { ...noForwards, sent: 1, notSent: 2 } };
  const base = { authoringState: "approved" as const, versionNumber: 1, last24h: day };
  assert.equal(status({ ...base, mode: "live" }), "Live (it handles mail on its own), version 1. Last 24 hours: 1 forwarded, 2 forwards not sent (stopped or failed), 0 flagged for review, 0 skipped.");
  // Pausing suppresses the queued forwards: before the pause they were decided, not sent.
  assert.equal(
    status({ ...base, mode: "paused", last24h: { ...day, liveForwards: { ...noForwards, notSent: 3 } } }),
    "Paused (it is not handling mail), version 1. Last 24 hours, before it was paused: 0 forwarded, 3 forwards not sent (stopped or failed), 0 flagged for review, 0 skipped.",
  );
  // Still in the outbox, and a send that never reported back: neither is said to be forwarded.
  assert.equal(
    status({ ...base, mode: "live", last24h: { live: { forward: 4, review: 1, skip: 2 }, shadow: none, liveForwards: { sent: 0, queued: 3, unknown: 1, notSent: 0 } } }),
    "Live (it handles mail on its own), version 1. Last 24 hours: 0 forwarded, 3 forwards still queued, 1 forward with an unknown outcome, 1 flagged for review, 2 skipped.",
  );
});

test("personalAgentForPhone is null when the platform is not configured, and never touches a database", async () => {
  assert.equal(process.env.AQD_PLATFORM_DATABASE_URL, undefined);
  assert.equal(await personalAgentForPhone(first), null);
  assert.deepEqual(await emailSkillsForPhone(first), []);
});

test("emailSkillSummaries answers nothing for an id that is not an agent id, before any query", async () => {
  // No database is configured: a query would throw, so a clean answer proves none was made.
  assert.deepEqual(await emailSkillSummaries("not-a-uuid"), []);
  assert.deepEqual(await emailSkillSummaries(""), []);
});

// ---------------------------------------------------------------------------------------------------------------
// With a database

test("personalAgentForPhone resolves the verified sender to their own agent, provisioning once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const user = (await findUserByPhone(first))!;
    assert.equal(await getAgentByOwner(pool, user.id), null);
    const agent = await personalAgentForPhone(first, pool);
    assert.ok(agent);
    assert.equal(agent.ownerId, user.id);
    assert.deepEqual((await personalAgentForPhone(first, pool))?.id, agent.id, "a second call finds the same agent");

    const other = await personalAgentForPhone(second, pool);
    assert.ok(other);
    assert.notEqual(other.id, agent.id);
    assert.equal(other.ownerId, (await findUserByPhone(second))!.id);
    assert.equal((await pool.query("select 1 from personal_agents")).rowCount, 2);
  });
});

test("personalAgentForPhone refuses a number with no account and provisions nobody for it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    assert.equal(await personalAgentForPhone(stranger, pool), null);
    assert.equal(await personalAgentForPhone("not a phone", pool), null);
    assert.equal((await pool.query("select 1 from personal_agents")).rowCount, 0);
    assert.deepEqual(await emailSkillsForPhone(stranger, pool), []);
  });
});

test("personalAgentForPhone uses the configured platform pool when no handle is given", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await configured(pool, async () => {
      const agent = await personalAgentForPhone(first);
      assert.ok(agent);
      assert.equal((await getAgentByOwner(pool, agent.ownerId))?.id, agent.id);
    });
  });
});

test("emailSkillSummaries reports each email skill's setup, mode, pinned version, and last-24-hour decisions", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const draft = await createEmailSkill(pool, agent.id, { title: "Newsletter sweep", goal: "Skip newsletters." }, `owner:${agent.ownerId}`);
    const unstarted = await seedEmailSkill(pool, agent, { title: "Approved only", mode: null });
    const shadow = await seedEmailSkill(pool, agent, {
      title: "Shadow skill",
      mode: "shadow",
      decisions: [
        { action: "forward", ago: "1 hour" },
        { action: "forward", ago: "23 hours" },
        { action: "review", ago: "2 hours" },
        { action: "skip", ago: "10 minutes" },
        { action: "skip", ago: "25 hours" },
        { action: "forward", ago: "10 days" },
      ],
    });
    const live = await seedEmailSkill(pool, agent, { title: "Live skill", mode: "live", decisions: [{ action: "forward", mode: "live", effect: "sent" }, { action: "review", mode: "live" }] });
    const paused = await seedEmailSkill(pool, agent, { title: "Paused skill", mode: "paused" });

    const summaries = await emailSkillSummaries(agent.id, pool);
    assert.deepEqual(summaries.map(({ title }) => title), ["Newsletter sweep", "Approved only", "Shadow skill", "Live skill", "Paused skill"], "oldest first");
    const byTitle = Object.fromEntries(summaries.map((summary) => [summary.title, summary]));

    assert.deepEqual(byTitle["Newsletter sweep"], {
      id: draft.id, title: "Newsletter sweep", goal: "Skip newsletters.", authoringState: "draft", mode: null, versionNumber: null,
      last24h: quiet, dashboardUrl: `https://example.com/?skill=${draft.id}`,
    });
    assert.equal(byTitle["Approved only"]!.id, unstarted.skill.id);
    assert.equal(byTitle["Approved only"]!.authoringState, "approved");
    assert.equal(byTitle["Approved only"]!.mode, null);
    assert.equal(byTitle["Approved only"]!.versionNumber, null);

    assert.equal(byTitle["Shadow skill"]!.id, shadow.skill.id);
    assert.equal(byTitle["Shadow skill"]!.mode, "shadow");
    assert.equal(byTitle["Shadow skill"]!.versionNumber, 1);
    assert.deepEqual(byTitle["Shadow skill"]!.last24h, { live: none, shadow: { forward: 2, review: 1, skip: 1 }, liveForwards: noForwards }, "only the last 24 hours count");
    assert.equal(byTitle["Shadow skill"]!.dashboardUrl, `https://example.com/?skill=${shadow.skill.id}`);

    assert.equal(byTitle["Live skill"]!.id, live.skill.id);
    assert.equal(byTitle["Live skill"]!.mode, "live");
    assert.deepEqual(byTitle["Live skill"]!.last24h, { live: { forward: 1, review: 1, skip: 0 }, shadow: none, liveForwards: sentForwards(1) });
    assert.equal(byTitle["Paused skill"]!.id, paused.skill.id);
    assert.equal(byTitle["Paused skill"]!.mode, "paused");
  });
});

test("emailSkillSummaries reports the version the activation runs, and a revision waiting behind it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const seed = await seedEmailSkill(pool, agent, { mode: "shadow" });

    // A second version is approved, but the activation stays on version 1 until the owner moves it.
    const revised = await seedReviewedRun(pool, agent, { skill: seed.skill, revision: 2 });
    let [summary] = await emailSkillSummaries(agent.id, pool);
    assert.equal(summary!.authoringState, "ready_for_review");
    assert.equal(summary!.versionNumber, 1);
    assert.match(emailSkillStatus(summary!), /version 1\..*A newer revision is waiting/);

    await approveRun(pool, agent, revised);
    [summary] = await emailSkillSummaries(agent.id, pool);
    assert.equal(summary!.authoringState, "approved");
    assert.equal(summary!.versionNumber, 1, "approval alone does not change what runs");
    assert.doesNotMatch(emailSkillStatus(summary!), /newer revision/);
  });
});

test("emailSkillSummaries reads only the given agent's email skills", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await newAgent(pool, "mine");
    const theirs = await newAgent(pool, "theirs");
    const own = await seedEmailSkill(pool, mine, { title: "Mine", decisions: [{ action: "skip" }] });
    const foreign = await seedEmailSkill(pool, theirs, { title: "Theirs", decisions: [{ action: "forward" }, { action: "forward" }] });
    await syncLegacySkills(pool, mine.id, [{ id: "browser-procedure-1", title: "Browser skill", goal: "Not an email skill." }]);

    const summaries = await emailSkillSummaries(mine.id, pool);
    assert.deepEqual(summaries.map(({ id }) => id), [own.skill.id], "no other agent's skill and no browser skill");
    assert.deepEqual(summaries[0]!.last24h, { live: none, shadow: { forward: 0, review: 0, skip: 1 }, liveForwards: noForwards }, "counts never include another agent's decisions");
    assert.deepEqual((await emailSkillSummaries(theirs.id, pool)).map(({ id }) => id), [foreign.skill.id]);
    assert.deepEqual(await emailSkillSummaries("00000000-0000-4000-8000-000000000000", pool), []);
  });
});

test("emailSkillSummaries counts decisions of the skill itself, and holds a skill with none at zero", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const busy = await seedEmailSkill(pool, agent, { title: "Busy", decisions: [{ action: "review" }, { action: "review" }, { action: "skip" }] });
    await seedEmailSkill(pool, agent, { title: "Quiet" });
    // A decision from an earlier time pinned to the same skill keeps it out of the day's counts without removing the skill.
    await seedDecision(pool, busy, { action: "forward", ago: "2 days" });
    const byTitle = Object.fromEntries((await emailSkillSummaries(agent.id, pool)).map((summary) => [summary.title, summary]));
    assert.deepEqual(byTitle["Busy"]!.last24h, { live: none, shadow: { forward: 0, review: 2, skip: 1 }, liveForwards: noForwards });
    assert.deepEqual(byTitle["Quiet"]!.last24h, quiet);
  });
});

test("emailSkillSummaries counts each decision by the mode it was made in, not the skill's mode now", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // A day in shadow mode, then live: the shadow decisions stay what it would have done after it goes live.
    await seedEmailSkill(pool, agent, {
      title: "Went live",
      mode: "live",
      decisions: [{ action: "forward", mode: "shadow", ago: "5 hours" }, { action: "review", mode: "shadow", ago: "4 hours" }, { action: "forward", mode: "live", effect: "sent" }],
    });
    // Paused after a day in shadow mode (the live finding): its decisions were all shadow ones.
    await seedEmailSkill(pool, agent, { title: "Paused after shadow", mode: "paused", decisions: [{ action: "forward", ago: "3 hours" }, { action: "forward", ago: "2 hours" }, { action: "review", ago: "1 hour" }] });
    const byTitle = Object.fromEntries((await emailSkillSummaries(agent.id, pool)).map((summary) => [summary.title, summary]));
    assert.deepEqual(byTitle["Went live"]!.last24h, { live: { forward: 1, review: 0, skip: 0 }, shadow: { forward: 1, review: 1, skip: 0 }, liveForwards: sentForwards(1) });
    assert.equal(
      emailSkillStatus(byTitle["Went live"]!),
      "Live (it handles mail on its own), version 1. Last 24 hours: 1 forwarded, 0 flagged for review, 0 skipped; would have forwarded 1, flagged 1 for review and skipped 0 (shadow mode, nothing sent).",
    );
    assert.deepEqual(byTitle["Paused after shadow"]!.last24h, { live: none, shadow: { forward: 2, review: 1, skip: 0 }, liveForwards: noForwards });
    assert.equal(
      emailSkillStatus(byTitle["Paused after shadow"]!),
      "Paused (it is not handling mail), version 1. Last 24 hours, before it was paused: would have forwarded 2, flagged 1 for review and skipped 0 (shadow mode, nothing sent).",
    );
  });
});

test("emailSkillSummaries counts a live forward as forwarded only when its outbox effect was sent", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // The review finding's probe: three live forwards, sent, stopped by the daily cap, and failed. One email went out.
    const probe = await seedEmailSkill(pool, agent, {
      title: "Probe",
      mode: "live",
      decisions: (["sent", "suppressed", "failed"] as const).map((effect) => ({ action: "forward" as const, mode: "live" as const, effect })),
    });
    // Every effect status, a live forward with no effect at all, and a shadow forward (which never has one).
    await seedEmailSkill(pool, agent, {
      title: "Every outcome",
      mode: "live",
      decisions: [
        ...(["sent", "pending", "authorized", "unknown", "failed", "suppressed", "cancelled"] as const).map((effect) => ({ action: "forward" as const, mode: "live" as const, effect })),
        { action: "forward", mode: "live" },
        { action: "forward", mode: "shadow", ago: "6 hours" },
        { action: "review", mode: "live" },
        { action: "skip", mode: "live" },
        // A sent forward from before the day counts nowhere.
        { action: "forward", mode: "live", effect: "sent", ago: "2 days" },
      ],
    });
    // Paused while forwards were queued: the outbox suppressed them as not live.
    await seedEmailSkill(pool, agent, {
      title: "Paused with a queue",
      mode: "paused",
      decisions: [{ action: "forward", mode: "live", effect: "sent", ago: "3 hours" }, { action: "forward", mode: "live", effect: "suppressed", ago: "1 hour" }, { action: "forward", mode: "live", effect: "suppressed", ago: "1 hour" }],
    });
    const byTitle = Object.fromEntries((await emailSkillSummaries(agent.id, pool)).map((summary) => [summary.title, summary]));

    assert.deepEqual(byTitle["Probe"]!.last24h, { live: { forward: 3, review: 0, skip: 0 }, shadow: none, liveForwards: { sent: 1, queued: 0, unknown: 0, notSent: 2 } });
    assert.equal(
      emailSkillStatus(byTitle["Probe"]!),
      "Live (it handles mail on its own), version 1. Last 24 hours: 1 forwarded, 2 forwards not sent (stopped or failed), 0 flagged for review, 0 skipped.",
    );
    assert.equal(byTitle["Probe"]!.id, probe.skill.id);

    assert.deepEqual(byTitle["Every outcome"]!.last24h, {
      live: { forward: 8, review: 1, skip: 1 },
      shadow: { forward: 1, review: 0, skip: 0 },
      liveForwards: { sent: 1, queued: 2, unknown: 1, notSent: 4 },
    });
    assert.equal(
      emailSkillStatus(byTitle["Every outcome"]!),
      "Live (it handles mail on its own), version 1. Last 24 hours: 1 forwarded, 2 forwards still queued, 1 forward with an unknown outcome, 4 forwards not sent (stopped or failed), 1 flagged for review, 1 skipped; would have forwarded 1, flagged 0 for review and skipped 0 (shadow mode, nothing sent).",
    );

    assert.equal(
      emailSkillStatus(byTitle["Paused with a queue"]!),
      "Paused (it is not handling mail), version 1. Last 24 hours, before it was paused: 1 forwarded, 2 forwards not sent (stopped or failed), 0 flagged for review, 0 skipped.",
    );
  });
});

test("emailSkillSummaries is bounded", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await pool.query(
      `insert into skills (agent_id, kind, title, goal, created_at)
       select $1, 'email_triage', 'Skill ' || n, 'Goal', now() + n * interval '1 second' from generate_series(1, $2::int + 5) as n`,
      [agent.id, MAX_EMAIL_SKILLS],
    );
    const summaries = await emailSkillSummaries(agent.id, pool);
    assert.equal(summaries.length, MAX_EMAIL_SKILLS);
    assert.equal(summaries[0]!.title, "Skill 1");
  });
});

test("emailSkillsForPhone gives each number its own agent's skills and a stranger none", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = (await personalAgentForPhone(first, pool))!;
    const theirs = (await personalAgentForPhone(second, pool))!;
    const own = await seedEmailSkill(pool, mine, { title: "First phone skill" });
    await seedEmailSkill(pool, theirs, { title: "Second phone skill" });

    assert.deepEqual((await emailSkillsForPhone(first, pool)).map(({ id }) => id), [own.skill.id]);
    assert.deepEqual((await emailSkillsForPhone(second, pool)).map(({ title }) => title), ["Second phone skill"]);
    assert.deepEqual(await emailSkillsForPhone(stranger, pool), []);
  });
});

test("an email skill is only ever read: nothing here changes its state", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = (await personalAgentForPhone(first, pool))!;
    const seed = await seedEmailSkill(pool, agent, { mode: "live", decisions: [{ action: "forward", mode: "live" }] });
    await transitionAuthoring(pool, agent.id, seed.skill.id, "researching");
    const snapshot = async () =>
      JSON.stringify(
        await Promise.all(
          ["skills", "skill_versions", "activations", "decisions", "audit_events", "agent_revisions", "jobs", "outbox_effects"].map(
            async (table) => (await pool.query(`select * from ${table} order by 1, 2`)).rows,
          ),
        ),
      );
    const before = await snapshot();
    await emailSkillsForPhone(first, pool);
    await emailSkillSummaries(agent.id, pool);
    assert.equal(await snapshot(), before);
  });
});
