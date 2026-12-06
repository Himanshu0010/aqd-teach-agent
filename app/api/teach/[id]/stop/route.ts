// Stop teaching in the background so the HTTP request can return before compilation.
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { after } from "next/server";
import { requireOwner } from "@/lib/api-auth";
import { compileTask } from "@/lib/compile";
import { withRequestLog } from "@/lib/http-log";
import { errorFields, log } from "@/lib/log";
import { saveTask } from "@/lib/procedures";
import { replaceFile } from "@/lib/skills";
import { RUNS_DIR, store } from "@/lib/store";
import type { TeachingHandle } from "@/lib/teach";
import { transcribe } from "@/lib/transcribe";
import type { TeachStopResult } from "@/lib/types";

export const maxDuration = 420;

const headers = { "cache-control": "no-store" };
const narrationLimit = 24 * 1024 * 1024;
const failed = "Could not finish saving the recording. Check Your skills for recoverable steps.";
type SaveResult = TeachStopResult | { error: string };
const globalState = globalThis as typeof globalThis & { __aqdTeachingSaves?: Set<string> };
const saving = (globalState.__aqdTeachingSaves ??= new Set<string>());
const resultPath = (id: string) => path.join(RUNS_DIR, id, "stop-result.json");

function pending(id: string) {
  return Response.json({ id, status: "saving" }, { status: 202, headers });
}

async function finished(id: string) {
  try {
    const result = JSON.parse(await readFile(resultPath(id), "utf8")) as SaveResult;
    return Response.json(result, { status: "error" in result ? 500 : 200, headers });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // An interrupted compile can still leave a saved recording or completed skill.
  const dir = path.join(RUNS_DIR, id);
  const compiled = await stat(path.join(dir, "task.json")).catch(() => undefined);
  if (compiled?.isFile()) return Response.json({ id, procedureId: id, steps: 0, steelTraceEvents: 0 }, { headers });
  const recorded = await stat(path.join(dir, "steps.json")).catch(() => undefined);
  if (recorded?.isFile()) {
    return Response.json({ error: "The recording was saved. Open it under Your skills to finish building the skill." }, { status: 409, headers });
  }
  return Response.json({ error: "No active save for this teaching session. Check Your skills for any recording." }, { status: 404, headers });
}

export async function GET(req: Request, ctx: RouteContext<"/api/teach/[id]/stop">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "teaching", id);
  if (user instanceof Response) return user;
  return saving.has(id) ? pending(id) : finished(id);
}

async function readNarration(req: Request): Promise<Buffer | undefined> {
  if (Number(req.headers.get("content-length")) > narrationLimit) return undefined;
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.length;
      if (size > narrationLimit) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function stopAndCompile(teaching: TeachingHandle, audio: Uint8Array, mime: string, narrationError?: string): Promise<SaveResult> {
  const saved = await teaching.stop().catch(() => undefined);
  if (!saved) return { error: failed };
  const { id } = teaching;
  const { steps, traces, dir, startedAt, startUrl, profileWarning } = saved;
  const result: TeachStopResult = { id, steps: steps.length, steelTraceEvents: traces.total ?? 0, profileWarning, narrationError };
  try {
    if (audio.length) await writeFile(path.join(dir, mime.includes("mp4") ? "narration.m4a" : "narration.webm"), audio, { mode: 0o600 });
    result.narration = await transcribe(audio, mime);
    if (result.narration) await writeFile(path.join(dir, "narration.txt"), result.narration);
  } catch (error) {
    result.narrationError = String((error as Error).message || error);
  }
  try {
    const task = await compileTask({ steps, startedAt, startUrl, narration: result.narration });
    await saveTask(id, task);
    result.procedureId = id;
  } catch (error) {
    result.compileError = String((error as Error).message || error);
  }
  return result;
}

// Logged as `http.request`; the save that follows the answer logs `teach.saved` (counts and outcomes, never the narration or the steps).
export function POST(req: Request, ctx: RouteContext<"/api/teach/[id]/stop">) {
  return withRequestLog(req, () => stop(req, ctx));
}

async function stop(req: Request, ctx: RouteContext<"/api/teach/[id]/stop">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "teaching", id);
  if (user instanceof Response) return user;
  if (saving.has(id)) return pending(id);
  const teaching = store.teaching.get(id);
  if (!teaching) return finished(id);

  const audio = await readNarration(req).catch(() => undefined);
  if (saving.has(id)) return pending(id);
  if (store.teaching.get(id) !== teaching) return finished(id);

  const mime = req.headers.get("content-type") || "audio/webm";
  saving.add(id);
  store.teaching.delete(id);
  after(async () => {
    const started = performance.now();
    try {
      const warning = audio ? undefined : "Could not read the narration upload or it exceeded 24 MB.";
      const result = await stopAndCompile(teaching, audio ?? Buffer.alloc(0), mime, warning).catch((): SaveResult => ({ error: failed }));
      await replaceFile(resultPath(id), JSON.stringify(result));
      const outcome = "error" in result
        ? { outcome: "failed" }
        : { outcome: result.procedureId ? "compiled" : "recorded", steps: result.steps, narrated: Boolean(result.narration), narrationFailed: Boolean(result.narrationError), compileFailed: Boolean(result.compileError) };
      log.info("teach.saved", { teachingId: id, ...outcome, audioBytes: audio?.length ?? 0, durationMs: Math.round(performance.now() - started) });
    } catch (error) {
      log.error("teach.save_failed", { teachingId: id, ...errorFields(error) });
      throw error;
    } finally {
      saving.delete(id);
    }
  });
  return pending(id);
}
