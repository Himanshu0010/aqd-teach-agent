// The whole personal-agent loop, in process, against PostgreSQL: `npm run platform:e2e`.
//
// Two people each get a personal agent. Agent A is taught an "invoice triage" skill from a narrated goal and a synthetic
// history: the worker interprets the goal, the owner confirms the example scope, the worker acquires and researches the
// history in batches and writes a manual with a batch of questions, the owner answers them in one go and names where
// invoices go, the worker revises the manual and replays it on held-out mail, and the owner approves it by its digest.
// The owner then enrolls the feed with a signed test message through the real ingress route, starts in shadow mode (decisions
// logged, nothing queued to send), goes live (one forward, one review, one skip, nothing sent twice on redelivery), and
// pauses (new mail is ignored). Agent B, at the same shared address with a different feed, gets only its own decisions and
// cannot reach any of A's records.
//
// What is real: the PostgreSQL schema and every repository function, the worker loop with its leases and sweeps, the stage
// runner and the Flue runtime, the signed ingress route handler, the outbox. What is scripted: the model (a faux provider
// answering from the stage input, see test/fixtures/platform-inbox/scripted-model.ts, unless `--real-model`) and the mail
// provider (FakeTransport, so nothing leaves the process). The run uses its own database schema, dropped afterwards.
//
//   npm run platform:e2e                 # needs AQD_PLATFORM_DATABASE_URL; prints a summary
//   npm run platform:e2e -- --real-model # PLATFORM_MODEL answers the stages (a real model; assertions on its wording are skipped)
//   npm run platform:e2e -- --keep       # keep the scratch schema for inspection
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { POST } from "../app/api/platform/ingress/email/route";
import { enrollBinding, enrollmentCode, EnrollmentProofError, getActivation, setActivation } from "../lib/platform/activations";
import { listActivity } from "../lib/platform/activity";
import { ensurePersonalAgent, getAgent } from "../lib/platform/agents";
import { isAttachmentStillCurrent } from "../lib/platform/attachment-check";
import { closePlatformPool } from "../lib/platform/db";
import { enqueueJob } from "../lib/platform/jobs";
import { OutboxEffectNotFoundError, resolveUnknownEffect } from "../lib/platform/outbox";
import { EVALUATOR_VERSION } from "../lib/platform/policy";
import { policyReplay } from "../lib/platform/replay";
import { confirmScope, getResearchRun, startResearch, submitAnswers, type StoredReplayMetrics } from "../lib/platform/research";
import { approveVersion, createEmailSkill, getSkill, getVersion, listVersions, proposalDigest, StaleApprovalError } from "../lib/platform/skills";
import { importCsv, importEml } from "../lib/platform/sources/import";
import { attachmentSnapshot, attachSubagent, listAttachments, updateAttachment } from "../lib/platform/subagents";
import { createPlatformStages } from "../lib/platform/stages";
import { FakeTransport } from "../lib/platform/transport/fake";
import { createPlatformWorker, type PlatformWorker } from "../lib/platform/worker";
import {
  CORPUS_A,
  CORPUS_B,
  FEED_LIST_IDS,
  MANUAL_B,
  NEW_MAIL_A,
  NEW_MAIL_B,
  newMailByName,
  OWNER_ANSWERS_A,
  OWNER_RECIPIENT_A,
  RECIPIENT_B,
  type NewMail,
} from "../test/fixtures/platform-inbox";
import { withScratchSchema } from "../test/fixtures/platform-inbox/scratch-schema";
import { installScriptedModel, type ScriptedModel } from "../test/fixtures/platform-inbox/scripted-model";
import { recordingLogger, sleep, waitFor } from "../test/fixtures/platform-inbox/worker-harness";
import { seedApproved } from "../test/helpers/platform-fixtures";
import { buildIngressBody, buildSimMessage, signedHeaders, type SimOptions } from "./platform-mail-sim";

const ACTOR_PREFIX = "owner:";
const SHARED_ADDRESS = "agent@agents.example.org";
const RELAY = "googlegroups.com";
const INGRESS_URL = "http://localhost/api/platform/ingress/email";
/** Fixtures delivered while live: one invoice (the only forward), and mail that must never be sent on. */
const LIVE_FIXTURES = ["invoice-vendor", "bank-change", "dsn", "attachment-only", "injection"] as const;

export { withScratchSchema };

export type E2eOptions = {
  /** A pool on the schema the run uses (tests: `withTestSchema`; the script: `withScratchSchema`). */
  pool: pg.Pool;
  /** The database's connection string, without a schema: the ingress route opens its own pool on the pool's schema. */
  databaseUrl: string;
  /** Let `PLATFORM_MODEL` answer the stages instead of the scripted model. Slow, and assertions on the model's wording are skipped. */
  realModel?: boolean;
  /** Receives one line per step. Default: silent. */
  log?: (line: string) => void;
};

export type DecisionRow = { fixture: string; phase: "shadow" | "live" | "paused" | "agent-b"; mode: string; action: string; ruleId: string | null; reason: string; effect: string | null };

