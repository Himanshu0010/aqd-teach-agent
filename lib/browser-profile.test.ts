import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// The profile root is resolved at module load; isolate every test run from app data.
const root = await mkdtemp(path.join(tmpdir(), "aqd-profiles-"));
const previous = process.cwd();
process.chdir(root);
const { createBrowserSession, BrowserProfileError } = await import("./browser-profile");
process.chdir(previous);
test.after(async () => { await rm(root, { recursive: true, force: true }); });

function fakeSteel() {
  let next = 0;
  const calls: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, { status: string; profileId: string }>();
  const profiles = new Map<string, { status: string; updatedAt: string }>();
  const client = {
    sessions: {
      async create(params: Record<string, unknown>) {
        calls.push(params);
        const id = `session-${++next}`;
        const profileId = (params.profileId as string) || `profile-${next}`;
        if (!profiles.has(profileId)) profiles.set(profileId, { status: "UPLOADING", updatedAt: "initial" });
        sessions.set(id, { status: "live", profileId });
        return { id, profileId, websocketUrl: "wss://example.invalid", debugUrl: "https://example.invalid" };
      },
      async release(id: string) {
        const session = sessions.get(id)!;
        session.status = "released";
        profiles.set(session.profileId, { status: "READY", updatedAt: `saved-${next}` });
        return { success: true };
      },
      async retrieve(id: string) { return sessions.get(id); },
    },
    profiles: { async get(id: string) { const result = profiles.get(id); if (!result) throw { status: 404 }; return result; } },
  };
  return { client: client as unknown as NonNullable<Parameters<typeof createBrowserSession>[1]>, calls, sessions, profiles };
}

test("profiles are private, persisted, serialized, resumed and isolated by owner", async () => {
  const fake = fakeSteel();
  const first = await createBrowserSession({ ownerId: "alice" }, fake.client);
  assert.equal(fake.calls[0].persistProfile, true);
  assert.equal(fake.calls[0].profileId, undefined);
  await assert.rejects(createBrowserSession({ ownerId: "alice" }, fake.client), (e: unknown) => e instanceof BrowserProfileError && e.code === "busy");
  const other = await createBrowserSession({ ownerId: "bob" }, fake.client);
  assert.equal(fake.calls[1].profileId, undefined);
  await first.release();
  const resumed = await createBrowserSession({ ownerId: "alice" }, fake.client);
  assert.equal(fake.calls[2].profileId, first.session.profileId);
  assert.equal(fake.calls[2].persistProfile, true);
  await resumed.release();
  await other.release();
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update("alice").digest("hex");
  const state = JSON.parse(await readFile(path.join(root, "runs", ".browser-profiles", hash, "state.json"), "utf8"));
  assert.equal(state.profileId, first.session.profileId);
  assert.equal(state.active, undefined);
});

test("an externally timed-out session is reconciled before reuse", async () => {
  const fake = fakeSteel();
  const first = await createBrowserSession({ ownerId: "timeout" }, fake.client);
  const saved = fake.sessions.get(first.session.id)!;
  saved.status = "released";
  fake.profiles.set(saved.profileId, { status: "READY", updatedAt: "after-timeout" });
  const resumed = await createBrowserSession({ ownerId: "timeout" }, fake.client);
  assert.equal(fake.calls[1].profileId, saved.profileId);
  await resumed.release();
});

test("provider errors are sanitized and legacy sessions remain ephemeral", async () => {
  const fake = fakeSteel();
  const original = fake.client.sessions.create;
  fake.client.sessions.create = (async () => { throw { status: 402, message: "secret provider detail" }; }) as unknown as typeof original;
  await assert.rejects(createBrowserSession({ ownerId: "limit" }, fake.client), (e: unknown) => e instanceof BrowserProfileError && e.code === "unavailable" && /credits/.test(e.message) && !e.message.includes("secret"));
  fake.client.sessions.create = original;
  const legacy = await createBrowserSession({}, fake.client);
  assert.equal(fake.calls.at(-1)?.persistProfile, undefined);
  await legacy.release();
});

test("failed saves remain locked rather than silently losing the profile", async () => {
  const fake = fakeSteel();
  const first = await createBrowserSession({ ownerId: "failed" }, fake.client);
  const release = fake.client.sessions.release;
  fake.client.sessions.release = (async (id: string) => {
    await release.call(fake.client.sessions, id);
    fake.profiles.set(first.session.profileId!, { status: "FAILED", updatedAt: "failure" });
    return { success: true, message: "" };
  }) as typeof release;
  await assert.rejects(first.release(), (e: unknown) => e instanceof BrowserProfileError && e.code === "save_failed");
  await assert.rejects(createBrowserSession({ ownerId: "failed" }, fake.client), (e: unknown) => e instanceof BrowserProfileError && e.code === "save_failed");
});

test("an ambiguous release is reconciled only when Steel confirms it ended and saved", async () => {
  const fake = fakeSteel();
  const session = await createBrowserSession({ ownerId: "release-timeout" }, fake.client);
  const release = fake.client.sessions.release;
  fake.client.sessions.release = (async (id: string) => {
    await release.call(fake.client.sessions, id);
    throw new Error("connection lost after release");
  }) as unknown as typeof release;
  await session.release();
  fake.client.sessions.release = release;
  const resumed = await createBrowserSession({ ownerId: "release-timeout" }, fake.client);
  await resumed.release();
});

test("an unconfirmed live release blocks a second session", async () => {
  const fake = fakeSteel();
  const session = await createBrowserSession({ ownerId: "release-unknown" }, fake.client);
  const release = fake.client.sessions.release;
  fake.client.sessions.release = (async () => { throw new Error("network failed"); }) as unknown as typeof release;
  await assert.rejects(session.release(), (e: unknown) => e instanceof BrowserProfileError && e.code === "uncertain");
  await assert.rejects(createBrowserSession({ ownerId: "release-unknown" }, fake.client), (e: unknown) => e instanceof BrowserProfileError && e.code === "busy");
  fake.client.sessions.release = release;
  await session.release();
});

test("a transient release error retries a live session and saves its profile", async () => {
  const fake = fakeSteel();
  const session = await createBrowserSession({ ownerId: "release-retry" }, fake.client);
  const release = fake.client.sessions.release;
  let attempts = 0;
  fake.client.sessions.release = (async (id: string) => {
    if (++attempts === 1) throw new Error("temporary transport error");
    return release.call(fake.client.sessions, id);
  }) as typeof release;
  await session.release();
  assert.equal(attempts, 2);
  assert.equal(fake.sessions.get(session.session.id)?.status, "released");
  const resumed = await createBrowserSession({ ownerId: "release-retry" }, fake.client);
  assert.equal(resumed.session.profileId, session.session.profileId);
  await resumed.release();
});
