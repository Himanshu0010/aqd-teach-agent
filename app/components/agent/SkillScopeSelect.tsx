"use client";

import styles from "./agent.module.css";

export type SkillScope = { all: boolean; selected: string[] };

/** Which email skills a subagent serves: all of them, or only the ones ticked. */
export default function SkillScopeSelect({
  idPrefix,
  skills,
  value,
  onChange,
}: {
  idPrefix: string;
  skills: { id: string; title: string }[];
  value: SkillScope;
  onChange: (scope: SkillScope) => void;
}) {
  return (
    <fieldset className={styles.fieldGroup}>
      <legend>Skills it serves</legend>
      <label className={styles.checkRow} htmlFor={`${idPrefix}-all`}>
        <input id={`${idPrefix}-all`} type="radio" name={`${idPrefix}-scope`} checked={value.all} onChange={() => onChange({ ...value, all: true })} />
        <span>All my email skills</span>
      </label>
      <label className={styles.checkRow} htmlFor={`${idPrefix}-some`}>
        <input id={`${idPrefix}-some`} type="radio" name={`${idPrefix}-scope`} checked={!value.all} onChange={() => onChange({ ...value, all: false })} />
        <span>Only these</span>
      </label>
      {!value.all && (
        skills.length === 0 ? (
          <p className={styles.hint}>You have no email skills yet. Create one first, or serve all skills.</p>
        ) : (
          <ul className={styles.checkList} aria-label="Skills">
            {skills.map((skill) => (
              <li key={skill.id}>
                <label className={styles.checkRow} htmlFor={`${idPrefix}-skill-${skill.id}`}>
                  <input
                    id={`${idPrefix}-skill-${skill.id}`}
                    type="checkbox"
                    checked={value.selected.includes(skill.id)}
                    onChange={(event) => onChange({ ...value, selected: event.target.checked ? [...value.selected, skill.id] : value.selected.filter((id) => id !== skill.id) })}
                  />
                  <span>{skill.title}</span>
                </label>
              </li>
            ))}
          </ul>
        )
      )}
    </fieldset>
  );
}
