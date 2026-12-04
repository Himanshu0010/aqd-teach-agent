// Start an LLM run of a taught task: POST { procedureId, inputs, secrets, autoApprove }.
import { RunInputError, startRun } from "@/lib/runs";
import { requireUser } from "@/lib/api-auth";
import { BrowserProfileError } from "@/lib/browser-profile";
import { isOwner } from "@/lib/ownership";
import { listWhatsAppRuns } from "@/lib/run-feed";
import { isSafeId } from "@/lib/store";

export async function GET(req: Request) {
  const user = await requireUser(req);
  if (user instanceof Response) return user;
  const headers = { "cache-control": "no-store" };
  if (new URL(req.url).searchParams.get("source") !== "whatsapp") {
    return Response.json({ error: "Specify a supported run source." }, { status: 400, headers });
  }
  return Response.json(await listWhatsAppRuns(user.id), { headers });
}

const strings = (x: unknown): Record<string, string> =>
  x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x).filter((e): e is [string, string] => typeof e[1] === "string" || typeof e[1] === "number").map(([k, val]) => [k, String(val)]))
    : {};

export async function POST(req: Request) {
  const user = await requireUser(req);
  if (user instanceof Response) return user;
  const body = (await req.json().catch(() => null)) as { procedureId?: unknown; inputs?: unknown; secrets?: unknown; autoApprove?: unknown } | null;
  if (!body || typeof body.procedureId !== "string" || !isSafeId(body.procedureId)) {
    return Response.json({ error: "procedureId is required." }, { status: 400 });
  }
  if (!(await isOwner("teaching", body.procedureId, user.id))) {
    return Response.json({ error: "Teaching not found." }, { status: 404 });
  }
  try {
    const view = await startRun({
      procedureId: body.procedureId,
      ownerId: user.id,
      inputs: strings(body.inputs),
      secrets: strings(body.secrets),
      autoApprove: body.autoApprove === true,
    });
    return Response.json(view, { status: 201 });
  } catch (e) {
    if (e instanceof RunInputError) return Response.json({ error: e.message }, { status: 400 });
    if (e instanceof BrowserProfileError) {
      return Response.json({ error: e.message }, { status: e.code === "busy" ? 409 : 503 });
    }
    return Response.json({ error: "Could not start the run. Check the server configuration and try again." }, { status: 500 });
  }
}
