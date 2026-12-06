// The `mail.decide` job: one admitted message, judged under the version it was admitted with
// (docs/platform/ARCHITECTURE.md, "Policy semantics" and "Jobs"). The flow is: load the event and its pinned version,
// ask the classifier only when a category could change the outcome, evaluate the rules, then record the decision, and
// for a live forward the outbox row and its send job, in one transaction. Everything is idempotent: a decision exists
// at most once per event, and an effect at most once per effect key, however often the job runs or races itself.
//
// One `mail.decided` line per message, under the job's trace (docs/platform/ARCHITECTURE.md, "Logs and traces"): the event, skill,
// version, mode, action, the rule or the reason code, the recipient's id in the version (never its address) and how long it took;
// `outbox.effect_created` follows for a live forward, and `mail.safety_held` for a forward the safety screen turned into a review (the
// signal, and the rule that would have forwarded it). A run that finds the decision already made logs `mail.decide_skipped`.
import * as v from "valibot";
import { currentTraceId, log, withLogContext } from "../log";
import {
  ManualProposal,
  NormalizedMail,
  parseJobPayload,
  Recipient,
  type Category,
  type Classification,
  type Decision,
} from "./contracts";
import { inTransaction, type Queryable } from "./db";
import { buildForwardPayload, effectKey, forwardPayloadHash } from "./forward-payload";
import { enqueueJob, type Job } from "./jobs";
import { evaluate, needsClassification, REASON_CODES, screensSensitiveTopics, type PolicyVersion } from "./policy";
import type { PlatformStages } from "./stage-io";

/** The reasons a live forward is turned into a review, after `live_check:`. */
export type LiveCheckFailure =
  | "no_activation"
  | "paused"
  | "mode_changed"
  | "generation_changed"
  | "version_changed"
  | "recipient_not_allowed"
  | "recipient_is_shared_address"
  | "recipient_is_source";

export type DecideDeps = {
  /** Only the classify stage is used, so a test can pass a spy and the worker can pass the real runner. */
  stages: Pick<PlatformStages, "classify">;
  /** The shared agent address: mail from it is a loop and a forward to it would be one. */
  sharedAddress: string;
};

export type DecideJob = Pick<Job, "id" | "agentId" | "payload">;

/** Classifier results that mean "run this job again" rather than "decide without a classification". */
const RETRY_STAGE_REASONS: ReadonlySet<string> = new Set(["superseded", "cancelled"]);

type PinnedEvent = {
  id: string;
  agentId: string;
  skillId: string;
  skillTitle: string;
  versionId: string;
  generation: number;
  mode: "paused" | "shadow" | "live";
  deliveryKey: string;
  sourceIdentity: string | null;
  mail: NormalizedMail;
};

type EventRow = {
  id: string;
  delivery_key: string;
  status: string;
  source_identity: string | null;
  skill_id: string;
  version_id: string | null;
  generation: number | null;
  mode: PinnedEvent["mode"] | null;
  mail: unknown;
  skill_title: string;
};

type VersionContents = { policy: PolicyVersion; categories: Category[] };

/**
 * Handles one `mail.decide` job. Returns `done` once the event has a decision (or has nothing to decide), and `retry`
 * when the classifier attempt was superseded or cancelled and the work should be leased again. Database errors are
 * thrown for the worker's retry and backoff.
 *
 * The event, the version, and the mail are read for the job's own agent only. The pinned version decides: a newer
 * approved version, or a changed activation, never changes how an admitted message is judged. Shadow mode records the
 * decision and nothing else, ever. In live mode a `forward` becomes an effect only if the activation, re-read under a
 * row lock in the same transaction, is still live at the pinned generation and version, the recipient is still allowed,
 * and the recipient is neither the shared address nor the feed's own address; otherwise the decision is recorded as a
 * `review` with reason `live_check:<why>` and nothing is queued.
 */
