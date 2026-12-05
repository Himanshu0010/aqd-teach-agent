"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage, isAbort, isStale } from "./client";

/** The newest value in a ref, so a long-lived timer or callback never reads a stale closure. */
export function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

/**
 * Calls `callback` every `intervalMs` while the page is visible (null turns it off), one call at a time: the next wait
 * starts when the previous call ends. Coming back to a hidden tab calls it once straight away.
 */
export function usePoll(callback: () => unknown, intervalMs: number | null) {
  const latest = useLatest(callback);
  useEffect(() => {
    if (intervalMs === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;

    async function tick() {
      if (stopped || running) return;
      running = true;
      try {
        if (!document.hidden) await latest.current();
      } catch {
        // The caller shows its own errors; a failed refresh just waits for the next one.
      } finally {
        running = false;
        if (!stopped) timer = setTimeout(tick, intervalMs!);
      }
    }
    function onVisible() {
      if (!document.hidden && !running) {
        clearTimeout(timer);
        void tick();
      }
    }
    timer = setTimeout(tick, intervalMs);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [intervalMs, latest]);
}

/**
 * Runs one owner action at a time and tracks it: `busy` while it runs and the owner-facing `error` if it failed. The
 * result of a successful run is returned; a failed one returns undefined, with the error already stored.
 */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [stale, setStale] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(undefined);
    setStale(false);
    try {
      return await action();
    } catch (caught) {
      if (!isAbort(caught) && mounted.current) {
        setError(errorMessage(caught));
        setStale(isStale(caught));
      }
      return undefined;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, []);
  const clear = useCallback(() => {
    setError(undefined);
    setStale(false);
  }, []);
  return { busy, error, /** The failure says what the owner was looking at has moved on: reload it. */ stale, run, clear };
}
