// An open browser records nothing until the person starts teaching.
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { clearTimeout, setTimeout } from "node:timers";
import path from "node:path";
import { getSteel } from "./steel";
import { BrowserProfileError, closeBrowserSession, createBrowserSession } from "./browser-profile";
import { assignOwner } from "./ownership";
import { RUNS_DIR, store } from "./store";
import type { RecordedStep } from "./types";

const DEFAULT_TIMEOUT = 14 * 60_000;
const RELEASE_MARGIN = 30_000;
const MIN_TEACHING_TIME = 30_000;
let recorderSource: string | undefined;
const recorder = () => (recorderSource ??= readFileSync(path.join(process.cwd(), "lib", "recorder.js"), "utf8"));

/** Navigation URLs may carry OAuth codes or tokens. Keep only their public parts. */
function safeUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]).finally(() => clearTimeout(timer));
}

async function currentPage(context: BrowserContext) {
  const pages = context.pages().filter((page) => !page.isClosed()).reverse();
  const states = await Promise.all(pages.map((page) => within(
    page.evaluate(() => document.hasFocus() ? "focused" : document.visibilityState).catch(() => undefined), 1_000,
  )));
  return pages[states.indexOf("focused")] ?? pages[states.indexOf("visible")] ?? pages[0] ?? context.newPage();
}

export type StopResult = {
  dir: string;
  startedAt: number;
  startUrl?: string;
  steps: RecordedStep[];
  traces: { events: unknown[]; total: number; error?: string };
  profileWarning?: string;
};

export type TeachingHandle = {
  id: string;
  viewerUrl: string;
  startedAt: number;
  dir: string;
  page: Page;
  stop: () => Promise<StopResult>;
};

type BrowserCloseResult = { profileWarning?: string };
type BrowserOptions = { startUrl?: string; ownerId?: string; profileId?: string; saveLogin?: boolean; timeoutMs?: number };
export type TeachingBrowser = {
  id: string;
  viewerUrl: string;
  expiresAt: number;
  status: "prepared" | "starting" | "recording" | "closed";
  navigate: (url: string) => Promise<void> | undefined;
  start: () => Promise<TeachingHandle> | undefined;
  discard: () => Promise<BrowserCloseResult> | undefined;
};

export class TeachingBrowserError extends Error {}

async function recording({
  id, viewerUrl, context, page, ownerId, close, countTraces,
}: {
  id: string; viewerUrl: string; context: BrowserContext; page: Page; ownerId?: string;
  close: () => Promise<BrowserCloseResult>; countTraces?: () => Promise<number>;
}): Promise<TeachingHandle> {
  const dir = path.join(RUNS_DIR, id);
  const binding = `__aqdTeach_${randomBytes(6).toString("hex")}`;
  const script = recorder().replaceAll("__BINDING__", binding);
  if (ownerId) await assignOwner("teaching", id, ownerId);
  else await mkdir(dir, { recursive: true, mode: 0o700 });

  const startedAt = Date.now();
  const startUrl = safeUrl(page.url());
  const steps: RecordedStep[] = [];
  let writes = Promise.resolve();
  let accepting = true;
  const record = (step: RecordedStep) => {
    if (!accepting) return;
    steps.push(step);
    writes = writes.then(() => appendFile(path.join(dir, "steps.jsonl"), JSON.stringify(step) + "\n")).catch(() => {});
  };
  const pages: Page[] = [];
  const tabOf = (p: Page) => pages.indexOf(p);
  const attach = (p: Page) => {
    if (pages.includes(p)) return;
    pages.push(p);
    p.on("framenavigated", (frame) => {
      if (frame !== p.mainFrame()) return;
      const url = safeUrl(frame.url());
      const last = steps.at(-1);
      if (!url || (last?.kind === "navigate" && last.url === url && last.tab === tabOf(p))) return;
      record({ kind: "navigate", url, ts: Date.now(), tab: tabOf(p) });
    });
  };
  await writeFile(path.join(dir, "session.json"), JSON.stringify({ sessionId: id, startedAt, startUrl }, null, 2));
  await context.exposeBinding(binding, ({ page: p }, payload: string) => {
    try { record({ ...JSON.parse(payload), tab: tabOf(p) }); } catch { /* ignore malformed payloads */ }
  });
  context.on("page", (p) => {
    attach(p);
    record({ kind: "new_tab", url: safeUrl(p.url()), ts: Date.now(), tab: tabOf(p) });
  });
  attach(page);
  for (const p of context.pages()) attach(p);
  await context.addInitScript({ content: script });
  await within(Promise.all(pages.flatMap((p) =>
    p.frames().map((frame) => frame.evaluate(script).catch(() => {})),
  )), 3_000);

  let stopped: Promise<StopResult> | undefined;
  const stop = () => (stopped ??= (async () => {
    await within(Promise.all(pages.flatMap((p) => p.frames().map((frame) =>
      frame.evaluate(`window["${binding}_flush"]?.()`).catch(() => {}),
    ))), 2_000);
    accepting = false;
    const closing = close();
    try {
      await writes;
      await writeFile(path.join(dir, "steps.json"), JSON.stringify(steps, null, 2));
    } finally {
      await closing;
    }
    const traces: StopResult["traces"] = { events: [], total: 0 };
    // The legacy CLI smoke test uses this count. Hosted browser preparation stays out of teaching records.
    if (countTraces) {
      try { traces.total = await countTraces(); }
      catch { traces.error = "Steel trace count unavailable."; }
    }
    await writeFile(path.join(dir, "traces.json"), JSON.stringify(traces, null, 2));
    return { dir, startedAt, startUrl, steps, traces, ...(await closing) };
  })());
  return { id, viewerUrl, startedAt, dir, page, stop };
}

