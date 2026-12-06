// Fixtures for the WhatsApp tests that need email skills: a skill in a chosen activation mode with decisions made at
// chosen times. State is built through the real repository functions wherever one exists (approval, activation); only
// the decisions are inserted directly, because making them through ingress and the decide job would need mail, a
// binding, and a worker for what these tests only read back.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { setActivation } from "../../lib/platform/activations";
import type { PersonalAgent } from "../../lib/platform/agents";
import type { ActivationMode } from "../../lib/platform/contracts";
import { sha256Hex } from "../../lib/platform/digest";
import { seedApproved } from "./platform-fixtures";

type Seeded = Awaited<ReturnType<typeof seedApproved>>;

export type SeededDecision = {
  action?: "forward" | "review" | "skip";
  mode?: ActivationMode;
  /** An SQL interval before now, for example "3 hours". Default now. */
  ago?: string;
  /** The reason the decision recorded. Default "No rule matched." (the weekly digest counts the code `no_rule`). */
  reason?: string;
  /** The rule that decided it: null for none. Default the forward rule of the fixtures' manual for a forward, none otherwise. */
  ruleId?: string | null;
  /** The sender's address of the message that was decided. Default none. */
  from?: string;
  /** The status of the outbox effect a live forward wrote, or omitted for none (only a sent one is a forwarded email). */
  effect?: "pending" | "authorized" | "sent" | "unknown" | "failed" | "suppressed" | "cancelled";
};

/** An admitted inbound event with a decision pinned to it. The skill needs an approved version to pin. */
export async function seedDecision(pool: pg.Pool, seed: Pick<Seeded, "agent" | "skill" | "version">, options: SeededDecision = {}): Promise<string> {
  const { agent, skill, version } = seed;
  const mode = options.mode ?? "shadow";
  const action = options.action ?? "review";
  const binding = await pool.query<{ id: string }>(
    `insert into trigger_bindings (agent_id, skill_id, shared_address, source_identity, source_kind)
     values ($1, $2, 'agent@agents.example.com', $3, 'list') returning id`,
    [agent.id, skill.id, `list:${randomUUID()}`],
  );
  const event = await pool.query<{ id: string }>(
    `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
     values ($1, 'agent@agents.example.com', 'list:x', $2, $3, $4, $5, 1, $6, 'admitted', $7, $8::jsonb) returning id`,
    [randomUUID(), binding.rows[0]!.id, agent.id, skill.id, version.id, mode, sha256Hex(randomUUID()), JSON.stringify({ subject: "Invoice 42", text: "Never shown by WhatsApp.", ...(options.from === undefined ? {} : { from: { address: options.from } }) })],
  );
  const decision = await pool.query<{ id: string }>(
    `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason, created_at)
     values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $10, now() - $9::interval) returning id`,
    [
      event.rows[0]!.id, agent.id, skill.id, version.id, mode, action,
      options.ruleId === undefined ? (action === "forward" ? "invoice-to-finance" : null) : options.ruleId,
      action === "forward" ? "finance@example.com" : null,
      options.ago ?? "0 seconds",
      options.reason ?? "No rule matched.",
    ],
  );
  if (options.effect !== undefined) {
    await pool.query(
      `insert into outbox_effects (effect_key, agent_id, skill_id, decision_id, version_id, generation, recipient, payload, payload_hash, status, created_at)
       values ($1, $2, $3, $4, $5, 1, 'finance@example.com', '{}'::jsonb, $6, $7, now() - $8::interval)`,
      [sha256Hex(randomUUID()), agent.id, skill.id, decision.rows[0]!.id, version.id, sha256Hex(randomUUID()), options.effect, options.ago ?? "0 seconds"],
    );
  }
  return decision.rows[0]!.id;
}

export type EmailSkillOptions = {
  title?: string;
  /** The activation mode, or null to leave the skill approved but never started. Default `shadow`. */
  mode?: ActivationMode | null;
  /** Decisions to record for the skill. Needs a mode (they pin the activation's version). */
  decisions?: readonly SeededDecision[];
};

/** An approved email skill on the agent, activated as asked, with its decisions recorded. */
export async function seedEmailSkill(pool: pg.Pool, agent: PersonalAgent, options: EmailSkillOptions = {}): Promise<Seeded> {
  const seed = await seedApproved(pool, { agent, title: options.title ?? "Invoice triage" });
  const mode = options.mode === undefined ? "shadow" : options.mode;
  if (mode !== null) {
    await setActivation(pool, {
      agentId: agent.id,
      skillId: seed.skill.id,
      versionId: seed.version.id,
      mode,
      allowedRecipients: mode === "live" ? seed.run.recipients.map((recipient) => recipient.address) : undefined,
      actor: `owner:${agent.ownerId}`,
    });
  }
  for (const decision of options.decisions ?? []) await seedDecision(pool, seed, decision);
  return seed;
}
