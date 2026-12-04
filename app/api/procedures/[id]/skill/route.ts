import { requireOwner } from "@/lib/api-auth";
import {
  getProcedureSkill,
  ProcedureConflictError,
  ProcedureNotFoundError,
  saveProcedureSkill,
} from "@/lib/procedures";
import { readCapped } from "@/lib/read-body";
import { MAX_SKILL_BYTES, SkillConflictError, SkillValidationError } from "@/lib/skills";

const noCache = { "cache-control": "no-store" };

function errorResponse(error: unknown) {
  if (error instanceof ProcedureNotFoundError) return Response.json({ error: error.message }, { status: 404 });
  if (error instanceof ProcedureConflictError || error instanceof SkillConflictError) {
    return Response.json({ error: error.message }, { status: 409 });
  }
  if (error instanceof SkillValidationError) return Response.json({ error: error.message }, { status: 400 });
  return Response.json({ error: "Could not access the saved skill. Try again." }, { status: 500 });
}

export async function GET(req: Request, ctx: RouteContext<"/api/procedures/[id]/skill">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "teaching", id);
  if (user instanceof Response) return user;
  try {
    return Response.json(await getProcedureSkill(id), { headers: noCache });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(req: Request, ctx: RouteContext<"/api/procedures/[id]/skill">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "teaching", id);
  if (user instanceof Response) return user;
  // A JSON escape may use six bytes for one byte of decoded content.
  const raw = await readCapped(req, 6 * MAX_SKILL_BYTES + 1024);
  const tooLarge = () => Response.json({ error: `SKILL.md must be at most ${MAX_SKILL_BYTES / 1024} KB.` }, { status: 413 });
  if (raw === undefined) return tooLarge();
  let body: { content?: unknown; revision?: unknown } | null;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Send the skill content and revision as JSON." }, { status: 400 });
  }
  if (typeof body?.content !== "string" || typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision)) {
    return Response.json({ error: "The skill content and current revision are required." }, { status: 400 });
  }
  if (Buffer.byteLength(body.content, "utf8") > MAX_SKILL_BYTES) return tooLarge();
  try {
    const skill = await saveProcedureSkill(id, body.content, body.revision);
    return Response.json(skill, { headers: noCache });
  } catch (error) {
    return errorResponse(error);
  }
}
