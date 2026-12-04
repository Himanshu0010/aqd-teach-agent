// Server-only Steel profile coordination. The owner is an authenticated, stable app user ID,
// never a profile ID supplied by a client. State lives outside the served application tree.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getSteel } from "./steel";
import { RUNS_DIR } from "./store";
import type { Browser } from "playwright-core";
import type Steel from "steel-sdk";

const ROOT = path.join(RUNS_DIR, ".browser-profiles");
const REQUEST = { timeout: 10_000, maxRetries: 0 };
const SAVE_WAIT_MS = 60_000;
const DISCONNECT_WAIT_MS = 2_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type State = { profileId?: string; active?: { sessionId?: string; baseline?: string; pendingUntil: number } };
type Client = Pick<Steel, "sessions" | "profiles">;

export class BrowserProfileError extends Error {
  constructor(public code: "busy" | "unavailable" | "save_failed" | "uncertain", message: string) {
    super(message);
    this.name = "BrowserProfileError";
  }
}

function ownerDirectory(ownerId: string) {
  if (!ownerId || typeof ownerId !== "string") throw new Error("A stable authenticated owner ID is required.");
  return path.join(ROOT, createHash("sha256").update(ownerId).digest("hex"));
}

// The short transaction lock deliberately fails closed after a process crash. Removing a
// stranded transaction directory is an operator action, after confirming no process owns it.
async function transaction<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, "transaction");
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new BrowserProfileError("busy", "Browser profile is busy; retry shortly. If this persists after a server crash, an administrator must recover its transaction lock.");
    throw e;
  }
  try { return await fn(); } finally { await rm(lock, { recursive: true, force: true }); }
}
async function readState(dir: string): Promise<State> {
  try { return JSON.parse(await readFile(path.join(dir, "state.json"), "utf8")) as State; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return {}; throw new BrowserProfileError("uncertain", "Browser profile state could not be read; administrator recovery is required."); }
}
async function writeState(dir: string, state: State) {
  const temp = path.join(dir, `.${randomUUID()}.tmp`);
  try { await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" }); await rename(temp, path.join(dir, "state.json")); }
  finally { await rm(temp, { force: true }); }
}
function providerError(action: string, error: unknown): BrowserProfileError {
  const status = (error as { status?: number })?.status;
  if (status === 402 || status === 403 || status === 429) return new BrowserProfileError("unavailable", `Steel could not ${action}: check the account plan, credits, and provider limits (${status}).`);
  return new BrowserProfileError("unavailable", `Steel could not ${action}. Check provider availability and account limits.`);
}

async function releaseSession(client: Client, id: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await client.sessions.release(id, REQUEST);
      if (result.success) return;
    } catch {
      // Confirm the provider state before retrying a request that may have succeeded.
    }
    const current = await client.sessions.retrieve(id, REQUEST).catch(() => undefined);
    if (current?.status === "released") return;
    if (current?.status !== "live") break;
  }
  throw new BrowserProfileError("uncertain", "Steel did not confirm browser release. Retry later; the sign-in profile remains protected.");
}

/** Ask Steel to release and save the session. Playwright only closes its CDP transport. */
export async function closeBrowserSession(release: () => Promise<void>, browser?: Pick<Browser, "close">) {
  try {
    await release();
  } finally {
    if (browser) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => browser.close()).catch(() => {}),
          new Promise<void>((resolve) => { timeout = setTimeout(resolve, DISCONNECT_WAIT_MS); }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
  }
}
async function waitForSave(client: Client, profileId: string, baseline?: string) {
  const deadline = Date.now() + SAVE_WAIT_MS;
  do {
    let profile;
    try { profile = await client.profiles.get(profileId, REQUEST); }
    catch (e) { throw providerError("check the saved browser profile", e); }
    if (profile.status === "FAILED" || profile.status === "DELETED" || profile.status === "DELETING") throw new BrowserProfileError("save_failed", "Steel could not save the browser profile. Sign-in state may not have been saved; administrator recovery is required.");
    // Existing profiles stay READY while the asynchronous update is in progress.
    if (profile.status === "READY" && (!baseline || profile.updatedAt !== baseline)) return;
    if (Date.now() >= deadline) break;
    await sleep(2_000);
  } while (true);
  throw new BrowserProfileError("uncertain", "Steel has not confirmed the browser profile save. Retry later; the profile remains locked to protect its state.");
}
async function reconcile(client: Client, dir: string, state: State) {
  const active = state.active;
  if (!active) return;
  if (!active.sessionId) {
    if (Date.now() < active.pendingUntil) throw new BrowserProfileError("uncertain", "A browser creation request has an unknown outcome. Retry after its session timeout.");
    // An unacknowledged create may have produced an orphan profile. The bounded Steel
    // session timeout has elapsed; no profile ID from that response can be recovered.
    delete state.active;
    await writeState(dir, state);
    return;
  }
  let session;
  try { session = await client.sessions.retrieve(active.sessionId, REQUEST); }
  catch (e) { throw providerError("check the previous browser session", e); }
  if (session.status === "live") throw new BrowserProfileError("busy", "Another browser session is using this login. Finish it before starting another.");
  if (session.status !== "released") throw new BrowserProfileError("uncertain", "The previous browser session did not end normally; administrator recovery is required.");
  if (!state.profileId) throw new BrowserProfileError("uncertain", "The previous browser profile ID is unavailable; administrator recovery is required.");
  await waitForSave(client, state.profileId, active.baseline);
  delete state.active;
  await writeState(dir, state);
}

