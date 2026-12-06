import { getCurrentUser } from "@/lib/auth";
import { withRequestLog } from "@/lib/http-log";

export const runtime = "nodejs";
// Logged as `http.request`, with whether a session was found (never the cookie).
export function GET(req: Request) {
  return withRequestLog(req, async (note) => {
    const user = await getCurrentUser(req);
    note({ signedIn: user !== null, ...(user === null ? {} : { userId: user.id }) });
    return Response.json({ user }, { headers: { "Cache-Control": "no-store" } });
  });
}
