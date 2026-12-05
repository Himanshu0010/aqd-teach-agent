"use client";

import { useEffect, useRef, useState } from "react";
import { useAgentRequest } from "./api-context";
import { errorMessage, isAbort, skillPath } from "./client";
import { transcriptProblem } from "./format";
import { useLatest } from "./hooks";
import type { NarrationResponse } from "@/lib/platform/views";
import styles from "./create-skill.module.css";

type State = "idle" | "requesting" | "recording" | "transcribing";

const MAX_SECONDS = 10 * 60;

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * Records the owner talking (MediaRecorder), sends the recording to the narration route, and hands back the transcript
 * for the owner to read and fix. Nothing is stored; a recording stops by itself after ten minutes.
 */
export default function NarrationRecorder({
  available,
  skillId = "new",
  onTranscript,
}: {
  available: boolean;
  /** `new` records before the skill exists. */
  skillId?: string;
  onTranscript: (text: string) => void;
}) {
  const api = useAgentRequest();
  const [state, setState] = useState<State>("idle");
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string>();
  const recorder = useRef<MediaRecorder | undefined>(undefined);
  const stream = useRef<MediaStream | undefined>(undefined);
  const chunks = useRef<Blob[]>([]);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const upload = useRef<AbortController | undefined>(undefined);
  const discarded = useRef(false);
  const startedAt = useRef(0);
  const deliver = useLatest(onTranscript);

  function release() {
    clearInterval(timer.current);
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = undefined;
    recorder.current = undefined;
  }

  useEffect(
    () => () => {
      discarded.current = true;
      upload.current?.abort();
      if (recorder.current && recorder.current.state !== "inactive") recorder.current.stop();
      release();
    },
    [],
  );

  async function start() {
    if (state !== "idle") return;
    setError(undefined);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("This browser cannot record audio. Type the description instead.");
      return;
    }
    setState("requesting");
    let media: MediaStream | undefined;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = ["audio/webm", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
      const rec = new MediaRecorder(media, mimeType ? { mimeType, audioBitsPerSecond: 64_000 } : undefined);
      chunks.current = [];
      discarded.current = false;
      rec.ondataavailable = (event) => {
        if (event.data.size) chunks.current.push(event.data);
      };
      rec.onstop = () => void finish(rec.mimeType || mimeType || "audio/webm");
      rec.start(1000);
      stream.current = media;
      recorder.current = rec;
      setSeconds(0);
      startedAt.current = Date.now();
      timer.current = setInterval(() => {
        const elapsed = Math.floor((Date.now() - startedAt.current) / 1000);
        setSeconds(elapsed);
        if (elapsed >= MAX_SECONDS) stop();
      }, 1000);
      setState("recording");
    } catch {
      media?.getTracks().forEach((track) => track.stop());
      setState("idle");
      setError("The microphone is not available. Allow microphone access, or type the description instead.");
    }
  }

  function stop() {
    const rec = recorder.current;
    if (rec && rec.state !== "inactive") rec.stop();
  }

  function discard() {
    discarded.current = true;
    stop();
    release();
    setState("idle");
  }

  async function finish(type: string) {
    clearInterval(timer.current);
    stream.current?.getTracks().forEach((track) => track.stop());
    if (discarded.current) {
      chunks.current = [];
      return;
    }
    const audio = new Blob(chunks.current, { type });
    chunks.current = [];
    if (audio.size === 0) {
      setState("idle");
      setError("Nothing was recorded. Try again.");
      return;
    }
    setState("transcribing");
    const controller = new AbortController();
    upload.current = controller;
    try {
      const form = new FormData();
      form.append("audio", audio, type.includes("mp4") ? "narration.m4a" : "narration.webm");
      const result = await api<NarrationResponse>(skillPath(skillId, "/narration"), { method: "POST", form, signal: controller.signal, timeoutMs: 180_000 });
      if (!controller.signal.aborted) {
        // A silent recording comes back blank: say so, rather than going quiet as if it had worked or been thrown away.
        const problem = transcriptProblem(result.transcript);
        if (problem) setError(problem);
        else deliver.current(result.transcript);
      }
    } catch (caught) {
      if (!isAbort(caught)) setError(errorMessage(caught, "The recording could not be transcribed. Try again, or type the description instead."));
    } finally {
      upload.current = undefined;
      recorder.current = undefined;
      stream.current = undefined;
      if (!controller.signal.aborted) setState("idle");
    }
  }

  if (!available) {
    return <p className={styles.hint}>Narration is not set up on this deployment. Type the description instead.</p>;
  }

  return (
    <div className={styles.narration}>
      <div className={styles.narrationActions}>
        {state === "recording" ? (
          <>
            <button type="button" className="btn" onClick={stop}>Stop and transcribe</button>
            <button type="button" className="btn secondary" onClick={discard}>Discard</button>
          </>
        ) : (
          <button type="button" className="btn secondary" onClick={() => void start()} disabled={state !== "idle"}>
            <span className={styles.micDot} aria-hidden="true" /> Record narration
          </button>
        )}
      </div>
      <p className={styles.narrationStatus} role="status">
        {state === "requesting" && "Waiting for the microphone…"}
        {state === "recording" && `Recording… ${clock(seconds)}. Say what the mail is and how you want it handled.`}
        {state === "transcribing" && "Turning your recording into text…"}
      </p>
      {error && <p className="notice bad" role="alert">{error}</p>}
    </div>
  );
}
