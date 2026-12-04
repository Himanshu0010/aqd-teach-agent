import { isSameOriginMutation, revokeSession, sessionCookie } from "@/lib/auth";

export const runtime = "nodejs";
export async function POST(req: Request) {
  if (!isSameOriginMutation(req)) return Response.json({ error: "Request must come from this app." }, { status: 403 });
  await revokeSession(req);
  return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store", "Set-Cookie": sessionCookie("", req, true) } });
}
