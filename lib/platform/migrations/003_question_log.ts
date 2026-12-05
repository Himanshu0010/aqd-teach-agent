// The questions the owner has been asked, kept with the run (docs/platform/ARCHITECTURE.md, "Data model"). Additive only.
//
// `proposal.questions` holds only the questions that are open in the current revision, so once the manual is written the
// prompts, trade-offs and choices behind the owner's answers are gone, and the next revision (or "change my answers") sees a
// bare `{ question id: choice id }`. `question_log` keeps every question the owner has been asked, newest answers over older
// ones, so every later revision can be given the question and the choice label next to the answer.
//
// A stage attempt also keeps what the model used (turns, tokens, estimated cost, model time), with no content, so the cost of
// a research run and the failure rate of a stage can be read back instead of reconstructed.
export const sql = /* sql */ `
alter table research_runs
  add column question_log jsonb not null default '[]'::jsonb check (jsonb_typeof(question_log) = 'array');

alter table stage_attempts
  add column usage jsonb check (usage is null or jsonb_typeof(usage) = 'object');
`;
