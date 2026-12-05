"use client";

import { useId, useRef, useState } from "react";
import { useAgentRequest } from "./api-context";
import { skillPath } from "./client";
import { EXCLUSION_TEXT, humanBytes, IMPORT_MAX_BYTES, IMPORT_MAX_EML_FILES, importSelectionProblem, plural } from "./format";
import { useAction } from "./hooks";
import type { ImportResultView, ImportsView } from "@/lib/platform/views";
import styles from "./skill-page.module.css";

/** Example messages from files: several .eml files or one .csv. Says what was kept and what was left out, and why. */
export default function ImportUploader({
  skillId,
  open,
  onUploaded,
}: {
  skillId: string;
  open: ImportsView["open"];
  onUploaded: () => Promise<void>;
}) {
  const api = useAgentRequest();
  const action = useAction();
  const input = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [result, setResult] = useState<ImportResultView>();
  const [problem, setProblem] = useState<string>();
  const hintId = useId();

  async function upload() {
    const found = importSelectionProblem(files);
    setProblem(found ?? undefined);
    if (found) return;
    const form = new FormData();
    for (const file of files) form.append("files", file, file.name);
    const imported = await action.run(() => api<ImportResultView>(skillPath(skillId, "/imports"), { method: "POST", form, timeoutMs: 180_000 }));
    if (!imported) return;
    setResult(imported);
    setFiles([]);
    if (input.current) input.current.value = "";
    await onUploaded();
  }

  return (
    <div className={styles.stack}>
      <p className={styles.muted}>
        Import up to {IMPORT_MAX_EML_FILES} .eml files, or one .csv file, up to {humanBytes(IMPORT_MAX_BYTES)} in all.{" "}
        <a href={skillPath(skillId, "/imports/template")} download>Download the CSV template</a>.
      </p>
      <div className={styles.group}>
        <label htmlFor={`${hintId}-files`}>Choose files</label>
        <input
          ref={input}
          id={`${hintId}-files`}
          className="input"
          type="file"
          multiple
          accept=".eml,.csv,text/csv,message/rfc822"
          aria-describedby={problem ? `${hintId}-problem` : undefined}
          onChange={(event) => {
            setFiles(Array.from(event.target.files ?? []));
            setProblem(undefined);
            setResult(undefined);
            action.clear();
          }}
        />
        {files.length > 0 && <p className={styles.hint}>{plural(files.length, "file")} chosen, {humanBytes(files.reduce((sum, file) => sum + file.size, 0))}.</p>}
        {problem && <p id={`${hintId}-problem`} className={styles.fieldError} role="alert">{problem}</p>}
      </div>
      <div className={styles.actions}>
        <button className="btn secondary" onClick={() => void upload()} disabled={action.busy || files.length === 0}>{action.busy ? "Uploading…" : "Upload"}</button>
      </div>
      {action.error && <p className="notice bad" role="alert">{action.error}</p>}

      {result && (
        <div className={styles.callout} role="status">
          <strong>{plural(result.accepted, "example")} added.</strong>
          {result.excluded.length > 0 && (
            <>
              <span> {plural(result.excluded.length, "file")} left out:</span>
              <ul className={styles.bullets}>
                {result.excluded.slice(0, 8).map((entry, index) => (
                  <li key={`${entry.name}:${index}`}>
                    {entry.name}: {EXCLUSION_TEXT[entry.reason]}
                    {entry.detail ? ` (${entry.detail})` : ""}
                  </li>
                ))}
                {result.excluded.length > 8 && <li>and {result.excluded.length - 8} more</li>}
              </ul>
            </>
          )}
        </div>
      )}
      {open ? (
        <p className={styles.summaryLine}>
          <strong>{plural(open.examples, "example message")}</strong> ready for research
          {open.excluded > 0 ? `, ${open.excluded} left out` : ""}.
        </p>
      ) : (
        <p className={styles.muted}>No examples imported yet.</p>
      )}
    </div>
  );
}
