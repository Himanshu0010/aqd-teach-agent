// Narration audio -> text, the same way the matter agent transcribes WhatsApp voice notes.
// Returns "" when there is no key or no audio, so teaching still works without narration.
const endpoint = "https://api.openai.com/v1/audio/transcriptions";

export async function transcribe(bytes: Uint8Array, mimeType = "audio/webm"): Promise<string> {
  if (!process.env.OPENAI_API_KEY || !bytes.length) return "";
  const type = mimeType.split(";")[0].trim();
  const form = new FormData();
  form.append("model", process.env.TRANSCRIBE_MODEL || "gpt-transcribe");
  form.append("file", new Blob([Buffer.from(bytes)], { type }), type === "audio/mp4" ? "narration.m4a" : "narration.webm");
  form.append(
    "prompt",
    "A legal operations person in the UAE explaining a task on a website, in English and Arabic: matter, portal, Emirates ID, trade licence, notary, power of attorney, submit, download.",
  );
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await response.json().catch(() => ({}))) as { text?: unknown; error?: { message?: string } };
  if (!response.ok || typeof body.text !== "string") {
    throw new Error(`transcription failed: HTTP ${response.status} ${body.error?.message ?? ""}`.trim());
  }
  return body.text.trim();
}
