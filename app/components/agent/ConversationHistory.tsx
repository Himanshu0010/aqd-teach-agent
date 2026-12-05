"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentRequest } from "./api-context";
import { errorMessage, isAbort } from "./client";
import { formatDateTime, relativeTime, TURN_CHANNEL_TEXT, TURN_KIND_TEXT, turnsQuery } from "./format";
import StatusChip from "./StatusChip";
import type { TurnsResponse, TurnView } from "@/lib/platform/views";
import styles from "./agent.module.css";

const SEARCH_DELAY_MS = 300;

/** One thing the owner told the agent, with what it replied. An approval or a start is written by the system, and says so. */
function TurnRow({ turn }: { turn: TurnView }) {
  return (
    <li className={styles.activityRow}>
      <div className={styles.activityMain}>
        <strong>{TURN_KIND_TEXT[turn.kind]}{turn.skillTitle ? ` · ${turn.skillTitle}` : ""}</strong>
        <p className={styles.turnText}>{turn.ownerText}</p>
        {turn.replyText && <p className={styles.turnReply}>The agent said: {turn.replyText}</p>}
        {turn.contextText && (
          <details className={styles.turnContext}>
            <summary>What you were asked</summary>
            <p>{turn.contextText}</p>
          </details>
        )}
      </div>
      <div className={styles.activityAside}>
        <span className={styles.chips}>
          <StatusChip chip={{ label: TURN_CHANNEL_TEXT[turn.channel], tone: "muted" }} />
          {!turn.ownWords && <StatusChip chip={{ label: "Written by the agent", tone: "info" }} title="This is a record of what happened, not something you said." />}
        </span>
        <time className={styles.activityTime} dateTime={turn.createdAt} title={formatDateTime(turn.createdAt)}>{relativeTime(turn.createdAt)}</time>
      </div>
    </li>
  );
}

/**
 * Everything the owner told their agent, on the dashboard or WhatsApp, newest first, with search. A change of `refreshKey`
 * (the owner just saved something that the log records) reads the newest page again.
 */
export default function ConversationHistory({ refreshKey = 0 }: { refreshKey?: number }) {
  const api = useAgentRequest();
  const [search, setSearch] = useState("");
  const [applied, setApplied] = useState("");
  const [data, setData] = useState<TurnsResponse>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  const sequence = useRef(0);

  // The search runs a moment after the owner stops typing.
  useEffect(() => {
    const timer = setTimeout(() => setApplied(search), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const mine = ++sequence.current;
      setLoading(true);
      setError(undefined);
      try {
        const response = await api<TurnsResponse>(`/api/agent/turns?${turnsQuery(applied)}`, { signal });
        if (mine === sequence.current) setData(response);
      } catch (caught) {
        if (isAbort(caught) || mine !== sequence.current) return;
        setError(errorMessage(caught, "Could not load your history."));
      } finally {
        if (mine === sequence.current) setLoading(false);
      }
    },
    [api, applied, refreshKey],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function loadMore() {
    if (!data?.next) return;
    // A page that was asked for before the owner searched again (or before the log was read afresh) belongs to the old list:
    // adding it to the new one would mix two searches and hand "Load more" a cursor from the wrong list.
    const mine = sequence.current;
    setLoadingMore(true);
    setError(undefined);
    try {
      const response = await api<TurnsResponse>(`/api/agent/turns?${turnsQuery(applied, data.next)}`);
      if (mine === sequence.current) setData((current) => (current ? { items: [...current.items, ...response.items], next: response.next } : response));
    } catch (caught) {
      if (mine === sequence.current) setError(errorMessage(caught, "Could not load more."));
    } finally {
      setLoadingMore(false);
    }
  }

  const searching = applied.trim() !== "";
  return (
    <div className={styles.panel}>
      <div className={styles.historySearch}>
        <div className={styles.fieldGroup}>
          <label htmlFor="history-search">Search what you said</label>
          <input id="history-search" className="input" type="search" value={search} placeholder="For example: finance, invoices, Tuesday" onChange={(event) => setSearch(event.target.value)} />
        </div>
      </div>
      {error && (
        <div className={styles.loadError} role="alert">
          <p>{error}</p>
          <button className="btn secondary compact" onClick={() => void load()}>Try again</button>
        </div>
      )}
      <div aria-live="polite">
        {loading && !data && <p className={styles.emptyInline} role="status">Loading your history…</p>}
        {data && data.items.length === 0 && !loading && (
          <p className={styles.emptyInline}>
            {searching ? "Nothing you said matches that." : "Nothing yet. What you tell your agent, here or on WhatsApp, is kept here."}
          </p>
        )}
      </div>
      {data && data.items.length > 0 && (
        <ul className={styles.list} aria-label="What you told your agent" aria-busy={loading}>
          {data.items.map((turn) => <TurnRow key={turn.id} turn={turn} />)}
        </ul>
      )}
      {data?.next && (
        <div className={styles.loadMore}>
          <button className="btn secondary" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more"}</button>
        </div>
      )}
    </div>
  );
}
