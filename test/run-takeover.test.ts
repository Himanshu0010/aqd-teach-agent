import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { AgentReply } from "@flue/runtime";
import { assertInCharge } from "../lib/run-state";
import type { Run } from "../lib/runs";

const dir = await mkdtemp(path.join(tmpdir(), "aqd-run-control-"));
process.env.AQD_RUNS_DIR = dir;
const { approve, resumeRun, reviseApproval, takeOverRun, toView } = await import("../lib/runs");
const { store } = await import("../lib/store");
after(() => rm(dir, { recursive: true, force: true }));

function testRun(id: string) {
  const dispatched: unknown[] = [];
  const run = {
    id,
    source: "whatsapp",
    status: "running",
    viewerUrl: "https://steel.example/watch",
    debugUrl: "https://steel.example/drive",
    events: [],
    secrets: {},
    gen: 0,
    agent: {
      async dispatch(message: unknown) {
        dispatched.push(message);
        return {};
      },
      async read() {
        return new Promise(() => {});
      },
      async abort() {},
    },
  } as unknown as Run;
  store.runs.set(run.id, run);
  return { run, dispatched };
}

test("email draft decisions require the current checkpoint and declining ends the run", async () => {
  const { run, dispatched } = testRun("decline-draft");
  run.status = "waiting_approval";
  run.waiting = { kind: "approval", action: "Send email", reason: "Draft review", draft: { to: "clerk@example.invalid", subject: "Case 123", body: "Has it been received?" } };
  run.emailDraftDigest = "draft-1";
  let released = false;
  run.releaseBrowser = async () => { released = true; };
  try {
    const checkpoint = toView(run).waitingCheckpoint;
    assert.ok(checkpoint);
    assert.equal(await approve(run.id, true), false);
    assert.equal(await approve(run.id, true, "different-checkpoint"), false);
    assert.equal(await approve(run.id, false, checkpoint), true);
    assert.equal(run.status, "stopped");
    assert.equal(run.summary, "Draft declined. No email was sent.");
    assert.equal(run.approval, undefined);
    assert.ok(released);
    assert.deepEqual(dispatched, []);
  } finally {
    store.runs.delete(run.id);
  }
});

test("requesting changes closes the old approval and resumes preparation", async () => {
  const { run, dispatched } = testRun("revise-proposal");
  run.status = "waiting_approval";
  run.waiting = { kind: "approval", action: "Book room 1", reason: "Book it at 10 AM" };
  try {
    const checkpoint = toView(run).waitingCheckpoint;
    assert.ok(checkpoint);
    assert.equal(await reviseApproval(run.id, "Book room 2 instead", "stale"), false);
    assert.equal(await reviseApproval(run.id, "Book room 2 instead", checkpoint), true);
    assert.equal(await approve(run.id, true, checkpoint), false);
    assert.equal(run.waiting, undefined);
    assert.equal(run.approval, undefined);
    assert.match(JSON.stringify(dispatched), /approval_revision.*Book room 2.*Ask for fresh approval/);
  } finally {
    store.runs.delete(run.id);
  }
});

test("takeover blocks tools immediately and waits for the model and browser to quiesce", async () => {
  const { run, dispatched } = testRun("takeover-live");
  let settle!: (reply: AgentReply) => void;
  let endAction!: () => void;
  run.settlement = new Promise((resolve) => { settle = resolve; });
  run.queue = new Promise((resolve) => { endAction = resolve; });
  let aborted = false;
  run.agent.abort = async () => { aborted = true; };
  try {
    const handoff = takeOverRun(run.id);
    assert.equal(run.manualControl, "pausing");
    assert.equal(toView(run).controlUrl, undefined);
    assert.throws(() => assertInCharge(run), /taking control/);
    assert.equal(await resumeRun(run.id), undefined);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(aborted);
    settle({} as AgentReply);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(toView(run).controlUrl, undefined);
    endAction();
    assert.equal((await handoff)?.controlUrl, run.debugUrl);
    assert.equal(run.manualControl, "active");
    assert.throws(() => assertInCharge(run), /taking control/);
    assert.equal((await resumeRun(run.id))?.controlUrl, undefined);
    assert.equal(run.manualControl, undefined);
    assert.match(JSON.stringify(dispatched), /browser_resumed.*fresh browser_snapshot/);
    assert.doesNotThrow(() => assertInCharge(run));
  } finally {
    store.runs.delete(run.id);
  }
});

test("manual browser edits invalidate pending draft approvals, while ordinary questions remain parked", async () => {
  const { run } = testRun("takeover-draft");
  try {
    run.status = "waiting_approval";
    run.waiting = { kind: "approval", action: "Send", reason: "Draft is ready", draft: { to: "clerk@example.invalid", subject: "Question", body: "Please confirm." } };
    run.emailDraftDigest = "original draft digest";
    const before = toView(run).waitingCheckpoint;
    assert.ok(before);
    assert.equal((await takeOverRun(run.id))?.manualControl, "active");
    assert.equal(run.waiting, undefined);
    assert.equal(run.emailDraftDigest, undefined);
    assert.equal(await approve(run.id, true, before), false);
    await resumeRun(run.id);

    run.settlement = undefined;
    run.status = "waiting_person";
    run.waiting = { kind: "person", question: "Which reference number?", takeOver: false };
    assert.equal((await takeOverRun(run.id))?.manualControl, "active");
    assert.equal((await resumeRun(run.id))?.waiting?.kind, "person");
    assert.throws(() => assertInCharge(run), /waiting for the reply/);
  } finally {
    store.runs.delete(run.id);
  }
});
