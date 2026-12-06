// The outbox: authorize one email effect, send it at most once, and reconcile what happened.
//
// A send is two short transactions around the network call, never one transaction around it:
//
//   Tx A  lock the effect, re-check every control against the database right now (global stop, the live activation and
//         its generation, version, and recipient list, the payload hash, the daily cap), reserve one unit of the cap,
//         mark the effect `authorized`, and record an attempt as `started`. COMMIT.
//   send  call the transport.
//   Tx B  record the outcome.
//
// The `started` attempt is the crash marker. If the process dies after Tx A, the effect stays `authorized` with a
// `started` attempt, and the next run of the job finds exactly that, marks the effect `unknown`, and sends nothing. A job
// may never run again (its last lease expired, it was cancelled, or the worker failed it), so `reconcileStalledEffects`
// finds such effects without a job. The only automatic retry is a rejection the transport proves happened before the
// provider accepted anything.
//
// Logs, under the trace of the message the effect serves (docs/platform/ARCHITECTURE.md, "Logs and traces"): `outbox.send_started`
// (effect, attempt, transport), `outbox.send_finished` (what became of the effect: sent, failed, requeued, unknown, with how long the
// transport took), `outbox.suppressed` and `outbox.refused` (a reason code), `outbox.unknown` (a send that started and never reported:
// never sent again) and `outbox.resolved`. The transport adds its own `mail.transport.response` (HTTP status, provider code). Never the
// recipient, the subject, the text or a provider's error text.
import type pg from "pg";
import * as v from "valibot";
import { currentTraceId, log, withLogContext } from "../log";
import { audit } from "./audit";
import { EmailAddress, isUuid, parseJobPayload, Sha256Hex, type EffectAttemptStatus, type EffectStatus } from "./contracts";
import { isOutboundDisabled } from "./controls";
import { inTransaction, withTransaction, type Queryable } from "./db";
import { digestOf } from "./digest";
import { failJob, type Job } from "./jobs";
import { deadline, describeError, MAX_ERROR_LENGTH, type MailMessage, type MailTransport, type SendOutcome } from "./transport/types";

const ACTOR = "outbox";
/** The longest one transport call may take before the outcome is recorded as unknown. */
export const DEFAULT_SEND_DEADLINE_MS = 45_000;
const DEFAULT_RECONCILE_BATCH = 100;
const MAX_RECONCILE_BATCH = 500;

export type OutboxSendOptions = {
  transport: MailTransport;
  /** The clock for the send-counter day (UTC). Defaults to the current time. */
  now?: () => Date;
  /** The most time one transport call may take before the outcome is recorded as unknown. Default 45 s. */
  sendDeadlineMs?: number;
  /** How long a send rejected before acceptance waits before the job is due again, by lease attempt. Default 15 s doubling to 5 min. */
  backoffMs?: (attempt: number) => number;
};

/**
 * `done` always: the handler has finished with this lease, whatever it decided. When a send was rejected before
 * acceptance and the handler re-queued the job itself, the caller's `completeJob` finds the lease gone and returns
 * false. That is expected, and the job stays queued.
 */
export type OutboxSendResult = "done";

export class OutboxEffectNotFoundError extends Error {
  override name = "OutboxEffectNotFoundError";
  constructor() {
    super("Outbox effect not found.");
  }
}

/** The effect is not in a state that allows the requested change. */
export class OutboxStateError extends Error {
  override name = "OutboxStateError";
}

/** Why an effect was suppressed (never sent, by policy) or refused (never sent, because its record is wrong). Audited. */
type Reason =
  | "global_stop"
  | "no_activation"
  | "generation_changed"
  | "version_changed"
  | "not_live"
  | "recipient_not_allowed"
  | "daily_cap"
  | "payload_hash_mismatch"
  | "invalid_payload"
  | "recipient_mismatch";

/** The stored payload: `{ from, to, subject, text }`, optionally carrying the wire fields `v` and `effectKey` as well. */
const OutboxPayload = v.strictObject({
  v: v.optional(v.literal(1)),
  effectKey: v.optional(Sha256Hex),
  from: EmailAddress,
  to: EmailAddress,
  subject: v.pipe(v.string(), v.maxLength(600)),
  text: v.pipe(v.string(), v.minLength(1), v.maxLength(30_000)),
});

