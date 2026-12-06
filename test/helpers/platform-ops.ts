// Seeds for the operator tool's tests (test/platform-ops*.test.ts): one email's story (event, decision job, classify attempt, decision,
// forward, send job, send attempt, audit event) and one WhatsApp turn's story (turn, memory review job, memory, one-off reminder, its
// occurrence job, the notice that said it and its send job), each row stamped at a known instant and with a chosen trace id (or none, as
// rows written before migration 007 have). Every content column gets the text the caller passes, so a test can look for it in the output.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { closePlatformPool } from "../../lib/platform/db";
import { testDatabaseUrl } from "./platform-db";
import type { LiveSeed } from "../platform-outbox-fixtures";

const at = (base: Date, seconds: number) => new Date(base.getTime() + seconds * 1000);
const hex64 = () => randomUUID().replaceAll("-", "").padEnd(64, "0");

export type MailStory = { eventId: string; decideJobId: string; attemptId: string; decisionId: string; effectId: string; sendJobId: string; sendAttemptId: string; auditId: string; messageId: string };

/** The rows one forwarded email leaves, from its arrival at `base` to its send 4 s later. `text` goes into every content column. */
export async function seedMailStory(
  pool: pg.Pool,
  seed: LiveSeed,
  options: { traceId: string | null; base: Date; text?: string; recipient?: string; reason?: string; jobError?: string | null },
): Promise<MailStory> {
  const text = options.text ?? "ordinary mail text";
  const trace = options.traceId;
  const recipient = options.recipient ?? "finance@example.com";
  const messageId = `<${randomUUID()}@mail.example.com>`;
  const one = async (sql: string, params: unknown[]) => (await pool.query<{ id: string }>(sql, params)).rows[0]!.id;
  const mail = { messageId, from: { address: "vendor@vendor.example.com", name: text }, subject: text, text, attachments: [{ filename: text, mimeType: "application/pdf", size: 10 }] };
  const eventId = await one(
    `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, message_id, content_hash, mail, received_at, trace_id)
     values ($1, 'agent@agents.example.com', 'sender:vendor@vendor.example.com', $2, $3, $4, $5, $6, 'live', 'admitted', $7, $8, $9::jsonb, $10, $11) returning id`,
    [randomUUID(), seed.bindingId, seed.agent.id, seed.skill.id, seed.version.id, seed.activation.generation, messageId, hex64(), JSON.stringify(mail), options.base, trace],
  );
  const decideJobId = await one(
    `insert into jobs (kind, agent_id, ref_id, payload, status, attempts, last_error, created_at, updated_at, run_after, trace_id)
     values ('mail.decide', $1, $2, $3::jsonb, 'done', 1, $4, $5, $6, $5, $7) returning id`,
    [seed.agent.id, eventId, JSON.stringify({ eventId }), options.jobError ?? null, at(options.base, 1), at(options.base, 3), trace],
  );
  const attemptId = randomUUID();
  await pool.query(
    `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest, status, result, usage, created_at, updated_at, trace_id)
     values ($1, $2, $3, 0, 'classify', 'platform-classify-mail', $4, $5, $6, 'settled', $7::jsonb, $8::jsonb, $9, $10, $11)`,
    [attemptId, decideJobId, seed.agent.id, `classify-${attemptId}`, randomUUID(), hex64(), JSON.stringify({ categories: ["invoice"], observations: [text], reason: text }), JSON.stringify({ totalTokens: 1234, cost: 0.01 }), at(options.base, 1.5), at(options.base, 1.9), trace],
  );
  const decisionId = await one(
    `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason, classification, stage_attempt_id, created_at, trace_id)
     values ($1, $2, $3, $4, $5, 'live', 'forward', 'invoice-to-finance', $6, $7, $8::jsonb, $9, $10, $11) returning id`,
    [eventId, seed.agent.id, seed.skill.id, seed.version.id, seed.activation.generation, recipient, options.reason ?? "matched:invoice-to-finance", JSON.stringify({ categories: ["invoice"], observations: [text], abstain: false, reason: text }), attemptId, at(options.base, 2), trace],
  );
  const effectId = await one(
    `insert into outbox_effects (effect_key, agent_id, skill_id, decision_id, version_id, generation, recipient, payload, payload_hash, status, created_at, updated_at, trace_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'sent', $10, $11, $12) returning id`,
    [hex64(), seed.agent.id, seed.skill.id, decisionId, seed.version.id, seed.activation.generation, recipient, JSON.stringify({ from: "agent@agents.example.com", to: recipient, subject: text, text }), hex64(), at(options.base, 2.5), at(options.base, 4), trace],
  );
  const sendJobId = await one(
    `insert into jobs (kind, agent_id, ref_id, payload, status, attempts, created_at, updated_at, run_after, trace_id)
     values ('outbox.send', $1, $2, $3::jsonb, 'done', 1, $4, $5, $4, $6) returning id`,
    [seed.agent.id, effectId, JSON.stringify({ effectId }), at(options.base, 2.6), at(options.base, 4), trace],
  );
  const sendAttemptId = await one(
    `insert into effect_attempts (effect_id, attempt, status, provider_message_id, response, started_at, finished_at, trace_id)
     values ($1, 1, 'accepted', $2, $3::jsonb, $4, $5, $6) returning id`,
    [effectId, `provider-${randomUUID()}`, JSON.stringify({ text }), at(options.base, 3), at(options.base, 4), trace],
  );
  const auditId = await one(
    `insert into audit_events (agent_id, actor, operation, target, detail, created_at, trace_id) values ($1, 'worker', 'outbox.sent', $2, $3::jsonb, $4, $5) returning id`,
    [seed.agent.id, effectId, JSON.stringify({ note: text, recipient }), at(options.base, 4.5), trace],
  );
  return { eventId, decideJobId, attemptId, decisionId, effectId, sendJobId, sendAttemptId, auditId, messageId };
}

