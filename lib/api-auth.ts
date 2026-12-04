import { getCurrentUser, isSameOriginMutation } from "./auth";
import { isOwner } from "./ownership";

export async function requireUser(req: Request) {
  if (req.method !== "GET" && req.method !== "HEAD" && !isSameOriginMutation(req)) {
    return Response.json({ error: "This request must come from the app." }, { status: 403 });
  }
  const user = await getCurrentUser(req);
  return user ?? Response.json({ error: "Sign in to continue." }, { status: 401 });
}

export async function requireOwner(req: Request, resource: "teaching" | "run", id: string) {
  const user = await requireUser(req);
  if (user instanceof Response) return user;
  if (await isOwner(resource, id, user.id)) return user;
  return Response.json({ error: resource === "teaching" ? "Teaching not found." : "Run not found." }, { status: 404 });
}