type EffectRow = {
  id: string;
  effect_key: string;
  agent_id: string;
  skill_id: string;
  version_id: string;
  generation: number;
  recipient: string;
  payload: unknown;
  payload_hash: string;
  status: EffectStatus;
};

type ActivationRow = {
  version_id: string;
  mode: string;
  generation: number;
  allowed_recipients: string[];
  daily_cap: number;
};

type Authorized = { effectId: string; attempt: number; message: MailMessage };

type AttemptResponse = { counterDay?: string; error?: string; [key: string]: unknown };

// ---------------------------------------------------------------------------------------------------------------
// The job handler

/**
 * Runs one `outbox.send` job: authorizes the effect, sends it once, and records the outcome. Everything is scoped to
 * the job's agent. Re-running the job never sends twice: an effect that is no longer `pending` is left alone, and an
 * effect found `authorized` with a `started` attempt (a crash, or a second concurrent run) becomes `unknown`.
 * `db` must be a pool, because the send happens between two committed transactions.
 */
export async function handleOutboxSend(db: pg.Pool, job: Job, options: OutboxSendOptions): Promise<OutboxSendResult> {
  if (job.kind !== "outbox.send") throw new Error(`handleOutboxSend cannot run a ${job.kind} job.`);
  const { effectId } = parseJobPayload("outbox.send", job.payload);
  const now = options.now ?? (() => new Date());

  const authorized = await authorize(db, job, effectId, now());
  if (authorized === null) return "done";
  const transport = options.transport.kind;
  log.info("outbox.send_started", { effectId, attempt: authorized.attempt, transport });
  const started = performance.now();
  const outcome = await send(options, authorized.message);
  const sendMs = Math.round(performance.now() - started);
  const settled = await settle(db, job, authorized, outcome, options);
  const fields = {
    effectId,
    attempt: authorized.attempt,
    transport,
    outcome: settled,
    transportOutcome: outcome.status,
    ...(outcome.status === "rejected" ? { permanent: outcome.permanent, acceptedByProvider: outcome.acceptedByProvider === true } : {}),
    durationMs: sendMs,
  };
  if (settled === "sent" || settled === "requeued") log.info("outbox.send_finished", fields);
  else if (settled === "failed") log.error("outbox.send_finished", fields);
  else log.warn("outbox.send_finished", fields);
  return "done";
}

// ---------------------------------------------------------------------------------------------------------------
// Tx A: authorize

