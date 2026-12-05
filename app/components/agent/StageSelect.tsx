"use client";

import { STAGE_NAME_TEXT } from "./format";
import type { SubagentStageName } from "@/lib/platform/contracts";
import styles from "./agent.module.css";

/** Which stages a subagent works in: one checkbox per stage its template allows. */
export default function StageSelect({
  idPrefix,
  options,
  value,
  onChange,
}: {
  idPrefix: string;
  options: readonly SubagentStageName[];
  value: readonly SubagentStageName[];
  onChange: (stages: SubagentStageName[]) => void;
}) {
  function toggle(stage: SubagentStageName, on: boolean) {
    onChange(options.filter((option) => (option === stage ? on : value.includes(option))));
  }
  return (
    <fieldset className={styles.fieldGroup}>
      <legend>Works in these stages</legend>
      <ul className={styles.checkList}>
        {options.map((stage) => (
          <li key={stage}>
            <label className={styles.checkRow} htmlFor={`${idPrefix}-${stage}`}>
              <input id={`${idPrefix}-${stage}`} type="checkbox" checked={value.includes(stage)} onChange={(event) => toggle(stage, event.target.checked)} />
              <span>{STAGE_NAME_TEXT[stage]}</span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}
