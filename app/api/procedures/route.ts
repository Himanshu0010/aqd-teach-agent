import { listProcedures } from "@/lib/procedures";
import { requireUser } from "@/lib/api-auth";
import { isOwner } from "@/lib/ownership";

export async function GET(req: Request) {
  const user = await requireUser(req);
  if (user instanceof Response) return user;
  const list = await listProcedures((id) => isOwner("teaching", id, user.id));
  return Response.json(list, { headers: { "cache-control": "no-store" } });
}
