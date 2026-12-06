// Start recording only after the person chooses to teach.
import { requireUser } from "@/lib/api-auth";
import { withRequestLog } from "@/lib/http-log";
import { log } from "@/lib/log";
import { isSafeId } from "@/lib/store";
import { browserForOwner, openBrowserForOwner } from "@/lib/teach";
import { browserFailure, browserJson, browserResponse, browserUrlError, parseBrowserUrl } from "@/lib/teaching-browser-http";

// Logged as `http.request` (lib/http-log.ts), with `teach.started` once recording begins: the session id, never the start URL.
export function POST(req: Request) {
  return withRequestLog(req, () => start(req));
}

async function start(req: Request) {
  const user = await requireUser(req);
  if (user instanceof Response) return user;
  const body = await req.json().catch(() => null);
  let startUrl: string | undefined;
  if (body?.browserId !== undefined) {
    if (typeof body.browserId !== "string" || !isSafeId(body.browserId)) return browserJson({ error: "Invalid browser session." }, 400);
  } else {
    try { startUrl = parseBrowserUrl(body?.startUrl); }
    catch { return browserUrlError(); }
  }

  try {
    const handle = startUrl
      ? await openBrowserForOwner(user.id, startUrl)
      : await browserForOwner(user.id);
    if (!handle || (!startUrl && handle.id !== body.browserId) || !(await handle.start())) return browserResponse();
    log.info("teach.started", { teachingId: handle.id, newBrowser: startUrl !== undefined });
    return browserResponse(handle);
  } catch (error) {
    return browserFailure(error, "Could not start recording. Open the browser and try again.");
  }
}
