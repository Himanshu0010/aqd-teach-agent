// How mail reaches a skill. GET shows the shared agent address, the skill's enrollment code, the steps to follow, the
// test messages that carried the code, and the feeds already enrolled. POST { eventId } enrolls the feed of one of those
// test messages (the owner never types a feed: the platform enrolls the identity ingress authenticated for the message).
// DELETE { bindingId } (or ?bindingId=) retires a feed, which pauses the skill's activation so nothing keeps acting.
import * as v from "valibot";
import { BindingInput } from "@/lib/platform/contracts";
import { ApiError, json, readJsonBody, requireEmailSkill, withOwner } from "@/lib/platform/api";
import { BindingNotFoundError, disableBinding, enrollBinding, listBindings } from "@/lib/platform/activations";
import { refreshSkillRecallSafely } from "@/lib/platform/owner/recall";
import { bindingItem, bindingView, capturedMessages } from "@/lib/platform/views";

export const runtime = "nodejs";

// Not a uuid schema: a malformed id is as missing as an unknown one (404), not a different kind of error.
const RetireInput = v.strictObject({ bindingId: v.pipe(v.string(), v.maxLength(100)) });

export async function GET(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/bindings">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent }) => {
    await requireEmailSkill(db, agent.id, id);
    return json(await bindingView(db, agent.id, id));
  });
}

export async function POST(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/bindings">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    await requireEmailSkill(db, agent.id, id);
    const { eventId } = await readJsonBody(req, BindingInput);
    // The owner's own test message that identifies no feed deserves its reason, not the answer for a message that is not theirs.
    const captured = (await capturedMessages(db, agent.id, id)).find((message) => message.eventId === eventId);
    if (captured !== undefined && !captured.enrollable) throw new ApiError(409, "not_enrollable", captured.problem ?? "This message cannot be enrolled.");
    const binding = await enrollBinding(db, { agentId: agent.id, skillId: id, eventId }, actor);
    return json(bindingItem(binding), 201);
  });
}

export async function DELETE(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/bindings">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    await requireEmailSkill(db, agent.id, id);
    const queried = new URL(req.url).searchParams.get("bindingId");
    const { bindingId } = queried === null ? await readJsonBody(req, RetireInput) : v.parse(RetireInput, { bindingId: queried });
    // Only this skill's own bindings: another skill's (or owner's) binding is not found.
    const mine = await listBindings(db, agent.id, id, { includeDisabled: true });
    if (!mine.some((binding) => binding.id === bindingId)) throw new BindingNotFoundError();
    const retired = await disableBinding(db, agent.id, bindingId, actor);
    // Retiring a feed pauses the skill's activation, so its recall (which says what mode the skill is in) is rebuilt. Never fails the retirement.
    await refreshSkillRecallSafely(db, agent.id, id);
    return json(bindingItem(retired));
  });
}