export type TurnStory = { turnId: string; reviewJobId: string; memoryId: string; scheduleId: string; occurrenceJobId: string; noticeId: string; noticeJobId: string };

/** The rows one WhatsApp message leaves ("remind me at 5"), from the turn at `base` to the notice that said the reminder 4.5 s later. */
export async function seedTurnStory(
  pool: pg.Pool,
  agentId: string,
  options: { traceId: string | null; base: Date; text?: string; destination?: string; noticeError?: string | null },
): Promise<TurnStory> {
  const text = options.text ?? "remind me to call the bank";
  const trace = options.traceId;
  const one = async (sql: string, params: unknown[]) => (await pool.query<{ id: string }>(sql, params)).rows[0]!.id;
  const turnId = await one(
    `insert into owner_turns (agent_id, channel, kind, owner_text, context_text, reply_text, created_at, trace_id)
     values ($1, 'whatsapp', 'message', $2, $2, $2, $3, $4) returning id`,
    [agentId, text, options.base, trace],
  );
  const reviewJobId = await one(
    `insert into jobs (kind, agent_id, ref_id, payload, status, attempts, max_attempts, created_at, updated_at, run_after, trace_id)
     values ('memory.review', $1, $2, $3::jsonb, 'done', 1, 3, $4, $5, $4, $6) returning id`,
    [agentId, turnId, JSON.stringify({ turnId }), at(options.base, 1), at(options.base, 2), trace],
  );
  const memoryId = await one(
    `insert into agent_memories (agent_id, target, text, state, source, source_turn_id, created_at, trace_id)
     values ($1, 'notes', $2, 'pending', 'review', $3, $4, $5) returning id`,
    [agentId, text, turnId, at(options.base, 2), trace],
  );
  const occurrence = at(options.base, 3).toISOString();
  const scheduleId = await one(
    `insert into agent_schedules (agent_id, kind, status, exact, note, next_run_at, last_run_at, runs, created_by, source_turn_id, created_at, trace_id)
     values ($1, 'reminder', 'done', true, $2, null, $3, 1, 'owner', $4, $5, $6) returning id`,
    [agentId, text, at(options.base, 3), turnId, at(options.base, 2.5), trace],
  );
  const occurrenceJobId = await one(
    `insert into jobs (kind, agent_id, ref_id, payload, status, attempts, created_at, updated_at, run_after, trace_id)
     values ('schedule.run', $1, $2, $3::jsonb, 'done', 1, $4, $5, $4, $6) returning id`,
    [agentId, `${scheduleId}:${occurrence}`, JSON.stringify({ scheduleId, occurrence }), at(options.base, 3), at(options.base, 4), trace],
  );
  const noticeId = await one(
    `insert into owner_notices (agent_id, schedule_id, kind, channel, destination, dedupe_key, subject, body, status, attempts, last_error, created_at, updated_at, sent_at, trace_id)
     values ($1, $2, 'reminder', 'whatsapp', $3, $4, $5, $5, 'sent', 1, $6, $7, $7, $7, $8) returning id`,
    [agentId, scheduleId, options.destination ?? "+971501234567", `${scheduleId}:${occurrence}`, text, options.noticeError ?? null, at(options.base, 4), trace],
  );
  const noticeJobId = await one(
    `insert into jobs (kind, agent_id, ref_id, payload, status, attempts, created_at, updated_at, run_after, trace_id)
     values ('notice.send', $1, $2, $3::jsonb, 'done', 1, $4, $5, $4, $6) returning id`,
    [agentId, noticeId, JSON.stringify({ noticeId }), at(options.base, 4.5), at(options.base, 5), trace],
  );
  return { turnId, reviewJobId, memoryId, scheduleId, occurrenceJobId, noticeId, noticeJobId };
}

