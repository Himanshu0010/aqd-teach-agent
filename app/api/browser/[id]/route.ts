import { requireUser } from "@/lib/api-auth";
import { browserForOwner } from "@/lib/teach";
import { browserJson, browserResponse, browserUrlError, parseBrowserUrl } from "@/lib/teaching-browser-http";

async function ownBrowser(req: Request, ctx: RouteContext<"/api/browser/[id]">) {
  const user = await requireUser(req);
  if (user instanceof Response) return user;
  const { id } = await ctx.params;
  const handle = await browserForOwner(user.id)?.catch(() => undefined);
  return handle?.id === id && handle.status !== "closed" ? handle : browserResponse();
}

export async function GET(req: Request, ctx: RouteContext<"/api/browser/[id]">) {
  const handle = await ownBrowser(req, ctx);
  return handle instanceof Response ? handle : browserResponse(handle);
}

export async function PATCH(req: Request, ctx: RouteContext<"/api/browser/[id]">) {
  const handle = await ownBrowser(req, ctx);
  if (handle instanceof Response) return handle;
  const body = await req.json().catch(() => null);
  let startUrl: string;
  try { startUrl = parseBrowserUrl(body?.startUrl); }
  catch { return browserUrlError(); }
  const navigation = handle.navigate(startUrl);
  if (!navigation) return browserJson({ error: "Navigate inside the browser while teaching." }, 409);
  try {
    await navigation;
    return browserResponse(handle);
  } catch {
    if (handle.status === "closed") return browserResponse();
    return browserJson({ error: "Could not load that page. Check the address and try again." }, 502);
  }
}

export async function DELETE(req: Request, ctx: RouteContext<"/api/browser/[id]">) {
  const handle = await ownBrowser(req, ctx);
  if (handle instanceof Response) return handle;
  const closed = handle.discard();
  if (!closed) return browserJson({ error: "Finish teaching before closing this browser." }, 409);
  return browserJson({ ok: true, ...await closed });
}
