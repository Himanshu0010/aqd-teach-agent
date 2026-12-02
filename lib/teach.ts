// One teaching session: a Steel Cloud browser that a person drives through Steel's live view.
// Two logs of what they did come out of it, saved under runs/<session id>/:
//   steps.json  - from our recorder, injected into every page (role, name, selector, value)
//   traces.json - Steel's own agent traces (no typed values, only their length)
import { chromium, type Browser, type Page } from "playwright-core";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { getSteel } from "./steel";
import { RUNS_DIR } from "./store";
import type { RecordedStep } from "./types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let recorderSource: string | undefined;
const recorder = () => (recorderSource ??= readFileSync(path.join(process.cwd(), "lib", "recorder.js"), "utf8"));

export type StopResult = {
  dir: string;
  startedAt: number;
  steps: RecordedStep[];
  traces: { events: unknown[]; total: number; error?: string };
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
  startUrl,
  profileId,
  saveLogin = false,
  timeoutMs = 14 * 60_000, // Steel's free plan allows 15 minutes
}: { startUrl?: string; profileId?: string; saveLogin?: boolean; timeoutMs?: number } = {}): Promise<TeachingHandle> {
  const steel = getSteel();
  const session = await steel.sessions.create({
    timeout: timeoutMs,
    dimensions: { width: 1280, height: 800 },
    ...(profileId ? { profileId } : {}),
    ...(saveLogin ? { persistProfile: true } : {}),
  });
  const dir = path.join(RUNS_DIR, session.id);
  await mkdir(dir, { recursive: true });

  const steps: RecordedStep[] = [];
  const record = (step: RecordedStep) => {
    steps.push(step);
    appendFile(path.join(dir, "steps.jsonl"), JSON.stringify(step) + "\n").catch(() => {});
  };

  let browser: Browser;
  try {
    browser = await chromium.connectOverCDP(session.websocketUrl);
  } catch (e) {
    await steel.sessions.release(session.id).catch(() => {});
    throw e;
  }
  const context = browser.contexts()[0];
  const pages: Page[] = [];
  const tabOf = (p: Page) => pages.indexOf(p);

  // A per-session binding name, so a page cannot guess it in advance and post fake steps.
  const binding = `__aqdTeach_${randomBytes(6).toString("hex")}`;
  const script = recorder().replaceAll("__BINDING__", binding);
  await context.exposeBinding(binding, ({ page }, payload: string) => {
    try {
      record({ ...JSON.parse(payload), tab: tabOf(page) });
    } catch {
      // ignore malformed payloads
    }
  });
  await context.addInitScript({ content: script });

  const attach = (page: Page) => {
    if (pages.includes(page)) return;
    pages.push(page);
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      const url = frame.url();
      const last = steps.at(-1);
      // Skip blank tabs and repeats with nothing in between; keep a reload after a submit.
      if (url === "about:blank" || (last?.kind === "navigate" && last.url === url)) return;
      record({ kind: "navigate", url, ts: Date.now(), tab: tabOf(page) });
    });
  };
  context.on("page", (page) => {
    attach(page);
    record({ kind: "new_tab", url: page.url(), ts: Date.now(), tab: tabOf(page) });
  });
  for (const page of context.pages()) {
    attach(page);
    await page.evaluate(script).catch(() => {}); // pages already open before the init script
  }
  const page = context.pages()[0] ?? (await context.newPage());
  attach(page);
  if (startUrl) await page.goto(startUrl, { waitUntil: "domcontentloaded" }).catch(() => {});

  const startedAt = Date.now();
  await writeFile(path.join(dir, "session.json"), JSON.stringify({ sessionId: session.id, startedAt, startUrl }, null, 2));

  let stopped: Promise<StopResult> | undefined;
  /** Stop teaching: flush typing, release the browser, then fetch Steel's traces. */
  const stop = () =>
    (stopped ??= (async () => {
      for (const p of pages) await p.evaluate(`window["${binding}_flush"]?.()`).catch(() => {});
      await sleep(500);
      await browser.close().catch(() => {});
      await steel.sessions.release(session.id).catch(() => {});

      // Steel builds traces from the session's events; give it a few seconds after release.
      let traces: StopResult["traces"] = { events: [], total: 0 };
      for (let i = 0; i < 8; i++) {
        try {
          const r = await steel.sessions.agentTraces(session.id, { limit: 1000 });
          traces = { events: r.events, total: r.total };
        } catch (e) {
          traces = { events: [], total: 0, error: String(e) };
        }
        if (traces.total > 0) break;
        await sleep(2000);
      }
      await writeFile(path.join(dir, "steps.json"), JSON.stringify(steps, null, 2));
      await writeFile(path.join(dir, "traces.json"), JSON.stringify(traces, null, 2));
      return { dir, startedAt, steps, traces };
    })());

  return { id: session.id, viewerUrl: session.debugUrl, startedAt, dir, page, stop };
}
