import { readFile } from "node:fs/promises";
import path from "node:path";
import { RUNS_DIR, isSafeId } from "@/lib/store";

export async function GET(_req: Request, ctx: RouteContext<"/api/runs/[id]/screenshot">) {
  const { id } = await ctx.params;
  if (!isSafeId(id)) return new Response("Not found", { status: 404 });
  const png = await readFile(path.join(RUNS_DIR, `run-${id}`, "final.png")).catch(() => null);
  if (!png) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(png), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
}
