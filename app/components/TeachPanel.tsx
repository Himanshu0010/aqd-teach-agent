"use client";

import { useEffect, useRef, useState } from "react";
import type { TeachStopResult } from "@/lib/types";
import styles from "./teach-panel.module.css";

type Phase = "idle" | "opening" | "prepared" | "starting" | "recording" | "closing" | "compiling";
type MicState = "off" | "requesting" | "recording" | "unavailable";

type BrowserSession = {
  id: string;
  viewerUrl: string;
  status: "prepared" | "starting" | "recording";
  expiresAt: number;
};

const PRACTICE_URL = "https://steel.dev/practice/login";

async function waitForSave(id: string, audio: Blob, signal: AbortSignal): Promise<TeachStopResult> {
  const endpoint = `/api/teach/${id}/stop`;
  const deadline = Date.now() + 10 * 60_000;
  let accepted = false;
  let attempts = 0;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const response = await fetch(endpoint, {
      method: accepted ? "GET" : "POST",
      headers: accepted ? undefined : { "content-type": audio.type || "audio/webm" },
      body: accepted ? undefined : audio,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    }).catch(() => undefined);
    signal.throwIfAborted();
    if (response?.status === 202) {
      accepted = true;
    } else if (response && ![502, 503, 504, 520, 521, 522, 523, 524].includes(response.status)) {
      const result: (TeachStopResult & { error?: string }) | null = await response.json().catch(() => null);
      if (!response.ok || !result) {
        throw new Error(result?.error ?? "Could not finish teaching. Check Your skills for the recording.");
      }
      return result;
    } else if (!accepted && ++attempts >= 3) {
      throw new Error("Could not confirm the recording was saved. Check Your skills before starting another teaching.");
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 2000));
  }
  throw new Error("Saving is taking longer than expected. Check Your skills for the result.");
}

function startingUrl(value: string) {
  const text = value.trim();
  if (!text || /\s/.test(text)) return undefined;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url;
  } catch {
    return undefined;
  }
}

async function readBrowser(response: Response): Promise<BrowserSession | undefined> {
  if (response.status === 404) return undefined;
  const data: (BrowserSession & { error?: string }) | null = await response.json().catch(() => null);
  if (!response.ok || !data?.id || !data.viewerUrl) throw new Error(data?.error ?? "Could not connect to the browser. Try again.");
  return data;
}