export async function openTeachingBrowser({
  startUrl, ownerId, profileId, saveLogin, timeoutMs = DEFAULT_TIMEOUT,
}: BrowserOptions = {}, steel = getSteel()): Promise<TeachingBrowser> {
  const expiresAt = Date.now() + timeoutMs - Math.min(RELEASE_MARGIN, timeoutMs / 3);
  const { session, release } = await createBrowserSession({ ownerId, profileId, saveLogin, timeoutMs }, steel);
  let browser: Browser | undefined;
  try {
    browser = await chromium.connectOverCDP(session.websocketUrl, { timeout: 15_000 });
    const connected = browser;
    const context = connected.contexts()[0];
    if (!context) throw new Error("Steel browser did not provide a browser context.");
    const initialPage = context.pages()[0] ?? await context.newPage();
    if (startUrl) {
      try { await initialPage.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }); }
      catch { throw new TeachingBrowserError("Could not load that page. Check the address and try again."); }
    }

    const viewer = new URL(session.debugUrl);
    viewer.searchParams.set("hideInteractionDialog", "true");
    const id = session.id;
    const viewerUrl = viewer.toString();
    let status: TeachingBrowser["status"] = "prepared";
    let starting: Promise<TeachingHandle> | undefined;
    let navigation: Promise<void> | undefined;
    let closing: Promise<BrowserCloseResult> | undefined;
    let timer: ReturnType<typeof setTimeout>;

    const close = () => {
      if (closing) return closing;
      status = "closed";
      clearTimeout(timer);
      closing = closeBrowserSession(release, connected).then(
        () => ({}),
        (error: unknown) => ({
          profileWarning: error instanceof BrowserProfileError ? error.message : "Browser closure and profile save could not be confirmed.",
        }),
      ).finally(() => {
        const owned = ownerId && browserForOwner(ownerId);
        if (owned) void owned.then((candidate) => {
          if (candidate === handle && browserForOwner(ownerId) === owned) store.teachingBrowsers.delete(ownerId);
        }).catch(() => {});
      });
      return closing;
    };
    const expire = () => {
      if (status === "closed") return;
      if (status !== "recording" || !starting) {
        void close();
        return;
      }
      // Keep steps recoverable when the browser expires before the person finishes.
      void starting.then((teaching) => teaching.stop()).catch(() => close()).finally(() => {
        store.teaching.delete(id);
      });
    };
    timer = setTimeout(expire, Math.max(0, expiresAt - Date.now()));
    timer.unref?.();
    connected.on("disconnected", expire);

    const handle: TeachingBrowser = {
      id, viewerUrl, expiresAt,
      get status() { return status; },
      navigate(url) {
        if (status !== "prepared") return undefined;
        const next = (navigation?.catch(() => {}) ?? Promise.resolve()).then(async () => {
          if (status === "closed") throw new TeachingBrowserError("The browser is closed.");
          await (await currentPage(context)).goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
        });
        navigation = next;
        return next;
      },
      start() {
        if (status === "closed") return undefined;
        if (starting) return starting;
        if (ownerId && expiresAt - Date.now() < MIN_TEACHING_TIME) {
          void close();
          throw new TeachingBrowserError("This browser is about to expire. Open it again to give the recording time.");
        }
        status = "starting";
        starting = (async () => {
          await navigation?.catch(() => {});
          if (closing) throw new TeachingBrowserError("The browser closed before teaching could start.");
          const teaching = await recording({
            id, viewerUrl, context, page: await currentPage(context), ownerId, close,
            countTraces: ownerId ? undefined : async () =>
              (await steel.sessions.agentTraces(id, { limit: 1 }, { timeout: 8_000, maxRetries: 0 })).total,
          });
          if (!connected.isConnected()) throw new TeachingBrowserError("The browser closed before teaching could start.");
          status = "recording";
          if (ownerId) store.teaching.set(id, teaching);
          return teaching;
        })().catch(async (error) => {
          await close();
          throw error;
        });
        return starting;
      },
      discard() {
        return status === "prepared" || status === "closed" ? close() : undefined;
      },
    };
    return handle;
  } catch (error) {
    await closeBrowserSession(release, browser).catch(() => {});
    throw error;
  }
}

/** Opening twice, including after reloading the dashboard, reuses the account's open browser. */
export function browserForOwner(ownerId: string) {
  return store.teachingBrowsers.get(ownerId);
}

export async function openBrowserForOwner(ownerId: string, startUrl?: string) {
  const existing = browserForOwner(ownerId);
  if (existing) {
    const handle = await existing;
    if (handle.status !== "closed") return handle;
    await handle.discard();
    if (browserForOwner(ownerId) !== existing) return openBrowserForOwner(ownerId, startUrl);
  }
  const opening = openTeachingBrowser({ startUrl, ownerId });
  store.teachingBrowsers.set(ownerId, opening);
  try { return await opening; }
  catch (error) {
    if (browserForOwner(ownerId) === opening) store.teachingBrowsers.delete(ownerId);
    throw error;
  }
}

/** Legacy CLI callers may still open a browser and start recording in one operation. */
export async function startTeaching(options: BrowserOptions = {}): Promise<TeachingHandle> {
  const handle = await openTeachingBrowser(options);
  const teaching = await handle.start();
  if (!teaching) throw new TeachingBrowserError("The browser closed before teaching could start.");
  return teaching;
}
