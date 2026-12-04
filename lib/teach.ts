// A teaching session records semantic browser actions, excluding credentials.
import { chromium, type Browser, type Page } from "playwright-core";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { getSteel } from "./steel";
import { createBrowserSession } from "./browser-profile";
import { RUNS_DIR } from "./store";
import type { RecordedStep } from "./types";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let recorderSource: string | undefined;
const recorder = () => (recorderSource ??= readFileSync(path.join(process.cwd(), "lib", "recorder.js"), "utf8"));
// Navigation URLs can carry OAuth codes, tokens, and other credentials.
function safeUrl(value: string) {
  try { const url = new URL(value); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return url.href; }
  catch { return ""; }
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
export async function startTeaching({
  startUrl, ownerId, profileId, saveLogin, timeoutMs = 14 * 60_000,
}: { startUrl?: string; ownerId?: string; profileId?: string; saveLogin?: boolean; timeoutMs?: number } = {}): Promise<TeachingHandle> {
  const steel = getSteel();
  const { session, release } = await createBrowserSession({ ownerId, profileId, saveLogin, timeoutMs }, steel);
  let browser: Browser | undefined;
  try {
    const dir = path.join(RUNS_DIR, session.id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const steps: RecordedStep[] = [];
    const writes: Promise<void>[] = [];
    const record = (step: RecordedStep) => {
      steps.push(step);
      writes.push(appendFile(path.join(dir, "steps.jsonl"), JSON.stringify(step) + "\n").catch(() => {}));
    };
    browser = await chromium.connectOverCDP(session.websocketUrl);
    const connectedBrowser = browser;
    const context = browser.contexts()[0];
    if (!context) throw new Error("Steel browser did not provide a browser context.");
    const pages: Page[] = [];
    const tabOf = (p: Page) => pages.indexOf(p);
    const binding = `__aqdTeach_${randomBytes(6).toString("hex")}`;
    const script = recorder().replaceAll("__BINDING__", binding);
    await context.exposeBinding(binding, ({ page }, payload: string) => {
      try { record({ ...JSON.parse(payload), tab: tabOf(page) }); } catch { /* ignore malformed payloads */ }
    });
    await context.addInitScript({ content: script });
    const attach = (page: Page) => {
      if (pages.includes(page)) return;
      pages.push(page);
      page.on("framenavigated", (frame) => {
        if (frame !== page.mainFrame()) return;
        const url = safeUrl(frame.url());
        const last = steps.at(-1);
        if (!url || url === "about:blank" || (last?.kind === "navigate" && last.url === url)) return;
        record({ kind: "navigate", url, ts: Date.now(), tab: tabOf(page) });
      });
    };
    context.on("page", (page) => {
      attach(page);
      record({ kind: "new_tab", url: safeUrl(page.url()), ts: Date.now(), tab: tabOf(page) });
    });
    for (const page of context.pages()) { attach(page); await page.evaluate(script).catch(() => {}); }
    const page = context.pages()[0] ?? (await context.newPage());
    attach(page);
    if (startUrl) await page.goto(startUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
    const startedAt = Date.now();
    await writeFile(path.join(dir, "session.json"), JSON.stringify({ sessionId: session.id, startedAt, startUrl: startUrl && safeUrl(startUrl) }, null, 2));
    let stopped: Promise<StopResult> | undefined;
    const stop = () => (stopped ??= (async () => {
      for (const p of pages) for (const frame of p.frames()) await frame.evaluate(`window["${binding}_flush"]?.()`).catch(() => {});
      await sleep(500);
      await connectedBrowser.close().catch(() => {});
      // Save and verify the profile even when the browser already timed out.
      let releaseError: unknown;
      try { await release(); } catch (e) { releaseError = e; }
      // Steel's API trace can contain sensitive data in URLs and page metadata. Retain
      // only its count, never the raw provider events in our recording.
      let traces: StopResult["traces"] = { events: [], total: 0 };
      try { const result = await steel.sessions.agentTraces(session.id, { limit: 1 }); traces = { events: [], total: result.total }; }
      catch { traces.error = "Steel trace count unavailable."; }
      await Promise.all(writes);
      await writeFile(path.join(dir, "steps.json"), JSON.stringify(steps, null, 2));
      await writeFile(path.join(dir, "traces.json"), JSON.stringify(traces, null, 2));
      const profileWarning = releaseError ? (releaseError instanceof Error ? releaseError.message : "Browser profile save was not confirmed.") : undefined;
      return { dir, startedAt, startUrl: startUrl && safeUrl(startUrl), steps, traces, profileWarning };
    })());
    return { id: session.id, viewerUrl: session.debugUrl, startedAt, dir, page, stop };
  } catch (e) {
    await browser?.close().catch(() => {});
    try { await release(); } catch { /* profile remains locked for later reconciliation */ }
    throw e;
  }
}
