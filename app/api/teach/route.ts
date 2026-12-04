// Start a teaching session: a Steel browser the person drives through the live view.
import { startTeaching } from "@/lib/teach";
import { requireUser } from "@/lib/api-auth";
import { BrowserProfileError } from "@/lib/browser-profile";
import { assignOwner } from "@/lib/ownership";
import { store } from "@/lib/store";

export async function POST(req: Request) {
  const user = await requireUser(req);
  if (user instanceof Response) return user;
  const body = await req.json().catch(() => null);
  let startUrl: URL;
  try {
    if (typeof body?.startUrl !== "string") throw new Error();
    startUrl = new URL(body.startUrl);
    if (!["http:", "https:"].includes(startUrl.protocol) || startUrl.username || startUrl.password) throw new Error();
  } catch {
    return Response.json({ error: "Enter a full http:// or https:// URL without embedded credentials." }, { status: 400 });
  }
  try {
    const t = await startTeaching({ startUrl: startUrl.href, ownerId: user.id });
    try {
      await assignOwner("teaching", t.id, user.id);
    } catch (e) {
      await t.stop().catch(() => {});
      throw e;
    }
    store.teaching.set(t.id, t);
    const viewer = new URL(t.viewerUrl);
    viewer.searchParams.set("hideInteractionDialog", "true");
    return Response.json({ id: t.id, viewerUrl: viewer.toString() });
  } catch (e) {
    if (e instanceof BrowserProfileError) {
      return Response.json({ error: e.message }, { status: e.code === "busy" ? 409 : 503 });
    }
    return Response.json({ error: "Could not open the Steel browser. Check the server configuration and try again." }, { status: 500 });
  }
}
