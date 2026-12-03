import * as v from "valibot";
import { getProcedure, saveTask } from "@/lib/procedures";
import { isSafeId } from "@/lib/store";
import { TaughtTask } from "@/lib/task-schema";

export async function GET(_req: Request, ctx: RouteContext<"/api/procedures/[id]">) {
  const { id } = await ctx.params;
  const detail = await getProcedure(id);
  if (!detail) return Response.json({ error: "Procedure not found" }, { status: 404 });
  return Response.json(detail);
}

const Body = v.object({ task: TaughtTask });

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
  if (!isSafeId(id) || !(await getProcedure(id))) return Response.json({ error: "Procedure not found" }, { status: 404 });
  let json: unknown;
  try {
    json = await req.json();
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
    return Response.json({ error: String((e as Error).message || e) }, { status: 500 });
  }
}
