"use client";

import { useCallback, useEffect, useState } from "react";
import { AgentApiProvider } from "./components/agent/api-context";
import AgentHome, { type HomeTarget } from "./components/agent/AgentHome";
import CreateEmailSkill from "./components/agent/CreateEmailSkill";
import EmailSkillPage from "./components/agent/EmailSkillPage";
import { useAgentCatalog } from "./components/agent/useAgentCatalog";
import { runStatusText } from "./components/agent/WhatsAppRuns";
import LoginPanel from "./components/LoginPanel";
import ProcedureView from "./components/ProcedureView";
import TeachPanel from "./components/TeachPanel";
import type { WhatsAppRunSummary } from "@/lib/run-feed";
import { FINISHED, type ProcedureSummary } from "@/lib/types";
import styles from "./workspace.module.css";

type User = { id: string; phone: string };
type Health = { steel: boolean; anthropic: boolean; openai: boolean };

const linkId = (value: string | null) => value && /^[\w-]{8,80}$/.test(value) ? value : undefined;
const uuid = (value: string | null) => value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : undefined;
const EMAIL_PREFIX = "email:";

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
  return (
    <AgentApiProvider onSignedOut={signedOut}>
      <Workspace key={user.id} user={user} onSignedOut={signedOut} />
    </AgentApiProvider>
  );
}

