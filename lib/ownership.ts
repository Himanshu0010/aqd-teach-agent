import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isSafeId, RUNS_DIR } from "./store";

type Resource = "teaching" | "run";

function ownerFile(resource: Resource, id: string) {
  return path.join(RUNS_DIR, resource === "run" ? `run-${id}` : id, "owner.json");
}

export async function assignOwner(resource: Resource, id: string, userId: string) {
  if (!isSafeId(id)) throw new Error("Invalid resource ID");
  const file = ownerFile(resource, id);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify({ resource, userId }), { flag: "wx", mode: 0o600 });
}

export async function isOwner(resource: Resource, id: string, userId: string): Promise<boolean> {
  if (!isSafeId(id)) return false;
  try {
    const owner = JSON.parse(await readFile(ownerFile(resource, id), "utf8"));
    return owner?.resource === resource && owner?.userId === userId;
  } catch {
    return false;
  }
}
