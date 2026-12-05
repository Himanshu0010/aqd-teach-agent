// The numbering of `MEMORY` on WhatsApp (docs/platform/PERSONAL_LAYER.md, PR B). `FORGET <n>` names an entry by the number the
// owner was just shown, so what was shown has to be kept: the ids of the entries in the order they were listed, and when. It
// is kept for a day, and a forget clears it with the rest. Forward-only and additive: one nullable column on a table that
// already belongs to one agent.
export const sql = /* sql */ `
alter table owner_settings add column memory_listing jsonb
  constraint owner_settings_memory_listing_check check (memory_listing is null or jsonb_typeof(memory_listing) = 'object');
`;
