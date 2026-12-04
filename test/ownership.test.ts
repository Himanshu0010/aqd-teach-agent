import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const cwd = process.cwd();
const tmp = await mkdtemp(path.join(tmpdir(), "aqd-ownership-"));
process.chdir(tmp);
const { assignOwner, isOwner } = await import("../lib/ownership");
process.chdir(cwd);
after(() => rm(tmp, { recursive: true, force: true }));

test("teaching and run ownership is private, permanent, and checked separately", async () => {
  const id = "example-session";
  await assignOwner("teaching", id, "alice");
  await assignOwner("run", id, "bob");
  assert.equal(await isOwner("teaching", id, "alice"), true);
  assert.equal(await isOwner("run", id, "bob"), true);
  assert.equal(await isOwner("teaching", id, "bob"), false);
  assert.equal(await isOwner("run", id, "alice"), false);
  assert.equal(await isOwner("teaching", "missing-session", "alice"), false);
  assert.equal(await isOwner("teaching", "../example-session", "alice"), false);
  assert.equal(await isOwner("teaching", `run-${id}`, "bob"), false);
  await assert.rejects(assignOwner("teaching", id, "bob"), { code: "EEXIST" });
  assert.equal(await isOwner("teaching", id, "alice"), true);
});
