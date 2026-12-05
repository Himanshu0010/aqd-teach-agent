// Example mail for a skill's next research run: POST multipart `.eml` files (at most 200, 10 MiB in all) or one `.csv`
// (see the template). Files that cannot be used are reported with a reason and the rest are kept.
import { ApiError, json, readUpload, requireEmailSkill, uploadedFiles, withOwner } from "@/lib/platform/api";
import { importCsv, importEml, IMPORT_MAX_TOTAL_BYTES, type ImportExclusion } from "@/lib/platform/sources/import";
import type { ImportExclusionView, ImportResultView } from "@/lib/platform/views";

export const runtime = "nodejs";

const MAX_EML_FILES = 200;
/** Room for the multipart framing around files at the limit. */
const FRAMING_BYTES = 1024 * 1024;
const MAX_NAME_CHARS = 200;

const isCsv = (file: File) => /\.csv$/i.test(file.name) || file.type.toLowerCase() === "text/csv";
const isEml = (file: File) => /\.eml$/i.test(file.name);
const shown = (name: string) => (name.length > MAX_NAME_CHARS ? `${name.slice(0, MAX_NAME_CHARS)}...` : name);

export async function POST(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/imports">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    await requireEmailSkill(db, agent.id, id);
    const files = uploadedFiles(await readUpload(req, IMPORT_MAX_TOTAL_BYTES + FRAMING_BYTES));
    if (files.length === 0) throw new ApiError(400, "invalid_request", "Choose .eml files or one .csv to import.");

    const csv = files.filter(isCsv);
    if (csv.length > 0) {
      if (files.length > 1) throw new ApiError(400, "invalid_request", "Import either .eml files or a single .csv, not both.");
      const result = await importCsv(db, { agentId: agent.id, skillId: id, csv: await csv[0]!.text(), actor });
      return json({ kind: "csv", sourceId: result.sourceId, accepted: result.accepted, excluded: result.excluded.map(excluded) } satisfies ImportResultView);
    }

    if (files.length > MAX_EML_FILES) throw new ApiError(400, "invalid_request", `Import at most ${MAX_EML_FILES} files at a time.`);
    const eml = files.filter(isEml);
    const unsupported: ImportExclusionView[] = files.filter((file) => !isEml(file)).map((file) => ({ name: shown(file.name), reason: "unsupported", detail: "Only .eml files and one .csv can be imported." }));
    const result = await importEml(db, {
      agentId: agent.id,
      skillId: id,
      files: await Promise.all(eml.map(async (file) => ({ name: shown(file.name), bytes: new Uint8Array(await file.arrayBuffer()) }))),
      actor,
    });
    return json({ kind: "eml", sourceId: result.sourceId, accepted: result.accepted, excluded: [...unsupported, ...result.excluded.map(excluded)] } satisfies ImportResultView);
  });
}

const excluded = (entry: ImportExclusion): ImportExclusionView => ({ ...entry, name: shown(entry.name) });
