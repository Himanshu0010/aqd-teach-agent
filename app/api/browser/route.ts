import { requireUser } from "@/lib/api-auth";
import { browserForOwner, openBrowserForOwner } from "@/lib/teach";
import { browserFailure, browserResponse, browserUrlError, parseBrowserUrl } from "@/lib/teaching-browser-http";

export async function GET(req: Request) {
  const user = await requireUser(req);
  if (user instanceof Response) return user;
  return browserResponse(await browserForOwner(user.id)?.catch(() => undefined));
}

export async function POST(req: Request) {
  const user = await requireUser(req);
  if (user instanceof Response) return user;
  const body = await req.json().catch(() => null);
  let startUrl: string | undefined;
  try {
    if (body?.startUrl != null && body.startUrl !== "") startUrl = parseBrowserUrl(body.startUrl);
  } catch {
    return browserUrlError();
  }
  try {
    return browserResponse(await openBrowserForOwner(user.id, startUrl));
  } catch (error) {
    return browserFailure(error, "Could not open the browser. Try again.");
  }
}