/**
 * Create a session for an authenticated owner. Omit ownerId only for trusted legacy
 * scripts; owned sessions always resume and save the same private profile. Call release
 * in every exit path. Do not expose session.profileId or provider errors to clients.
 */
export async function createBrowserSession(options: {
  ownerId?: string; timeoutMs?: number; profileId?: string; saveLogin?: boolean;
}, client: Client = getSteel()) {
  const timeout = options.timeoutMs ?? 14 * 60_000;
  if (options.ownerId === undefined) {
    const session = await client.sessions.create({ timeout, dimensions: { width: 1280, height: 800 }, ...(options.profileId ? { profileId: options.profileId } : {}), ...(options.saveLogin ? { persistProfile: true } : {}) });
    return { session, release: () => releaseSession(client, session.id) };
  }
  if (!Number.isInteger(timeout) || timeout < 15_000 || timeout > 14 * 60_000) throw new Error("Browser timeout must be between 15 seconds and 14 minutes.");
  if (options.profileId || options.saveLogin !== undefined) throw new Error("Owned sessions must use the server-managed browser profile.");
  const dir = ownerDirectory(options.ownerId);
  const session = await transaction(dir, async () => {
    const state = await readState(dir);
    await reconcile(client, dir, state);
    let baseline: string | undefined;
    if (state.profileId) {
      let profile;
      try { profile = await client.profiles.get(state.profileId, REQUEST); }
      catch (e) { throw providerError("load the browser profile (it may have expired)", e); }
      if (profile.status !== "READY") throw new BrowserProfileError("unavailable", "The saved browser profile is not ready. Retry later or contact an administrator.");
      baseline = profile.updatedAt;
    }
    state.active = { baseline, pendingUntil: Date.now() + timeout + 120_000 };
    await writeState(dir, state);
    let created;
    try {
      created = await client.sessions.create({
        timeout,
        dimensions: { width: 1280, height: 800 },
        ...(state.profileId ? { profileId: state.profileId } : {}),
        persistProfile: true,
        recording: false,
      }, REQUEST);
    }
    catch (e) {
      const status = (e as { status?: number })?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 409) { delete state.active; await writeState(dir, state); }
      throw providerError("create a persistent browser session", e);
    }
    if (!created.profileId || (state.profileId && state.profileId !== created.profileId)) {
      // A missing or unexpected ID cannot satisfy the owner isolation contract.
      await releaseSession(client, created.id).catch(() => {});
      throw new BrowserProfileError("uncertain", "Steel did not confirm the expected browser profile. The session may not have saved login state.");
    }
    state.profileId = created.profileId;
    state.active = { sessionId: created.id, baseline, pendingUntil: Date.now() + timeout + 120_000 };
    try { await writeState(dir, state); }
    catch (e) { await releaseSession(client, created.id).catch(() => {}); throw e; }
    return created;
  });
  return { session, release: async () => transaction(dir, async () => {
    const state = await readState(dir);
    if (state.active?.sessionId !== session.id) throw new BrowserProfileError("uncertain", "Browser profile ownership changed; administrator recovery is required.");
    await releaseSession(client, session.id);
    await waitForSave(client, state.profileId!, state.active.baseline);
    delete state.active;
    await writeState(dir, state);
  }) };
}
