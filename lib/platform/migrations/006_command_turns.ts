// A WhatsApp command is not a message (docs/platform/PERSONAL_LAYER.md, "Integration"). The owner's `MEMORY`, `PROFILE`, `FORGET 2`
// are answered by code with a view of what the agent stored, so the log keeps a short marker instead of that view, and the
// rolling summary leaves them out. For both, a command turn has to be told apart from a message the owner wrote, so it gets its own
// kind. Forward-only and additive: the one check constraint of `owner_turns.kind` grows by one value, and no row changes.
export const sql = /* sql */ `
alter table owner_turns drop constraint owner_turns_kind_check;
alter table owner_turns add constraint owner_turns_kind_check
  check (kind in ('goal', 'answers', 'approval', 'activation', 'message', 'memory', 'profile', 'reminder', 'command'));
`;