export default function TeachPanel({
  narrationAvailable,
  onActiveChange,
  onSaved,
}: {
  narrationAvailable: boolean;
  onActiveChange?: (active: boolean) => void;
  onSaved: (id: string, compiled: boolean) => void;
}) {
  const [url, setUrl] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [browser, setBrowser] = useState<BrowserSession>();
  const [viewerReady, setViewerReady] = useState(false);
  const [slowStart, setSlowStart] = useState(false);
  const [navigating, setNavigating] = useState(false);
  const [micState, setMicState] = useState<MicState>("off");
  const [error, setError] = useState<string>();
  const [urlError, setUrlError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const urlInput = useRef<HTMLInputElement>(null);
  const session = useRef<string>(undefined);
  const recorder = useRef<MediaRecorder>(undefined);
  const mic = useRef<MediaStream>(undefined);
  const chunks = useRef<Blob[]>([]);
  const pendingBrowser = useRef<AbortController>(undefined);
  const pendingSave = useRef<AbortController>(undefined);
  const active = phase !== "idle";

  useEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);

  useEffect(() => {
    if (phase !== "opening") return;
    const timer = window.setTimeout(() => setSlowStart(true), 12_000);
    return () => window.clearTimeout(timer);
  }, [phase]);

  useEffect(() => () => {
    pendingBrowser.current?.abort();
    pendingSave.current?.abort();
    session.current = undefined;
    mic.current?.getTracks().forEach((track) => track.stop());
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/browser", { cache: "no-store", signal: controller.signal }).then(readBrowser).then((existing) => {
      if (existing && !controller.signal.aborted && !pendingBrowser.current && !session.current) {
        session.current = existing.id;
        setBrowser(existing);
        setPhase(existing.status);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, []);

  const browserId = browser?.id;
  useEffect(() => {
    if (!browserId || (phase !== "prepared" && phase !== "starting" && phase !== "recording")) return;
    const controller = new AbortController();
    async function refresh() {
      if (pendingBrowser.current || session.current !== browserId) return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
      const response = await fetch(`/api/browser/${browserId}`, { cache: "no-store", signal }).catch(() => undefined);
      if (signal.aborted || pendingBrowser.current || session.current !== browserId || !response) return;
      if (response.status === 404) {
        session.current = undefined;
        mic.current?.getTracks().forEach((track) => track.stop());
        mic.current = undefined;
        recorder.current = undefined;
        chunks.current = [];
        setMicState("off");
        setBrowser(undefined);
        setPhase("idle");
        setError(undefined);
        setNotice(phase === "recording" ? "The recording session ended. Check Your skills for saved steps." : "The browser session ended. Open a new browser to continue.");
        return;
      }
      const current = await readBrowser(response).catch(() => undefined);
      if (current && !signal.aborted && !pendingBrowser.current && session.current === browserId && current.status !== phase) {
        setBrowser(current);
        setPhase(current.status);
      }
    }
    const timer = window.setInterval(() => { void refresh(); }, 10_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [browserId, phase]);

  async function openBrowser() {
    if (phase !== "idle" || pendingBrowser.current) return;
    const target = startingUrl(url);
    if (url.trim() && !target) {
      setUrlError("Enter a valid website URL, such as https://example.com.");
      urlInput.current?.focus();
      return;
    }
    setPhase("opening");
    if (target) setUrl(target.href);
    setUrlError(undefined);
    setError(undefined);
    setNotice(undefined);
    setSlowStart(false);
    setViewerReady(false);
    const controller = new AbortController();
    pendingBrowser.current = controller;
    try {
      const response = await fetch("/api/browser", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ startUrl: target?.href }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(55_000)]),
      });
      const data = await readBrowser(response);
      if (!data) throw new Error("Could not open the browser. Try again.");
      controller.signal.throwIfAborted();
      session.current = data.id;
      setBrowser(data);
      setMicState("off");
      setPhase(data.status);
    } catch (e) {
      if (!controller.signal.aborted) {
        setError((e as Error).message);
        setPhase("idle");
      }
    } finally {
      pendingBrowser.current = undefined;
    }
  }

  async function navigate() {
    const id = session.current;
    if (phase !== "prepared" || pendingBrowser.current || !id) return;
    const target = startingUrl(url);
    if (!target) {
      setUrlError("Enter a valid website URL, such as https://example.com.");
      urlInput.current?.focus();
      return;
    }
    const controller = new AbortController();
    pendingBrowser.current = controller;
    setNavigating(true);
    setError(undefined);
    setUrlError(undefined);
    try {
      const response = await fetch(`/api/browser/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ startUrl: target.href }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
      });
      if (!(await readBrowser(response))) throw new Error("The browser session ended. Open a new browser to continue.");
      if (!controller.signal.aborted) setUrl(target.href);
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {
      pendingBrowser.current = undefined;
      if (!controller.signal.aborted) setNavigating(false);
    }
  }

  async function startTeaching() {
    const id = session.current;
    if (phase !== "prepared" || pendingBrowser.current || !id) return;
    const controller = new AbortController();
    pendingBrowser.current = controller;
    setPhase("starting");
    setError(undefined);
    setUrlError(undefined);
    try {
      const response = await fetch("/api/teach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ browserId: id }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(50_000)]),
      });
      const data = await readBrowser(response);
      if (!data) throw new Error("The browser session ended. Open a new browser to continue.");
      controller.signal.throwIfAborted();
      setBrowser(data);
      setPhase("recording");
    } catch (e) {
      if (!controller.signal.aborted) {
        setError((e as Error).message);
        setPhase("prepared");
      }
    } finally {
      pendingBrowser.current = undefined;
    }
  }

  async function closeBrowser() {
    const id = session.current;
    if (phase !== "prepared" || pendingBrowser.current || !id) return;
    const controller = new AbortController();
    pendingBrowser.current = controller;
    setPhase("closing");
    setError(undefined);
    setNotice(undefined);
    try {
      const response = await fetch(`/api/browser/${id}`, {
        method: "DELETE",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(100_000)]),
      });
      const data: { profileWarning?: string; error?: string } | null = await response.json().catch(() => null);
      if (!response.ok && response.status !== 404) throw new Error(data?.error ?? "Could not close the browser. Try again.");
      controller.signal.throwIfAborted();
      session.current = undefined;
      setBrowser(undefined);
      setNotice(data?.profileWarning);
      setPhase("idle");
    } catch (e) {
      if (!controller.signal.aborted) {
        setError((e as Error).message);
        setPhase("prepared");
      }
    } finally {
      pendingBrowser.current = undefined;
    }
  }

  async function addNarration() {
    const id = session.current;
    if (!id || micState === "requesting" || micState === "recording") return;
    setMicState("requesting");
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (session.current !== id) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const mimeType = ["audio/webm", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
      const rec = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 64_000 } : undefined);
      chunks.current = [];
      rec.ondataavailable = (event) => {
        if (event.data.size) chunks.current.push(event.data);
      };
      rec.start(1000);
      mic.current = stream;
      recorder.current = rec;
      setMicState("recording");
    } catch {
      stream?.getTracks().forEach((track) => track.stop());
      if (session.current === id) setMicState("unavailable");
    }
  }

  async function stop() {
    const id = session.current;
    if (!id) return;
    session.current = undefined;
    setPhase("compiling");
    setBrowser(undefined);
    setError(undefined);
    const controller = new AbortController();
    pendingSave.current = controller;

    try {
      let audio = new Blob();
      const rec = recorder.current;
      if (rec && rec.state !== "inactive") {
        await new Promise<void>((resolve) => {
          rec.onstop = () => resolve();
          rec.stop();
        });
        audio = new Blob(chunks.current, { type: rec.mimeType });
      }
      mic.current?.getTracks().forEach((track) => track.stop());
      const result = await waitForSave(id, audio, controller.signal);
      if (result.compileError) setError(result.compileError);
      const warnings = [
        result.profileWarning,
        result.narrationError && "Voice transcription failed. Your browser steps were saved.",
      ].filter(Boolean);
      if (warnings.length) setNotice(warnings.join(" "));
      onSaved(result.procedureId ?? id, !!result.procedureId && !result.profileWarning && !result.narrationError);
    } catch (e) {
      if (!controller.signal.aborted) {
        setError((e as Error).message);
        onSaved(id, false);
      }
    } finally {
      pendingSave.current = undefined;
      mic.current?.getTracks().forEach((track) => track.stop());
      mic.current = undefined;
      recorder.current = undefined;
      chunks.current = [];
      setMicState("off");
      setPhase("idle");
    }
  }

  return (
    <section className={styles.teaching} aria-labelledby="teaching-title">
      <header className={styles.heading}>
        <h1 id="teaching-title">Browser</h1>
        <p>Open a browser to prepare, then record a workflow when you’re ready to teach the agent.</p>
      </header>
      {error && <p className="notice bad" role="alert">{error}</p>}
      {notice && <p className="notice warn" role="status">{notice}</p>}

      {phase === "idle" && (
        <div className={styles.setupGrid}>
          <div className={styles.setupCard}>
            <div className={styles.browserIcon} aria-hidden="true"><span /></div>
            <h2>Open a browser session</h2>
            <p>Sign in or explore before you record. Choose a website now or open a blank browser.</p>
            <form className={styles.startForm} noValidate onSubmit={(event) => { event.preventDefault(); void openBrowser(); }}>
              <label htmlFor="teach-url">Starting URL <span className={styles.optional}>(optional)</span></label>
              <div className={styles.urlRow}>
                <input
                  ref={urlInput}
                  id="teach-url"
                  className="input"
                  type="url"
                  inputMode="url"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={url}
                  aria-invalid={!!urlError}
                  aria-describedby={urlError ? "teach-url-error" : undefined}
                  onChange={(event) => { setUrl(event.target.value); setUrlError(undefined); }}
                  placeholder="https://portal.example.com"
                />
                <button className="btn" type="submit">Open browser <span aria-hidden="true">→</span></button>
              </div>
              {urlError && <p id="teach-url-error" className={styles.fieldError} role="alert">{urlError}</p>}
            </form>
            <div className={styles.practice}>
              <span>First time here?</span>
              <button
                type="button"
                onClick={() => { setUrl(PRACTICE_URL); setUrlError(undefined); urlInput.current?.focus(); }}
              >
                Use Steel’s practice login
              </button>
            </div>
          </div>
          <aside className={styles.guideCard} aria-labelledby="teaching-guide">
            <h2 id="teaching-guide">Before you record</h2>
            <ul>
              <li>
                <strong>Show a complete workflow</strong>
                <span>Do the task from its starting page through to the result you want.</span>
              </li>
              <li>
                <strong>Use representative values</strong>
                <span>Choose examples that show what should change from one run to the next.</span>
              </li>
              {narrationAvailable && (
                <li>
                  <strong>Explain key decisions</strong>
                  <span>Add voice narration to describe what to check and when to ask for approval.</span>
                </li>
              )}
            </ul>
          </aside>
        </div>
      )}

      {(phase === "opening" || phase === "compiling") && (
        <div className={styles.progressCard} role="status">
          <span className={styles.spinner} aria-hidden="true" />
          <div>
            <h2>{phase === "opening" ? "Opening your browser…" : "Saving your teaching…"}</h2>
            <p>
              {phase === "compiling"
                ? "The agent is turning your recording into a reusable skill."
                : slowStart ? "Your browser is taking a little longer to open. Keep this page open while it connects." : "Your live browser will appear here when it connects."}
            </p>
          </div>
        </div>
      )}

      {browser && (
        <div className={styles.liveCard}>
          <div className={styles.liveToolbar}>
            <div>
              <h2>Live browser</h2>
              <span className={`${styles.recording} ${phase === "recording" ? styles.recordingActive : ""}`} role="status">
                <span aria-hidden="true" />
                {phase === "recording" ? (micState === "recording" ? "Recording steps and voice" : "Recording browser steps")
                  : phase === "starting" ? "Starting recording…"
                    : phase === "closing" ? "Closing browser…" : "Recording is off"}
              </span>
            </div>
            <div className={styles.liveActions}>
              {phase === "recording" ? (
                <>
                  {narrationAvailable && micState !== "recording" && (
                    <button className="btn secondary" onClick={addNarration} disabled={micState === "requesting"}>
                      {micState === "requesting" ? "Waiting for microphone…" : "Add voice narration"}
                    </button>
                  )}
                  <button className="btn" onClick={stop}>Stop and save</button>
                </>
              ) : (
                <>
                  <button className="btn secondary" onClick={closeBrowser} disabled={phase !== "prepared" || navigating}>Close browser</button>
                  <button className="btn" onClick={startTeaching} disabled={phase !== "prepared" || navigating}>Start teaching</button>
                </>
              )}
            </div>
          </div>

          {micState === "unavailable" && <p className="notice warn" role="status">Microphone access was unavailable. Browser steps are still being recorded.</p>}

          <div className={styles.viewerBar}>
            {phase === "prepared" ? (
              <form className={styles.addressForm} noValidate onSubmit={(event) => { event.preventDefault(); void navigate(); }}>
                <label htmlFor="browser-website">Website</label>
                <input
                  id="browser-website"
                  ref={urlInput}
                  className="input"
                  type="url"
                  inputMode="url"
                  autoCapitalize="none"
                  spellCheck={false}
                  aria-invalid={!!urlError}
                  aria-describedby={urlError ? "browser-url-error" : undefined}
                  placeholder="https://example.com"
                  value={url}
                  onChange={(event) => { setUrl(event.target.value); setUrlError(undefined); }}
                />
                <button className="btn secondary compact" type="submit" disabled={!url.trim() || navigating}>{navigating ? "Opening…" : "Go"}</button>
              </form>
            ) : <span>Live session</span>}
            <a href={browser.viewerUrl} target="_blank" rel="noreferrer">Open in new tab <span aria-hidden="true">↗</span></a>
          </div>
          {urlError && phase === "prepared" && <p id="browser-url-error" className={styles.fieldError} role="alert">{urlError}</p>}
          <div className={styles.viewer}>
            {!viewerReady && <p role="status">Loading the live browser…</p>}
            <iframe
              src={browser.viewerUrl}
              title="Live browser"
              allow="autoplay; clipboard-read; clipboard-write; fullscreen"
              onLoad={() => setViewerReady(true)}
            />
          </div>
        </div>
      )}
    </section>
  );
}
