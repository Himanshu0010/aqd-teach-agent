// Start replaying a procedure in a fresh Steel browser. Secrets stay in memory for this run only.
import { getProcedure } from "@/lib/procedures";
import { startRun, toView } from "@/lib/runner";

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as {
    procedureId?: string;
    inputs?: Record<string, string>;
    secrets?: Record<string, string>;
    autoApprove?: boolean;
  };
  const detail = body.procedureId ? await getProcedure(body.procedureId) : undefined;
  if (!detail) return Response.json({ error: "Procedure not found" }, { status: 404 });
  try {
    const run = await startRun({
      procedure: detail.procedure,
      procedureId: detail.id,
      inputs: body.inputs ?? {},
      secrets: body.secrets ?? {},
      autoApprove: !!body.autoApprove,
    });
    return Response.json(toView(run));
  } catch (e) {
    return Response.json({ error: String((e as Error).message || e) }, { status: 500 });
  }
}
