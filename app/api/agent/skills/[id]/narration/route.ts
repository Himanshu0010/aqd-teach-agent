// Narration: POST a recording (multipart, field `audio`, at most 25 MB) and get its transcript back with the existing
// lib/transcribe.ts. Nothing is stored. The client reviews the transcript and then creates the skill with it, or sets it
// as the goal of an existing skill (PATCH). `new` stands for a skill that does not exist yet, so the create form can
// narrate before it has an id.
import { ApiError, json, readUpload, requireEmailSkill, uploadedFiles, withOwner } from "@/lib/platform/api";
import type { NarrationResponse } from "@/lib/platform/views";
import { transcribe } from "@/lib/transcribe";

export const runtime = "nodejs";

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
/** Room for the multipart framing around a file at the limit. */
const FRAMING_BYTES = 1024 * 1024;

export async function POST(req: Request, ctx: RouteContext<"/api/agent/skills/[id]/narration">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent }) => {
    if (id !== "new") await requireEmailSkill(db, agent.id, id);
    if (!process.env.OPENAI_API_KEY?.trim()) {
      throw new ApiError(503, "narration_not_configured", "Narration is not available on this deployment (no OpenAI key is configured). Type the description instead.");
    }
    const [file] = uploadedFiles(await readUpload(req, MAX_AUDIO_BYTES + FRAMING_BYTES));
    if (file === undefined || file.size === 0) throw new ApiError(400, "invalid_request", "Attach a recording in the `audio` field.");
    if (file.size > MAX_AUDIO_BYTES) throw new ApiError(413, "too_large", `A recording may be at most ${MAX_AUDIO_BYTES / (1024 * 1024)} MB.`);
    if (!file.type.toLowerCase().startsWith("audio/")) throw new ApiError(400, "invalid_request", "The recording must be an audio file.");
    let transcript: string;
    try {
      transcript = await transcribe(new Uint8Array(await file.arrayBuffer()), file.type);
    } catch {
      // The provider's message is not shown: it is not written for the owner.
      throw new ApiError(502, "transcription_failed", "The recording could not be transcribed. Try again, or type the description instead.");
    }
    return json({ transcript } satisfies NarrationResponse);
  });
}
