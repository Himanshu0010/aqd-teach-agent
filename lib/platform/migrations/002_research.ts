// Research storage details that the first migration left open (docs/platform/ARCHITECTURE.md, "Data model"). Additive only.
//
// - evidence_sources.status gets a closed vocabulary, and a skill can have at most one open (`pending`) import source,
//   so concurrent uploads for one skill land in the same source.
// - research_runs.source_id names the evidence source a run reads, owner-checked through the composite key.
// - evidence_refs keeps the allowlisted headers of an imported message, so a replay can judge header predicates
//   (auto_generated, header_present) the way mail admission would, and bounds the excerpt the schema already promises.
// - replay_items hold one row per subject, evidence item and kind: a rerun replaces the rows instead of piling up.
export const sql = /* sql */ `
alter table evidence_sources
  add constraint evidence_sources_status_check check (status in ('pending', 'acquired', 'failed'));
create unique index evidence_sources_open_import_key
  on evidence_sources (skill_id) where kind = 'import' and status = 'pending';

alter table research_runs add column source_id uuid;
alter table research_runs
  add constraint research_runs_source_fk foreign key (source_id, agent_id) references evidence_sources (id, agent_id);
create index research_runs_source_idx on research_runs (source_id) where source_id is not null;

alter table evidence_refs
  add column headers jsonb not null default '{}'::jsonb check (jsonb_typeof(headers) = 'object'),
  add constraint evidence_refs_excerpt_bounded check (char_length(excerpt) <= 2000);
create index evidence_refs_source_cohort_idx on evidence_refs (source_id, cohort);

create unique index replay_items_run_item_kind_key
  on replay_items (research_run_id, evidence_id, kind) where research_run_id is not null;
create unique index replay_items_version_item_kind_key
  on replay_items (version_id, evidence_id, kind) where version_id is not null;
`;