async function authorize(db: pg.Pool, job: Job, effectId: string, now: Date): Promise<Authorized | null> {
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<EffectRow>(
      `select id, effect_key, agent_id, skill_id, version_id, generation, recipient, payload, payload_hash, status
       from outbox_effects where id = $1 and agent_id = $2 for update`,
      [effectId, job.agentId],
    );
    const effect = rows[0];
    if (!effect) {
      log.warn("outbox.missing", { effectId });
      await audit(tx, { agentId: job.agentId, actor: ACTOR, operation: "outbox.missing", target: effectId, detail: { jobId: job.id } });
      return null;
    }

    // An authorized effect with a started attempt is a send that began and never reported back.
    if (effect.status === "authorized") {
      await markInterrupted(tx, effect, "interrupted_after_start");
      return null;
    }
    if (effect.status !== "pending") {
      log.info("outbox.send_skipped", { effectId, status: effect.status });
      return null;
    }

    const attemptNumber = (await tx.query<{ next: number }>("select coalesce(max(attempt), 0) + 1 as next from effect_attempts where effect_id = $1", [effect.id])).rows[0]!.next;

    // A shared lock on the stop control makes setOutboundDisabled wait for this transaction, so once a stop commits no
    // later authorization can slip past it.
    await tx.query("select 1 from platform_controls where key = 'outbound_disabled' for share");
    if (await isOutboundDisabled(tx)) return stopSend(tx, effect, "suppressed", "global_stop");

    // Locking the activation row serializes this check against setActivation (pause, new version, new recipients).
    const activation = (
      await tx.query<ActivationRow>(
        "select version_id, mode, generation, allowed_recipients, daily_cap from activations where skill_id = $1 and agent_id = $2 for update",
        [effect.skill_id, effect.agent_id],
      )
    ).rows[0];
    if (!activation) return stopSend(tx, effect, "suppressed", "no_activation");
    if (activation.generation !== effect.generation) return stopSend(tx, effect, "suppressed", "generation_changed");
    if (activation.version_id !== effect.version_id) return stopSend(tx, effect, "suppressed", "version_changed");
    if (activation.mode !== "live") return stopSend(tx, effect, "suppressed", "not_live");
    const recipient = effect.recipient.toLowerCase();
    if (!activation.allowed_recipients.some((address) => address.toLowerCase() === recipient)) {
      return stopSend(tx, effect, "suppressed", "recipient_not_allowed");
    }

    // The payload must be exactly what the decision wrote. It is checked before the cap is touched.
    if (digestOf(effect.payload) !== effect.payload_hash) return stopSend(tx, effect, "failed", "payload_hash_mismatch");
    const payload = v.safeParse(OutboxPayload, effect.payload);
    if (!payload.success) return stopSend(tx, effect, "failed", "invalid_payload", { fields: payload.issues.map((issue) => v.getDotPath(issue) ?? "payload") });
    if (payload.output.effectKey !== undefined && payload.output.effectKey !== effect.effect_key) return stopSend(tx, effect, "failed", "invalid_payload", { fields: ["effectKey"] });
    if (payload.output.to !== recipient) return stopSend(tx, effect, "failed", "recipient_mismatch");

    // One atomic statement reserves one unit of today's cap, or reports that none is left.
    const day = now.toISOString().slice(0, 10);
    const reserved = await tx.query(
      `insert into send_counters (skill_id, day, count) values ($1, $2::date, 1)
       on conflict (skill_id, day) do update set count = send_counters.count + 1 where send_counters.count < $3
       returning count`,
      [effect.skill_id, day, activation.daily_cap],
    );
    if (reserved.rowCount === 0) return stopSend(tx, effect, "suppressed", "daily_cap", { dailyCap: activation.daily_cap });

    await setStatus(tx, effect, "authorized");
    await tx.query("insert into effect_attempts (effect_id, attempt, status, response, trace_id) values ($1, $2, 'started', $3::jsonb, $4)", [
      effect.id,
      attemptNumber,
      JSON.stringify({ counterDay: day } satisfies AttemptResponse),
      currentTraceId(),
    ]);
    await audit(tx, {
      agentId: effect.agent_id,
      actor: ACTOR,
      operation: "outbox.authorized",
      target: effect.id,
      detail: { attempt: attemptNumber, skillId: effect.skill_id, generation: effect.generation, counted: reserved.rows[0]?.count },
    });
    return {
      effectId: effect.id,
      attempt: attemptNumber,
      message: { effectKey: effect.effect_key, from: payload.output.from, to: payload.output.to, subject: payload.output.subject, text: payload.output.text },
    };
  });
}

/** Ends an effect that will not be sent: `suppressed` by policy, or `failed` because its record is wrong. */
async function stopSend(tx: Queryable, effect: EffectRow, status: "suppressed" | "failed", reason: Reason, detail: Record<string, unknown> = {}): Promise<null> {
  // Detail holds codes and numbers only (the daily cap, the payload fields a schema refused), so the log line can carry it too.
  if (status === "suppressed") log.warn("outbox.suppressed", { effectId: effect.id, skillId: effect.skill_id, reason, ...detail });
  else log.error("outbox.refused", { effectId: effect.id, skillId: effect.skill_id, reason, ...detail });
  await setStatus(tx, effect, status);
  await audit(tx, {
    agentId: effect.agent_id,
    actor: ACTOR,
    operation: status === "suppressed" ? "outbox.suppressed" : "outbox.refused",
    target: effect.id,
    detail: { reason, generation: effect.generation, ...detail },
  });
  return null;
}

/** An effect found `authorized` ran past its authorization without a recorded outcome, so nobody knows if it was sent. */
async function markInterrupted(tx: Queryable, effect: Pick<EffectRow, "id" | "agent_id">, reason: "interrupted_after_start" | "stalled_after_start"): Promise<void> {
  const { rows } = await tx.query<{ attempt: number }>(
    `update effect_attempts set status = 'unknown', finished_at = now(), response = coalesce(response, '{}'::jsonb) || $2::jsonb
     where effect_id = $1 and status = 'started' returning attempt`,
    [effect.id, JSON.stringify({ error: "The send started and never reported an outcome." } satisfies AttemptResponse)],
  );
  await setStatus(tx, effect, "unknown");
  // Nobody knows whether this one went out, so nothing sends it again: an operator settles it (resolveUnknownEffect).
  log.warn("outbox.unknown", { effectId: effect.id, reason, attempt: rows[0]?.attempt ?? null, resent: false });
  await audit(tx, {
    agentId: effect.agent_id,
    actor: ACTOR,
    operation: "outbox.unknown",
    target: effect.id,
    detail: { reason, attempt: rows[0]?.attempt ?? null },
  });
}

