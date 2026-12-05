// The CSV the owner fills in to import example mail: the header and one example row.
import { requireEmailSkill, withOwner } from "@/lib/platform/api";
import { CSV_TEMPLATE } from "@/lib/platform/sources/csv";

export const runtime = "nodejs";

export async function GET(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/imports/template">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent }) => {
    await requireEmailSkill(db, agent.id, id);
    return new Response(CSV_TEMPLATE, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="example-mail-template.csv"',
        "cache-control": "no-store",
      },
    });
  });
}
