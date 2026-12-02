// Stop teaching: release the browser, transcribe the narration, compile the procedure.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { store } from "@/lib/store";
import { transcribe } from "@/lib/transcribe";
import { compileProcedure } from "@/lib/compile";
import { saveProcedure } from "@/lib/procedures";
import type { TeachStopResult } from "@/lib/types";

export async function POST(req: Request, ctx: RouteContext<"/api/teach/[id]/stop">) {
  const { id } = await ctx.params;
  const t = store.teaching.get(id);
  if (!t) return Response.json({ error: "No such teaching session (it may have ended already)." }, { status: 404 });
  store.teaching.delete(id);

  const audio = new Uint8Array(await req.arrayBuffer());
  const mime = req.headers.get("content-type") || "audio/webm";
  const { steps, traces, dir, startedAt } = await t.stop();
  if (audio.length) await writeFile(path.join(dir, mime.includes("mp4") ? "narration.m4a" : "narration.webm"), audio);

  const result: TeachStopResult = { id, steps: steps.length, steelTraceEvents: traces.total ?? 0 };
  try {
    result.narration = await transcribe(audio, mime);
    if (result.narration) await writeFile(path.join(dir, "narration.txt"), result.narration);
  } catch (e) {
    result.narrationError = String((e as Error).message || e);
  }
  try {
    const { procedure } = await compileProcedure({ steps, startedAt, narration: result.narration });
    await saveProcedure(id, procedure);
    result.procedureId = id;
  } catch (e) {
    result.compileError = String((e as Error).message || e);
  }
  return Response.json(result);
}
