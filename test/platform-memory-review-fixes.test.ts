// Defects found in an independent review of the long-term memory work (PR B), each held by a test that failed before the fix.
import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { forgetEverything } from "../lib/platform/owner/forget";
import { addMemoryFromDashboard, applyMemory, confirmMemory, editMemory, listMemory, MemoryNotFoundError } from "../lib/platform/owner/memory";
import { refreshSkillRecall } from "../lib/platform/owner/recall";
import { recordAnswersTurn } from "../lib/platform/owner/record";
import { applyReview } from "../lib/platform/owner/review";
import { recordOwnerTurn } from "../lib/platform/owner/turns";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { approveRun, newAgent, seedReviewedRun } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

const QUESTIONS = [
  { id: "q-bank-changes", prompt: "Should changes to bank details always come to you?", tradeoff: "Safer.", defaultOutcome: "review", choices: [{ id: "always", label: "Always send them to me" }, { id: "never", label: "Never" }], affectsRules: [] },
];

test("answers given before a forget are not brought back by an approval that comes after it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    // The owner answers the questions of a run, and then asks to be forgotten before they approve what it proposed.
    const run = await seedReviewedRun(pool, agent);
    await pool.query("update research_runs set question_log = $2::jsonb, answers = $3::jsonb where id = $1", [run.runId, JSON.stringify(QUESTIONS), JSON.stringify({ "q-bank-changes": "always" })]);
    await recordOwnerTurn(pool, { agentId: agent.id, channel: "dashboard", kind: "answers", skillId: run.skill.id, runId: run.runId, ownerText: "Always send them to me" });
    await forgetEverything(pool, agent.id, "owner:test");
    await approveRun(pool, agent, run);
    const recall = (await refreshSkillRecall(pool, agent.id, run.skill.id))!;
    assert.deepEqual(recall.answered, [], "the owner asked for those answers to be forgotten");
    assert.equal(recall.title, "Invoice triage", "what the skill is still comes back");
  });
});

test("answers given after a forget are recalled, whenever the version is approved", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await forgetEverything(pool, agent.id, "owner:test");
    const run = await seedReviewedRun(pool, agent);
    await pool.query("update research_runs set question_log = $2::jsonb, answers = $3::jsonb where id = $1", [run.runId, JSON.stringify(QUESTIONS), JSON.stringify({ "q-bank-changes": "always" })]);
    // The turn as the answers route records it: the owner's words, and the prompts they answered as its context (which is what says which
    // of the run's answers were given after the forget).
    await recordAnswersTurn(pool, { agentId: agent.id, skillId: run.skill.id, runId: run.runId, answers: { "q-bank-changes": "always" }, questions: QUESTIONS });
    await approveRun(pool, agent, run);
    assert.equal((await refreshSkillRecall(pool, agent.id, run.skill.id))!.answered.length, 1);
  });
});

test("a recall rebuilt while the owner forgets cannot write back the answers the forget is clearing", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const run = await seedReviewedRun(pool, agent);
    await approveRun(pool, agent, run);
    await pool.query("update research_runs set question_log = $2::jsonb, answers = $3::jsonb where id = $1", [run.runId, JSON.stringify(QUESTIONS), JSON.stringify({ "q-bank-changes": "always" })]);
    await recordOwnerTurn(pool, { agentId: agent.id, channel: "dashboard", kind: "answers", skillId: run.skill.id, runId: run.runId, ownerText: "Always send them to me" });
    // The forget is open (it holds the agent's lock) when the rebuild arrives: the rebuild waits, and then reads the world after it.
    const forgetting = await pool.connect();
    try {
      await forgetting.query("begin");
      await forgetEverything(forgetting, agent.id, "owner:test");
      const rebuild = refreshSkillRecall(pool, agent.id, run.skill.id);
      const state = await Promise.race([rebuild.then(() => "done"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 300))]);
      assert.equal(state, "waiting", "the rebuild waits for the forget");
      await forgetting.query("commit");
      assert.deepEqual((await rebuild)!.answered, []);
    } finally {
      forgetting.release();
    }
    const stored = await pool.query<{ recall: { answered: unknown[] } }>("select recall from skill_recalls where skill_id = $1", [run.skill.id]);
    assert.deepEqual(stored.rows.flatMap((row) => row.recall.answered), [], "nothing the owner said before the forget is in what was stored");
  });
});

