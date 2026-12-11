import { useEffect, useState } from "react";
import { api } from "../api";
import { Badge, Loading } from "../components/Bits";

interface Link { from: string; to: string }
interface FolderDeps { dir: string; files: number; dependsOn: { dir: string; links: Link[] }[]; usedBy: { dir: string; links: Link[] }[]; packages: string[] }
interface RouteDecl { method: string; path: string; line: number; middleware: string[] }
interface RouteChain { file: string; routes: RouteDecl[]; mountedBy: string[]; chains: string[][] }
export interface DependenciesData {
  files: number;
  readFiles: number;
  notRead: { language: string; files: number }[];
  edges: number;
  folders: FolderDeps[];
  mostUsed: { file: string; importedBy: string[] }[];
  packages: { name: string; builtin: boolean; declared: "dependencies" | "devDependencies" | null; files: string[] }[];
  env: { name: string; uses: { file: string; line: number }[]; documented: boolean | null }[];
  routes: RouteChain[];
  start: {
    entries: { file: string; reason: string; reaches: number }[];
    path: { route: string; files: string[] } | null;
    access: { login: number; optional: number; open: number } | null;
  };
  setup: {
    packageManager: string | null;
    commands: { label: string; command: string; runs: string | null }[];
    scripts: { package: string; dir: string; name: string; command: string }[];
    envExamples: string[];
    undocumented: string[];
    unused: string[];
  };
  unresolved: { from: string; spec: string; line: number; reason: string }[];
  aliases: { pattern: string; targets: string[]; config: string }[];
  workspacePackages: { name: string; dir: string }[];
  limits: string[];
}

const base = (f: string) => f.split("/").pop()!;

/**
 * How the project's files, folders and packages connect, read from the import lines in the code.
 * No AI and no tokens: the server reads the files when the page opens.
 */
