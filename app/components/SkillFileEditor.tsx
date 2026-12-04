"use client";

import { useCallback, useEffect, useState } from "react";
import type { SkillDocument } from "@/lib/skills";
import Markdown from "./MarkdownView";
import styles from "./skill-workspace.module.css";

export function markdownBody(content: string) {
  return content.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();
}

export function useSkillFile(id: string, enabled: boolean, version: number) {
  const [file, setFile] = useState<{ saved: SkillDocument; draft: string }>();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const dirty = !!file && file.draft !== file.saved.content;

  const load = useCallback(async ({ replace = false, signal }: { replace?: boolean; signal?: AbortSignal } = {}) => {
    setLoading(true);
    setLoadError(undefined);
    try {
      const response = await fetch(`/api/procedures/${encodeURIComponent(id)}/skill`, { cache: "no-store", signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Could not load the skill file.");
      setFile((previous) => {
        if (!replace && previous && previous.draft !== previous.saved.content) return previous;
        return { saved: data, draft: data.content };
      });
      if (replace) {
        setSaveError(undefined);
        setConflict(false);
      }
    } catch (error) {
      if (!signal?.aborted) setLoadError((error as Error).message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void load({ signal: controller.signal });
    return () => controller.abort();
  }, [enabled, load, version]);

  function change(draft: string) {
    setFile((previous) => previous && { ...previous, draft });
    if (!conflict) setSaveError(undefined);
  }

  function discard() {
    setFile((previous) => previous && { saved: previous.saved, draft: previous.saved.content });
    setSaveError(undefined);
  }

  async function save() {
    if (!file || !dirty || saving || loading) return;
    setSaving(true);
    setSaveError(undefined);
    try {
      const response = await fetch(`/api/procedures/${encodeURIComponent(id)}/skill`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: file.draft, revision: file.saved.revision }),
      });
      const data = await response.json();
      if (!response.ok) {
        setConflict(response.status === 409);
        throw new Error(data.error ?? "Could not save the skill file.");
      }
      setFile({ saved: data, draft: data.content });
      setConflict(false);
    } catch (error) {
      setSaveError((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return { file, dirty, loading, loadError, saving, saveError, conflict, load, change, discard, save };
}

export default function SkillFileEditor({
  editor,
  onSettings,
}: {
  editor: ReturnType<typeof useSkillFile>;
  onSettings: () => void;
}) {
  const [preview, setPreview] = useState(false);
  const { file, dirty, loading, loadError, saving, saveError, conflict, load, change, discard, save } = editor;

  function reload() {
    if (dirty && !window.confirm("Load the latest saved file and discard your current draft?")) return;
    void load({ replace: true });
  }

  if (!file) {
    return (
      <div className={styles.panel}>
        {loadError ? (
          <>
            <p className="notice bad" role="alert">{loadError}</p>
            <button className="btn secondary" onClick={() => void load()}>Try again</button>
          </>
        ) : <p className={styles.muted} role="status">Loading SKILL.md…</p>}
      </div>
    );
  }

  return (
    <div className={styles.editorLayout}>
      <form
        className={styles.editor}
        onSubmit={(event) => { event.preventDefault(); void save(); }}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            void save();
          }
        }}
      >
        <div className={styles.editorHeader}>
          <label htmlFor="skill-file-source" className={styles.filename}>SKILL.md</label>
          <div className={styles.modes} aria-label="File view">
            <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>Source</button>
            <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>Preview</button>
          </div>
        </div>
        {preview && (
          <div className={styles.preview} aria-label="Markdown preview">
            {markdownBody(file.draft) ? <Markdown source={markdownBody(file.draft)} /> : <p className={styles.muted}>No Markdown instructions to preview.</p>}
          </div>
        )}
        <textarea
          hidden={preview}
          id="skill-file-source"
          aria-describedby="skill-file-help"
          className={styles.source}
          value={file.draft}
          onChange={(event) => change(event.target.value)}
          readOnly={saving}
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
        />
        <div className={styles.editorFooter}>
          <span className={styles.saveState} role="status">
            <span className={dirty ? styles.unsavedDot : styles.savedDot} aria-hidden="true" />
            {saving ? "Saving…" : dirty ? "Unsaved changes" : "Saved"}
          </span>
          <div className={styles.actions}>
            {dirty && !conflict && <button type="button" className="btn secondary compact" onClick={discard} disabled={saving}>Discard edits</button>}
            <button className="btn compact" type="submit" disabled={!dirty || saving || loading}>Save changes</button>
          </div>
        </div>
        {(saveError || loadError) && (
          <div className={styles.editorError}>
            <p className="notice bad" role="alert">{saveError || loadError}</p>
            {conflict && <button type="button" className="btn secondary compact" onClick={reload} disabled={loading}>Load latest saved file</button>}
          </div>
        )}
      </form>

      <aside className={styles.editorHelp} id="skill-file-help">
        <h2>Edit the agent skill</h2>
        <p>Update the description and Markdown instructions. Keep the generated <code>name</code> in the file header.</p>
        <p>Future runs use the saved file. Change inputs and required approvals in <button className="text-button" onClick={onSettings}>task settings</button>.</p>
      </aside>
    </div>
  );
}
