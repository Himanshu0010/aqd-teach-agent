// The last screenshot of a finished run (taken when it ended).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { runDir } from "@/lib/runs";
import { requireOwner } from "@/lib/api-auth";

export async function GET(req: Request, ctx: RouteContext<"/api/runs/[id]/screenshot">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "run", id);
  if (user instanceof Response) return user;
  try {
    const png = await readFile(path.join(runDir(id), "final.png"));
    return new Response(new Uint8Array(png), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "No screenshot for this run" }, { status: 404 });
  }
}
