import { requireOwner } from "@/lib/api-auth";
import { resumeRun } from "@/lib/runs";

export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]/resume">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "run", id);
  if (user instanceof Response) return user;
  const run = await resumeRun(id);
  if (!run) return Response.json({ error: "There is no browser handoff to resume." }, { status: 409 });
  return Response.json(run, { headers: { "cache-control": "no-store" } });
}
