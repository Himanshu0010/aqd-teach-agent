"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentRequest } from "./api-context";
import { errorMessage, isAbort } from "./client";
import { usePoll } from "./hooks";
import StatusChip from "./StatusChip";
import {
  activeSkillDigests,
  DIGEST_PERIODS,
  digestHeadline,
  digestPath,
  hasWeeklyItems,
  waitingItems,
  weeklyItems,
} from "./today";
import type { DigestPeriod, DigestView } from "@/lib/platform/owner/digest";
import styles from "./today.module.css";

/** How often the card reads again while the page is open: the day so far changes as mail is decided. */
const REFRESH_MS = 60_000;

/**
 * Today: what your agent did on your day so far, or in the last seven days, and what is waiting on you. It is the same digest the
 * agent can send you on WhatsApp or email, counted by the platform, not written by a model. The weekly view adds suggestions (for
 * example "12 messages from newvendor.test matched no rule"), each with a link to the skill, how long skills have been in shadow
 * mode, and the rules that decided nothing. Reading it sends nothing and changes nothing.
 */
export default function TodayCard({ onOpenSkill }: { onOpenSkill: (skillId: string) => void }) {
  const api = useAgentRequest();
  const [period, setPeriod] = useState<DigestPeriod>("day");
  const [view, setView] = useState<DigestView>();
  const [error, setError] = useState<string>();
  const sequence = useRef(0);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const mine = ++sequence.current;
      try {
        const response = await api<DigestView>(digestPath(period), { signal });
        if (mine === sequence.current) {
          setView(response);
          setError(undefined);
        }
      } catch (caught) {
        if (isAbort(caught) || mine !== sequence.current) return;
        setError(errorMessage(caught, "Could not load your update."));
      }
    },
    [api, period],
  );

  useEffect(() => {
    // Another period is another answer: the old one is not shown while the new one loads.
    setView(undefined);
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  usePoll(() => load(), REFRESH_MS);

  const skills = view ? activeSkillDigests(view) : [];
  const waiting = view ? waitingItems(view) : [];
  const weekly = weeklyItems(view?.facts.weekly);

  return (
    <section className={styles.today} aria-labelledby="today-title">
      <div className={styles.head}>
        <div>
          <h2 id="today-title">{period === "day" ? "Today" : "Last 7 days"}</h2>
          {view && <p className={styles.date}>{period === "day" ? view.localDate : `up to ${view.localDate}`}</p>}
        </div>
        <div className={styles.periods} role="group" aria-label="Period">
          {DIGEST_PERIODS.map((choice) => (
            <button key={choice.value} className={period === choice.value ? "btn compact" : "btn secondary compact"} aria-pressed={period === choice.value} onClick={() => setPeriod(choice.value)}>
              {choice.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className={styles.error} role="alert">
          <p>{error}</p>
          <button className="btn secondary compact" onClick={() => void load()}>Try again</button>
        </div>
      )}
      {!view && !error && <p className={styles.muted} role="status">Loading…</p>}

      {view && (
        <div className={styles.body} aria-live="polite">
          <p className={styles.headline}>{digestHeadline(view)}</p>

          {waiting.length > 0 && (
            <div className={styles.block}>
              <h3>Waiting on you</h3>
              <ul className={styles.lines}>
                {waiting.map((item) => (
                  <li key={item.id}>
                    <span>{item.text}</span>
                    <button className="btn secondary compact" onClick={() => onOpenSkill(item.id)}>Open</button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {skills.map((skill) => (
            <div className={styles.block} key={skill.id}>
              <div className={styles.skillHead}>
                <h3>{skill.title}</h3>
                {skill.chip && <StatusChip chip={skill.chip} />}
                <button className={`btn secondary compact ${styles.open}`} onClick={() => onOpenSkill(skill.id)}>Open</button>
              </div>
              {skill.lines.map((line) => <p className={styles.line} key={line}>{line}</p>)}
              {skill.held.length > 0 && (
                <>
                  <p className={styles.heldHeading}>{skill.heldHeading}</p>
                  <ul className={styles.held}>
                    {skill.held.map((item) => <li key={item.key}>{item.text}</li>)}
                  </ul>
                  {skill.moreHeld > 0 && <p className={styles.muted}>and {skill.moreHeld} more in Activity.</p>}
                </>
              )}
            </div>
          ))}

          {weekly.suggestions.length > 0 && (
            <div className={styles.block}>
              <h3>Suggestions</h3>
              <ul className={styles.lines}>
                {weekly.suggestions.map((item) => (
                  <li key={`${item.skillId}:${item.text}`}>
                    <span><strong>{item.title}:</strong> {item.text}</span>
                    <button className="btn secondary compact" onClick={() => onOpenSkill(item.skillId)}>Open {item.title}</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {weekly.shadow.length > 0 && (
            <div className={styles.block}>
              <h3>In shadow mode so far</h3>
              <p className={styles.muted}>Nothing is sent in shadow mode.</p>
              <ul className={styles.plain}>{weekly.shadow.map((item) => <li key={item.skillId}>{item.text}</li>)}</ul>
            </div>
          )}
          {weekly.noRule.length > 0 && (
            <div className={styles.block}>
              <h3>Mail that matched no rule</h3>
              <ul className={styles.plain}>{weekly.noRule.map((item) => <li key={item.skillId}>{item.text}</li>)}</ul>
            </div>
          )}
          {weekly.unused.length > 0 && (
            <div className={styles.block}>
              <h3>Rules that decided no message</h3>
              <ul className={styles.plain}>{weekly.unused.map((item) => <li key={item.skillId}>{item.text}</li>)}</ul>
            </div>
          )}
          {period === "week" && !hasWeeklyItems(weekly) && !view.quiet && <p className={styles.muted}>Nothing to suggest this week.</p>}
        </div>
      )}
    </section>
  );
}