function setStatus(tx: Queryable, effect: Pick<EffectRow, "id" | "agent_id">, status: EffectStatus): Promise<unknown> {
  return tx.query("update outbox_effects set status = $3, updated_at = now() where id = $1 and agent_id = $2", [effect.id, effect.agent_id, status]);
}

// ---------------------------------------------------------------------------------------------------------------
// The send itself

/** Calls the transport under a deadline. A throw, a hang, or a malformed answer all mean the outcome is unknown. */
async function send(options: OutboxSendOptions, message: MailMessage): Promise<SendOutcome> {
  const limit = deadline(options.sendDeadlineMs ?? DEFAULT_SEND_DEADLINE_MS);
  const expired = new Promise<SendOutcome>((resolve) => {
    limit.signal.addEventListener("abort", () => resolve({ status: "unknown", error: "The send deadline passed before the transport answered." }), { once: true });
  });
  try {
    const sending = options.transport.send(message, limit.signal);
    sending.catch(() => undefined); // When the deadline wins, a later rejection must not become an unhandled one.
    return validOutcome(await Promise.race([sending, expired]));
  } catch (error) {
    return { status: "unknown", error: describeError(error) };
  } finally {
    limit.clear();
  }
}

function validOutcome(value: SendOutcome): SendOutcome {
  if (value?.status === "accepted") return { status: "accepted", providerMessageId: typeof value.providerMessageId === "string" ? value.providerMessageId.slice(0, 998) : null };
  if (value?.status === "rejected" && typeof value.permanent === "boolean") {
    if (value.acceptedByProvider !== true) return { status: "rejected", permanent: value.permanent, error: shorten(value.error) };
    // Once the provider accepted the message a retry could send it twice, so a rejection after acceptance can only be final.
    if (!value.permanent) return { status: "unknown", error: "The transport reported a retryable rejection after the provider accepted the message." };
    return { status: "rejected", permanent: true, acceptedByProvider: true, error: shorten(value.error) };
  }
  if (value?.status === "unknown") return { status: "unknown", error: shorten(value.error) };
  return { status: "unknown", error: "The transport returned an outcome that is not accepted, rejected, or unknown." };
}

const shorten = (error: unknown): string => (typeof error === "string" && error ? error.slice(0, MAX_ERROR_LENGTH) : "No error text.");

// ---------------------------------------------------------------------------------------------------------------
// Tx B: record the outcome

function defaultBackoffMs(attempt: number): number {
  return Math.min(5 * 60_000, 15_000 * 2 ** Math.max(0, attempt - 1));
}

/** What a send left the effect as: `late_result` when another run or an operator had settled it first (the outcome is only recorded). */
type Settled = "sent" | "failed" | "requeued" | "unknown" | "late_result";

