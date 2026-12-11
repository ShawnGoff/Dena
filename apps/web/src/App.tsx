import { useCallback, useEffect, useState } from "react";
import { api, catchUpText, hasToken, type CatchUp, type Project } from "./api";
import { EvidencePanel } from "./components/EvidencePanel";
import { SetupChecklist } from "./components/SetupChecklist";
import { Overview } from "./views/Overview";
import { Search } from "./views/Search";
import { Timeline } from "./views/Timeline";
import { Guide } from "./views/Guide";
import { Memory } from "./views/Memory";
import { Wiki } from "./views/Wiki";
import { Activity } from "./views/Activity";
import { ProjectAdder } from "./components/AddProject";
import { ProjectList } from "./components/ProjectList";
import { Code } from "./views/Code";

type View = "overview" | "wiki" | "code" | "activity" | "timeline" | "guide" | "memory" | "search";

/** URL query keeps the view shareable within this browser session: ?p=<project>&v=<view>&ep=<episode>&ev=<event>. */
function readRoute() {
  const q = new URLSearchParams(location.search);
  return { p: q.get("p"), v: (q.get("v") as View) || "overview", ep: q.get("ep"), ev: q.get("ev") ? Number(q.get("ev")) : null, page: q.get("page"), file: q.get("file") };
}

export function App() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [route, setRoute] = useState(readRoute);
  const [refresh, setRefresh] = useState(0);

  const go = useCallback((next: Partial<ReturnType<typeof readRoute>>) => {
    setRoute((r) => {
      const n = { ...r, ...next };
      const q = new URLSearchParams();
      if (n.p) q.set("p", n.p);
      if (n.v !== "overview") q.set("v", n.v);
      if (n.ep) q.set("ep", n.ep);
      if (n.ev != null) q.set("ev", String(n.ev));
      if (n.page) q.set("page", n.page);
      if (n.file) q.set("file", n.file);
      history.pushState(null, "", `${location.pathname}${q.size ? `?${q}` : ""}`);
      return n;
    });
  }, []);

  useEffect(() => {
    const pop = () => setRoute(readRoute());
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);

  const loadProjects = useCallback(() => api<Project[]>("projects").then(setProjects, (e) => setErr(String(e.message))), []);
  useEffect(() => {
    loadProjects();
    const t = setInterval(loadProjects, 5000); // keeps the recording indicator honest
    return () => clearInterval(t);
  }, [loadProjects]);

  if (!hasToken())
    return <div className="empty" style={{ paddingTop: 120 }}><b>Open Dena from the link it printed</b>Run <code>dena serve</code> and open the address it shows. The link carries a one-time key that keeps other web pages out.</div>;
  if (err) return <div className="page" style={{ padding: 40 }}><div className="error">{err}</div></div>;
  if (!projects) return <div className="empty">Loading…</div>;

  const project = projects.find((p) => p.id === route.p) ?? projects[0] ?? null;
  const onEvent = (id: number) => go({ ev: id });

  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Projects">
        <div className="brand" title="Dena: Development Explained, Not Assumed"><b>Dena</b><span>Development Explained,<br />Not Assumed</span></div>
        <div>
          <ProjectList projects={projects} currentId={project?.id ?? null} onSelect={(id) => go({ p: id, ev: null, ep: null })}
            onChanged={(removedId) => { loadProjects(); if (removedId && removedId === project?.id) go({ p: null, v: "overview", ev: null, ep: null, page: null }); }} />
          {projects.length === 0 && <p className="faint" style={{ padding: "0 8px", fontSize: 13 }}>No projects yet. Add the folder you work on with Claude Code.</p>}
          <ProjectAdder onAdded={(np) => { loadProjects(); go({ p: np.id, v: "overview", ev: null, ep: null }); }} />
        </div>
      </nav>
      {project ? (
        <div className="main">
          <header className="topbar">
            <div style={{ minWidth: 0 }}>
              <h1>{project.name}</h1>
              <div className="path">{project.rootPath}</div>
            </div>
            <Recording project={project} onChange={() => { loadProjects(); setRefresh((n) => n + 1); }} />
            <div className="tabs" role="tablist">
              {(["overview", "wiki", "code", "activity", "guide", "memory", "timeline", "search"] as View[]).map((v) => (
                <button key={v} role="tab" aria-selected={route.v === v} className={`tab ${route.v === v ? "active" : ""}`} onClick={() => go({ v, ...(route.page === "dependencies" ? { page: null } : {}) })}>
                  {v[0]!.toUpperCase() + v.slice(1)}
                </button>
              ))}
            </div>
          </header>
          <div className={`layout ${route.ev != null ? "open" : ""}`} style={{ flex: 1, minHeight: 0 }}>
            <div className={`content ${route.v === "guide" || route.v === "wiki" || route.v === "code" || route.v === "activity" ? "flush" : ""}`}>
              {route.v === "overview" && <Overview projectId={project.id} refresh={refresh} onEvent={onEvent} onEpisode={(ep) => go({ v: "timeline", ep })} />}
              {route.v === "timeline" && <Timeline projectId={project.id} refresh={refresh} openEpisode={route.ep} selectedEvent={route.ev} onEvent={onEvent} />}
              {route.v === "guide" && <Guide projectId={project.id} openEpisode={route.ep} onEpisode={(ep) => go({ ep, ev: null })} onEvent={onEvent} />}
              {route.v === "wiki" && <Wiki projectId={project.id} page={route.page} onPage={(page) => go({ page, ev: null })} onEvent={onEvent}
                onEpisode={(ep) => go({ v: "guide", ep, ev: null })} onFile={(file) => go({ v: "code", file, ev: null })} onMemory={() => go({ v: "memory", ev: null })} onWalkthrough={() => go({ v: "guide", ev: null })} />}
              {route.v === "code" && <Code projectId={project.id} file={route.file} page={route.page} onFile={(file) => go({ file, page: null, ev: null })} onPage={(page) => go({ page, file: null, ev: null })} onEvent={onEvent} />}
              {route.v === "activity" && <Activity projectId={project.id} onEvent={onEvent} />}
              {route.v === "memory" && <Memory projectId={project.id} onEvent={onEvent} onEpisode={(ep) => go({ v: "guide", ep, ev: null })} />}
              {route.v === "search" && <Search projectId={project.id} selectedEvent={route.ev} onEvent={onEvent} />}
            </div>
            {route.ev != null && <EvidencePanel projectId={project.id} eventId={route.ev} onSelect={onEvent} onClose={() => go({ ev: null })}
              onEpisode={(ep) => route.v === "timeline" && ep !== route.ep && setRoute((r) => ({ ...r, ep }))} />}
          </div>
        </div>
      ) : (
        <div className="empty" style={{ paddingTop: 120 }}><b>No projects yet</b>Use “+ Add project” on the left to add a folder you work on with Claude Code.</div>
      )}
      {!project && <div style={{ padding: "0 24px 24px" }}><SetupChecklist /></div>}
    </div>
  );
}