export async function handleMailDecide(db: Queryable, job: DecideJob, deps: DecideDeps): Promise<"done" | "retry"> {
  const started = performance.now();
  const { eventId } = parseJobPayload("mail.decide", job.payload);
  const event = await loadEvent(db, job.agentId, eventId);
  if (event === null) {
    log.info("mail.decide_skipped", { eventId, reason: "not_decidable" });
    return "done";
  }
  if (await decisionExists(db, event.agentId, event.id)) {
    log.info("mail.decide_skipped", { eventId, skillId: event.skillId, reason: "already_decided" });
    return "done";
  }

  const version = await loadVersion(db, event);
  const policyContext = { sharedAddress: deps.sharedAddress };

  let classification: Classification | null = null;
  let attemptId: string | null = null;
  let classifier: string = "not_needed";
  if (needsClassification(version.policy, event.mail, policyContext)) {
    const result = await classify(deps.stages, event, job, version);
    if (!result.ok && RETRY_STAGE_REASONS.has(result.reason)) {
      log.warn("mail.decide_deferred", { eventId: event.id, skillId: event.skillId, reason: result.reason, attemptId: result.attemptId ?? null });
      return "retry";
    }
    classification = result.ok ? result.value : null;
    attemptId = result.attemptId ?? null;
    classifier = result.ok ? (result.value.abstain ? "abstained" : "classified") : result.reason;
  }
  const stageAttemptId = attemptId === null ? null : await existingAttempt(db, event.agentId, attemptId);

  // The policy's last step screens every would-be forward, shadow and live alike, whatever the version's rules say: a message that
  // announces changed bank or payment details or asks for a credential is recorded as a review with `safety:<signal>`.
  const decision = evaluate(version.policy, event.mail, classification, policyContext);
  const recorded = await record(db, event, decision, { classification, stageAttemptId }, deps.sharedAddress);
  if (recorded === null) {
    log.info("mail.decide_skipped", { eventId: event.id, skillId: event.skillId, reason: "decided_concurrently" });
    return "done";
  }
  const reason = recorded.decision.reason;
  const reasonCode = reason.split(":", 1)[0];
  const reasonDetail = reason.includes(":") ? reason.slice(reason.indexOf(":") + 1) : null;
  log.info("mail.decided", {
    eventId: event.id,
    decisionId: recorded.decisionId,
    skillId: event.skillId,
    versionId: event.versionId,
    generation: event.generation,
    mode: event.mode,
    action: recorded.decision.action,
    ruleId: recorded.decision.ruleId,
    // The stable code before any detail (`matched`, `no_rule`, `live_check`, `safety`, ...); the detail is a rule id, a recipient id or a safety signal.
    reason: reasonCode,
    reasonDetail,
    recipientId: recipientIdOf(version.policy, decision),
    matchedRules: decision.matchedRuleIds.length,
    classifier,
    stageAttemptId,
    effectId: recorded.effectId,
    durationMs: Math.round(performance.now() - started),
  });
  if (reasonCode === REASON_CODES.safety) {
    // A forward the safety screen held: an attack on the agent or mail the owner must see first. The signal is a code, the rule that would have
    // forwarded the message and the recipient it names are ids of the version; nothing of the message, nor the words that set the screen off.
    log.warn("mail.safety_held", {
      eventId: event.id,
      decisionId: recorded.decisionId,
      skillId: event.skillId,
      versionId: event.versionId,
      mode: event.mode,
      reason: reasonCode,
      signal: reasonDetail,
      screen: reasonDetail === "sensitive_topic" ? "classifier" : "code",
      ruleId: recorded.decision.ruleId,
      recipientId: ruleRecipientId(version.policy, recorded.decision.ruleId),
    });
  }
  return "done";
}

/** The id the version gives the recipient of a forward (`finance-team`), never the address: what a log line may name. */
function recipientIdOf(policy: PolicyVersion, decision: Decision): string | null {
  return decision.recipient === null ? null : ruleRecipientId(policy, decision.ruleId);
}

