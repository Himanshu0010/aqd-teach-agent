// One trace id in the logs (docs/platform/ARCHITECTURE.md, "Logs and traces"): an email followed from the signed ingress request
// through its decision (with the real classify stage on a scripted model) to the send of its forward, every step one structured line
// carrying the request's trace id; and the same for what the agent says and does about its owner. Nothing distinctive of the mail, the
// owner's words, a memory entry or a verification code ever reaches a captured line, and addresses are masked.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type pg from "pg";
import { captureLogs, log, newTraceId, TRACE_HEADER, withLogContext, type LogRecord } from "../lib/log";
import { closePlatformPool } from "../lib/platform/db";
import { addMemoryFromDashboard } from "../lib/platform/owner/memory";
import { startEmailVerification, verifyEmailCode, EmailVerificationError } from "../lib/platform/owner/email-verification";
import { forgetEverything } from "../lib/platform/owner/forget";
import { recordOwnerTurnSafely } from "../lib/platform/owner/turns";
import { createPlatformStages } from "../lib/platform/stages";
import { callTool } from "./fixtures/platform-stage-faux";
import { faux, skip, stopRuntime } from "./fixtures/platform-stage-harness";
import { classification } from "./fixtures/platform-stage-inputs";
import { settle, testWorker } from "./fixtures/platform-inbox/worker-harness";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { FINANCE, INGRESS_CREDENTIALS, ingressBody, ingressRequest, newAgent, seedFeed, withIngressEnv } from "./helpers/platform-fixtures";

after(stopRuntime);

/** Runs fn with the app's database pointed at the test schema (the routes read AQD_PLATFORM_DATABASE_URL). */
async function withAppDatabase(pool: pg.Pool, fn: () => Promise<void>): Promise<void> {
  const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
  const url = new URL(testDatabaseUrl()!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const previous = process.env.AQD_PLATFORM_DATABASE_URL;
  process.env.AQD_PLATFORM_DATABASE_URL = url.toString();
  try {
    await fn();
  } finally {
    await closePlatformPool();
    if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
    else process.env.AQD_PLATFORM_DATABASE_URL = previous;
  }
}

/** The first record of `event` that matches, or a failure that lists what was logged. */
function one(records: readonly LogRecord[], event: string, where: (record: LogRecord) => boolean = () => true): LogRecord {
  const found = records.find((record) => record.event === event && where(record));
  assert.ok(found, `${event} was logged; saw ${records.map((record) => record.event).join(", ")}`);
  return found;
}

test("one trace id runs through the logs of an email: ingress, routing, the decide job, the classify stage, the decision, the effect and its send", { skip }, async () => {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      await withAppDatabase(pool, async () => {
        const { POST } = await import("../app/api/platform/ingress/email/route");
        const feed = await seedFeed(pool, { mode: "live" });
        const subject = "SUBJECT-CANARY-7731 invoice for March";
        const text = "BODY-CANARY-7731 Please pay invoice INV-7731 to account DE00 1234.";
        const mail = feed.mail({ messageId: "<log-trace-1@vendor.example.com>", subject, text });
        const traceId = newTraceId();
        const signed = await ingressRequest(ingressBody(mail));
        const headers = new Headers(signed.headers);
        headers.set(TRACE_HEADER, traceId);

        const logs = captureLogs();
        const body = await signed.text();
        const response = await logs.run(() => POST(new Request(signed.url, { method: "POST", headers, body })));
        assert.equal(response.status, 200);
        assert.equal(response.headers.get(TRACE_HEADER), traceId, "the answer names the trace");
        const { eventId } = (await response.json()) as { eventId: string };

        // The worker runs the decision with the real stage runner, whose classify stage asks the scripted model, then the send.
        faux.setResponses([callTool("save_classification", classification())]);
        const worker = testWorker(pool, { stages: createPlatformStages({ db: pool }), logger: log });
        await logs.run(() => settle(worker));
        assert.equal(worker.transport.accepted.length, 1, "the invoice was forwarded");

        const records = logs.records;
        const inTrace = (record: LogRecord) => record.traceId === traceId;
        // The request.
        assert.equal(one(records, "mail.ingress.received").keyId, INGRESS_CREDENTIALS.keyId);
        one(records, "mail.ingress.verified");
        const routed = one(records, "mail.ingress.routed");
        assert.deepEqual([routed.outcome, routed.agentId, routed.skillId, routed.mode, routed.sourceKind], ["matched", feed.agent.id, feed.skill.id, "live", "sender"]);
        const stored = one(records, "mail.ingress.stored");
        assert.deepEqual([stored.eventId, stored.status, stored.created, stored.textLength], [eventId, "admitted", true, text.length]);
        assert.equal(one(records, "job.enqueued", (record) => record.queuedKind === "mail.decide").created, true);
        const request = one(records, "http.request", (record) => record.route === "/api/platform/ingress/email");
        assert.deepEqual([request.method, request.status, typeof request.durationMs], ["POST", 200, "number"]);
        // The decision, with its stage.
        one(records, "job.started", (record) => record.kind === "mail.decide");
        const started = one(records, "stage.started");
        assert.deepEqual([started.stage, started.model, started.stageAttempt, started.resumed], ["classify", "faux/test", 1, false]);
        const finished = one(records, "stage.finished");
        assert.deepEqual([finished.stage, finished.outcome, finished.model, finished.turns], ["classify", "settled", "faux/test", 1]);
        assert.equal(typeof finished.totalTokens, "number");
        assert.equal(typeof finished.costUsd, "number");
        const decided = one(records, "mail.decided");
        assert.deepEqual(
          [decided.eventId, decided.skillId, decided.versionId, decided.mode, decided.action, decided.ruleId, decided.reason, decided.recipientId, decided.classifier],
          [eventId, feed.skill.id, feed.version.id, "live", "forward", "invoice-to-finance", "matched", FINANCE.id, "classified"],
        );
        assert.equal(typeof decided.durationMs, "number");
        const effect = one(records, "outbox.effect_created");
        assert.equal(effect.decisionId, decided.decisionId);
        one(records, "job.enqueued", (record) => record.queuedKind === "outbox.send");
        // The send.
        one(records, "job.started", (record) => record.kind === "outbox.send");
        assert.deepEqual([one(records, "outbox.send_started").transport, one(records, "outbox.send_started").attempt], ["fake", 1]);
        assert.equal(one(records, "mail.transport.response").outcome, "accepted");
        const sent = one(records, "outbox.send_finished");
        assert.deepEqual([sent.effectId, sent.outcome, sent.transportOutcome], [effect.effectId, "sent", "accepted"]);

        // Every line of the email's path carries the request's trace id: an operator finds the whole story with one query.
        const path = records.filter((record) => /^(mail|outbox|stage|job)\./.test(record.event) || record.event === "http.request");
        assert.ok(path.length >= 18, `the path is logged step by step (${path.length} lines)`);
        for (const record of path) assert.ok(inTrace(record), `${record.event} carries the trace`);

        // Nothing of the mail, its addresses or the credentials is in any line.
        const everything = logs.lines.join("\n");
        for (const secret of ["SUBJECT-CANARY", "BODY-CANARY", "INV-7731", "DE00", "log-trace-1@", feed.sender, FINANCE.address, INGRESS_CREDENTIALS.secret]) {
          assert.ok(!everything.includes(secret), `${secret} is not logged`);
        }
      });
    }),
  );
});

