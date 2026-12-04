import * as v from "valibot";
import { requireOwner } from "@/lib/api-auth";
import { getProcedure, inspectProcedure, saveTask } from "@/lib/procedures";
import { readCapped } from "@/lib/read-body";
import { SkillConflictError } from "@/lib/skills";
import { TaughtTask } from "@/lib/task-schema";

export async function GET(req: Request, ctx: RouteContext<"/api/procedures/[id]">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "teaching", id);
  if (user instanceof Response) return user;
  const found = await inspectProcedure(id);
  if (!found) return Response.json({ error: "Procedure not found" }, { status: 404 });
  // The session is on disk but its task.json is broken: say so instead of pretending it is missing.
  if (!found.detail) return Response.json({ error: found.error, canRebuild: found.canRebuild }, { status: 422 });
  return Response.json(found.detail, { headers: { "cache-control": "no-store" } });
}

/** What an edit may not break, on top of the shape: a real http(s) start page, and a title and instructions with something in them. */
const isWebUrl = (s: string) => {
  try {
    const u = new URL(s.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};
const EditedTask = v.pipe(
  TaughtTask,
  v.check((t) => isWebUrl(t.start_url), "start_url must be a full http:// or https:// address"),
  v.check((t) => t.title.trim() !== "", "title must not be empty"),
  v.check((t) => t.instructions.trim() !== "", "instructions must not be empty"),
);
const Body = v.object({ task: EditedTask });

/** A saved task is a few KB; anything near this is a mistake or an attack. */
export const MAX_BODY_BYTES = 200 * 1024;

function explain(issues: [v.BaseIssue<unknown>, ...v.BaseIssue<unknown>[]]): string {
  return issues
    .slice(0, 5)
    .map((i) => {
      const where = v.getDotPath(i);
      if (i.type === "regex" && where?.endsWith(".name")) {
        return `${where}: input names must be lowercase letters, digits and underscores, starting with a letter (max 40 characters)`;
      }
      return where ? `${where}: ${i.message}` : i.message;
    })
    .join("; ");
}

// Save an edited task. Writes task.json, so an edited legacy procedure is no longer legacy afterwards.
export async function PUT(req: Request, ctx: RouteContext<"/api/procedures/[id]">) {
  const { id } = await ctx.params;
  const user = await requireOwner(req, "teaching", id);
  if (user instanceof Response) return user;
  const found = await inspectProcedure(id);
  if (!found) return Response.json({ error: "Procedure not found" }, { status: 404 });
  // An unreadable task.json can be overwritten by a valid edit; anything else about the session is fine to save over.
  const text = await readCapped(req, MAX_BODY_BYTES);
  if (text === undefined) return Response.json({ error: `Body too large (the limit is ${MAX_BODY_BYTES / 1024} KB).` }, { status: 413 });
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return Response.json({ error: "Body must be JSON: { task: { … } }" }, { status: 400 });
  }
  const parsed = v.safeParse(Body, json);
  if (!parsed.success) return Response.json({ error: explain(parsed.issues) }, { status: 400 });
  try {
    await saveTask(id, parsed.output.task);
    const detail = await getProcedure(id);
    if (!detail) return Response.json({ error: "Saved the task but could not read it back." }, { status: 500 });
    return Response.json(detail);
  } catch (e) {
    if (e instanceof SkillConflictError) return Response.json({ error: e.message }, { status: 409 });
    return Response.json({ error: String((e as Error).message || e) }, { status: 500 });
  }
}
