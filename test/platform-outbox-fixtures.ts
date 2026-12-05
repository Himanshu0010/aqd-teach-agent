// Seeds for the outbox tests: a live skill, and decided effects waiting to be sent, built the way the decide step
// builds them (an admitted event, a forward decision, an outbox row, an outbox.send job).
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { setActivation, type Activation } from "../lib/platform/activations";
import { digestOf } from "../lib/platform/digest";
import { enqueueJob, leaseJobs, type Job } from "../lib/platform/jobs";
import { AUDIT, FINANCE, seedApproved } from "./helpers/platform-fixtures";

export const AGENT_ADDRESS = "agent@agents.example.com";
export const SUBJECT = "Fwd: Invoice 42";
export const BODY = "Please find the invoice attached. Amount due: 1,200.00.";

export type LiveSeed = Awaited<ReturnType<typeof seedApproved>> & { activation: Activation; bindingId: string };

/** An agent whose email skill is live, allowed to send to Finance (and Audit when `both`), with the given daily cap. */
export async function seedLiveSkill(pool: pg.Pool, options: { dailyCap?: number; both?: boolean } = {}): Promise<LiveSeed> {
  const approved = await seedApproved(pool, { recipients: options.both ? [FINANCE, AUDIT] : [FINANCE] });
  const activation = await setActivation(pool, {
    agentId: approved.agent.id,
    skillId: approved.skill.id,
    versionId: approved.version.id,
    mode: "live",
    allowedRecipients: options.both ? [FINANCE.address, AUDIT.address] : [FINANCE.address],
    dailyCap: options.dailyCap ?? 10,
    actor: `owner:${approved.agent.ownerId}`,
  });
  const { rows } = await pool.query<{ id: string }>(
    `insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind)
     values ($1, $2, $3, $4, 'list') returning id`,
    [approved.agent.id, approved.skill.id, AGENT_ADDRESS, `list:${randomUUID()}`],
  );
  return { ...approved, activation, bindingId: rows[0]!.id };
}

export type SeededEffect = {
  effectId: string;
  decisionId: string;
  jobId: string;
  effectKey: string;
  payload: Record<string, unknown>;
};

export type EffectOptions = {
  recipient?: string;
  /** The stored payload. Default `{ from, to: recipient, subject, text }`. */
  payload?: Record<string, unknown>;
  /** The stored hash. Default the digest of the payload. */
  payloadHash?: string;
  status?: string;
  /** Pin to this generation. Default the activation's current one. */
  generation?: number;
  maxAttempts?: number;
};

/** An admitted live event, its forward decision, a pending outbox effect, and a queued (not yet due) outbox.send job. */
export async function seedEffect(pool: pg.Pool, seed: LiveSeed, options: EffectOptions = {}): Promise<SeededEffect> {
  const recipient = options.recipient ?? FINANCE.address;
  const generation = options.generation ?? seed.activation.generation;
  const event = await pool.query<{ id: string }>(
    `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
     values ($1, $2, 'list:x', $3, $4, $5, $6, $7, 'live', 'admitted', $8, '{}'::jsonb) returning id`,
    [randomUUID(), AGENT_ADDRESS, seed.bindingId, seed.agent.id, seed.skill.id, seed.version.id, generation, digestOf(randomUUID())],
  );
  const decision = await pool.query<{ id: string }>(
    `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason)
     values ($1, $2, $3, $4, $5, 'live', 'forward', 'invoice-to-finance', $6, 'matched:invoice-to-finance') returning id`,
    [event.rows[0]!.id, seed.agent.id, seed.skill.id, seed.version.id, generation, recipient],
  );
  const effectKey = digestOf({ effect: randomUUID() });
  const payload = options.payload ?? { from: AGENT_ADDRESS, to: recipient, subject: SUBJECT, text: BODY };
  const effect = await pool.query<{ id: string }>(
    `insert into outbox_effects (effect_key, agent_id, skill_id, decision_id, version_id, generation, recipient, payload, payload_hash, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10) returning id`,
    [effectKey, seed.agent.id, seed.skill.id, decision.rows[0]!.id, seed.version.id, generation, recipient, JSON.stringify(payload), options.payloadHash ?? digestOf(payload), options.status ?? "pending"],
  );
  const effectId = effect.rows[0]!.id;
  // Not due for a day, so a lease only ever returns the job a test asks for (see leaseSendJob).
  const job = await enqueueJob(pool, {
    kind: "outbox.send",
    agentId: seed.agent.id,
    refId: effectId,
    payload: { effectId },
    runAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
    maxAttempts: options.maxAttempts,
  });
  return { effectId, decisionId: decision.rows[0]!.id, jobId: job.id, effectKey, payload };
}

/** Makes one effect's job due and leases it, as a worker would. */
export async function leaseSendJob(pool: pg.Pool, seeded: Pick<SeededEffect, "jobId">): Promise<Job> {
  await pool.query("update jobs set run_after = now() where id = $1", [seeded.jobId]);
  const jobs = await leaseJobs(pool, { owner: "outbox-test-worker", kinds: ["outbox.send"], limit: 1, leaseMs: 60_000 });
  const job = jobs[0];
  if (!job || job.id !== seeded.jobId) throw new Error("The expected outbox.send job was not the one leased.");
  return job;
}

export type EffectState = {
  status: string;
  attempts: { attempt: number; status: string; provider_message_id: string | null; finished: boolean }[];
  counter: number | null;
};

/** The effect's status, its attempts, and today's counter for its skill, read straight from the tables. */
export async function effectState(pool: pg.Pool, effectId: string, day?: string): Promise<EffectState> {
  const effect = await pool.query<{ status: string; skill_id: string }>("select status, skill_id from outbox_effects where id = $1", [effectId]);
  const attempts = await pool.query<{ attempt: number; status: string; provider_message_id: string | null; finished: boolean }>(
    "select attempt, status, provider_message_id, finished_at is not null as finished from effect_attempts where effect_id = $1 order by attempt",
    [effectId],
  );
  const counter = await pool.query<{ count: number }>("select count from send_counters where skill_id = $1 and day = coalesce($2::date, (now() at time zone 'utc')::date)", [
    effect.rows[0]!.skill_id,
    day ?? null,
  ]);
  return { status: effect.rows[0]!.status, attempts: attempts.rows, counter: counter.rows[0]?.count ?? null };
}

export type AuditRow = { operation: string; actor: string; target: string | null; detail: Record<string, unknown> };

export async function auditFor(pool: pg.Pool, effectId: string): Promise<AuditRow[]> {
  const { rows } = await pool.query<AuditRow>("select operation, actor, target, detail from audit_events where target = $1 order by created_at, id", [effectId]);
  return rows;
}