test("a memory entry, the owner's words, a verification code and a forget are logged by ids, counts and codes, with the address masked", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const traceId = newTraceId();
    const logs = captureLogs();
    const address = "canary.owner@acme-mail.test";
    let code = "";
    await logs.run(() =>
      withLogContext({ traceId }, async () => {
        const turn = await recordOwnerTurnSafely(pool, { agentId: agent.id, channel: "dashboard", kind: "message", ownerText: "OWNER-CANARY-3317 please keep manuals short" });
        assert.ok(turn);
        await addMemoryFromDashboard(pool, agent.id, "notes", "MEMORY-CANARY-3317 Finance is finance@acme.test.");
        await startEmailVerification(pool, agent.id, address);
        // The code is only in the body of the notice that carries it; it is read from there, as the owner would read their mail.
        code = /\b(\d{6})\b/.exec((await pool.query<{ body: string }>("select body from owner_notices where kind = 'email_code'")).rows[0]!.body)![1]!;
        const wrong = code === "000000" ? "111111" : "000000";
        await assert.rejects(verifyEmailCode(pool, agent.id, wrong), EmailVerificationError);
        assert.equal(await verifyEmailCode(pool, agent.id, code), address);
        await forgetEverything(pool, agent.id, `owner:${agent.ownerId}`);
      }),
    );

    const records = logs.records;
    const turn = one(records, "owner.turn_recorded");
    assert.deepEqual([turn.kind, turn.channel, turn.length], ["message", "dashboard", "21-100"]);
    assert.equal(one(records, "job.enqueued", (record) => record.queuedKind === "memory.review").created, true, "the turn's review is queued under its trace");
    const memory = one(records, "memory.applied");
    assert.deepEqual([memory.target, memory.source, memory.operations, memory.outcomes], ["notes", "dashboard", 1, "added:1"]);
    const sent = one(records, "email_verification.sent");
    assert.equal(sent.address, "c…@acme-mail.test", "the address is masked");
    assert.equal(sent.sendsLeft, 2);
    assert.equal(one(records, "email_verification.failed").reason, "wrong_code");
    assert.equal(one(records, "email_verification.verified").address, "c…@acme-mail.test");
    const forgot = one(records, "owner.forgot");
    assert.deepEqual([forgot.memories, forgot.turns, forgot.via], [1, 1, "owner"]);
    for (const record of records) assert.equal(record.traceId, traceId, `${record.event} carries the trace`);

    const everything = logs.lines.join("\n");
    assert.match(code, /^\d{6}$/);
    for (const secret of ["OWNER-CANARY", "MEMORY-CANARY", "keep manuals short", "finance@acme.test", address, `code is ${code}`, `"${code}"`]) {
      assert.ok(!everything.includes(secret), `${secret} is not logged`);
    }
  });
});
