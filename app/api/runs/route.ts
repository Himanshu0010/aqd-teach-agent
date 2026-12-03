// Start an LLM run of a taught task: POST { procedureId, inputs, secrets, autoApprove }.
import { RunInputError, startRun } from "@/lib/runs";
import { isSafeId } from "@/lib/store";

const strings = (x: unknown): Record<string, string> =>
  x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x).filter((e): e is [string, string] => typeof e[1] === "string" || typeof e[1] === "number").map(([k, val]) => [k, String(val)]))
    : {};

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { procedureId?: unknown; inputs?: unknown; secrets?: unknown; autoApprove?: unknown } | null;
  if (!body || typeof body.procedureId !== "string" || !isSafeId(body.procedureId)) {
    return Response.json({ error: "procedureId is required." }, { status: 400 });
  }
  try {
    const view = await startRun({
      procedureId: body.procedureId,
      inputs: strings(body.inputs),
      secrets: strings(body.secrets),
      autoApprove: body.autoApprove === true,
    });
    return Response.json(view, { status: 201 });
  } catch (e) {
    if (e instanceof RunInputError) return Response.json({ error: e.message }, { status: 400 });
    return Response.json({ error: String((e as Error).message || e) }, { status: 500 });
  }
}