/** A job in a given state, with the given attempts and error, for the status and retry tests. */
export async function seedJob(
  pool: pg.Pool,
  agentId: string,
  options: { kind?: string; status: string; attempts?: number; maxAttempts?: number; leaseMs?: number; lastError?: string | null; runAfterMs?: number; traceId?: string | null; updatedAgoMs?: number },
): Promise<string> {
  const kind = options.kind ?? "mail.decide";
  const payloads: Record<string, unknown> = {
    "mail.decide": { eventId: randomUUID() }, "outbox.send": { effectId: randomUUID() }, "memory.review": { turnId: randomUUID() },
    "notice.send": { noticeId: randomUUID() }, "summary.roll": { uptoTurnId: randomUUID() }, "replay.fresh": { versionId: randomUUID() },
  };
  const leased = options.status === "leased";
  const { rows } = await pool.query<{ id: string }>(
    `insert into jobs (kind, agent_id, ref_id, payload, status, attempts, max_attempts, lease_owner, lease_until, run_after, last_error, trace_id, updated_at)
     values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, case when $8::text is null then null else now() + $9 * interval '1 millisecond' end,
             now() + $10 * interval '1 millisecond', $11, $12, now() - $13 * interval '1 millisecond') returning id`,
    [
      kind, agentId, randomUUID(), JSON.stringify(payloads[kind] ?? { eventId: randomUUID() }), options.status, options.attempts ?? (leased ? 1 : 0), options.maxAttempts ?? 5,
      leased ? `platform-worker:4242:${randomUUID().slice(0, 6)}` : null, options.leaseMs ?? 60_000, options.runAfterMs ?? 0, options.lastError ?? null,
      options.traceId === undefined ? randomUUID().replaceAll("-", "") : options.traceId, options.updatedAgoMs ?? 0,
    ],
  );
  return rows[0]!.id;
}

/**
 * Runs fn with the app's environment pointed at the test schema (AQD_PLATFORM_DATABASE_URL with its search_path) plus `env`, the way the
 * routes find the database; the routes' pool is closed and the environment restored afterwards.
 */
export async function withAppEnv<T>(pool: pg.Pool, env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
  const url = new URL(testDatabaseUrl()!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const values: Record<string, string | undefined> = { AQD_PLATFORM_DATABASE_URL: url.toString(), ...env };
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    await closePlatformPool();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
