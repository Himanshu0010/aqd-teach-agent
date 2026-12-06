// The words over a skill's held messages, in the digest the agent sends and on the Today card. A pure module with no imports, so the
// dashboard's pure helpers (app/components/agent/today.ts) can use the same sentence as the digest and the two never disagree.
//
// Only a live hold is a message that is waiting for the owner. A shadow skill sent nothing and held nothing: its decisions are what it
// would have done. A period in which a skill moved from shadow to live has both, and the number after "Held for you" must be the
// live ones alone: counting the shadow ones under that name would tell the owner that messages are waiting that never were.

/** The heading over a skill's held messages, without a closing colon: what is held for the owner, and what shadow mode would have held. */
export function heldHeading(counts: { live: number; shadow: number }): string {
  if (counts.live > 0 && counts.shadow > 0) return `Held for you (${counts.live}), and shadow mode would have held ${counts.shadow} more`;
  if (counts.live > 0) return `Held for you (${counts.live})`;
  return `Would have been held for you (${counts.shadow})`;
}