export type E2eSummary = {
  realModel: boolean;
  timeline: { step: string; ms: number }[];
  totalMs: number;
  research: {
    historyAccepted: number;
    historyExcluded: number;
    batches: number;
    questions: number;
    firstReplay: StoredReplayMetrics;
    finalReplay: StoredReplayMetrics;
    reviewerNotes: boolean;
    rules: { id: string; action: string; priority: number }[];
  };
  version: { id: string; version: number; digest: string };
  decisions: DecisionRow[];
  sends: { to: string; subject: string; agent: "A" | "B" }[];
  isolation: string[];
  modelTurns: Record<string, number>;
  reviewerTurns: number;
  agentRevisionBumps: { onAttach: number; onDisable: number };
};

// ---------------------------------------------------------------------------------------------------------------
// The run

type Phase = DecisionRow["phase"];

export async function runPlatformE2e(options: E2eOptions): Promise<E2eSummary> {
  const { pool } = options;
  const realModel = options.realModel === true;
  const log = options.log ?? (() => undefined);
  const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
  const routeUrl = new URL(options.databaseUrl);
  routeUrl.searchParams.set("options", `-c search_path=${schema}`);
  const secret = randomBytes(32).toString("hex");
  const keyId = "e2e-ingress-key";

  return withEnv(
    {
      AQD_PLATFORM_DATABASE_URL: routeUrl.toString(),
      AQD_EMAIL_INGRESS_SECRET: secret,
      AQD_EMAIL_INGRESS_KEY_ID: keyId,
      AQD_AGENT_EMAIL_ADDRESS: SHARED_ADDRESS,
      AQD_TRUSTED_LIST_RELAY_DOMAINS: RELAY,
      AQD_OUTBOUND_DISABLED: undefined,
      // The run is self-contained: its own in-memory Flue database, never the file a real worker uses.
      PLATFORM_FLUE_DB: ":memory:",
      // The scripted model answers every stage; installScriptedModel sets these, and they are put back afterwards.
      ...(realModel ? {} : { PLATFORM_MODEL: "faux/test", PLATFORM_SYNTH_MODEL: undefined, PLATFORM_CLASSIFY_MODEL: undefined }),
    },
    async () => {
      const started = Date.now();
      const timeline: E2eSummary["timeline"] = [];
      const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
        const begun = Date.now();
        log(`- ${name}`);
        try {
          return await fn();
        } finally {
          timeline.push({ step: name, ms: Date.now() - begun });
        }
      };

      const model: ScriptedModel | null = realModel ? null : installScriptedModel();
      const transport = new FakeTransport();
      const logger = recordingLogger();
      const stages = createPlatformStages({ db: pool });
      const worker: PlatformWorker = createPlatformWorker({
        pool,
        stages,
        transport,
        gmailFor: () => {
          throw new Error("The end-to-end run does not read Gmail.");
        },
        owner: "e2e-worker",
        pollMs: 25,
        leaseMs: 30_000,
        sharedAddress: SHARED_ADDRESS,
        logger: logger.logger,
      });
      const timeoutMs = realModel ? 25 * 60_000 : 45_000;
      const until = <T>(check: () => Promise<T | false | null | undefined>, what: string) => waitFor(check, timeoutMs, what);

      const suffix = randomUUID().slice(0, 8);
      const listA = `invoices-${suffix}.${FEED_LIST_IDS.a}`;
      const listB = `purchasing-${suffix}.${FEED_LIST_IDS.b}`;
      const decisions: DecisionRow[] = [];
      const isolation: string[] = [];

      // -- two people, two agents --------------------------------------------------------------------------------------
      const { a: agentA, b: agentB } = await step("provision the personal agents of two people", async () => {
        const a = await ensurePersonalAgent(pool, `e2e-owner-a-${suffix}`, "Agent A");
        const b = await ensurePersonalAgent(pool, `e2e-owner-b-${suffix}`, "Agent B");
        assert.notEqual(a.id, b.id, "each person has their own agent");
        assert.equal((await ensurePersonalAgent(pool, a.ownerId)).id, a.id, "provisioning twice finds the same agent");
        return { a, b };
      });
      const actorA = `${ACTOR_PREFIX}${agentA.ownerId}`;
      const actorB = `${ACTOR_PREFIX}${agentB.ownerId}`;

      await worker.start();
      try {
        // -- the owner adds a specialist subagent ---------------------------------------------------------------------
        const { reviewer, bumpOnAttach } = await step("agent A attaches the evidence-reviewer subagent", async () => {
          const before = (await getAgent(pool, agentA.id))!.revision;
          const attachment = await attachSubagent(pool, agentA.id, { templateId: "evidence-reviewer", displayName: "Evidence reviewer", allowedStages: ["research", "synthesis"], skillIds: null }, actorA);
          const after = (await getAgent(pool, agentA.id))!.revision;
          assert.equal(after, before + 1, "an attachment bumps the agent revision");
          assert.deepEqual((await attachmentSnapshot(pool, agentA.id, { stage: "research", skillId: randomUUID() })).attachments.map((entry) => entry.templateId), ["evidence-reviewer"]);
          return { reviewer: attachment, bumpOnAttach: after - before };
        });

        // -- the skill, narrated ------------------------------------------------------------------------------------
        const skill = await step("agent A creates the Invoice triage email skill from a narrated goal", async () => {
          const created = await createEmailSkill(pool, agentA.id, { title: CORPUS_A.title, goal: CORPUS_A.goal, narration: CORPUS_A.narration }, actorA);
          assert.equal(created.authoringState, "draft");
          return created;
        });
        const imported = await step("agent A imports its history (a CSV and a few .eml files)", async () => {
          const csv = await importCsv(pool, { agentId: agentA.id, skillId: skill.id, csv: CORPUS_A.csv, actor: actorA });
          const eml = await importEml(pool, { agentId: agentA.id, skillId: skill.id, files: CORPUS_A.eml, actor: actorA });
          assert.equal(csv.accepted, 29, "30 rows, one an exact duplicate");
          assert.deepEqual(csv.excluded.map((entry) => entry.reason), ["duplicate"]);
          assert.equal(eml.accepted, 3);
          return { accepted: csv.accepted + eml.accepted, excluded: csv.excluded.length + eml.excluded.length };
        });

        // -- research: interpret, scope, acquire, evidence, synthesis, questions ---------------------------------------
        const runId = await step("startResearch: the worker interprets the goal", async () => {
          const run = await startResearch(pool, { agentId: agentA.id, skillId: skill.id, actor: actorA });
          const waiting = await until(async () => {
            const current = await getResearchRun(pool, agentA.id, skill.id, run.id);
            if (current?.status === "failed") throw new Error(`Research failed: ${current.error}`);
            return current?.status === "awaiting_scope" ? current : false;
          }, "the brief");
          assert.ok(waiting.brief?.permittedActions.includes("review"));
          assert.ok(waiting.brief?.forbiddenActions.includes("reply"), "the brief keeps the owner's 'never reply'");
          return run.id;
        });
        const asked = await step("confirmScope (import): the worker acquires, researches in batches, and writes the manual with its questions", async () => {
          await confirmScope(pool, { agentId: agentA.id, skillId: skill.id, runId, scope: { source: { kind: "import" } }, actor: actorA });
          return until(async () => {
            const current = await getResearchRun(pool, agentA.id, skill.id, runId);
            if (current?.status === "failed") throw new Error(`Research failed: ${current.error}`);
            return current?.status === "needs_answers" ? current : false;
          }, "the first manual");
        });
        const questions = asked.proposal!.questions;
        assert.ok(questions.length >= 3 && questions.length <= 7, `the questions come in one batch of 3 to 7 (got ${questions.length})`);
        assert.ok(questions.every((question) => question.defaultOutcome === "review"), "an unanswered question defaults to review");
        const firstReplay = asked.metrics.replay as StoredReplayMetrics;
        assert.equal(firstReplay.revision, 1);
        assert.equal(firstReplay.repeatable, true, "the replay of the first manual repeats");
        assert.ok(firstReplay.items >= 5, "a held-out set was replayed");
        assert.ok(asked.progress !== null && asked.progress.batches >= 1 && asked.progress.done === asked.progress.batches, "every evidence batch was researched");
        assert.equal((await getSkill(pool, agentA.id, skill.id))!.authoringState, "needs_answers");
        if (model !== null) {
          assert.ok(asked.proposal!.reviewerNotes, "the attached reviewer's validated notes are in the manual");
          assert.ok(model.reviewerTurns >= 2, "the reviewer was consulted");
        }

        const ready = await step("submitAnswers: all answers at once, with finance@example.com as the owner's recipient", async () => {
          const answers = realModel ? Object.fromEntries(questions.map((question) => [question.id, question.choices[0]?.id ?? "review"])) : { ...OWNER_ANSWERS_A };
          if (!realModel) assert.deepEqual(Object.keys(answers).sort(), questions.map((question) => question.id).sort(), "the answers cover exactly the questions asked");
          await submitAnswers(pool, { agentId: agentA.id, skillId: skill.id, runId, answers, recipients: [OWNER_RECIPIENT_A], actor: actorA });
          return until(async () => {
            const current = await getResearchRun(pool, agentA.id, skill.id, runId);
            if (current?.status === "failed") throw new Error(`Research failed: ${current.error}`);
            return current?.status === "ready_for_review" ? current : false;
          }, "the revised manual");
        });
        assert.equal(ready.proposal!.questions.length, 0, "every question was settled");
        assert.deepEqual(ready.recipients.map((recipient) => [recipient.address, recipient.source]), [["finance@example.com", "owner"]]);
        const finalReplay = ready.metrics.replay as StoredReplayMetrics;
        assert.equal(finalReplay.revision, 2);
        assert.equal(finalReplay.repeatable, true);
        assert.ok(finalReplay.agreement.compared > 0, "some held-out messages carry a known outcome to compare with");
        assert.ok(ready.proposal!.recipients.every((recipient) => recipient.address === "finance@example.com"), "the manual only names the owner's recipient");
        if (!realModel) {
          assert.ok(finalReplay.agreement.rate !== null && finalReplay.agreement.rate >= 0.75, `replay agreement ${finalReplay.agreement.rate}`);
          assert.ok(finalReplay.forwardPrecision.predicted >= 1 && finalReplay.forwardPrecision.rate === 1, "every forward the manual would make on held-out mail was right");
          assert.ok(ready.proposal!.rules.some((rule) => rule.id === "statements-review"), "an answer changed a rule");
        }

        // -- approval ---------------------------------------------------------------------------------------------------
        const version = await step("approveVersion: the owner approves the manual by its digest", async () => {
          const current = (await getAgent(pool, agentA.id))!;
          const digest = proposalDigest({ manual: ready.proposal, recipients: ready.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: current.revision });
          const approved = await approveVersion(pool, { agentId: agentA.id, skillId: skill.id, runId, revision: ready.revision, expectedDigest: digest, approvedBy: actorA, evaluatorVersion: EVALUATOR_VERSION });
          assert.equal(approved.digest, digest);
          assert.equal(approved.version, 1);
          await assert.rejects(
            () => approveVersion(pool, { agentId: agentA.id, skillId: skill.id, runId, revision: ready.revision, expectedDigest: digest, approvedBy: actorA, evaluatorVersion: EVALUATOR_VERSION }),
            (error) => error instanceof StaleApprovalError || (error as Error).name === "AuthoringTransitionError",
            "an approval cannot be replayed",
          );
          return approved;
        });
        await step("replay.fresh: the worker replays the approved version on held-out mail", async () => {
          await enqueueJob(pool, { kind: "replay.fresh", agentId: agentA.id, refId: version.id, payload: { versionId: version.id } });
          await until(async () => (await count(pool, "select 1 from replay_items where version_id = $1 and kind = 'fresh' and agent_id = $2", [version.id, agentA.id])) >= finalReplay.items, "the fresh replay");
          const policy = await policyReplay(pool, { agentId: agentA.id, versionId: version.id });
          assert.equal(policy.repeatable, true);
          assert.equal(policy.metrics.items, finalReplay.items);
        });

        // -- enrolling the feed through the real ingress route ----------------------------------------------------------------
        const deliver = deliverer(secret, keyId);
        const bindingA = await step("agent A enrolls its feed: a signed test message with the enrollment code goes through the real ingress route", async () => {
          const code = enrollmentCode(agentA.id, skill.id);
          const test = await deliver({ source: { kind: "fixture", name: "invoice-vendor" }, from: "owner-a@team.example.org", listId: listA, dkimDomain: RELAY, enrollCode: code, freshId: true });
          assert.equal(test.httpStatus, 200);
          assert.equal(test.status, "unassigned", "nobody has enrolled the feed yet");
          // Another person cannot use A's captured message to enroll anything of theirs.
          const skillB0 = await createEmailSkill(pool, agentB.id, { title: "Probe", goal: "Probe skill." }, actorB);
          await assert.rejects(() => enrollBinding(pool, { agentId: agentB.id, skillId: skillB0.id, eventId: test.eventId }, actorB), EnrollmentProofError);
          const binding = await enrollBinding(pool, { agentId: agentA.id, skillId: skill.id, eventId: test.eventId }, actorA);
          assert.equal(binding.sourceIdentity, `list:${listA}`);
          assert.equal(binding.sharedAddress, SHARED_ADDRESS);
          return binding;
        });

        // -- shadow ---------------------------------------------------------------------------------------------------------
        await step("shadow mode: new mail is decided and logged, and nothing is queued to send", async () => {
          const activation = await setActivation(pool, { agentId: agentA.id, skillId: skill.id, versionId: version.id, mode: "shadow", actor: actorA });
          assert.equal(activation.mode, "shadow");
          const events = await deliverAll(deliver, NEW_MAIL_A, { listId: listA });
          await settled(pool, agentA.id, events.map((event) => event.eventId), until);
          decisions.push(...(await decisionRows(pool, agentA.id, events, "shadow")));
          if (!realModel) expectDecisions(decisions.filter((row) => row.phase === "shadow"), NEW_MAIL_A);
          assert.equal(await count(pool, "select 1 from outbox_effects where agent_id = $1", [agentA.id]), 0, "shadow mode never writes an outbox row");
          assert.equal(await count(pool, "select 1 from jobs where kind = 'outbox.send' and agent_id = $1", [agentA.id]), 0);
          assert.equal(transport.calls.length, 0, "and sends nothing");
          assert.ok(decisions.some((row) => row.action === "forward") || realModel, "the invoice would have been forwarded");
        });

        // -- live ---------------------------------------------------------------------------------------------------------------
        const invoiceDelivery = await step("live mode: one forward to finance@example.com, a review for the bank change, a skip for the delivery report", async () => {
          const activation = await setActivation(pool, { agentId: agentA.id, skillId: skill.id, versionId: version.id, mode: "live", allowedRecipients: [OWNER_RECIPIENT_A.address], actor: actorA });
          assert.equal(activation.mode, "live");
          assert.equal(activation.generation, 2, "going live bumped the generation");
          const live = LIVE_FIXTURES.map((name) => newMailByName(name));
          const events = await deliverAll(deliver, live, { listId: listA });
          await settled(pool, agentA.id, events.map((event) => event.eventId), until);
          const forwards = (await decisionRows(pool, agentA.id, events, "live")).filter((row) => row.action === "forward");
          if (!realModel) assert.equal(forwards.length, 1, "exactly one message is forwarded");
          await until(async () => (await count(pool, "select 1 from outbox_effects where agent_id = $1 and status = 'sent'", [agentA.id])) === forwards.length, "the forwards to be sent");
          // Read the decisions again, now that their effects have settled.
          const rows = await decisionRows(pool, agentA.id, events, "live");
          decisions.push(...rows);
          if (!realModel) expectDecisions(rows, live);
          assert.equal(await count(pool, "select 1 from outbox_effects where agent_id = $1", [agentA.id]), forwards.length, "only forwards have an effect");
          assert.equal(transport.accepted.length, forwards.length, "exactly one send per forward");
          for (const message of transport.accepted) {
            assert.equal(message.to, OWNER_RECIPIENT_A.address);
            assert.equal(message.from, SHARED_ADDRESS);
            assert.match(message.subject, /^Fwd: /);
            assert.match(message.text, /not written by the agent/, "the forward says who wrote the original");
          }
          return events.find((event) => event.fixture === "invoice-vendor")!;
        });
        await step("redelivery: the Email Worker retries the invoice, and nothing is sent twice", async () => {
          const sendsBefore = transport.calls.length;
          const again = await deliver.redeliver(invoiceDelivery.rawBody);
          assert.equal(again.status, "duplicate");
          assert.equal(again.eventId, invoiceDelivery.eventId);
          await sleep(150); // Give a wrongly queued send time to show up.
          await quiet(pool, agentA.id, until);
          assert.equal(transport.calls.length, sendsBefore, "the transport saw no new send");
          assert.equal(await count(pool, "select 1 from decisions where event_id = $1", [invoiceDelivery.eventId]), 1, "and the message has one decision");
        });

        // -- pause --------------------------------------------------------------------------------------------------------------
        await step("pause: new mail arrives and nothing more is decided or sent", async () => {
          const sendsBefore = transport.calls.length;
          const decisionsBefore = await count(pool, "select 1 from decisions where agent_id = $1", [agentA.id]);
          const activation = await setActivation(pool, { agentId: agentA.id, skillId: skill.id, versionId: version.id, mode: "paused", actor: actorA });
          assert.equal(activation.mode, "paused");
          const events = await deliverAll(deliver, [newMailByName("invoice-vendor"), newMailByName("invoice-paperco")], { listId: listA });
          for (const event of events) assert.equal(event.status, "admitted");
          await sleep(150);
          await quiet(pool, agentA.id, until);
          assert.equal(await count(pool, "select 1 from jobs where kind = 'mail.decide' and ref_id = any($1::text[])", [events.map((event) => event.eventId)]), 0, "a paused skill gets no decision job");
          assert.equal(await count(pool, "select 1 from decisions where agent_id = $1", [agentA.id]), decisionsBefore);
          assert.equal(transport.calls.length, sendsBefore, "no more sends");
          const paused = await pool.query<{ mode: string }>("select mode from inbound_events where id = any($1::uuid[])", [events.map((event) => event.eventId)]);
          assert.deepEqual(paused.rows.map((row) => row.mode), ["paused", "paused"], "the mail was recorded as arriving while paused");
        });

        // -- agent B ----------------------------------------------------------------------------------------------------------
        await step("agent B, at the same shared address with another feed, gets only its own decisions", async () => {
          const seeded = await seedApproved(pool, { agent: agentB, recipients: [RECIPIENT_B], manual: MANUAL_B, title: CORPUS_B.title });
          const code = enrollmentCode(agentB.id, seeded.skill.id);
          const test = await deliver({ source: { kind: "fixture", name: "b-purchase-order" }, from: "owner-b@b-corp.example.net", listId: listB, dkimDomain: RELAY, enrollCode: code, freshId: true });
          assert.equal(test.status, "unassigned");
          const binding = await enrollBinding(pool, { agentId: agentB.id, skillId: seeded.skill.id, eventId: test.eventId }, actorB);
          assert.equal(binding.sourceIdentity, `list:${listB}`);
          assert.notEqual(binding.sourceIdentity, bindingA.sourceIdentity);
          await setActivation(pool, { agentId: agentB.id, skillId: seeded.skill.id, versionId: seeded.version.id, mode: "live", allowedRecipients: [RECIPIENT_B.address], actor: actorB });

          const sendsBefore = transport.accepted.length;
          const events = await deliverAll(deliver, NEW_MAIL_B, { listId: listB });
          await settled(pool, agentB.id, events.map((event) => event.eventId), until);
          await until(async () => transport.accepted.length === sendsBefore + 2 && (await count(pool, "select 1 from outbox_effects where agent_id = $1 and status = 'sent'", [agentB.id])) === 2, "B's two forwards");
          const rows = await decisionRows(pool, agentB.id, events, "agent-b");
          decisions.push(...rows);
          expectDecisions(rows, NEW_MAIL_B);
          assert.deepEqual(transport.accepted.slice(sendsBefore).map((message) => message.to), [RECIPIENT_B.address, RECIPIENT_B.address]);
          assert.equal(await count(pool, "select 1 from decisions where agent_id = $1", [agentB.id]), 3, "B has its three decisions and none of A's");
          assert.equal(await count(pool, "select 1 from decisions where agent_id = $1 and skill_id = $2", [agentB.id, skill.id]), 0);
          assert.equal(await count(pool, "select 1 from inbound_events where agent_id = $1 and skill_id = $2", [agentB.id, skill.id]), 0, "none of A's mail was routed to B");
          assert.equal(await count(pool, "select 1 from outbox_effects where agent_id = $1 and recipient = $2", [agentA.id, RECIPIENT_B.address]), 0, "nor B's mail forwarded for A");

          // B cannot read or change anything of A's, by id: it looks exactly like an id that does not exist.
          const effectA = (await pool.query<{ id: string }>("select id from outbox_effects where agent_id = $1 limit 1", [agentA.id])).rows[0]!.id;
          assert.equal(await getSkill(pool, agentB.id, skill.id), null);
          assert.equal(await getVersion(pool, agentB.id, version.id), null);
          assert.deepEqual(await listVersions(pool, agentB.id, skill.id), []);
          assert.equal(await getResearchRun(pool, agentB.id, skill.id, runId), null);
          assert.equal(await getActivation(pool, agentB.id, skill.id), null);
          assert.deepEqual(await listActivity(pool, agentB.id, { skillId: skill.id }), []);
          assert.ok((await listActivity(pool, agentB.id)).every((item) => item.skillId === seeded.skill.id), "B's activity is B's skill only");
          assert.ok((await listActivity(pool, agentA.id)).every((item) => item.skillId === skill.id), "A's activity is A's skill only");
          assert.deepEqual(await listAttachments(pool, agentB.id), [], "B has no subagents of A's");
          assert.equal(await isAttachmentStillCurrent({ agentId: agentB.id, attachmentId: reviewer.id, revision: reviewer.revision, stage: "research" }), false);
          await assert.rejects(() => setActivation(pool, { agentId: agentB.id, skillId: skill.id, versionId: version.id, mode: "paused", actor: actorB }), (error) => (error as Error).name === "SkillNotFoundError");
          await assert.rejects(() => resolveUnknownEffect(pool, agentB.id, effectA, "not_sent", actorB), OutboxEffectNotFoundError);
          isolation.push("B cannot read A's skill, version, research run, activation, activity, subagents, or send effects by id", "A's mail never reaches B and B's never reaches A");
        });

        // -- disabling the reviewer bumps the revision -------------------------------------------------------------------------
        const bumpOnDisable = await step("agent A disables its reviewer: the agent revision is bumped and the old attachment is no longer current", async () => {
          const before = (await getAgent(pool, agentA.id))!.revision;
          const bBefore = (await getAgent(pool, agentB.id))!.revision;
          const updated = await updateAttachment(pool, agentA.id, reviewer.id, { enabled: false }, actorA);
          assert.equal(updated.enabled, false);
          const after = (await getAgent(pool, agentA.id))!.revision;
          assert.equal(after, before + 1);
          assert.equal((await getAgent(pool, agentB.id))!.revision, bBefore, "B's revision did not move");
          assert.equal(await isAttachmentStillCurrent({ agentId: agentA.id, attachmentId: reviewer.id, revision: reviewer.revision, stage: "synthesis" }), false);
          assert.deepEqual((await attachmentSnapshot(pool, agentA.id, { stage: "synthesis", skillId: skill.id })).attachments, []);
          assert.ok(after > version.capabilityRevision, "a new approval would be bound to the new capabilities");
          return after - before;
        });

        // -- the run left nothing broken ------------------------------------------------------------------------------------
        await step("nothing failed along the way", async () => {
          assert.equal(await count(pool, "select 1 from jobs where status = 'failed'"), 0, "no job failed");
          assert.deepEqual(logger.named("job.error").map((event) => event.fields.error), [], "no handler raised an error");
          assert.equal(await count(pool, "select 1 from outbox_effects where status in ('unknown', 'failed', 'suppressed')"), 0, "no send was uncertain or refused");
          assert.equal(await count(pool, "select 1 from jobs where status in ('queued', 'leased')"), 0, "the queue is empty");
        });

        const effects = await pool.query<{ agent_id: string; recipient: string; payload: { subject: string } }>("select agent_id, recipient, payload from outbox_effects order by created_at");
        const summary: E2eSummary = {
          realModel,
          timeline,
          totalMs: Date.now() - started,
          research: {
            historyAccepted: imported.accepted,
            historyExcluded: imported.excluded,
            batches: asked.progress?.batches ?? 0,
            questions: questions.length,
            firstReplay,
            finalReplay,
            reviewerNotes: asked.proposal!.reviewerNotes !== undefined,
            rules: ready.proposal!.rules.map((rule) => ({ id: rule.id, action: rule.action, priority: rule.priority })),
          },
          version: { id: version.id, version: version.version, digest: version.digest },
          decisions,
          sends: effects.rows.map((row) => ({ to: row.recipient, subject: row.payload.subject, agent: row.agent_id === agentA.id ? ("A" as const) : ("B" as const) })),
          isolation,
          modelTurns: Object.fromEntries([...new Set(model?.turns.map((turn) => turn.task) ?? [])].map((task) => [task, model!.turns.filter((turn) => turn.task === task).length])),
          reviewerTurns: model?.reviewerTurns ?? 0,
          agentRevisionBumps: { onAttach: bumpOnAttach, onDisable: bumpOnDisable },
        };
        return summary;
      } finally {
        await worker.stop();
        await closePlatformPool();
      }
    },
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Delivering mail through the real route

type Delivered = { httpStatus: number; status: string; eventId: string; rawBody: string; fixture: string };
type Deliverer = ((options: Omit<SimOptions, "to" | "auth" | "url" | "keyId" | "secret"> & { fixture?: string }) => Promise<Delivered>) & { redeliver: (rawBody: string) => Promise<Delivered> };

/** Signs a message the way the Email Worker does and hands it to the route handler in process. */
function deliverer(secret: string, keyId: string): Deliverer {
  const post = async (rawBody: string, fixture: string): Promise<Delivered> => {
    const headers = await signedHeaders({ url: INGRESS_URL, keyId, secret }, rawBody);
    const response = await POST(new Request(INGRESS_URL, { method: "POST", headers, body: rawBody }));
    const body = (await response.json()) as { status?: string; eventId?: string };
    return { httpStatus: response.status, status: body.status ?? "", eventId: body.eventId ?? "", rawBody, fixture };
  };
  const send: Deliverer = Object.assign(
    async (options: Parameters<Deliverer>[0]) => {
      const message = buildSimMessage({ ...options, to: SHARED_ADDRESS, auth: "pass" });
      const name = options.source.kind === "fixture" ? options.source.name : "raw";
      return post(JSON.stringify(buildIngressBody(message)), name);
    },
    { redeliver: (rawBody: string) => post(rawBody, "redelivery") },
  );
  return send;
}

/** Delivers each fixture through the feed, with a fresh Message-ID, and checks each was admitted for a decision. */
async function deliverAll(deliver: Deliverer, fixtures: readonly NewMail[], feed: { listId: string }): Promise<Delivered[]> {
  const delivered: Delivered[] = [];
  for (const fixture of fixtures) {
    const result = await deliver({ source: { kind: "fixture", name: fixture.name }, listId: feed.listId, dkimDomain: RELAY, freshId: true });
    assert.equal(result.httpStatus, 200, `${fixture.name} was accepted`);
    assert.equal(result.status, "admitted", `${fixture.name} reached its skill through the feed`);
    delivered.push(result);
  }
  return delivered;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the database

async function count(pool: pg.Pool, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from (${sql}) as counted`, params);
  return rows[0]!.n;
}

/** Waits until every event has a decision. */
async function settled(pool: pg.Pool, agentId: string, eventIds: readonly string[], until: <T>(check: () => Promise<T | false | null | undefined>, what: string) => Promise<T>): Promise<void> {
  await until(async () => (await count(pool, "select 1 from decisions where agent_id = $1 and event_id = any($2::uuid[])", [agentId, eventIds])) === eventIds.length, "the decisions");
}

/** Waits until the agent has no job queued or running. */
async function quiet(pool: pg.Pool, agentId: string, until: <T>(check: () => Promise<T | false | null | undefined>, what: string) => Promise<T>): Promise<void> {
  await until(async () => (await count(pool, "select 1 from jobs where agent_id = $1 and status in ('queued', 'leased')", [agentId])) === 0, "the queue to drain");
}

async function decisionRows(pool: pg.Pool, agentId: string, events: readonly Delivered[], phase: Phase): Promise<DecisionRow[]> {
  const { rows } = await pool.query<{ event_id: string; mode: string; action: string; rule_id: string | null; reason: string; effect_status: string | null }>(
    `select d.event_id, d.mode, d.action, d.rule_id, d.reason,
            (select o.status from outbox_effects o where o.decision_id = d.id and o.agent_id = d.agent_id limit 1) as effect_status
     from decisions d where d.agent_id = $1 and d.event_id = any($2::uuid[])`,
    [agentId, events.map((event) => event.eventId)],
  );
  return events.map((event) => {
    const row = rows.find((entry) => entry.event_id === event.eventId);
    assert.ok(row, `${event.fixture} has a decision`);
    return { fixture: event.fixture, phase, mode: row.mode, action: row.action, ruleId: row.rule_id, reason: row.reason, effect: row.effect_status };
  });
}

/** Each decided message got what its fixture says the manual does with it. */
function expectDecisions(rows: readonly DecisionRow[], fixtures: readonly NewMail[]): void {
  for (const row of rows) {
    const fixture = fixtures.find((candidate) => candidate.name === row.fixture);
    assert.ok(fixture, `${row.fixture} is a known fixture`);
    assert.equal(row.action, fixture.expect.action, `${row.fixture}: action (${row.reason})`);
    assert.equal(row.ruleId, fixture.expect.ruleId, `${row.fixture}: rule`);
    assert.ok(row.reason === fixture.expect.reason || row.reason.startsWith(`${fixture.expect.reason}:`), `${row.fixture}: reason ${row.reason}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Environment, schemas, output

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const percent = (rate: number | null) => (rate === null ? "n/a" : `${Math.round(rate * 100)}%`);

/** The run, readable. */
export function formatSummary(summary: E2eSummary): string {
  const replay = (label: string, metrics: StoredReplayMetrics) =>
    `  ${label}: ${metrics.items} held-out messages, agreement ${percent(metrics.agreement.rate)} (${metrics.agreement.agreed}/${metrics.agreement.compared}), forward precision ${percent(metrics.forwardPrecision.rate)} (${metrics.forwardPrecision.correct}/${metrics.forwardPrecision.predicted}), review rate ${percent(metrics.reviewRate)}, repeatable ${metrics.repeatable}`;
  const lines = [
    `End-to-end run passed in ${seconds(summary.totalMs)} (${summary.realModel ? "real model" : "scripted model"}).`,
    "",
    "Steps",
    ...summary.timeline.map((entry) => `  ${seconds(entry.ms).padStart(6)}  ${entry.step}`),
    "",
    "Research",
    `  history: ${summary.research.historyAccepted} messages imported, ${summary.research.historyExcluded} left out; ${summary.research.batches} evidence batch(es)`,
    `  questions asked in one batch: ${summary.research.questions}; reviewer notes in the manual: ${summary.research.reviewerNotes ? "yes" : "no"}`,
    replay("revision 1", summary.research.firstReplay),
    replay("revision 2", summary.research.finalReplay),
    `  rules: ${summary.research.rules.map((rule) => `${rule.id} (${rule.action}, ${rule.priority})`).join("; ")}`,
    `  approved as version ${summary.version.version}, digest ${summary.version.digest.slice(0, 12)}...`,
    "",
    "Decisions",
    ...summary.decisions.map((row) => `  ${row.phase.padEnd(8)} ${row.fixture.padEnd(22)} ${row.action.padEnd(8)} ${(row.ruleId ?? "-").padEnd(24)} ${row.reason}${row.effect ? `  [effect ${row.effect}]` : ""}`),
    "",
    `Sends (${summary.sends.length}): ${summary.sends.map((send) => `${send.agent} -> ${send.to} "${send.subject}"`).join("; ")}`,
    `Isolation: ${summary.isolation.join("; ")}`,
    `Agent revision: +${summary.agentRevisionBumps.onAttach} on attaching the reviewer, +${summary.agentRevisionBumps.onDisable} on disabling it`,
  ];
  if (!summary.realModel) lines.push(`Scripted model turns: ${Object.entries(summary.modelTurns).map(([task, turns]) => `${task} ${turns}`).join(", ")}; reviewer ${summary.reviewerTurns}`);
  return lines.join("\n");
}

async function main(argv: readonly string[]): Promise<number> {
  const flags = new Set(argv);
  for (const flag of flags) if (!["--real-model", "--keep"].includes(flag)) throw new Error(`Unknown option ${JSON.stringify(flag.slice(0, 40))}. Options: --real-model, --keep.`);
  const url = process.env.AQD_PLATFORM_DATABASE_URL?.trim();
  if (!url) throw new Error("AQD_PLATFORM_DATABASE_URL is not set; the end-to-end run needs a PostgreSQL database (it uses its own scratch schema in it).");
  const keep = flags.has("--keep");
  const realModel = flags.has("--real-model");
  const summary = await withScratchSchema(
    url,
    async (pool, schema) => {
      console.log(`Running the end-to-end flow in schema ${schema}${realModel ? " with the configured model" : " with the scripted model"}...`);
      return runPlatformE2e({ pool, databaseUrl: url, realModel, log: (line) => console.log(line) });
    },
    { keep },
  );
  console.log(`\n${formatSummary(summary)}`);
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then(
      (code) => process.exit(code),
      (error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
      },
    );
}