/** The recipient id a rule of the version names, if any: for a held forward, whom it would have gone to. */
function ruleRecipientId(policy: PolicyVersion, ruleId: string | null): string | null {
  if (ruleId === null) return null;
  return policy.rules.find((candidate) => candidate.id === ruleId)?.recipientId ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading

/** The event, if it is this agent's, admitted, running (not paused), and carries its mail. Anything else has nothing to decide. */
async function loadEvent(db: Queryable, agentId: string, eventId: string): Promise<PinnedEvent | null> {
  const { rows } = await db.query<EventRow>(
    `select e.id, e.delivery_key, e.status, e.source_identity, e.skill_id, e.version_id, e.generation, e.mode, e.mail, s.title as skill_title
     from inbound_events e
     join skills s on s.id = e.skill_id and s.agent_id = e.agent_id
     where e.id = $1 and e.agent_id = $2`,
    [eventId, agentId],
  );
  const row = rows[0];
  if (row === undefined || row.status !== "admitted" || row.mode === null || row.mode === "paused") return null;
  if (row.version_id === null || row.generation === null) return null;
  const mail = v.safeParse(NormalizedMail, row.mail);
  if (!mail.success) throw new Error("The stored message does not satisfy the mail contract.");
  return {
    id: row.id,
    agentId,
    skillId: row.skill_id,
    skillTitle: row.skill_title,
    versionId: row.version_id,
    generation: row.generation,
    mode: row.mode,
    deliveryKey: row.delivery_key,
    sourceIdentity: row.source_identity,
    mail: mail.output,
  };
}

async function decisionExists(db: Queryable, agentId: string, eventId: string): Promise<boolean> {
  const { rowCount } = await db.query("select 1 from decisions where event_id = $1 and agent_id = $2", [eventId, agentId]);
  return rowCount === 1;
}

/** The version the event was admitted under: its approved rules, categories, and recipients, never a newer one. */
async function loadVersion(db: Queryable, event: PinnedEvent): Promise<VersionContents> {
  const { rows } = await db.query<{ manual: unknown; recipients: unknown }>(
    "select manual, recipients from skill_versions where id = $1 and skill_id = $2 and agent_id = $3",
    [event.versionId, event.skillId, event.agentId],
  );
  const manual = v.safeParse(ManualProposal, rows[0]?.manual);
  const recipients = v.safeParse(v.array(Recipient), rows[0]?.recipients);
  if (!manual.success || !recipients.success) throw new Error("The pinned skill version cannot be read.");
  return {
    policy: { rules: manual.output.rules, categories: manual.output.categories, recipients: recipients.output, sensitiveTopics: manual.output.brief.sensitiveTopics },
    categories: manual.output.categories,
  };
}

/** The classifier's answer. A throwing stage counts as a failed one: the decision then falls back to review. */
async function classify(stages: DecideDeps["stages"], event: PinnedEvent, job: DecideJob, version: VersionContents) {
  try {
    return await stages.classify({
      scope: { agentId: event.agentId, skillId: event.skillId, jobId: job.id },
      eventId: event.id,
      versionId: event.versionId,
      mail: event.mail,
      categories: version.categories,
      ...(screensSensitiveTopics(version.policy) ? { sensitiveTopics: [...(version.policy.sensitiveTopics ?? [])] } : {}),
    });
  } catch {
    return { ok: false as const, reason: "model_error" as const, detail: "The classify stage threw.", attemptId: undefined };
  }
}

/** The stage attempt's id when it is a row of this agent's, so a stage runner that lost its row cannot block the decision. */
async function existingAttempt(db: Queryable, agentId: string, attemptId: string): Promise<string | null> {
  const { rowCount } = await db.query("select 1 from stage_attempts where id = $1 and agent_id = $2", [attemptId, agentId]);
  return rowCount === 1 ? attemptId : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Recording

type Evidence = { classification: Classification | null; stageAttemptId: string | null };

/** What `record` wrote: the decision as recorded (a live check may have turned a forward into a review) and its effect, if any. */
type Recorded = { decisionId: string; decision: RecordedDecision; effectId: string | null };

/** Records the decision, and for a live forward its effect and send job. Null when another run of the job decided first. */
async function record(db: Queryable, event: PinnedEvent, policyDecision: Decision, evidence: Evidence, sharedAddress: string): Promise<Recorded | null> {
  return inTransaction(db, async (tx): Promise<Recorded | null> => {
    let decision: RecordedDecision = policyDecision;
    // A live forward is the only decision that can act. The activation is locked so a pause, a version change, or a
    // recipient change committed before this point is seen, and one committed after it finds the effect already written.
    if (event.mode === "live" && policyDecision.action === "forward") {
      const failure = await liveCheck(tx, event, policyDecision.recipient, sharedAddress);
      if (failure !== null) decision = { ...policyDecision, action: "review", reason: `live_check:${failure}` };
    }

    const { rows } = await tx.query<{ id: string }>(
      `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason, classification, stage_attempt_id, trace_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
       on conflict (event_id) do nothing
       returning id`,
      [
        event.id,
        event.agentId,
        event.skillId,
        event.versionId,
        event.generation,
        event.mode,
        decision.action,
        decision.ruleId,
        decision.recipient,
        decision.reason,
        evidence.classification === null ? null : JSON.stringify(evidence.classification),
        evidence.stageAttemptId,
        currentTraceId(),
      ],
    );
    const decisionId = rows[0]?.id;
    if (decisionId === undefined) return null; // Another run of this job decided first.
    const effectId = event.mode === "live" && decision.action === "forward" ? await queueForward(tx, event, decision, decisionId, sharedAddress) : null;
    return { decisionId, decision, effectId };
  });
}

type RecordedDecision = Pick<Decision, "action" | "ruleId" | "recipient" | "reason">;

/** Why a live forward may not go ahead, or null when everything still holds. Locks the activation row until the transaction ends. */
async function liveCheck(tx: Queryable, event: PinnedEvent, recipient: string | null, sharedAddress: string): Promise<LiveCheckFailure | null> {
  const { rows } = await tx.query<{ version_id: string; mode: string; generation: number; allowed_recipients: string[] }>(
    "select version_id, mode, generation, allowed_recipients from activations where skill_id = $1 and agent_id = $2 for update",
    [event.skillId, event.agentId],
  );
  const activation = rows[0];
  if (activation === undefined) return "no_activation";
  if (activation.mode === "paused") return "paused";
  if (activation.mode !== "live") return "mode_changed";
  if (activation.generation !== event.generation) return "generation_changed";
  if (activation.version_id !== event.versionId) return "version_changed";

  const address = recipient?.trim().toLowerCase() ?? "";
  if (address === "" || !activation.allowed_recipients.some((allowed) => allowed.trim().toLowerCase() === address)) return "recipient_not_allowed";
  if (address === sharedAddress.trim().toLowerCase()) return "recipient_is_shared_address";
  if (feedAddresses(event).has(address)) return "recipient_is_source";
  return null;
}

/**
 * The addresses of the feed the message came through, which a forward must never go back to: the address of a `sender:`
 * identity, the posting addresses a list names in `List-Post`, and, for a list, the From address (a group rewrites it to its
 * own address).
 */
function feedAddresses(event: PinnedEvent): Set<string> {
  const addresses = new Set<string>();
  const identity = event.sourceIdentity?.trim().toLowerCase() ?? "";
  if (identity.startsWith("sender:")) addresses.add(identity.slice("sender:".length));
  if (identity.startsWith("list:")) addresses.add(event.mail.from.address.trim().toLowerCase());
  for (const match of (event.mail.headers["list-post"] ?? "").toLowerCase().matchAll(/mailto:([^\s<>?,;]+)/g)) addresses.add(match[1]);
  addresses.delete("");
  return addresses;
}

/** Writes the effect and its send job, and returns the effect's id. The effect key makes this a no-op if the effect already exists. */
async function queueForward(tx: Queryable, event: PinnedEvent, decision: RecordedDecision, decisionId: string, sharedAddress: string): Promise<string> {
  if (decision.ruleId === null || decision.recipient === null) throw new Error("A forward decision names its rule and recipient.");
  const payload = buildForwardPayload({
    skillTitle: event.skillTitle,
    ruleId: decision.ruleId,
    sharedAddress,
    recipient: decision.recipient,
    mail: event.mail,
  });
  const key = effectKey(event.deliveryKey, event.skillId, "forward", decision.recipient);
  const inserted = await tx.query<{ id: string }>(
    `insert into outbox_effects (effect_key, agent_id, skill_id, decision_id, version_id, generation, recipient, payload, payload_hash, trace_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
     on conflict (effect_key) do nothing
     returning id`,
    [key, event.agentId, event.skillId, decisionId, event.versionId, event.generation, payload.to, JSON.stringify(payload), forwardPayloadHash(payload), currentTraceId()],
  );
  const effectId =
    inserted.rows[0]?.id ?? (await tx.query<{ id: string }>("select id from outbox_effects where effect_key = $1 and agent_id = $2", [key, event.agentId])).rows[0]?.id;
  if (effectId === undefined) throw new Error("The outbox effect could not be recorded.");
  log.info("outbox.effect_created", { effectId, decisionId, eventId: event.id, skillId: event.skillId, created: inserted.rows[0] !== undefined });
  await enqueueJob(tx, { kind: "outbox.send", agentId: event.agentId, refId: effectId, payload: { effectId } });
  return effectId;
}

/**
 * Gives every admitted message whose `mail.decide` job failed for good a `review` decision with the reason `decide_failed`,
 * so a message the platform acknowledged never ends with no trace for its owner: it shows in Activity as held for them,
 * and nothing is forwarded for it. A message that already has a decision, and one that arrived while its skill was paused
 * (it never had a job), is left alone. Safe to run again and from several workers. Returns how many decisions it wrote. The
 * decision carries the message's own trace id, since the sweep that writes it serves no request of its own, and so does the
 * `mail.decide_failed_recorded` line logged for each.
 */
export async function recordFailedDecisions(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ id: string; event_id: string; agent_id: string; trace_id: string | null }>(
    `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, reason, trace_id)
     select e.id, e.agent_id, e.skill_id, e.version_id, e.generation, e.mode, 'review', 'decide_failed', e.trace_id
     from inbound_events e
     where e.status = 'admitted' and e.mode <> 'paused'
       and exists (select 1 from jobs j where j.kind = 'mail.decide' and j.ref_id = e.id::text and j.status = 'failed')
       and not exists (select 1 from decisions d where d.event_id = e.id)
     on conflict (event_id) do nothing
     returning id, event_id, agent_id, trace_id`,
  );
  for (const row of rows) {
    withLogContext({ traceId: row.trace_id ?? undefined, agentId: row.agent_id }, () =>
      log.warn("mail.decide_failed_recorded", { eventId: row.event_id, decisionId: row.id, action: "review", reason: "decide_failed" }),
    );
  }
  return rows.length;
}