test("a review whose proposal has one operation a rule refuses still keeps the ones beside it, and says what it refused", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await addMemoryFromDashboard(pool, agent.id, "preferences", "Ask me questions on email.");
    const turn = await recordOwnerTurn(pool, { agentId: agent.id, channel: "whatsapp", kind: "message", ownerText: "Ask me questions on WhatsApp from now on, and keep manuals short. My password is hunter22!" });
    const refusals: string[] = [];
    const counts = await applyReview(
      pool,
      agent.id,
      { id: turn.id, skillId: null },
      {
        preferences: [
          { action: "patch", old_text: "something the model paraphrased", content: "on WhatsApp" },
          { action: "add", content: "Keep manuals short." },
          { action: "patch", old_text: "on email", content: "on WhatsApp" },
          { action: "add", content: "My password is hunter22!" },
        ],
        notes: [],
        profile: [],
      },
      (code) => void refusals.push(code),
    );
    assert.deepEqual((await listMemory(pool, agent.id)).map((entry) => entry.text), ["Ask me questions on WhatsApp.", "Keep manuals short."]);
    assert.deepEqual([counts.proposed, counts.saved, counts.refused], [4, 2, 2]);
    assert.deepEqual(refusals.sort(), ["no_match", "refused"], "each refusal is told by its rule, never by its text");
  });
});

test("a limit or a forget still refuses a review's batch whole, and only once", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const turn = await recordOwnerTurn(pool, { agentId: agent.id, channel: "whatsapp", kind: "message", ownerText: "Keep manuals short and ask me on WhatsApp" });
    await forgetEverything(pool, agent.id, "owner:test");
    const refusals: string[] = [];
    const counts = await applyReview(pool, agent.id, { id: turn.id, skillId: null }, { preferences: [{ action: "add", content: "Keep manuals short." }, { action: "add", content: "Ask me on WhatsApp." }], notes: [], profile: [] }, (code) => void refusals.push(code));
    assert.deepEqual([counts.saved, counts.refused], [0, 2]);
    assert.equal(refusals.length, 1, "the same refusal is not repeated for each operation");
    assert.deepEqual(await listMemory(pool, agent.id), []);
  });
});

/** The pool, with a hook that runs just before the first query of a transaction's client that matches `pattern`. */
function before(pool: pg.Pool, pattern: RegExp, hook: () => Promise<void>): pg.Pool {
  let fired = false;
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(inner, key, innerReceiver) {
              if (key === "query") {
                return async (...args: unknown[]) => {
                  if (!fired && typeof args[0] === "string" && pattern.test(args[0].trim())) {
                    fired = true;
                    await hook();
                  }
                  return (inner.query as (...a: unknown[]) => unknown)(...args);
                };
              }
              const value = Reflect.get(inner, key, innerReceiver);
              return typeof value === "function" ? value.bind(inner) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as pg.Pool;
}

test("confirming or editing an entry that the owner deletes at the same moment is a not-found, not a crash", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const turn = await recordOwnerTurn(pool, { agentId: agent.id, channel: "whatsapp", kind: "message", ownerText: "Remember the portal" });
    await applyMemory(pool, agent.id, { target: "notes", source: "review", turnId: turn.id, operations: [{ action: "add", content: "The portal is https://portal.acme.test/login" }] });
    const id = (await listMemory(pool, agent.id, { state: "pending" }))[0]!.id;
    const racing = before(pool, /^update agent_memories set state = 'active'/, async () => void (await pool.query("delete from agent_memories where id = $1", [id])));
    await assert.rejects(confirmMemory(racing, agent.id, id), MemoryNotFoundError);

    await applyMemory(pool, agent.id, { target: "notes", source: "dashboard", operations: [{ action: "add", content: "Finance is finance@acme.test" }] });
    const entryId = (await listMemory(pool, agent.id, { state: "active" }))[0]!.id;
    const racingEdit = before(pool, /^update agent_memories set text = \$3/, async () => void (await pool.query("delete from agent_memories where id = $1", [entryId])));
    await assert.rejects(editMemory(racingEdit, agent.id, entryId, "Finance is money@acme.test"), MemoryNotFoundError);
  });
});
