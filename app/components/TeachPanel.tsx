"use client";

import { useEffect, useRef, useState } from "react";
import type { TeachStopResult } from "@/lib/types";
import styles from "./teach-panel.module.css";

type Phase = "idle" | "starting" | "recording" | "compiling";
type MicState = "off" | "requesting" | "recording" | "unavailable";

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
  const [viewerUrl, setViewerUrl] = useState<string>();
  const [viewerReady, setViewerReady] = useState(false);
  const [slowStart, setSlowStart] = useState(false);
  const [micState, setMicState] = useState<MicState>("off");
  const [error, setError] = useState<string>();
  const [urlError, setUrlError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const urlInput = useRef<HTMLInputElement>(null);
  const session = useRef<string>(undefined);
  const recorder = useRef<MediaRecorder>(undefined);
  const mic = useRef<MediaStream>(undefined);
  const chunks = useRef<Blob[]>([]);
  const pendingStart = useRef<AbortController>(undefined);
  const pendingSave = useRef<AbortController>(undefined);
  const active = phase !== "idle";

  useEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);

  useEffect(() => {
    if (phase !== "starting") return;
    const timer = window.setTimeout(() => setSlowStart(true), 12_000);
    return () => window.clearTimeout(timer);
  }, [phase]);

  useEffect(() => () => {
    pendingStart.current?.abort();
    pendingSave.current?.abort();
    session.current = undefined;
    mic.current?.getTracks().forEach((track) => track.stop());
  }, []);

  async function start() {
    if (phase !== "idle" || pendingStart.current) return;
    const target = startingUrl(url);
    if (!target) {
      setUrlError("Enter a valid website URL, such as https://example.com.");
      urlInput.current?.focus();
      return;
    }
    setPhase("starting");
    setUrl(target.href);
    setUrlError(undefined);
    setError(undefined);
    setNotice(undefined);
    setSlowStart(false);
    setViewerReady(false);
    const controller = new AbortController();
    pendingStart.current = controller;
    try {
      const response = await fetch("/api/teach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ startUrl: target.href }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.id || !data.viewerUrl) {
        throw new Error(data?.error ?? "Could not start the browser. Try again.");
      }
      session.current = data.id;
      setViewerUrl(data.viewerUrl);
      setMicState("off");
      setPhase("recording");
    } catch (e) {
      if (!controller.signal.aborted) {
        setError((e as Error).message);
        setPhase("idle");
      }
    } finally {
      pendingStart.current = undefined;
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
    setViewerUrl(undefined);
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
        <h1 id="teaching-title">New teaching</h1>
        <p>Show the agent a browser task and save it as a reusable skill.</p>
      </header>
      {error && <p className="notice bad" role="alert">{error}</p>}
      {notice && <p className="notice warn" role="status">{notice}</p>}

      {phase === "idle" && (
        <div className={styles.setupGrid}>
          <div className={styles.setupCard}>
            <div className={styles.browserIcon} aria-hidden="true"><span /></div>
            <h2>Start a browser session</h2>
            <p>Open the page where your workflow begins. You can sign in inside the live browser.</p>
            <form className={styles.startForm} noValidate onSubmit={(event) => { event.preventDefault(); void start(); }}>
              <label htmlFor="teach-url">Starting URL</label>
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
                  required
                />
                <button className="btn" type="submit" disabled={!url.trim()}>Start teaching <span aria-hidden="true">→</span></button>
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

      {(phase === "starting" || phase === "compiling") && (
        <div className={styles.progressCard} role="status">
          <span className={styles.spinner} aria-hidden="true" />
          <div>
            <h2>{phase === "starting" ? "Opening your browser…" : "Saving your teaching…"}</h2>
            <p>
              {phase === "compiling"
                ? "The agent is turning your recording into a reusable skill."
                : slowStart ? "Your browser is taking a little longer to open. Keep this page open while it connects." : "Your live browser will appear here when it connects."}
            </p>
          </div>
        </div>
      )}

      {phase === "recording" && viewerUrl && (
        <div className={styles.liveCard}>
          <div className={styles.liveToolbar}>
            <div>
              <h2>Live browser</h2>
              <span className={styles.recording} role="status">
                <span aria-hidden="true" />
                {micState === "recording" ? "Recording steps and voice" : "Recording browser steps"}
              </span>
            </div>
            <div className={styles.liveActions}>
              {narrationAvailable && micState !== "recording" && (
                <button className="btn secondary" onClick={addNarration} disabled={micState === "requesting"}>
                  {micState === "requesting" ? "Waiting for microphone…" : "Add voice narration"}
                </button>
              )}
              <button className="btn" onClick={stop}>Stop and save</button>
            </div>
          </div>
          {micState === "unavailable" && <p className="notice warn" role="status">Microphone access was unavailable. Browser steps are still being recorded.</p>}
          <div className={styles.viewerBar}>
            <span>Started at {startingUrl(url)?.host}</span>
            <a href={viewerUrl} target="_blank" rel="noreferrer">Open in new tab <span aria-hidden="true">↗</span></a>
          </div>
          <div className={styles.viewer}>
            {!viewerReady && <p role="status">Loading the live browser…</p>}
            <iframe
              src={viewerUrl}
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
