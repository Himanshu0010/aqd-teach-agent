import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { after } from "next/server";
import { CompileInputError, ProcedureConflictError, ProcedureNotFoundError, recompile } from "@/lib/procedures";
import { requireOwner } from "@/lib/api-auth";
import { replaceFile, SkillConflictError } from "@/lib/skills";
import { isSafeId, RUNS_DIR } from "@/lib/store";
import type { ProcedureDetail } from "@/lib/types";

export const maxDuration = 420;
const headers = { "cache-control": "no-store" };
type RebuildResult = { status: 200; data: ProcedureDetail } | { status: 404 | 409 | 500; data: { error: string } };
const globalState = globalThis as typeof globalThis & { __aqdRebuilds?: Map<string, string> };
const rebuilding = (globalState.__aqdRebuilds ??= new Map<string, string>());
const resultFile = (id: string) => path.join(RUNS_DIR, id, "rebuild-result.json");
const pending = (jobId: string) => Response.json({ jobId }, { status: 202, headers });

async function rebuild(id: string): Promise<RebuildResult> {
  try {
    return { status: 200, data: await recompile(id) };
  } catch (e) {
    const data = { error: String((e as Error).message || e) };
    if (e instanceof ProcedureNotFoundError) return { status: 404, data };
    if (e instanceof ProcedureConflictError || e instanceof CompileInputError || e instanceof SkillConflictError) {
      return { status: 409, data };
    }
    return { status: 500, data };
  }
}

export async function POST(req: Request, ctx: RouteContext<"/api/procedures/[id]/recompile">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "teaching", id);
  if (user instanceof Response) return user;
  const active = rebuilding.get(id);
  if (active) return pending(active);

  const jobId = randomUUID();
  rebuilding.set(id, jobId);
  after(async () => {
    try {
      const result = await rebuild(id);
      await replaceFile(resultFile(id), JSON.stringify({ jobId, result }));
    } finally {
      rebuilding.delete(id);
    }
  });
  return pending(jobId);
}

export async function GET(req: Request, ctx: RouteContext<"/api/procedures/[id]/recompile">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "teaching", id);
  if (user instanceof Response) return user;
  const jobId = new URL(req.url).searchParams.get("job");
  if (!jobId || !isSafeId(jobId)) return Response.json({ error: "A rebuild ID is required." }, { status: 400, headers });
  if (rebuilding.get(id) === jobId) return pending(jobId);

  const saved = await readFile(resultFile(id), "utf8").then((raw) => JSON.parse(raw) as { jobId: string; result: RebuildResult }).catch(() => undefined);
  if (saved?.jobId === jobId) return Response.json(saved.result.data, { status: saved.result.status, headers });
  return Response.json({ error: "This rebuild is no longer active. Refresh the skill for the latest version." }, { status: 404, headers });
}
