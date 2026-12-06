"use client";

import { formatDateTime, relativeTime } from "./format";
import StatusChip from "./StatusChip";
import { NOTICE_KIND_TEXT, noticeChip, noticeReason, noticeWhere } from "./updates-format";
import type { NoticeListItem } from "@/lib/platform/owner/updates-view";
import styles from "./agent.module.css";

/** What the agent has sent you on its own, newest first, with what became of each: sent, waiting, not confirmed, or not sent and why. */
export default function NoticeList({ items, next, loadingMore, onMore }: { items: NoticeListItem[]; next: string | null; loadingMore: boolean; onMore: () => void }) {
  if (items.length === 0) return <p className={styles.emptyInline}>Nothing yet. What your agent sends you on its own will be listed here.</p>;
  return (
    <>
      <ul className={styles.list} aria-label="Messages from your agent">
        {items.map((notice) => {
          const reason = noticeReason(notice);
          return (
            <li key={notice.id} className={styles.activityRow}>
              <div className={styles.activityMain}>
                <strong>{NOTICE_KIND_TEXT[notice.kind]}</strong>
                <p className={styles.muted}>To {noticeWhere(notice)}.</p>
                {reason && <p className={styles.turnReply}>{reason}</p>}
                <details className={styles.turnContext}>
                  <summary>What it said</summary>
                  <p className={styles.turnText}>{notice.body}</p>
                </details>
              </div>
              <div className={styles.activityAside}>
                <span className={styles.chips}>
                  <StatusChip chip={noticeChip(notice.status)} />
                </span>
                <time className={styles.activityTime} dateTime={notice.createdAt} title={formatDateTime(notice.createdAt)}>{relativeTime(notice.createdAt)}</time>
              </div>
            </li>
          );
        })}
      </ul>
      {next && (
        <div className={styles.loadMore}>
          <button className="btn secondary" onClick={onMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more"}</button>
        </div>
      )}
    </>
  );
}
