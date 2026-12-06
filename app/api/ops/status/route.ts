// GET /api/ops/status: the platform at a glance for the operator of a deployed instance (lib/platform/ops.ts `opsStatus`). Read-only and
// content-free; off (404) unless AQD_OPS_TOKEN is set, and 401 without `Authorization: Bearer <token>` (lib/platform/ops-http.ts).
import { opsStatus } from "@/lib/platform/ops";
import { opsRoute } from "@/lib/platform/ops-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return opsRoute(req, "/api/ops/status", (db) => opsStatus(db));
}
