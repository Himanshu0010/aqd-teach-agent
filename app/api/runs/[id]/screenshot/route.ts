// The last screenshot of a finished run (taken when it ended).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { runDir } from "@/lib/runs";
import { isSafeId } from "@/lib/store";

export async function GET(_req: Request, ctx: RouteContext<"/api/runs/[id]/screenshot">) {
  const { id } = await ctx.params;
  if (!isSafeId(id)) return Response.json({ error: "Not found" }, { status: 404 });
  try {
    const png = await readFile(path.join(runDir(id), "final.png"));
    return new Response(new Uint8Array(png), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "No screenshot for this run" }, { status: 404 });
  }
}
