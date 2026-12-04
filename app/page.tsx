"use client";

import { useCallback, useEffect, useState } from "react";
import LoginPanel from "./components/LoginPanel";
import ProcedureView from "./components/ProcedureView";
import TeachPanel from "./components/TeachPanel";
import type { ProcedureSummary } from "@/lib/types";
import styles from "./workspace.module.css";

type User = { id: string; phone: string };
type Health = { steel: boolean; anthropic: boolean; openai: boolean };

const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

export default function Home() {
  const [user, setUser] = useState<User | null>();
  const [error, setError] = useState<string>();
  const signedOut = useCallback(() => setUser(null), []);

  const checkSession = useCallback(async (signal?: AbortSignal) => {
    setError(undefined);
    try {
      const response = await fetch("/api/auth/session", { cache: "no-store", signal });
      if (response.status === 401) {
        setUser(null);
        return;
      }
      if (!response.ok) throw new Error();
      setUser((await response.json()).user ?? null);
    } catch {
      if (!signal?.aborted) setError("Could not check your sign-in. Try again.");
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void checkSession(controller.signal);
    return () => controller.abort();
  }, [checkSession]);

  if (error) {
    return (
      <main className={styles.sessionState}>
        <p className="notice bad">{error}</p>
        <button className="btn" onClick={() => void checkSession()}>Try again</button>
      </main>
    );
  }
  if (user === undefined) return <main className={styles.sessionState}><p role="status">Checking sign-in…</p></main>;
  if (!user) return <LoginPanel onLogin={setUser} />;
  return <Workspace key={user.id} user={user} onSignedOut={signedOut} />;
}

function Workspace({ user, onSignedOut }: { user: User; onSignedOut: () => void }) {
  const [health, setHealth] = useState<Health>();
  const [procedures, setProcedures] = useState<ProcedureSummary[]>();
  const [listError, setListError] = useState(false);
  const [selected, setSelected] = useState("workspace");
  const [teachingActive, setTeachingActive] = useState(false);
  const [skillDirty, setSkillDirty] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [accountError, setAccountError] = useState<string>();

  const refresh = useCallback(async () => {
    setListError(false);
    try {
      const response = await fetch("/api/procedures", { cache: "no-store" });
      if (response.status === 401) {
        onSignedOut();
        return;
      }
      if (!response.ok) throw new Error();
      setProcedures(await response.json());
    } catch {
      setListError(true);
    }
  }, [onSignedOut]);

  useEffect(() => {
    fetch("/api/health").then((r) => r.json()).then(setHealth).catch(() => {});
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!skillDirty) return;
    function protectDraft(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", protectDraft);
    return () => window.removeEventListener("beforeunload", protectDraft);
  }, [skillDirty]);

  function select(target: string) {
    if (target === selected) return;
    if (skillDirty && !window.confirm("Leave this skill and discard your unsaved changes?")) return;
    setSkillDirty(false);
    setSelected(target);
  }

  async function signOut() {
    if (skillDirty && !window.confirm("Sign out and discard your unsaved changes?")) return;
    setSigningOut(true);
    setAccountError(undefined);
    try {
      const response = await fetch("/api/auth/logout", { method: "POST" });
      if (!response.ok) throw new Error();
      onSignedOut();
    } catch {
      setAccountError("Could not sign out. Try again.");
    } finally {
      setSigningOut(false);
    }
  }

  const onTeachingSaved = useCallback((id: string, compiled: boolean) => {
    void refresh();
    if (compiled) setSelected((current) => current === "teaching" ? id : current);
  }, [refresh]);

  const newTeachingLabel = teachingActive ? "Continue teaching" : "New teaching";
  const openSkill = selected !== "workspace" && selected !== "teaching";
  const current = selected === "teaching" ? newTeachingLabel : procedures?.find((item) => item.id === selected)?.title ?? "Skill";
  const missing = health && [!health.steel && "STEEL_API_KEY", !health.anthropic && "ANTHROPIC_API_KEY"].filter(Boolean);

  return (
    <div className={styles.shell}>
      <a className={styles.skip} href="#main-content">Skip to content</a>
      <aside className={styles.sidebar}>
        <button className={styles.brand} onClick={() => select("workspace")}>
          <span className="brand-mark" aria-hidden="true">T</span>
          <span>Teach Agent</span>
        </button>

        <nav className={styles.mainNav} aria-label="Workspace">
          <button className={styles.newTeaching} aria-current={selected === "teaching" ? "page" : undefined} onClick={() => select("teaching")}>
            <span aria-hidden="true">{teachingActive ? "↗" : "+"}</span>{newTeachingLabel}
          </button>
          <button className={styles.navItem} aria-current={selected === "workspace" ? "page" : undefined} onClick={() => select("workspace")}>
            <span className={styles.gridIcon} aria-hidden="true" /> Workspace
          </button>
        </nav>

        {!!procedures?.length && (
          <nav className={styles.shortcuts} aria-label="Recent skills">
            <h2>Recent skills</h2>
            <ul>
              {procedures.slice(0, 8).map((item) => (
                <li key={item.id}>
                  <button className={styles.navItem} aria-current={selected === item.id ? "page" : undefined} onClick={() => select(item.id)} title={item.title}>
                    <span className={styles.fileIcon} aria-hidden="true" />
                    <span>{item.title}</span>
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </aside>

      <div className={styles.mainPane}>
        <header className={styles.topbar}>
          <nav className={styles.breadcrumb} aria-label="Breadcrumb">
            {selected === "workspace" ? <span aria-current="page">Workspace</span> : (
              <>
                <button onClick={() => select("workspace")}>Workspace</button>
                <span className={styles.separator} aria-hidden="true">/</span>
                <span aria-current="page" title={current}>{current}</span>
              </>
            )}
          </nav>
          <div className={styles.account}>
            <span className={styles.accountPhone} title={user.phone}>{user.phone}</span>
            <button className="btn secondary compact" onClick={signOut} disabled={signingOut}>
              {signingOut ? "Signing out…" : "Sign out"}
            </button>
          </div>
        </header>

        <main className={styles.content} id="main-content">
          {accountError && <p className="notice bad" role="alert">{accountError}</p>}
          {missing && missing.length > 0 && (
            <p className="notice warn">Add {missing.join(" and ")} to .env and restart the app.</p>
          )}
          {selected === "workspace" && (
            <SkillLibrary procedures={procedures} listError={listError} onRetry={refresh} onSelect={select} teachingLabel={newTeachingLabel} />
          )}
          <div hidden={selected !== "teaching"}>
            <TeachPanel narrationAvailable={health?.openai !== false} onSaved={onTeachingSaved} onActiveChange={setTeachingActive} />
          </div>
          {openSkill && <ProcedureView key={selected} id={selected} onChanged={refresh} onDirtyChange={setSkillDirty} />}
        </main>
      </div>
    </div>
  );
}

function SkillLibrary({
  procedures,
  listError,
  onRetry,
  onSelect,
  teachingLabel,
}: {
  procedures?: ProcedureSummary[];
  listError: boolean;
  onRetry: () => void;
  onSelect: (id: string) => void;
  teachingLabel: string;
}) {
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const visible = procedures?.filter((skill) => `${skill.title} ${skill.goal}`.toLowerCase().includes(search));

  return (
    <>
      <div className={`page-heading ${styles.libraryHeading}`}>
        <div>
          <h1>Your skills</h1>
          <p>Manage your recorded workflows, edit their instructions, and run them again.</p>
        </div>
        {!!procedures?.length && (
          <button className="btn" onClick={() => onSelect("teaching")}>
            <span aria-hidden="true">{teachingLabel === "New teaching" ? "+" : "↗"}</span> {teachingLabel}
          </button>
        )}
      </div>

      {listError && (
        <div className={styles.loadError} role="alert">
          <p>Could not load your skills.</p>
          <button className="btn secondary compact" onClick={onRetry}>Try again</button>
        </div>
      )}
      {!procedures && !listError && <div className={styles.empty}><p role="status">Loading your skills…</p></div>}
      {procedures?.length === 0 && (
        <section className={styles.empty} aria-labelledby="empty-title">
          <span className={styles.emptyIcon} aria-hidden="true"><span className={styles.fileIcon} /></span>
          <h2 id="empty-title">No skills yet</h2>
          <p>Demonstrate a task in the live browser. After you stop recording, your skill will appear here.</p>
          <button className="btn secondary" onClick={() => onSelect("teaching")}>{teachingLabel}</button>
        </section>
      )}
      {!!procedures?.length && (
        <section className={styles.library} aria-label="Saved skills">
          <div className={styles.libraryTools}>
            <span>{procedures.length} {procedures.length === 1 ? "skill" : "skills"}</span>
            <label className={styles.search}>
              <span aria-hidden="true" className={styles.searchIcon} />
              <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search skills" aria-label="Search skills" />
            </label>
          </div>
          {visible?.length === 0 ? (
            <p className={styles.noResults}>No skills match your search.</p>
          ) : (
            <ul className={styles.skillList}>
              {visible?.map((item) => (
                <li key={item.id}>
                  <button className={styles.skillRow} onClick={() => onSelect(item.id)}>
                    <span className={styles.rowIcon} aria-hidden="true"><span className={styles.fileIcon} /></span>
                    <span className={styles.rowText}>
                      <strong>{item.title}</strong>
                      {item.goal && <span>{item.goal}</span>}
                    </span>
                    {item.error ? (
                      <span className={styles.attention}>Needs attention</span>
                    ) : (
                      <span className={styles.rowDate}>{item.createdAt ? dateFormat.format(item.createdAt) : ""}</span>
                    )}
                    <span className={styles.chevron} aria-hidden="true">›</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </>
  );
}
