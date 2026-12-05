// The four personal-layer PRs wired together (docs/platform/PERSONAL_LAYER.md, "Integration"): what each owner action sets going in
// another PR's code, and that nothing queues work that no worker would ever do. Each test drives the real routes or the real worker
// wiring; the details of each part are tested with the part.
import { send, testDatabaseUrl, withApi } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as forgetRoute from "../app/api/agent/forget/route";
import * as memoryRoute from "../app/api/agent/memory/route";
import { JobKind, type JobPayloads } from "../lib/platform/contracts";
import { enqueueJob } from "../lib/platform/jobs";
import { SYSTEM_KINDS } from "../lib/platform/owner/schedules";
import type { MemoryView } from "../lib/platform/views";
import { settle, testWorker } from "./fixtures/platform-inbox/worker-harness";
import { withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";
import { activate, approvedSkill } from "./helpers/platform-api-skills";

const skip = !testDatabaseUrl();

// ---------------------------------------------------------------------------------------------------------------
// What an owner's action sets going

test("the owner's goal and answers queue their memory review, an approval and an activation rebuild the skill's recall, and the first running skill gives the agent its schedules", { skip }, async () => {
  await withApi(async (api) => {
    const agent = await api.agentOf(api.alice);
    const skill = await approvedSkill(api, api.alice, "Invoice triage");

    // The goal and the answers are turns the review reads: each one queued exactly one `memory.review`, named by the turn.
    const reviewed = (await api.pool.query<{ ref_id: string; kind: string; max_attempts: number }>(
      "select j.ref_id, t.kind, j.max_attempts from jobs j join owner_turns t on t.id::text = j.ref_id and t.agent_id = j.agent_id where j.kind = 'memory.review' and j.agent_id = $1 order by t.created_at",
      [agent.id],
    )).rows;
    assert.deepEqual(reviewed.map((job) => job.kind), ["goal", "answers"]);
    assert.ok(reviewed.every((job) => job.max_attempts === 3), "housekeeping on the owner's words is not retried for long");
    // The approval and the activation are the system's own record: no review reads them.
    assert.equal((await api.pool.query("select count(*)::int as n from jobs where kind = 'memory.review' and agent_id = $1", [agent.id])).rows[0].n, 2);

    // Approving rebuilt the recall; nothing runs yet, so there are no schedules to give.
    const recall = async () => (await api.pool.query<{ recall: { mode: string; versionNumber: number } }>("select recall from skill_recalls where skill_id = $1 and agent_id = $2", [skill.skillId, agent.id])).rows[0]!.recall;
    assert.deepEqual([(await recall()).mode, (await recall()).versionNumber], ["paused", 1]);
    const schedules = () => api.pool.query<{ kind: string; status: string; created_by: string; next_run_at: Date }>("select kind, status, created_by, next_run_at from agent_schedules where agent_id = $1 order by kind", [agent.id]);
    assert.equal((await schedules()).rowCount, 0);
    await activate(api.alice, skill, { mode: "paused" });
    assert.equal((await schedules()).rowCount, 0, "a paused skill is not running: still none");

    // One call of the activation route: the recall says the new mode, and the agent has its four system schedules.
    await activate(api.alice, skill, { mode: "shadow" });
    assert.equal((await recall()).mode, "shadow");
    const made = (await schedules()).rows;
    assert.deepEqual(made.map((row) => row.kind).sort(), [...SYSTEM_KINDS].sort());
    assert.ok(made.every((row) => row.status === "active" && row.created_by === "system" && row.next_run_at.getTime() > Date.now()));
    // The same call again, and a change of mode, make no more.
    await activate(api.alice, skill, { mode: "shadow" });
    await activate(api.alice, skill, { mode: "paused" });
    assert.equal((await recall()).mode, "paused");
    assert.equal((await schedules()).rowCount, SYSTEM_KINDS.length);

    // Another owner has none of it.
    const bob = await api.agentOf(api.bob);
    assert.equal((await api.pool.query("select count(*)::int as n from agent_schedules where agent_id = $1", [bob.id])).rows[0].n, 0);
    assert.equal((await api.pool.query("select count(*)::int as n from skill_recalls where agent_id = $1", [bob.id])).rows[0].n, 0);
  });
});

test("the Memory tab shows the newest rolling summary, with its date, and nothing from before the last forget", { skip }, async () => {
  await withApi(async (api) => {
    const agent = await api.agentOf(api.alice);
    const other = await api.agentOf(api.bob);
    const summary = (agentId: string, text: string, upto: string) =>
      api.pool.query("insert into owner_summaries (agent_id, upto_turn_id, upto_at, text, model, created_at) values ($1, $2, $3, $4, 'm', $3)", [agentId, randomUUID(), upto, text]);
    const read = async (who: "alice" | "bob" = "alice") => ((await send(memoryRoute.GET, api[who], "GET", "/api/agent/memory")).body as MemoryView).summary;
    assert.equal(await read(), null, "nothing to say yet");

    await summary(agent.id, "Who: Sam. Older note.", "2026-11-01T10:00:00.000Z");
    await summary(agent.id, "Who: Sam runs finance. Newest note.", "2026-11-08T10:00:00.000Z");
    await summary(other.id, "Bob's own summary.", "2026-11-09T10:00:00.000Z");
    assert.deepEqual(await read(), { text: "Who: Sam runs finance. Newest note.", uptoAt: "2026-11-08T10:00:00.000Z" }, "the newest one, which already folds in the older");
    assert.equal((await read("bob"))!.text, "Bob's own summary.", "each owner's own");

    // One written from turns that came before the last forget is not shown.
    await api.pool.query("update personal_agents set forgot_at = $2 where id = $1", [agent.id, "2026-11-10T00:00:00.000Z"]);
    assert.equal(await read(), null);
    // And the forget on the dashboard clears them for good, which is what the tab says it does.
    await summary(agent.id, "Written after the forget from after it.", new Date(Date.now() + 60_000).toISOString());
    assert.equal((await read())!.text, "Written after the forget from after it.");
    assert.equal((await send(forgetRoute.POST, api.alice, "POST", "/api/agent/forget", { body: { confirm: true } })).status, 200);
    assert.equal(await read(), null);
    assert.equal((await api.pool.query("select count(*)::int as n from owner_summaries where agent_id = $1", [agent.id])).rows[0].n, 0);
    assert.equal((await read("bob"))!.text, "Bob's own summary.", "Bob's is untouched");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The worker

/** One valid payload for every job kind. `satisfies` makes the compiler say so when a kind is added and this is not. */
const payloads = {
  "research.interpret": { runId: randomUUID() },
  "research.acquire": { runId: randomUUID() },
  "research.evidence": { runId: randomUUID(), batchIndex: 0, evidenceIds: [randomUUID()] },
  "research.synthesize": { runId: randomUUID(), revision: 1 },
  "mail.decide": { eventId: randomUUID() },
  "outbox.send": { effectId: randomUUID() },
  "replay.fresh": { versionId: randomUUID() },
  "memory.review": { turnId: randomUUID() },
  "summary.roll": { uptoTurnId: randomUUID() },
  "schedule.run": { scheduleId: randomUUID(), occurrence: new Date().toISOString() },
  "notice.send": { noticeId: randomUUID() },
} as const satisfies { [K in JobKind]: JobPayloads[K] };

test("the worker's own wiring has a handler for every job kind, so no kind queues work that nothing will ever do", { skip }, async () => {
  await withTestSchema(async (pool) => {
    // No `handlers` override: what a worker started by scripts/platform-worker.ts runs. A kind that is missing here is leased by nobody.
    const worker = testWorker(pool);
    assert.deepEqual([...worker.handledKinds].sort(), [...JobKind.options].sort(), "every kind of JobKind has a default handler");
    assert.deepEqual(Object.keys(payloads).sort(), [...JobKind.options].sort(), "and this test knows a payload for each");
  });
});

test("the worker leases every job kind, in its lease order: a kind that is not in it would wait in the queue for good", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // A handler of this test's own for each kind, so that only the leasing is under test.
    const ran: string[] = [];
    const handlers = Object.fromEntries(JobKind.options.map((kind) => [kind, async () => { ran.push(kind); return "done" as const; }]));
    const worker = testWorker(pool, { handlers, sharedAddress: "agent@agents.example.com" });
    for (const kind of JobKind.options) await enqueueJob(pool, { kind, agentId: agent.id, refId: `lease-order:${kind}`, payload: payloads[kind] as never });
    await settle(worker);
    assert.deepEqual([...ran].sort(), [...JobKind.options].sort());
    assert.deepEqual((await pool.query("select distinct status from jobs where agent_id = $1", [agent.id])).rows.map((row) => row.status), ["done"]);
  });
});
