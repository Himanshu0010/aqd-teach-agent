"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import ActivityRow from "./ActivityRow";
import { useAgentRequest } from "./api-context";
import { errorMessage, isAbort } from "./client";
import {
  ACTIVITY_KIND_CHOICES,
  activityKindOf,
  activityQuery,
  activityStatusChoices,
  MODE_TEXT,
  ACTIVATION_MODES,
  normalizeActivityFilters,
  withActivityKind,
  type ActivityFilters,
  type ActivityKindFilter,
} from "./format";
import type { EffectStatus } from "@/lib/platform/contracts";
import type { ActivityResponse } from "@/lib/platform/views";
import styles from "./agent.module.css";

const NO_FILTERS: ActivityFilters = { skill: "", mode: "", status: "", action: "", kind: "" };

/**
 * What the agent did, newest first, with filters. Unknown sends can be settled here, and settling one tells the home
 * (`onChanged`) so the count of sends to check above the tabs is brought up to date.
 */
export default function ActivityTab({
  skills,
  initialFilters,
  onChanged,
}: {
  skills: { id: string; title: string }[];
  initialFilters?: Partial<ActivityFilters>;
  onChanged: () => void;
}) {
  const api = useAgentRequest();
  const [filters, setFilters] = useState<ActivityFilters>(() => normalizeActivityFilters({ ...NO_FILTERS, ...initialFilters }));
  const [data, setData] = useState<ActivityResponse>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  const sequence = useRef(0);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const mine = ++sequence.current;
      setLoading(true);
      setError(undefined);
      try {
        const response = await api<ActivityResponse>(`/api/agent/activity?${activityQuery(filters)}`, { signal });
        if (mine === sequence.current) setData(response);
      } catch (caught) {
        if (isAbort(caught) || mine !== sequence.current) return;
        setError(errorMessage(caught, "Could not load activity."));
      } finally {
        if (mine === sequence.current) setLoading(false);
      }
    },
    [api, filters],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function loadMore() {
    if (!data?.next) return;
    setLoadingMore(true);
    setError(undefined);
    try {
      const response = await api<ActivityResponse>(`/api/agent/activity?${activityQuery(filters, data.next)}`);
      setData((current) => (current ? { items: [...current.items, ...response.items], next: response.next } : response));
    } catch (caught) {
      setError(errorMessage(caught, "Could not load more activity."));
    } finally {
      setLoadingMore(false);
    }
  }

  const onEffect = useCallback(
    (effectId: string, status: EffectStatus) => {
      setData((current) =>
        current && {
          ...current,
          items: current.items.map((item) => (item.kind === "decision" && item.effect?.id === effectId ? { ...item, effect: { id: effectId, status } } : item)),
        },
      );
      onChanged();
    },
    [onChanged],
  );

  const change = (key: keyof ActivityFilters) => (value: string) => setFilters((current) => ({ ...current, [key]: value }));
  const filtered = filters.skill !== "" || filters.mode !== "" || filters.status !== "" || (filters.action ?? "") !== "" || (filters.kind ?? "") !== "";
  // Each kind of row has its own statuses (a send's, a research run's); held mail and everything at once have none to offer.
  const kind = activityKindOf(filters);
  const statusChoices = activityStatusChoices(kind);

  return (
    <section className={styles.panel} aria-label="Activity">
      <div className={styles.filters} role="group" aria-label="Filter activity">
        <div className={styles.fieldGroup}>
          <label htmlFor="activity-skill">Skill</label>
          <select id="activity-skill" className="input" value={filters.skill} onChange={(event) => change("skill")(event.target.value)}>
            <option value="">All skills</option>
            {skills.map((skill) => <option key={skill.id} value={skill.id}>{skill.title}</option>)}
          </select>
        </div>
        <div className={styles.fieldGroup}>
          <label htmlFor="activity-kind">Show</label>
          <select id="activity-kind" className="input" value={kind} onChange={(event) => setFilters((current) => withActivityKind(current, event.target.value as ActivityKindFilter))}>
            {ACTIVITY_KIND_CHOICES.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
          </select>
        </div>
        <div className={styles.fieldGroup}>
          <label htmlFor="activity-mode">Mode</label>
          <select id="activity-mode" className="input" value={filters.mode} disabled={kind === "research"} onChange={(event) => change("mode")(event.target.value)}>
            <option value="">Any mode</option>
            {ACTIVATION_MODES.map((mode) => <option key={mode} value={mode}>{MODE_TEXT[mode]}</option>)}
          </select>
        </div>
        <div className={styles.fieldGroup}>
          <label htmlFor="activity-action">Outcome</label>
          <select id="activity-action" className="input" value={filters.action ?? ""} disabled={kind === "research" || kind === "held"} onChange={(event) => change("action")(event.target.value)}>
            <option value="">Any outcome</option>
            <option value="forward">Forwarded</option>
            <option value="review">Flagged for review</option>
            <option value="skip">Skipped</option>
          </select>
        </div>
        <div className={styles.fieldGroup}>
          <label htmlFor="activity-status">Status</label>
          <select
            id="activity-status"
            className="input"
            value={filters.status}
            disabled={statusChoices.length === 0}
            title={statusChoices.length === 0 ? "Choose decisions on mail or research to filter by status" : undefined}
            onChange={(event) => change("status")(event.target.value)}
          >
            <option value="">Any status</option>
            {statusChoices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
          </select>
        </div>
        {filtered && <button className="btn secondary compact" onClick={() => setFilters(NO_FILTERS)}>Clear filters</button>}
      </div>

      {error && (
        <div className={styles.loadError} role="alert">
          <p>{error}</p>
          <button className="btn secondary compact" onClick={() => void load()}>Try again</button>
        </div>
      )}
      <div aria-live="polite">
        {loading && !data && <p className={styles.emptyInline} role="status">Loading activity…</p>}
        {data && data.items.length === 0 && !loading && (
          <p className={styles.emptyInline}>
            {filtered ? "Nothing matches these filters." : "Nothing yet. Decisions, research updates and mail kept without a decision appear here as the agent works."}
          </p>
        )}
      </div>
      {data && data.items.length > 0 && (
        <ul className={styles.list} aria-label="Activity" aria-busy={loading}>
          {data.items.map((item) => <ActivityRow key={`${item.kind}:${item.id}`} item={item} onEffect={onEffect} />)}
        </ul>
      )}
      {data?.next && (
        <div className={styles.loadMore}>
          <button className="btn secondary" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more"}</button>
        </div>
      )}
    </section>
  );
}
