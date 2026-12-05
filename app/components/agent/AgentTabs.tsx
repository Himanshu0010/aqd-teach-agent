"use client";

import { useRef, type KeyboardEvent } from "react";
import styles from "./agent.module.css";

export type TabSpec<Id extends string> = { id: Id; label: string; count?: number };

/** A row of tabs with the arrow-key behaviour of the ARIA tabs pattern. The panel it controls has id `${idPrefix}-panel`. */
export default function AgentTabs<Id extends string>({
  tabs,
  selected,
  onChange,
  idPrefix,
  label,
}: {
  tabs: TabSpec<Id>[];
  selected: Id;
  onChange: (id: Id) => void;
  idPrefix: string;
  label: string;
}) {
  const refs = useRef(new Map<Id, HTMLButtonElement>());

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex((tab) => tab.id === selected);
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    const target = tabs[next]!;
    onChange(target.id);
    refs.current.get(target.id)?.focus();
  }

  return (
    <div className={styles.tabs} role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          ref={(element) => {
            if (element) refs.current.set(tab.id, element);
            else refs.current.delete(tab.id);
          }}
          type="button"
          role="tab"
          id={`${idPrefix}-tab-${tab.id}`}
          aria-selected={selected === tab.id}
          aria-controls={`${idPrefix}-panel`}
          tabIndex={selected === tab.id ? 0 : -1}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {!!tab.count && <span className={styles.tabCount}>{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}