/** Recording status is always visible, with the controls next to it. */
export function Recording({ project, onChange }: { project: Project; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 15_000);
    return () => clearTimeout(t);
  }, [note]);
  const act = async (action: string) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ catchUp: CatchUp | null }>(`projects/${project.id}/recording`, { method: "POST", body: { action } });
      const recent = r.catchUp && Date.now() - Date.parse(r.catchUp.at) < 60_000 ? catchUpText(r.catchUp) : null;
      setNote(action === "start" ? (recent ? `Caught up on what happened while Dena was off: ${recent}.` : null)
        : action === "pause" ? "Paused. Nothing is captured, and this time stays out of the guide."
        : action === "resume" ? "Recording again. The paused time is left out." : null);
      onChange();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const s = project.recordingState;
  // Another Dena process is recording this project (its heartbeat is fresh). Pause and resume still
  // work across processes; stopping is done where it runs.
  const elsewhere = project.recorderRunning && !project.recorderHere;
  // Marked as recording, but no recorder is alive anywhere: offer to resume rather than claim it is on.
  const leftOn = s !== "stopped" && !project.recorderRunning;
  return (
    <div className="rec">
      <span className={`pill ${leftOn ? "stopped" : s}`} title={elsewhere ? `Recording in another Dena process (pid ${project.recorderElsewherePid})` : undefined}>
        <span className="dot" />
        {leftOn ? "Not recording (was left on)" : s === "recording" ? `Recording${elsewhere ? " in another window" : ""}` : s === "paused" ? "Paused — kept out of the guide" : "Not recording"}
      </span>
      {(s === "stopped" || leftOn) && <button className="btn primary" disabled={busy} onClick={() => act("start")}>{leftOn ? "Resume recording" : "Start recording"}</button>}
      {s === "recording" && !leftOn && <button className="btn" disabled={busy} onClick={() => act("pause")}>Pause</button>}
      {s === "paused" && !leftOn && <button className="btn" disabled={busy} onClick={() => act("resume")}>Resume</button>}
      {s !== "stopped" && !leftOn && !elsewhere && <button className="btn danger" disabled={busy} onClick={() => act("stop")}>Stop</button>}
      {err && <span className="badge bad">{err}</span>}
      {note && <span className="rec-note faint small" role="status">{note}</span>}
    </div>
  );
}
