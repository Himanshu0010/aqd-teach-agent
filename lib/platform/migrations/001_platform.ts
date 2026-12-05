// Initial schema for the personal agent platform (docs/platform/ARCHITECTURE.md, "Data model").
//
// Ownership is enforced by the database where it can be: every agent-linked child references its parent through a
// composite (id, agent_id) key, so a row can never point at another agent's skill, version, run, source, or event.
// platform_migrations itself is created by the runner in lib/platform/db.ts before any migration runs.
export const sql = /* sql */ `
create table personal_agents (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null unique,
  display_name text not null,
  revision integer not null default 0 check (revision >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table agent_revisions (
  agent_id uuid not null references personal_agents (id),
  revision integer not null check (revision >= 1),
  change jsonb not null,
  actor text not null,
  created_at timestamptz not null default now(),
  primary key (agent_id, revision)
);

create table subagent_attachments (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references personal_agents (id),
  template_id text not null,
  template_version integer not null check (template_version >= 1),
  display_name text not null,
  allowed_stages text[] not null
    check (cardinality(allowed_stages) > 0 and allowed_stages <@ array['interpret', 'research', 'synthesis', 'classify']),
  scope jsonb not null default '{}'::jsonb,
  skill_ids uuid[],
  enabled boolean not null default true,
  revision integer not null default 1 check (revision >= 1),
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index subagent_attachments_active_template_key
  on subagent_attachments (agent_id, template_id) where removed_at is null;

create table skills (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references personal_agents (id),
  kind text not null check (kind in ('email_triage', 'browser_legacy')),
  title text not null,
  goal text not null,
  authoring_state text not null default 'draft'
    check (authoring_state in ('draft', 'researching', 'needs_answers', 'ready_for_review', 'approved')),
  legacy_procedure_id text,
  intent jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, agent_id),
  unique (agent_id, legacy_procedure_id),
  constraint skills_legacy_procedure_matches_kind
    check ((kind = 'browser_legacy') = (legacy_procedure_id is not null))
);

create table connections (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references personal_agents (id),
  vendor text not null check (vendor in ('composio_connect', 'import')),
  account_label text not null,
  mailbox text,
  status text not null default 'pending' check (status in ('pending', 'active', 'revoked')),
  scope jsonb not null default '{}'::jsonb,
  secret_ref text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (id, agent_id),
  constraint connections_revoked_at_matches_status check ((status = 'revoked') = (revoked_at is not null))
);

create table evidence_sources (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null,
  skill_id uuid not null,
  kind text not null check (kind in ('import', 'gmail')),
  connection_id uuid,
  query jsonb not null default '{}'::jsonb,
  status text not null default 'pending',
  counters jsonb not null
    default '{"listed": 0, "fetched": 0, "accepted": 0, "skipped": 0, "errored": 0, "excluded": 0}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, agent_id),
  constraint evidence_sources_skill_fk foreign key (skill_id, agent_id) references skills (id, agent_id),
  constraint evidence_sources_connection_fk foreign key (connection_id, agent_id) references connections (id, agent_id),
  constraint evidence_sources_gmail_has_connection check ((kind = 'gmail') = (connection_id is not null))
);

create table research_runs (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null,
  skill_id uuid not null,
  revision integer not null default 1 check (revision >= 1),
  status text not null default 'queued'
    check (status in ('queued', 'interpreting', 'awaiting_scope', 'acquiring', 'researching', 'synthesizing',
                      'needs_answers', 'ready_for_review', 'failed', 'cancelled')),
  brief jsonb,
  findings jsonb,
  proposal jsonb,
  answers jsonb not null default '{}'::jsonb,
  recipients jsonb not null default '[]'::jsonb,
  metrics jsonb not null default '{}'::jsonb,
  attachment_revision integer not null default 0 check (attachment_revision >= 0),
  model_config jsonb not null default '{}'::jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, skill_id, agent_id),
  constraint research_runs_skill_fk foreign key (skill_id, agent_id) references skills (id, agent_id)
);
create index research_runs_skill_created_idx on research_runs (agent_id, skill_id, created_at desc);

create table skill_versions (
  id uuid primary key default gen_random_uuid(),
  skill_id uuid not null,
  agent_id uuid not null,
  version integer not null check (version >= 1),
  manual jsonb not null check (jsonb_typeof(manual) = 'object'),
  recipients jsonb not null check (jsonb_typeof(recipients) = 'array'),
  skill_md text not null,
  evaluator_version text not null,
  research_run_id uuid not null,
  capability_revision integer not null check (capability_revision >= 0),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  approved_by text not null,
  approved_at timestamptz not null default now(),
  unique (skill_id, version),
  unique (id, skill_id, agent_id),
  constraint skill_versions_skill_fk foreign key (skill_id, agent_id) references skills (id, agent_id),
  constraint skill_versions_run_fk foreign key (research_run_id, skill_id, agent_id) references research_runs (id, skill_id, agent_id)
);

create function platform_reject_mutation() returns trigger language plpgsql as $$
begin
  raise exception '% rows are immutable; % rejected', tg_table_name, tg_op using errcode = 'restrict_violation';
end
$$;
create trigger skill_versions_reject_update_delete
  before update or delete on skill_versions for each row execute function platform_reject_mutation();
create trigger skill_versions_reject_truncate
  before truncate on skill_versions for each statement execute function platform_reject_mutation();

create table evidence_refs (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null,
  source_id uuid not null,
  external_id text not null,
  thread_key text not null,
  received_at timestamptz not null,
  from_addr text not null,
  to_addrs text[] not null default '{}'::text[],
  subject text not null default '',
  excerpt text not null default '',
  has_attachments boolean not null default false,
  observed jsonb not null default '{"action": null, "destination": null, "basis": "unknown"}'::jsonb
    check (observed ? 'basis' and observed ->> 'basis' in ('labelled', 'sent_copy', 'owner_verified', 'inferred', 'unknown')),
  cohort text check (cohort in ('train', 'holdout')),
  content_hash text not null,
  expires_at timestamptz not null default now() + interval '30 days',
  unique (source_id, external_id),
  unique (id, agent_id),
  constraint evidence_refs_source_fk foreign key (source_id, agent_id) references evidence_sources (id, agent_id)
);
create index evidence_refs_source_thread_idx on evidence_refs (source_id, thread_key);

create table replay_items (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null,
  skill_id uuid not null,
  version_id uuid,
  research_run_id uuid,
  evidence_id uuid not null,
  kind text not null check (kind in ('policy', 'fresh')),
  predicted jsonb not null,
  expected jsonb not null,
  agrees boolean not null,
  created_at timestamptz not null default now(),
  constraint replay_items_one_subject check (num_nonnulls(version_id, research_run_id) = 1),
  constraint replay_items_skill_fk foreign key (skill_id, agent_id) references skills (id, agent_id),
  constraint replay_items_version_fk foreign key (version_id, skill_id, agent_id) references skill_versions (id, skill_id, agent_id),
  constraint replay_items_run_fk foreign key (research_run_id, skill_id, agent_id) references research_runs (id, skill_id, agent_id),
  constraint replay_items_evidence_fk foreign key (evidence_id, agent_id) references evidence_refs (id, agent_id)
);
create index replay_items_skill_idx on replay_items (agent_id, skill_id);

create table trigger_bindings (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null,
  skill_id uuid not null,
  shared_address text not null,
  source_identity text not null,
  source_kind text not null check (source_kind in ('list', 'sender')),
  verification jsonb not null default '{}'::jsonb,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, skill_id, agent_id),
  constraint trigger_bindings_skill_fk foreign key (skill_id, agent_id) references skills (id, agent_id),
  constraint trigger_bindings_identity_matches_kind check (starts_with(source_identity, source_kind || ':')),
  constraint trigger_bindings_lowercase check (shared_address = lower(shared_address) and source_identity = lower(source_identity))
);
create unique index trigger_bindings_enabled_source_key
  on trigger_bindings (shared_address, source_identity) where enabled;
create index trigger_bindings_skill_idx on trigger_bindings (agent_id, skill_id);

create table activations (
  skill_id uuid primary key,
  agent_id uuid not null,
  version_id uuid not null,
  mode text not null check (mode in ('paused', 'shadow', 'live')),
  generation integer not null default 1 check (generation >= 1),
  allowed_recipients text[] not null default '{}'::text[],
  daily_cap integer not null default 10 check (daily_cap between 1 and 100),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  constraint activations_skill_fk foreign key (skill_id, agent_id) references skills (id, agent_id),
  constraint activations_version_fk foreign key (version_id, skill_id, agent_id) references skill_versions (id, skill_id, agent_id),
  constraint activations_live_has_recipients check (mode <> 'live' or cardinality(allowed_recipients) > 0)
);

-- A live activation may only send to destinations the owner approved with that version (jsonb array of { address }).
create function platform_guard_activation() returns trigger language plpgsql as $$
begin
  if new.mode = 'live' and exists (
    select 1
    from unnest(new.allowed_recipients) as requested (address)
    where not exists (
      select 1
      from skill_versions v, jsonb_array_elements(v.recipients) as approved (entry)
      where v.id = new.version_id
        and lower(approved.entry ->> 'address') = lower(requested.address)
    )
  ) then
    raise exception 'live activation recipients must be a subset of the version''s approved recipients'
      using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger activations_guard_live_recipients
  before insert or update on activations for each row execute function platform_guard_activation();

create table inbound_events (
  id uuid primary key default gen_random_uuid(),
  delivery_key text not null unique,
  shared_address text not null,
  source_identity text,
  binding_id uuid,
  agent_id uuid references personal_agents (id),
  skill_id uuid,
  version_id uuid,
  generation integer check (generation >= 1),
  mode text check (mode in ('paused', 'shadow', 'live')),
  status text not null check (status in ('admitted', 'unassigned', 'contested', 'duplicate_conflict', 'rejected')),
  message_id text,
  content_hash text not null,
  mail jsonb,
  review_reason text,
  received_at timestamptz not null default now(),
  unique (id, agent_id, skill_id, version_id, generation, mode),
  constraint inbound_events_pins_all_or_none
    check (num_nonnulls(binding_id, agent_id, skill_id, version_id, generation, mode) in (0, 6)),
  constraint inbound_events_admitted_is_pinned
    check (status <> 'admitted' or (agent_id is not null and mail is not null)),
  constraint inbound_events_unrouted_is_unpinned
    check (status not in ('unassigned', 'contested', 'rejected') or agent_id is null),
  constraint inbound_events_binding_fk foreign key (binding_id, skill_id, agent_id) references trigger_bindings (id, skill_id, agent_id),
  constraint inbound_events_version_fk foreign key (version_id, skill_id, agent_id) references skill_versions (id, skill_id, agent_id)
);
create index inbound_events_agent_received_idx on inbound_events (agent_id, received_at desc);

create table jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null
    check (kind in ('research.interpret', 'research.acquire', 'research.evidence', 'research.synthesize',
                    'mail.decide', 'outbox.send', 'replay.fresh')),
  agent_id uuid not null references personal_agents (id),
  ref_id text,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'queued' check (status in ('queued', 'leased', 'done', 'failed', 'cancelled')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 5 check (max_attempts >= 1),
  lease_owner text,
  lease_until timestamptz,
  run_after timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (kind, ref_id),
  unique (id, agent_id),
  constraint jobs_leased_has_lease check (status <> 'leased' or (lease_owner is not null and lease_until is not null))
);
create index jobs_status_run_after_idx on jobs (status, run_after);
create index jobs_expired_lease_idx on jobs (lease_until) where status = 'leased';

create table stage_attempts (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null,
  agent_id uuid not null,
  attachment_revision integer not null check (attachment_revision >= 0),
  stage text not null check (stage in ('interpret', 'research', 'synthesis', 'classify')),
  flue_agent text not null,
  instance_id text not null,
  idempotency_key text not null unique,
  input_digest text not null,
  receipt jsonb,
  status text not null default 'frozen' check (status in ('frozen', 'dispatched', 'settled', 'failed', 'superseded')),
  result jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, agent_id),
  constraint stage_attempts_job_fk foreign key (job_id, agent_id) references jobs (id, agent_id),
  constraint stage_attempts_instance_id_format check (instance_id = stage || '-' || id::text),
  constraint stage_attempts_settled_has_result check (status <> 'settled' or result is not null)
);
create index stage_attempts_job_idx on stage_attempts (job_id);

-- A decision is pinned to exactly what its event was admitted with.
create table decisions (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null unique,
  agent_id uuid not null,
  skill_id uuid not null,
  version_id uuid not null,
  generation integer not null,
  mode text not null check (mode in ('paused', 'shadow', 'live')),
  action text not null check (action in ('forward', 'review', 'skip')),
  rule_id text,
  recipient text,
  reason text not null,
  classification jsonb,
  stage_attempt_id uuid,
  created_at timestamptz not null default now(),
  unique (id, agent_id, skill_id, version_id, generation),
  constraint decisions_event_fk foreign key (event_id, agent_id, skill_id, version_id, generation, mode)
    references inbound_events (id, agent_id, skill_id, version_id, generation, mode),
  constraint decisions_stage_attempt_fk foreign key (stage_attempt_id, agent_id) references stage_attempts (id, agent_id),
  constraint decisions_forward_has_rule_and_recipient check (action <> 'forward' or (rule_id is not null and recipient is not null))
);
create index decisions_agent_created_idx on decisions (agent_id, created_at desc);
create index decisions_skill_created_idx on decisions (skill_id, created_at desc);

create table outbox_effects (
  id uuid primary key default gen_random_uuid(),
  effect_key text not null unique check (effect_key ~ '^[0-9a-f]{64}$'),
  agent_id uuid not null,
  skill_id uuid not null,
  decision_id uuid not null,
  version_id uuid not null,
  generation integer not null,
  recipient text not null,
  payload jsonb not null,
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'pending'
    check (status in ('pending', 'authorized', 'sent', 'unknown', 'failed', 'suppressed', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint outbox_effects_decision_fk foreign key (decision_id, agent_id, skill_id, version_id, generation)
    references decisions (id, agent_id, skill_id, version_id, generation)
);
create index outbox_effects_agent_created_idx on outbox_effects (agent_id, created_at desc);
create index outbox_effects_decision_idx on outbox_effects (decision_id);

create table effect_attempts (
  id uuid primary key default gen_random_uuid(),
  effect_id uuid not null references outbox_effects (id),
  attempt integer not null check (attempt >= 1),
  status text not null default 'started' check (status in ('started', 'accepted', 'rejected', 'unknown')),
  provider_message_id text,
  response jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (effect_id, attempt)
);

create table send_counters (
  skill_id uuid not null references skills (id),
  day date not null,
  count integer not null default 0 check (count >= 0),
  primary key (skill_id, day)
);

create table platform_controls (
  key text primary key,
  value jsonb not null
);
insert into platform_controls (key, value) values ('outbound_disabled', 'false'::jsonb);

create table audit_events (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid references personal_agents (id),
  actor text not null,
  operation text not null,
  target text,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_events_agent_created_idx on audit_events (agent_id, created_at desc);
`;
