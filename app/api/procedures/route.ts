import { listProcedures } from "@/lib/procedures";

export async function GET() {
  return Response.json(await listProcedures());
}