export function Dependencies({ projectId, onFile }: { projectId: string; onFile: (path: string) => void }) {
  const [d, setD] = useState<DependenciesData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setD(null);
    api<DependenciesData>(`projects/${projectId}/code/dependencies`).then(setD, (e) => setErr(String(e.message)));
  }, [projectId]);
  if (!d) return err ? <div className="page"><div className="error">{err}</div></div> : <Loading />;

  const file = (f: string, label?: string) => (
    <button key={f + (label ?? "")} className="chip" onClick={() => onFile(f)} title={f}>{label ?? f}</button>
  );
  const linked = d.folders.filter((f) => f.dependsOn.length || f.usedBy.length);
  const external = d.packages.filter((p) => !p.builtin);
  const builtin = d.packages.filter((p) => p.builtin);

  return (
    <div className="page deps" style={{ maxWidth: 900 }}>
      <h2 className="step-title">Dependencies</h2>
      <p className="faint small" style={{ marginTop: -6 }}>
        Read from the import lines of {d.readFiles} of {d.files} code files, without AI · {d.edges} imports between files
        {d.notRead.length > 0 && <> · imports not read for {d.notRead.map((x) => `${x.language} (${x.files})`).join(", ")}</>}
      </p>

      <details className="deps-limits">
        <summary>What this page can and cannot show</summary>
        <ul className="plain muted small">{d.limits.map((l, i) => <li key={i}>{l}</li>)}</ul>
      </details>

      <StartHere d={d} file={file} />

      {d.readFiles === 0 && <p className="muted">No files here are in a language whose imports Dena reads yet ({"TypeScript, JavaScript, Python"}).</p>}

      {d.routes.length > 0 && (
        <section className="step-section">
          <h3>Routes</h3>
          <p className="muted small" style={{ marginTop: 0 }}>Each file that declares routes, the files that lead to it, and where its imports lead. This is read from imports, not from running the app.</p>
          {d.routes.map((r) => (
            <div key={r.file} className="deps-card">
              <div className="deps-chain">
                {[...r.mountedBy, r.file].map((f, i) => <span key={f}>{i > 0 && <span className="faint"> → </span>}{file(f, base(f))}</span>)}
              </div>
              <ul className="plain deps-routes">
                {r.routes.map((x) => (
                  <li key={x.line}>
                    <span className="deps-method mono">{x.method}</span> <code>{x.path}</code>
                    {x.middleware.map((m) => <Badge key={m} tone="accent" title="Passed to the route before the handler, usually a check such as sign-in">{m}</Badge>)}
                    <span className="faint small nowrap"> line {x.line}</span>
                  </li>
                ))}
              </ul>
              {r.chains.length > 0 && (
                <details>
                  <summary className="small">Imports lead to ({r.chains.length})</summary>
                  <ul className="plain small">
                    {r.chains.map((c) => <li key={c.join()}>{c.slice(1).map((f, i) => <span key={f}>{i > 0 && <span className="faint"> → </span>}{file(f, base(f))}</span>)}</li>)}
                  </ul>
                </details>
              )}
            </div>
          ))}
        </section>
      )}

      {linked.length > 0 && (
        <section className="step-section">
          <h3>Folders</h3>
          <p className="muted small" style={{ marginTop: 0 }}>What each folder's files import from other folders, and which folders import from it. Numbers count imports. Open a folder to see the files.</p>
          {linked.map((f) => (
            <details key={f.dir} className="deps-folder">
              <summary>
                <span className="mono">{f.dir}</span> <span className="faint small">{f.files} {f.files === 1 ? "file" : "files"}</span>
                <span className="deps-sum small">
                  {f.dependsOn.length > 0 && <span>uses {f.dependsOn.length} {f.dependsOn.length === 1 ? "folder" : "folders"}</span>}
                  {f.usedBy.length > 0 && <span>used by {f.usedBy.length}</span>}
                </span>
              </summary>
              <div className="code-links">
                {f.dependsOn.length > 0 && <div><span className="faint small">Uses</span> {f.dependsOn.map((x) => <span key={x.dir} className="mono small deps-dir">{x.dir} ({x.links.length})</span>)}</div>}
                {f.usedBy.length > 0 && <div><span className="faint small">Used by</span> {f.usedBy.map((x) => <span key={x.dir} className="mono small deps-dir">{x.dir} ({x.links.length})</span>)}</div>}
                {f.packages.length > 0 && <div><span className="faint small">Packages</span> {f.packages.map((p) => <code key={p}>{p}</code>)}</div>}
              </div>
              <ul className="plain small deps-links">
                {f.dependsOn.flatMap((x) => x.links).map((l) => <li key={`${l.from}>${l.to}`}>{file(l.from, base(l.from))} <span className="faint">imports</span> {file(l.to)}</li>)}
              </ul>
            </details>
          ))}
        </section>
      )}

      {d.mostUsed.length > 0 && (
        <section className="step-section">
          <h3>Most-used files</h3>
          <p className="muted small" style={{ marginTop: 0 }}>Files that many others import. A change here reaches the most code, so they are good places to start reading.</p>
          <ul className="plain">
            {d.mostUsed.map((m) => (
              <li key={m.file} className="deps-row">
                {file(m.file)} <span className="faint small">imported by {m.importedBy.length}</span>
                <details className="deps-inline"><summary className="small">which</summary><div className="chips">{m.importedBy.map((f) => file(f))}</div></details>
              </li>
            ))}
          </ul>
        </section>
      )}

      {external.length > 0 && (
        <section className="step-section">
          <h3>Packages</h3>
          <p className="muted small" style={{ marginTop: 0 }}>Outside code the project imports, and the files that import it.</p>
          <table className="deps-table">
            <tbody>
              {external.map((p) => (
                <tr key={p.name}>
                  <td className="mono">{p.name}</td>
                  <td>{p.declared === "devDependencies" ? <Badge title="Listed under devDependencies: used for building or testing">dev</Badge>
                    : !p.declared ? <Badge tone="warn" title="Imported, but not listed in any package.json in the project">not in package.json</Badge> : null}</td>
                  <td>
                    <div className="chips">{p.files.slice(0, 4).map((f) => file(f, base(f)))}</div>
                    {p.files.length > 4 && <details className="deps-inline"><summary className="small">{p.files.length - 4} more</summary><div className="chips">{p.files.slice(4).map((f) => file(f, base(f)))}</div></details>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {builtin.length > 0 && <p className="faint small">Built into the language: {builtin.map((p) => p.name).join(", ")}.</p>}
        </section>
      )}

      <section className="step-section">
        <h3>Environment variables</h3>
        {d.env.length === 0 ? <p className="muted small">No environment variables read by name in the code Dena can read.</p> : (
          <>
            <p className="muted small" style={{ marginTop: 0 }}>Settings the code reads from the environment. Someone running the project needs to set these. Dena lists names only; it never reads values or opens .env files.</p>
            <table className="deps-table">
              <tbody>
                {d.env.map((e) => (
                  <tr key={e.name}>
                    <td className="mono">{e.name}</td>
                    {d.setup.envExamples.length > 0 && <td>{e.documented === false && <Badge tone="warn" title={`Not listed in ${d.setup.envExamples.join(", ")}`}>not in example file</Badge>}</td>}
                    <td><div className="chips">{e.uses.map((u) => file(u.file, `${base(u.file)}:${u.line}`))}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {d.setup.unused.length > 0 && <p className="faint small">In {d.setup.envExamples.join(", ")} but not read by the code Dena reads: {d.setup.unused.join(", ")}.</p>}
          </>
        )}
      </section>

      {d.setup.scripts.length > 0 && (
        <section className="step-section">
          <h3>Commands</h3>
          <p className="muted small" style={{ marginTop: 0 }}>The scripts in package.json. Run one with <code>{d.setup.packageManager === "yarn" || d.setup.packageManager === "pnpm" || d.setup.packageManager === "bun" ? `${d.setup.packageManager} <name>` : "npm run <name>"}</code>{d.setup.scripts.some((x) => x.dir) ? " in the folder shown" : ""}.</p>
          <table className="deps-table">
            <tbody>
              {d.setup.scripts.map((x) => (
                <tr key={`${x.dir}:${x.name}`}>
                  <td className="mono nowrap">{x.name}</td>
                  <td><code>{x.command}</code></td>
                  <td className="faint small mono">{x.dir || ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {(d.aliases.length > 0 || d.workspacePackages.length > 0) && (
        <section className="step-section">
          <h3>How imports were matched</h3>
          {d.aliases.length > 0 && <p className="small"><span className="faint">Path aliases:</span> {d.aliases.map((a) => <code key={a.config + a.pattern} title={`From ${a.config}`} style={{ marginRight: 8 }}>{a.pattern} → {a.targets.join(", ")}</code>)}</p>}
          {d.workspacePackages.length > 0 && <p className="small"><span className="faint">Packages in this repository:</span> {d.workspacePackages.map((p) => <code key={p.name} style={{ marginRight: 8 }}>{p.name} → {p.dir}</code>)}</p>}
        </section>
      )}

      {d.unresolved.length > 0 && (
        <section className="step-section">
          <h3>Unresolved imports ({d.unresolved.length})</h3>
          <p className="muted small" style={{ marginTop: 0 }}>Imports Dena could not match to a file or a package. They are listed, not guessed.</p>
          <ul className="plain small">
            {d.unresolved.map((u) => <li key={`${u.from}:${u.line}:${u.spec}`}>{file(u.from, `${base(u.from)}:${u.line}`)} <code>{u.spec}</code> <span className="faint">— {u.reason}</span></li>)}
          </ul>
        </section>
      )}
    </div>
  );
}

/** The few facts a newcomer needs first: where the code starts, how a request travels, how to run it. */
function StartHere({ d, file }: { d: DependenciesData; file: (f: string, label?: string) => JSX.Element }) {
  const { entries, path, access } = d.start;
  const { commands, envExamples, undocumented } = d.setup;
  if (!entries.length && !path && !commands.length) return null;
  const arrow = (fs: string[]) => fs.map((f, i) => <span key={f}>{i > 0 && <span className="faint"> → </span>}{file(f, base(f))}</span>);
  return (
    <section className="step-section deps-start">
      <h3>Start here</h3>
      {entries.length > 0 && (
        <div className="deps-start-row">
          <span className="faint small">Read first</span>
          <div className="chips">{entries.map((e) => <span key={e.file} title={e.reason}>{file(e.file)} <span className="faint small">leads to {e.reaches}</span></span>)}</div>
        </div>
      )}
      {path && (
        <div className="deps-start-row">
          <span className="faint small">One request's way</span>
          <div><code>{path.route}</code> <span className="deps-chain">{arrow(path.files)}</span></div>
        </div>
      )}
      {access && (
        <div className="deps-start-row">
          <span className="faint small">Routes</span>
          <div className="small">
            <b>{access.login}</b> need a login · <b>{access.optional}</b> accept one but don't need it · <b>{access.open}</b> have no login check
            <span className="faint"> (judged from the names of the checks)</span>
          </div>
        </div>
      )}
      {commands.length > 0 && (
        <div className="deps-start-row">
          <span className="faint small">How to run it</span>
          <ul className="plain small">
            {commands.map((c) => <li key={c.label}>{c.label}: <code>{c.command}</code>{c.runs && <span className="faint"> runs <code>{c.runs}</code></span>}</li>)}
          </ul>
        </div>
      )}
      {d.env.length > 0 && (
        <div className="deps-start-row">
          <span className="faint small">Settings</span>
          <div className="small">
            {!envExamples.length
              ? <>The code reads {d.env.length} environment variable{d.env.length === 1 ? "" : "s"} ({d.env.map((e) => e.name).join(", ")}), and there is no example file such as <code>.env.example</code> that lists them.</>
              : undocumented.length
                ? <>Read by the code but missing from <code>{envExamples.join(", ")}</code>: {undocumented.map((n) => <code key={n} style={{ marginRight: 6 }}>{n}</code>)}</>
                : <>Every environment variable the code reads is listed in <code>{envExamples.join(", ")}</code>.</>}
          </div>
        </div>
      )}
    </section>
  );
}
