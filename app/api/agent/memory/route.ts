// Memory: what the agent remembers about the owner (docs/platform/PERSONAL_LAYER.md, PR B). GET answers with the entries in force
// (preferences and notes, each with where it came from), the suggestions waiting for the owner, the room left, and the newest
// rolling summary. POST { target, text } adds an entry: the owner is typing, so it is in force at once (a secret, a hidden
// character or an order to the agent is refused, and so is anything past a limit). Only the caller's own agent is read or written.
import { MemoryAddInput } from "@/lib/platform/contracts";
import { json, readJsonBody, withOwner } from "@/lib/platform/api";
import { addMemoryFromDashboard } from "@/lib/platform/owner/memory";
import { recordMemoryTurn } from "@/lib/platform/owner/record";
import { memoryView, type MemoryAddResponse } from "@/lib/platform/views";

export const runtime = "nodejs";

export async function GET(req: Request) {
  return withOwner(req, async ({ db, agent }) => json(await memoryView(db, agent.id)));
}

export async function POST(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const input = await readJsonBody(req, MemoryAddInput);
    const change = await addMemoryFromDashboard(db, agent.id, input.target, input.text);
    // What they typed goes in their conversation log too (their own words), but only an entry that was kept: a refused one threw above.
    if (change.outcome === "added" || change.outcome === "confirmed") await recordMemoryTurn(db, agent.id, change.entry.text);
    return json({ outcome: change.outcome as MemoryAddResponse["outcome"], view: await memoryView(db, agent.id) } satisfies MemoryAddResponse, change.outcome === "added" ? 201 : 200);
  });
}