function Workspace({ user, onSignedOut }: { user: User; onSignedOut: () => void }) {
  const [health, setHealth] = useState<Health>();
  const [procedures, setProcedures] = useState<ProcedureSummary[]>();
  const [whatsAppRuns, setWhatsAppRuns] = useState<WhatsAppRunSummary[]>();
  const [runsUnavailable, setRunsUnavailable] = useState(false);
  const [listError, setListError] = useState(false);
  // "workspace" (the agent home), "teaching", "email-new", "email:<skill id>", or the id of a taught browser skill.
  const [selected, setSelected] = useState("workspace");
  const [linkedRun, setLinkedRun] = useState<string>();
  const [homeTarget, setHomeTarget] = useState<HomeTarget>();
  const [teachingActive, setTeachingActive] = useState(false);
  const [skillDirty, setSkillDirty] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [accountError, setAccountError] = useState<string>();
  const { catalog, reload: reloadCatalog } = useAgentCatalog();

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
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refreshRuns() {
      try {
        const response = await fetch("/api/runs?source=whatsapp", { cache: "no-store", signal: controller.signal });
        if (response.status === 401) {
          onSignedOut();
          return;
        }
        if (!response.ok) throw new Error();
        const runs = await response.json();
        if (!controller.signal.aborted) {
          setWhatsAppRuns(runs);
          setRunsUnavailable(false);
        }
      } catch {
        if (!controller.signal.aborted) setRunsUnavailable(true);
      }
      if (!controller.signal.aborted) timer = setTimeout(refreshRuns, 4000);
    }
    void refreshRuns();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [onSignedOut]);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const email = uuid(query.get("email"));
    const skill = linkId(query.get("skill"));
    if (email) {
      setSelected(`${EMAIL_PREFIX}${email}`);
    } else if (skill) {
      setSelected(skill);
      setLinkedRun(linkId(query.get("run")));
    }
  }, []);

  useEffect(() => {
    if (!skillDirty) return;
    function protectDraft(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", protectDraft);
    return () => window.removeEventListener("beforeunload", protectDraft);
  }, [skillDirty]);

  // Moves to a page without asking; `select` and `openHome` ask first when something would be lost.
  const go = useCallback((target: string, run?: string) => {
    setSkillDirty(false);
    const url = new URL(window.location.href);
    url.searchParams.delete("email");
    if (target.startsWith(EMAIL_PREFIX)) {
      url.searchParams.delete("skill");
      url.searchParams.delete("run");
      url.searchParams.set("email", target.slice(EMAIL_PREFIX.length));
    } else if (run) {
      url.searchParams.set("skill", target);
      url.searchParams.set("run", run);
    } else {
      url.searchParams.delete("skill");
      url.searchParams.delete("run");
    }
    window.history.replaceState(null, "", url);
    if (target === "workspace") {
      setHomeTarget(undefined);
      void reloadCatalog();
    }
    setSelected(target);
    setLinkedRun(run);
  }, [reloadCatalog]);

  function select(target: string, run?: string) {
    if (target === selected && run === linkedRun) return;
    if (skillDirty && !window.confirm("Leave this skill and discard your unsaved changes?")) return;
    go(target, run);
  }

  // Opens the agent home on a tab (and, for Activity, with filters), from a page that is not the home.
  function openHome(target: HomeTarget) {
    if (skillDirty && !window.confirm("Leave this skill and discard your unsaved changes?")) return;
    go("workspace");
    setHomeTarget(target);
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

  const emailSkillId = selected.startsWith(EMAIL_PREFIX) ? selected.slice(EMAIL_PREFIX.length) : undefined;
  const newTeachingLabel = teachingActive ? "Return to browser" : "Open browser";
  const openSkill = selected !== "workspace" && selected !== "teaching" && selected !== "email-new" && emailSkillId === undefined;
  const emailSkills = catalog.status === "ready" ? catalog.emailSkills : [];
  const platform = catalog.status === "ready" ? catalog.agent.platform : catalog.status === "unconfigured" ? catalog.platform : undefined;
  const current =
    selected === "teaching" ? newTeachingLabel
    : selected === "email-new" ? "New email skill"
    : emailSkillId !== undefined ? emailSkills.find((item) => item.id === emailSkillId)?.title ?? "Email skill"
    : procedures?.find((item) => item.id === selected)?.title ?? "Skill";
  const missing = health && [!health.steel && "STEEL_API_KEY", !health.anthropic && "ANTHROPIC_API_KEY"].filter(Boolean);
  const foregroundRun = whatsAppRuns?.find((run) => !FINISHED.includes(run.status));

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
            <span className={styles.gridIcon} aria-hidden="true" /> Your agent
          </button>
        </nav>

        {!!emailSkills.length && (
          <nav className={styles.shortcuts} aria-label="Email skills">
            <h2>Email skills</h2>
            <ul>
              {emailSkills.slice(0, 6).map((item) => (
                <li key={item.id}>
                  <button className={styles.navItem} aria-current={emailSkillId === item.id ? "page" : undefined} onClick={() => select(`${EMAIL_PREFIX}${item.id}`)} title={item.title}>
                    <span className={styles.fileIcon} aria-hidden="true" />
                    <span>{item.title}</span>
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        )}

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
            {selected === "workspace" ? <span aria-current="page">Your agent</span> : (
              <>
                <button onClick={() => select("workspace")}>Your agent</button>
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
          {foregroundRun && selected !== "workspace" && linkedRun !== foregroundRun.id && (
            <div className={styles.activeRunNotice}>
              <span><strong>WhatsApp run</strong> · {runStatusText[foregroundRun.status]}</span>
              <button className="btn secondary compact" onClick={() => select(foregroundRun.procedureId, foregroundRun.id)}>
                Watch browser
              </button>
            </div>
          )}
          {selected === "workspace" && (
            <AgentHome
              catalog={catalog}
              onReloadCatalog={() => void reloadCatalog()}
              procedures={procedures}
              listError={listError}
              onRetryProcedures={refresh}
              onSelect={select}
              teachingActive={teachingActive}
              whatsAppRuns={whatsAppRuns}
              runsUnavailable={runsUnavailable}
              target={homeTarget}
            />
          )}
          {selected === "email-new" && (
            <CreateEmailSkill
              platform={platform}
              onCreated={(id) => {
                void reloadCatalog();
                go(`${EMAIL_PREFIX}${id}`);
              }}
              onCancel={() => select("workspace")}
              onDirtyChange={setSkillDirty}
            />
          )}
          {emailSkillId !== undefined && (
            <EmailSkillPage
              key={emailSkillId}
              skillId={emailSkillId}
              platform={platform}
              onBack={() => select("workspace")}
              onOpenConnections={() => openHome({ tab: "connections" })}
              onOpenActivity={(id) => openHome({ tab: "activity", activity: { skill: id } })}
              onDirtyChange={setSkillDirty}
            />
          )}
          <div hidden={selected !== "teaching"}>
            <TeachPanel narrationAvailable={health?.openai !== false} onSaved={onTeachingSaved} onActiveChange={setTeachingActive} />
          </div>
          {openSkill && <ProcedureView key={`${selected}:${linkedRun ?? ""}`} id={selected} linkedRun={linkedRun} onChanged={refresh} onDirtyChange={setSkillDirty} />}
        </main>
      </div>
    </div>
  );
}
