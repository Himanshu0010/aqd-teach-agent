// Trace ids (docs/platform/ARCHITECTURE.md, "Logs and traces"). An operator follows one inbound email or WhatsApp message from
// arrival to its last effect by one id, in the logs and here. Forward-only and additive: one nullable `trace_id text` column and
// one partial index per table, and no row, constraint or key changes, so exactly-once inserts, leases and fencing are untouched.
// Rows written before this migration keep a null trace id (the worker then uses a job's own id as its trace).
//
// The tables are the ones that record what happened to an inbound event or an owner's turn, in the order the work flows:
// - inbound_events: the mail as admitted (the ingress request's trace).
// - jobs: each unit of work, which carries the trace of whatever queued it to the rows its handler writes.
// - stage_attempts: the model calls a job made.
// - decisions, outbox_effects, effect_attempts: what the agent decided about the mail, and each send of a forward.
// - owner_turns: what the owner told their agent (the WhatsApp message or dashboard request it came in on).
// - agent_memories, agent_schedules: what the agent kept from a turn (a memory from the review job, a reminder the owner asked for).
// - owner_notices: what the agent sent its owner (a digest, a reminder, a code).
// - audit_events: every audited change, from any of the above.
// Each index is partial (`where trace_id is not null`), since older rows have none and a lookup is always by one trace id.
export const sql = /* sql */ `
alter table inbound_events add column trace_id text;
create index inbound_events_trace_idx on inbound_events (trace_id) where trace_id is not null;

alter table jobs add column trace_id text;
create index jobs_trace_idx on jobs (trace_id) where trace_id is not null;

alter table stage_attempts add column trace_id text;
create index stage_attempts_trace_idx on stage_attempts (trace_id) where trace_id is not null;

alter table decisions add column trace_id text;
create index decisions_trace_idx on decisions (trace_id) where trace_id is not null;

alter table outbox_effects add column trace_id text;
create index outbox_effects_trace_idx on outbox_effects (trace_id) where trace_id is not null;

alter table effect_attempts add column trace_id text;
create index effect_attempts_trace_idx on effect_attempts (trace_id) where trace_id is not null;

alter table owner_turns add column trace_id text;
create index owner_turns_trace_idx on owner_turns (trace_id) where trace_id is not null;

alter table agent_memories add column trace_id text;
create index agent_memories_trace_idx on agent_memories (trace_id) where trace_id is not null;

alter table agent_schedules add column trace_id text;
create index agent_schedules_trace_idx on agent_schedules (trace_id) where trace_id is not null;

alter table owner_notices add column trace_id text;
create index owner_notices_trace_idx on owner_notices (trace_id) where trace_id is not null;

alter table audit_events add column trace_id text;
create index audit_events_trace_idx on audit_events (trace_id) where trace_id is not null;
`;
