// The personal layer's storage (docs/platform/PERSONAL_LAYER.md, "Data model"). Forward-only and additive: it adds tables,
// one column, and widens two closed vocabularies (job kinds and stage names). Nothing that shipped is changed in meaning.
//
// Everything here belongs to one agent. Each row carries `agent_id`, and every reference to another agent-scoped row goes
// through a composite (id, agent_id) key, so the database refuses a memory, a profile field, a schedule or a notice that
// points at another agent's turn, skill or schedule.
//
// - owner_turns holds what the owner told their agent, on any channel. `owner_text` is the owner's own words only; what
//   the agent showed or asked them is `context_text` and `reply_text`, never own words.
// - owner_profile_fields, owner_settings and agent_memories are what the agent knows about the owner. Memory is written only
//   from the owner's own words; `state 'pending'` holds what a model proposed that the owner never wrote, invisible to every
//   model until the owner confirms it.
// - skill_recalls is a code-built, allowlisted record of one approved skill. owner_summaries are the rolling summaries.
// - agent_schedules, owner_notices and email_challenges are how the agent comes back to its owner on its own.
// - The four new job kinds and the two new stages (memory_review, owner_summary). The stages never mount a subagent, so
//   subagent_attachments.allowed_stages keeps its four-stage constraint.
export const sql = /* sql */ `
alter table personal_agents add column forgot_at timestamptz;

create table owner_turns (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references personal_agents (id),
  channel text not null check (channel in ('dashboard', 'whatsapp')),
  kind text not null check (kind in ('goal', 'answers', 'approval', 'activation', 'message', 'memory', 'profile', 'reminder')),
  skill_id uuid,
  run_id uuid,
  owner_text text not null check (char_length(owner_text) between 1 and 8000),
  context_text text check (context_text is null or char_length(context_text) <= 8000),
  reply_text text check (reply_text is null or char_length(reply_text) <= 4000),
  search tsvector generated always as (to_tsvector('simple', owner_text || ' ' || coalesce(reply_text, ''))) stored,
  created_at timestamptz not null default now(),
  unique (id, agent_id),
  constraint owner_turns_skill_fk foreign key (skill_id, agent_id) references skills (id, agent_id)
);
create index owner_turns_agent_created_idx on owner_turns (agent_id, created_at desc);
create index owner_turns_search_idx on owner_turns using gin (search);

create table owner_profile_fields (
  agent_id uuid not null references personal_agents (id),
  key text not null check (key in ('address_as', 'organisation', 'role', 'timezone', 'language', 'working_hours', 'reply_style')),
  value text not null check (char_length(value) between 1 and 120),
  source text not null check (source in ('dashboard', 'review')),
  source_turn_id uuid,
  updated_at timestamptz not null default now(),
  primary key (agent_id, key),
  constraint owner_profile_fields_turn_fk foreign key (source_turn_id, agent_id)
    references owner_turns (id, agent_id) on delete set null (source_turn_id)
);

create table owner_settings (
  agent_id uuid primary key references personal_agents (id),
  notify_channel text not null default 'whatsapp' check (notify_channel in ('whatsapp', 'email', 'none')),
  notify_email text check (notify_email is null or char_length(notify_email) <= 320),
  notify_email_verified_at timestamptz,
  quiet_start smallint not null default 1260 check (quiet_start between 0 and 1439),
  quiet_end smallint not null default 540 check (quiet_end between 0 and 1439),
  weekend text[] not null default array['sat', 'sun']
    check (weekend <@ array['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']),
  daily_cap smallint not null default 6 check (daily_cap between 0 and 20),
  forget_requested_at timestamptz,
  updated_at timestamptz not null default now()
);

create table agent_memories (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references personal_agents (id),
  target text not null check (target in ('preferences', 'notes')),
  text text not null check (char_length(text) between 1 and 400),
  state text not null default 'active' check (state in ('active', 'pending')),
  source text not null check (source in ('dashboard', 'review', 'whatsapp')),
  source_turn_id uuid,
  skill_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, agent_id),
  constraint agent_memories_turn_fk foreign key (source_turn_id, agent_id)
    references owner_turns (id, agent_id) on delete set null (source_turn_id),
  constraint agent_memories_skill_fk foreign key (skill_id, agent_id)
    references skills (id, agent_id) on delete set null (skill_id)
);
create index agent_memories_agent_idx on agent_memories (agent_id, target, created_at);

create table skill_recalls (
  skill_id uuid primary key,
  agent_id uuid not null,
  version_id uuid not null,
  recall jsonb not null check (jsonb_typeof(recall) = 'object'),
  updated_at timestamptz not null default now(),
  constraint skill_recalls_skill_fk foreign key (skill_id, agent_id) references skills (id, agent_id),
  constraint skill_recalls_version_fk foreign key (version_id, skill_id, agent_id) references skill_versions (id, skill_id, agent_id)
);
create index skill_recalls_agent_idx on skill_recalls (agent_id);

create table owner_summaries (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references personal_agents (id),
  upto_turn_id uuid not null,
  upto_at timestamptz not null,
  text text not null check (char_length(text) between 1 and 8000),
  model text not null,
  created_at timestamptz not null default now(),
  unique (agent_id, upto_turn_id)
);
create index owner_summaries_agent_idx on owner_summaries (agent_id, created_at desc);

create table agent_schedules (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references personal_agents (id),
  kind text not null check (kind in ('daily_digest', 'weekly_review', 'review_reminder', 'shadow_check', 'reminder')),
  status text not null default 'active' check (status in ('active', 'paused', 'done', 'cancelled')),
  repeat text check (repeat is null or repeat in ('daily', 'weekdays', 'weekly')),
  local_time smallint check (local_time is null or local_time between 0 and 1439),
  weekday smallint check (weekday is null or weekday between 0 and 6),
  exact boolean not null default false,
  note text check (note is null or char_length(note) <= 500),
  next_run_at timestamptz,
  last_run_at timestamptz,
  runs integer not null default 0 check (runs >= 0),
  created_by text not null check (created_by in ('system', 'owner')),
  source_turn_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, agent_id),
  constraint agent_schedules_turn_fk foreign key (source_turn_id, agent_id)
    references owner_turns (id, agent_id) on delete set null (source_turn_id),
  constraint agent_schedules_active_has_next check (status <> 'active' or next_run_at is not null)
);
create unique index agent_schedules_system_kind_key on agent_schedules (agent_id, kind) where created_by = 'system';
create index agent_schedules_due_idx on agent_schedules (next_run_at) where status = 'active';

create table owner_notices (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references personal_agents (id),
  schedule_id uuid,
  kind text not null
    check (kind in ('daily_digest', 'weekly_review', 'review_reminder', 'shadow_check', 'reminder', 'email_code')),
  channel text not null check (channel in ('whatsapp', 'email', 'none')),
  destination text,
  dedupe_key text not null unique,
  subject text check (subject is null or char_length(subject) <= 200),
  body text not null check (char_length(body) between 1 and 4000),
  status text not null default 'queued'
    check (status in ('queued', 'sending', 'sent', 'unknown', 'failed', 'suppressed')),
  attempts integer not null default 0 check (attempts >= 0),
  lease_until timestamptz,
  provider_message_id text,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (id, agent_id),
  constraint owner_notices_schedule_fk foreign key (schedule_id, agent_id) references agent_schedules (id, agent_id),
  constraint owner_notices_destination check (channel = 'none' or destination is not null)
);
create index owner_notices_queue_idx on owner_notices (channel, status, created_at);
create index owner_notices_agent_idx on owner_notices (agent_id, created_at desc);

create table email_challenges (
  agent_id uuid primary key references personal_agents (id),
  address text not null check (char_length(address) <= 320),
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  attempts integer not null default 0 check (attempts >= 0),
  sends integer not null default 1 check (sends >= 1),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

alter table jobs drop constraint jobs_kind_check;
alter table jobs add constraint jobs_kind_check check (kind in (
  'research.interpret', 'research.acquire', 'research.evidence', 'research.synthesize',
  'mail.decide', 'outbox.send', 'replay.fresh',
  'memory.review', 'summary.roll', 'schedule.run', 'notice.send'));
alter table stage_attempts drop constraint stage_attempts_stage_check;
alter table stage_attempts add constraint stage_attempts_stage_check
  check (stage in ('interpret', 'research', 'synthesis', 'classify', 'memory_review', 'owner_summary'));
`;