async function settle(db: pg.Pool, job: Job, authorized: Authorized, outcome: SendOutcome, options: OutboxSendOptions): Promise<Settled> {
  return withTransaction(db, async (tx): Promise<Settled> => {
    const effect = (
      await tx.query<{ id: string; agent_id: string; skill_id: string; status: EffectStatus }>(
        "select id, agent_id, skill_id, status from outbox_effects where id = $1 and agent_id = $2 for update",
        [authorized.effectId, job.agentId],
      )
    ).rows[0];
    const attempt = (
      await tx.query<{ status: EffectAttemptStatus; response: AttemptResponse | null }>(
        "select status, response from effect_attempts where effect_id = $1 and attempt = $2 for update",
        [authorized.effectId, authorized.attempt],
      )
    ).rows[0];
    if (!effect || !attempt) throw new Error("The outbox effect or its attempt disappeared during a send.");

    // Normally the effect is still authorized with a started attempt. If a second run of the job found it first and
    // marked it unknown, this run's outcome is the better fact and replaces that guess. Anything else (an operator
    // already resolved it) keeps its state, and the late outcome is only recorded.
    const open = effect.status === "authorized" && attempt.status === "started";
    const recovered = effect.status === "unknown" && attempt.status === "unknown";
    const base = { attempt: authorized.attempt };
    if (!open && !recovered) {
      await audit(tx, { agentId: effect.agent_id, actor: ACTOR, operation: "outbox.late_result", target: effect.id, detail: { ...base, outcome: outcome.status } });
      return "late_result";
    }

    switch (outcome.status) {
      case "accepted":
        await finishAttempt(tx, effect.id, authorized.attempt, "accepted", outcome.providerMessageId, {});
        await setStatus(tx, effect, "sent");
        await audit(tx, {
          agentId: effect.agent_id,
          actor: ACTOR,
          operation: "outbox.sent",
          target: effect.id,
          detail: { ...base, providerMessageId: outcome.providerMessageId, recoveredFromUnknown: recovered },
        });
        return "sent";

      case "rejected": {
        const acceptedByProvider = outcome.acceptedByProvider === true;
        await finishAttempt(tx, effect.id, authorized.attempt, "rejected", null, { error: outcome.error, permanent: outcome.permanent, ...(acceptedByProvider ? { acceptedByProvider } : {}) });
        // A rejection proven to precede acceptance sent nothing, so the reserved cap unit goes back, whether or not a retry
        // can help. Only a provider that took the message and then bounced it keeps the unit: that mail did go through it.
        if (!acceptedByProvider) await releaseQuota(tx, effect.skill_id, attempt.response?.counterDay);
        if (outcome.permanent) {
          await setStatus(tx, effect, "failed");
          await audit(tx, {
            agentId: effect.agent_id,
            actor: ACTOR,
            operation: "outbox.rejected",
            target: effect.id,
            detail: { ...base, permanent: true, capReleased: !acceptedByProvider, error: outcome.error },
          });
          return "failed";
        }
        const backoffMs = Math.max(0, Math.round((options.backoffMs ?? defaultBackoffMs)(job.attempts)));
        const requeued = open ? await failJob(tx, job, { error: outcome.error, retryable: true, backoffMs }) : null;
        if (requeued === "queued") {
          await setStatus(tx, effect, "pending");
          await audit(tx, { agentId: effect.agent_id, actor: ACTOR, operation: "outbox.requeued", target: effect.id, detail: { ...base, error: outcome.error, backoffMs } });
          return "requeued";
        }
        // No job is left to try again (retries ran out, the lease was lost, or another run owns the effect now), so
        // the effect fails rather than waiting for a job that will never come.
        const why = recovered ? "recovered_elsewhere" : requeued === "failed" ? "retries_exhausted" : "lease_lost";
        await setStatus(tx, effect, "failed");
        await audit(tx, { agentId: effect.agent_id, actor: ACTOR, operation: "outbox.rejected", target: effect.id, detail: { ...base, permanent: false, reason: why, error: outcome.error } });
        return "failed";
      }

      case "unknown":
        if (!open) return "unknown"; // Already unknown; nothing better to record.
        await finishAttempt(tx, effect.id, authorized.attempt, "unknown", null, { error: outcome.error });
        await setStatus(tx, effect, "unknown");
        await audit(tx, { agentId: effect.agent_id, actor: ACTOR, operation: "outbox.unknown", target: effect.id, detail: { ...base, reason: "outcome_unknown", error: outcome.error } });
        return "unknown";
    }
  });
}

function finishAttempt(
  tx: Queryable,
  effectId: string,
  attempt: number,
  status: Exclude<EffectAttemptStatus, "started">,
  providerMessageId: string | null,
  response: AttemptResponse,
): Promise<unknown> {
  return tx.query(
    `update effect_attempts set status = $3, provider_message_id = $4, response = coalesce(response, '{}'::jsonb) || $5::jsonb, finished_at = now()
     where effect_id = $1 and attempt = $2`,
    [effectId, attempt, status, providerMessageId, JSON.stringify(response)],
  );
}

async function releaseQuota(tx: Queryable, skillId: string, day: string | undefined): Promise<void> {
  if (!day) return;
  await tx.query("update send_counters set count = count - 1 where skill_id = $1 and day = $2::date and count > 0", [skillId, day]);
}

// ---------------------------------------------------------------------------------------------------------------
// Effects no job will reconcile

