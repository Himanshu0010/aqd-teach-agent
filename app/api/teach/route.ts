// Start a teaching session: a Steel browser the person drives through the live view.
import { startTeaching } from "@/lib/teach";
import { store } from "@/lib/store";

export async function POST(req: Request) {
  const { startUrl } = (await req.json().catch(() => ({}))) as { startUrl?: string };
  if (startUrl && !/^https?:\/\//.test(startUrl)) {
    return Response.json({ error: "Start URL must begin with http:// or https://" }, { status: 400 });
  }
  try {
    const t = await startTeaching({ startUrl });
    store.teaching.set(t.id, t);
    const viewer = new URL(t.viewerUrl);
    viewer.searchParams.set("hideInteractionDialog", "true");
    return Response.json({ id: t.id, viewerUrl: viewer.toString() });
  } catch (e) {
    return Response.json({ error: String((e as Error).message || e) }, { status: 500 });
  }
}
