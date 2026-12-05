// An outbound send whose outcome is unknown (the platform could not tell whether the mail went out). The owner checked and
// says: POST { resolution: 'sent' | 'not_sent' }. `sent` records it; `not_sent` leaves it failed and gives the day's
// send allowance back. Another owner's effect is as missing as one that never existed (404); one that is not unknown is 409.
import { ResolveEffectInput } from "@/lib/platform/contracts";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { OutboxEffectNotFoundError, resolveUnknownEffect } from "@/lib/platform/outbox";
import { effectView } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function POST(req: Request, ctx: RouteContext<"/api/agent/effects/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    const { resolution } = await readJsonBody(req, ResolveEffectInput);
    await resolveUnknownEffect(db, agent.id, id, resolution, actor);
    const view = await effectView(db, agent.id, id);
    if (view === null) throw new OutboxEffectNotFoundError();
    return json(view);
  });
}
