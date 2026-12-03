"use client";

import { useRef, useState } from "react";
import type { TeachStopResult } from "@/lib/types";

type Phase = "idle" | "starting" | "recording" | "compiling" | "failed";

export default function TeachPanel({ onCompiled }: { onCompiled: (id: string) => void }) {
  const [url, setUrl] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [viewerUrl, setViewerUrl] = useState<string>();
  const [hasMic, setHasMic] = useState(false);
  const [message, setMessage] = useState<string>();
  const [result, setResult] = useState<TeachStopResult>();
  const session = useRef<string>(undefined);
  const recorder = useRef<MediaRecorder>(undefined);
  const chunks = useRef<Blob[]>([]);
  const mic = useRef<MediaStream>(undefined);

  const urlOk = /^https?:\/\/\S+$/i.test(url.trim());
  const locked = phase === "recording" || phase === "starting";

  async function start() {
    setPhase("starting");
    setMessage(undefined);
    setResult(undefined);
    // Ask for the microphone first; teaching still works without it.
    try {
      mic.current = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "audio/mp4";
      recorder.current = new MediaRecorder(mic.current, { mimeType });
      chunks.current = [];
      recorder.current.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
      setHasMic(true);
    } catch {
      recorder.current = undefined;
      setHasMic(false);
    }
    const r = await fetch("/api/teach", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ startUrl: url.trim() || undefined }),
    }).then((r) => r.json());
    if (r.error) {
      mic.current?.getTracks().forEach((t) => t.stop());
      setMessage(r.error);
      setPhase("failed");
      return;
    }
    session.current = r.id;
    setViewerUrl(r.viewerUrl);
    recorder.current?.start(1000);
    setPhase("recording");
  }

  async function stop() {
    setPhase("compiling");
    let audio = new Blob();
    const rec = recorder.current;
    if (rec && rec.state !== "inactive") {
      await new Promise<void>((resolve) => {
        rec.onstop = () => resolve();
        rec.stop();
      });
      audio = new Blob(chunks.current, { type: rec.mimeType });
    }
    mic.current?.getTracks().forEach((t) => t.stop());
    setViewerUrl(undefined);
    const r: TeachStopResult & { error?: string } = await fetch(`/api/teach/${session.current}/stop`, {
      method: "POST",
      headers: { "content-type": audio.type || "audio/webm" },
      body: audio,
    }).then((r) => r.json());
    setResult(r);
    if (r.procedureId) {
      onCompiled(r.procedureId);
      setPhase("idle");
    } else {
      setMessage(r.error ?? r.compileError ?? "Could not build a procedure.");
      setPhase("failed");
    }
  }

  return (
    <section>
      <h2>New teaching</h2>
      <p className="lead">
        Enter the site, press Start, then do the task in the browser below. Talk through what you are doing, why, and
        what &ldquo;done&rdquo; looks like. Press Stop when you have finished. Passwords you type are never saved.
      </p>

      <div className="bar">
        <input
          className="input"
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://portal.example.ae/login"
          disabled={locked}
          aria-label="Start URL"
        />
        {phase === "recording" ? (
          <button className="btn danger" onClick={stop}>
            Stop
          </button>
        ) : (
          <button className="btn" onClick={start} disabled={!urlOk || phase === "starting" || phase === "compiling"}>
            Start teaching
          </button>
        )}
        <span className="status">
          {phase === "starting" && "Opening a browser…"}
          {phase === "recording" && (
            <>
              <span className="rec-dot" />
              Recording your steps{hasMic ? " and your voice" : " (no microphone)"}
            </>
          )}
          {phase === "compiling" && "Turning your demo into a procedure… (about 15 seconds)"}
        </span>
      </div>

      {phase !== "recording" && (
        <p className="hint" style={{ margin: "-4px 0 12px", fontSize: 13 }}>
          Enter the page where your task starts (http or https).{" "}
          <button
            type="button"
            className="link"
            onClick={() => setUrl("https://steel.dev/practice/login")}
            disabled={locked || phase === "compiling"}
            style={{ background: "none", border: 0, padding: 0, color: "var(--accent)", textDecoration: "underline", cursor: "pointer", font: "inherit" }}
          >
            Use Steel&rsquo;s practice login
          </button>
        </p>
      )}

      {message && <p className="notice bad">{message}</p>}
      {result && !result.procedureId && (
        <p className="notice warn">
          Recorded {result.steps} steps ({result.steelTraceEvents} Steel trace events), saved in runs/{result.id}.
          {result.narrationError ? ` Narration: ${result.narrationError}` : ""}
        </p>
      )}

      <div className="viewer">
        {viewerUrl ? (
          <iframe src={viewerUrl} title="Live browser" allow="autoplay; clipboard-read; clipboard-write; fullscreen" />
        ) : (
          <div className="empty">
            {phase === "compiling" ? "Browser released. Building the procedure…" : "The live browser appears here. Click inside it to type."}
          </div>
        )}
      </div>
    </section>
  );
}
