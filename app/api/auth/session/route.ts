import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export async function GET(req: Request) {
  return Response.json({ user: await getCurrentUser(req) }, { headers: { "Cache-Control": "no-store" } });
}