/**
 * Makes `unknown` every effect that has sat `authorized` for longer than `olderThanMs` since its attempt started. A
 * started attempt is normally reconciled when its job is leased again, but that never happens when the crash or the
 * failure came on the job's last allowed lease, or the job was cancelled or failed afterwards. Without this sweep such an
 * effect would stay `authorized` forever and no operator could settle it.
 *
 * Pass at least the lease length plus the send deadline, so a send still running is not touched; if one is touched
 * anyway, its definite answer later replaces the guess, exactly as when a second run found it. Nothing is sent. Each
 * effect is changed under its own row lock and audited under its own agent; effects another transaction holds are
 * skipped and caught by the next sweep. Handles at most `limit` effects (default 100, at most 500). Returns how many
 * effects became `unknown`.
 */
export async function reconcileStalledEffects(db: Queryable, olderThanMs: number, options: { limit?: number } = {}): Promise<number> {
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) throw new RangeError("olderThanMs must be a non-negative number.");
  const limit = options.limit ?? DEFAULT_RECONCILE_BATCH;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECONCILE_BATCH) throw new RangeError(`limit must be an integer from 1 to ${MAX_RECONCILE_BATCH}.`);

  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ id: string; agent_id: string; trace_id: string | null }>(
      `select e.id, e.agent_id, e.trace_id from outbox_effects e
       where e.status = 'authorized'
         and coalesce((select max(a.started_at) from effect_attempts a where a.effect_id = e.id and a.status = 'started'), e.updated_at)
             <= now() - $1 * interval '1 millisecond'
       order by e.updated_at, e.id
       limit $2
       for update of e skip locked`,
      [olderThanMs, limit],
    );
    // Each under its own message's trace (the sweep serves no request of its own), so `outbox.unknown` and its audit row join the story
    // `logs --trace` and `platform:ops trace` tell for that message.
    for (const effect of rows) {
      await withLogContext({ traceId: effect.trace_id ?? undefined, agentId: effect.agent_id }, () => markInterrupted(tx, effect, "stalled_after_start"));
    }
    return rows.length;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Operator resolution of an unknown send

/**
 * Settles an `unknown` effect after an operator checked with the provider or the recipient whether the mail went out:
 * `sent` records it as sent, `not_sent` leaves it `failed` and returns the reserved cap unit. A manual resend is a
 * separate action that authorizes a fresh attempt. Throws `OutboxEffectNotFoundError` for an effect that is not this
 * agent's, and `OutboxStateError` for one that is not `unknown`. Audited.
 */
export async function resolveUnknownEffect(
  db: Queryable,
  agentId: string,
  effectId: string,
  resolution: "sent" | "not_sent",
  actor: string,
): Promise<"sent" | "failed"> {
  if (resolution !== "sent" && resolution !== "not_sent") throw new TypeError('The resolution must be "sent" or "not_sent".');
  if (!actor.trim()) throw new Error("Resolving an unknown send needs an actor.");
  if (!isUuid(effectId)) throw new OutboxEffectNotFoundError();

  return inTransaction(db, async (tx) => {
    const effect = (
      await tx.query<{ id: string; agent_id: string; skill_id: string; status: EffectStatus }>(
        "select id, agent_id, skill_id, status from outbox_effects where id = $1 and agent_id = $2 for update",
        [effectId, agentId],
      )
    ).rows[0];
    if (!effect) throw new OutboxEffectNotFoundError();
    if (effect.status !== "unknown") throw new OutboxStateError(`Only an unknown effect can be resolved; this one is ${effect.status}.`);

    const attempt = (
      await tx.query<{ attempt: number; response: AttemptResponse | null }>(
        "select attempt, response from effect_attempts where effect_id = $1 and status = 'unknown' order by attempt desc limit 1 for update",
        [effect.id],
      )
    ).rows[0];
    const sent = resolution === "sent";
    if (attempt) {
      await finishAttempt(tx, effect.id, attempt.attempt, sent ? "accepted" : "rejected", null, { resolvedBy: actor, resolution });
    }
    if (!sent) await releaseQuota(tx, effect.skill_id, attempt?.response?.counterDay);
    const status = sent ? "sent" : "failed";
    await setStatus(tx, effect, status);
    log.info("outbox.resolved", { effectId: effect.id, resolution, attempt: attempt?.attempt ?? null });
    await audit(tx, {
      agentId: effect.agent_id,
      actor,
      operation: "outbox.resolved",
      target: effect.id,
      detail: { resolution, attempt: attempt?.attempt ?? null },
    });
    return status;
  });
}
