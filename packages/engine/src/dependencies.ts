import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
import { DEFAULT_EXCLUDED_DIRS, isSensitivePath, sha256, type Store } from "@dena/core";
import { listCodeFiles, projectPaths } from "./code.ts";

/**
 * Dependencies: how a project's files, folders and packages connect, read from the import lines in
 * the code. No model is involved and nothing is stored: every file is read once per request, and the
 * parsing of each file is cached by its text, so an unchanged file is never parsed twice.
 *
 * It shows imports, not what runs: a file can import another and never call it, and code can be
 * reached at runtime in ways imports do not show (dependency injection, plugins, string lookups).
 */

/** Languages whose imports are read. Everything else is listed as "not read". */
export const IMPORT_LANGUAGES = ["TypeScript", "JavaScript", "Python"] as const;
const JS_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const RESOLVE_EXT = [...JS_EXT, ".vue", ".svelte", ".json"];
const isJs = (file: string) => JS_EXT.includes(path.extname(file).toLowerCase()) || /\.(vue|svelte)$/i.test(file);
const isPy = (file: string) => file.toLowerCase().endsWith(".py");

// ---- reading one file ----

export interface ImportSpec { spec: string; line: number; names?: string[]; typeOnly?: boolean }
export interface EnvRead { name: string; line: number }
export interface RouteDecl { method: string; path: string; line: number; middleware: string[] }
export interface FileFacts { imports: ImportSpec[]; env: EnvRead[]; routes: RouteDecl[] }

const lineAt = (text: string, index: number) => {
  let n = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) n++;
  return n;
};

const JS_IMPORT = /(?:^|[\n;])\s*(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]|(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
/** Reads by property name: the name is code. */
const ENV_DOTTED = /\b(?:process\.env|import\.meta\.env)\.([A-Za-z_]\w*)/g;
/** Reads by a quoted name: matched up to the opening quote, the name is then taken from the original text. */
const ENV_QUOTED = /\b(?:process\.env\[|import\.meta\.env\[|os\.environ\[|os\.environ\.get\(|os\.getenv\(|Deno\.env\.get\()\s*['"]/g;
/** `const { A, B: b = 1 } = process.env` */
const ENV_DESTRUCTURE = /\{([^{}]*)\}\s*=\s*(?:process\.env|import\.meta\.env)\b/g;
/** `router.get("/path", auth.required, async (req, res) => …)` and the like: a path starting with "/" and at least one handler after it. */
const ROUTE = /\b([A-Za-z_$][\w$]*)\.(get|post|put|patch|delete|all|options|head)\(\s*(['"`])(\/[^'"`\n]*)\3\s*(,[^;{]{0,300})/g;
const ROUTE_FRAMEWORKS = /from\s+['"](express|koa-router|@koa\/router|fastify|hono|restify|polka)['"]|require\(\s*['"](express|koa-router|@koa\/router|fastify|hono|restify|polka)['"]\s*\)|\bRouter\(\)/;

/**
 * The source with comments blanked out (same length, newlines kept, so positions and line numbers
 * still match). With `strings` on, the insides of strings are blanked too; template-literal text
 * is always blanked, since no import is written with backticks, but code inside `${…}` is kept.
 */
export function maskSource(text: string, py: boolean, strings: boolean): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const braces: number[] = []; // brace depth at each open `${`, to know when the template resumes
  let depth = 0;
  let i = 0;
  const n = text.length;
  const template = (start: number): number => {
    // Inside `…`: from start (after the backtick or a closing `}`) to the closing backtick or the next `${`.
    let j = start;
    for (; j < n; j++) {
      if (text[j] === "\\") { j++; continue; }
      if (text[j] === "`") { blank(start, j); return j + 1; }
      if (text[j] === "$" && text[j + 1] === "{") { blank(start, j); braces.push(depth); depth++; return j + 2; }
    }
    blank(start, n);
    return n;
  };
  while (i < n) {
    const c = text[i]!;
    if (py) {
      if (c === "#") { const e = text.indexOf("\n", i); blank(i, e === -1 ? n : e); i = e === -1 ? n : e; continue; }
      if (c === "'" || c === '"') {
        const triple = text.startsWith(c.repeat(3), i);
        const q = triple ? c.repeat(3) : c;
        let j = i + q.length;
        for (; j < n; j++) {
          if (text[j] === "\\") { j++; continue; }
          if (text.startsWith(q, j) || (!triple && text[j] === "\n")) break;
        }
        if (strings || triple) blank(i + q.length, j); // docstrings are prose
        i = j + q.length;
        continue;
      }
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") { const e = text.indexOf("\n", i); blank(i, e === -1 ? n : e); i = e === -1 ? n : e; continue; }
    if (c === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); const end = e === -1 ? n : e + 2; blank(i, end); i = end; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (; j < n && text[j] !== c && text[j] !== "\n"; j++) if (text[j] === "\\") j++;
      if (strings) blank(i + 1, j);
      i = j + 1;
      continue;
    }
    if (c === "`") { i = template(i + 1); continue; }
    if (c === "{") depth++;
    if (c === "}") {
      depth--;
      if (braces.length && braces[braces.length - 1] === depth) { braces.pop(); i = template(i + 1); continue; }
    }
    i++;
  }
  return out.join("");
}

function jsImports(text: string): ImportSpec[] {
  const out: ImportSpec[] = [];
  for (const m of text.matchAll(JS_IMPORT)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (!spec) continue;
    const start = m.index! + (m[0].length - m[0].replace(/^[\n;]/, "").trimStart().length);
    out.push({ spec, line: lineAt(text, start), ...(/^\s*[\n;]?\s*(import|export)\s+type\s/.test(m[0]) ? { typeOnly: true } : {}) });
  }
  return out;
}

function pyImports(text: string): ImportSpec[] {
  const out: ImportSpec[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    let m = /^\s*from\s+(\.*[\w.]*)\s+import\s+\(?\s*([^#]*)/.exec(l);
    if (m) {
      let names = m[2]!;
      // `from x import (a,\n b)`: read on to the closing bracket.
      if (/^\s*from\s+\S+\s+import\s*\(/.test(l)) for (let j = i + 1; !names.includes(")") && j < lines.length; j++) names += ` ${lines[j]}`;
      out.push({ spec: m[1]!, line: i + 1, names: names.replace(/[()\\]/g, " ").split(",").map((n) => n.trim().split(/\s+/)[0]!).filter((n) => /^\w+$/.test(n)) });
      continue;
    }
    m = /^\s*import\s+([\w., ]+?)(?:\s*#.*)?$/.exec(l);
    if (m) for (const part of m[1]!.split(",")) {
      const name = part.trim().split(/\s+/)[0];
      if (name && /^[\w.]+$/.test(name)) out.push({ spec: name, line: i + 1 });
    }
  }
  return out;
}

const factsCache = new Map<string, { hash: string; facts: FileFacts }>();

/** Imports, environment variables and route declarations in one file. Cached by the file's text. */
export function fileFacts(file: string, text: string): FileFacts {
  const hash = sha256(text);
  const hit = factsCache.get(file);
  if (hit?.hash === hash) return hit.facts;
  const py = isPy(file), js = isJs(file);
  const noComments = py || js ? maskSource(text, py, false) : text;
  const codeOnly = py || js ? maskSource(text, py, true) : text;
  const imports = py ? pyImports(noComments) : js ? jsImports(noComments) : [];
  const env: EnvRead[] = [];
  if (py || js) {
    for (const m of codeOnly.matchAll(ENV_DOTTED)) env.push({ name: m[1]!, line: lineAt(text, m.index!) });
    for (const m of codeOnly.matchAll(ENV_QUOTED)) {
      const name = /^[A-Za-z_]\w*(?=['"])/.exec(text.slice(m.index! + m[0].length))?.[0];
      if (name) env.push({ name, line: lineAt(text, m.index!) });
    }
    for (const m of codeOnly.matchAll(ENV_DESTRUCTURE))
      for (const part of m[1]!.split(",")) {
        const name = part.trim().split(/[:=\s]/)[0];
        if (name && /^[A-Za-z_]\w*$/.test(name)) env.push({ name, line: lineAt(text, m.index!) });
      }
  }
  const routes: RouteDecl[] = [];
  if (js && ROUTE_FRAMEWORKS.test(noComments))
    for (const m of noComments.matchAll(ROUTE)) {
      // Arguments between the path and the handler: `auth.required` in router.get("/x", auth.required, async (req, res) => …).
      let rest = (m[5] ?? "").slice(1);
      const cut = rest.search(/\basync\b|\bfunction\b|\(/);
      if (cut !== -1) rest = rest.slice(0, cut);
      const args = rest.split(",").map((s) => s.trim()).filter(Boolean);
      const middleware = (cut === -1 ? args.slice(0, -1) : args).filter((s) => /^[A-Za-z_$][\w$.]*$/.test(s));
      routes.push({ method: m[2]!.toUpperCase(), path: m[4]!, line: lineAt(text, m.index!), middleware });
    }
  env.sort((a, b) => a.line - b.line);
  const facts = { imports, env, routes };
  factsCache.set(file, { hash, facts });
  return facts;
}

// ---- project configuration: aliases and workspace packages ----

export interface Alias { pattern: string; targets: string[]; config: string }
interface TsConfigScope { dir: string; config: string; baseUrl: string | null; paths: Alias[] }
export interface WorkspacePackage { name: string; dir: string; entry: string | null }
export interface DeclaredPackages { dependencies: Set<string>; devDependencies: Set<string> }

function readJsonc(abs: string): any {
  try {
    const r = ts.parseConfigFileTextToJson(abs, fs.readFileSync(abs, "utf8"));
    return r.error ? null : r.config;
  } catch {
    return null;
  }
}

/** compilerOptions with `extends` followed (relative paths only, a few levels), with baseUrl made project-relative. */
function loadTsConfig(root: string, rel: string, depth = 0): { baseUrl: string | null; paths: Record<string, string[]> | null; pathsBase: string } | null {
  const json = readJsonc(path.join(root, rel));
  if (!json) return null;
  const dir = path.posix.dirname(rel);
  let inherited: ReturnType<typeof loadTsConfig> = null;
  const ext = typeof json.extends === "string" ? [json.extends] : Array.isArray(json.extends) ? json.extends : [];
  for (const e of ext)
    if (typeof e === "string" && e.startsWith(".") && depth < 4) {
      const target = path.posix.normalize(path.posix.join(dir, e.endsWith(".json") ? e : `${e}.json`));
      if (!target.startsWith("..")) inherited = loadTsConfig(root, target, depth + 1) ?? inherited;
    }
  const co = json.compilerOptions ?? {};
  const baseUrl = typeof co.baseUrl === "string" ? path.posix.normalize(path.posix.join(dir, co.baseUrl)) : inherited?.baseUrl ?? null;
  const paths = co.paths && typeof co.paths === "object" ? co.paths : inherited?.paths ?? null;
  // Paths resolve against baseUrl when there is one, else against the config that declared them.
  const pathsBase = co.paths ? (typeof co.baseUrl === "string" ? baseUrl! : dir) : inherited?.pathsBase ?? baseUrl ?? dir;
  return { baseUrl, paths, pathsBase };
}

export interface PackageScript { package: string; dir: string; name: string; command: string }
export interface EnvExample { file: string; names: string[] }
export interface ProjectConfig {
  scopes: TsConfigScope[];
  packages: WorkspacePackage[];
  declared: DeclaredPackages;
  /** package.json "scripts", the root package first. */
  scripts: PackageScript[];
  /** From the lock file next to the root package.json. */
  packageManager: "npm" | "yarn" | "pnpm" | "bun" | null;
  /** Example env files (.env.example and the like): names only, values are never kept. */
  envExamples: EnvExample[];
}

const ENV_EXAMPLE = /^(?:\.env(?:\.[\w-]+)*\.(?:example|sample|template|dist)|\.env\.defaults|example\.env|env\.example)$/i;

/** Variable names declared in an example env file. Values are skipped, never returned. */
export function envExampleNames(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m && !out.includes(m[1]!)) out.push(m[1]!);
  }
  return out;
}

const skipPath = (rel: string) => rel.split("/").some((s) => DEFAULT_EXCLUDED_DIRS.includes(s)) || isSensitivePath(rel);

export function readProjectConfig(root: string, all: string[]): ProjectConfig {
  const scopes: TsConfigScope[] = [];
  for (const rel of all) {
    const base = path.posix.basename(rel);
    if (skipPath(rel) || !/^(tsconfig|jsconfig)(\.[\w-]+)?\.json$/.test(base)) continue;
    const c = loadTsConfig(root, rel);
    if (!c || (!c.baseUrl && !c.paths)) continue;
    const norm = (p: string) => (p === "." ? "" : p.replace(/^\.\//, ""));
    scopes.push({
      dir: norm(path.posix.dirname(rel)), config: rel, baseUrl: c.baseUrl === null ? null : norm(c.baseUrl),
      paths: Object.entries(c.paths ?? {}).map(([pattern, targets]) => ({
        pattern, config: rel, targets: (Array.isArray(targets) ? targets : []).filter((t): t is string => typeof t === "string").map((t) => norm(path.posix.normalize(path.posix.join(c.pathsBase, t)))),
      })),
    });
  }
  // tsconfig.json before tsconfig.app.json etc. in the same folder; deeper folders first.
  scopes.sort((a, b) => b.dir.length - a.dir.length || Number(/\/?[tj]sconfig\.json$/.test(b.config)) - Number(/\/?[tj]sconfig\.json$/.test(a.config)));

  const packages: WorkspacePackage[] = [];
  const declared: DeclaredPackages = { dependencies: new Set(), devDependencies: new Set() };
  const scripts: PackageScript[] = [];
  for (const rel of all) {
    if (skipPath(rel) || path.posix.basename(rel) !== "package.json") continue;
    const json = readJsonc(path.join(root, rel));
    if (!json || typeof json !== "object") continue;
    for (const k of ["dependencies", "peerDependencies", "optionalDependencies"]) for (const n of Object.keys(json[k] ?? {})) declared.dependencies.add(n);
    for (const n of Object.keys(json.devDependencies ?? {})) declared.devDependencies.add(n);
    const dir = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel);
    if (json.scripts && typeof json.scripts === "object")
      for (const [name, command] of Object.entries(json.scripts))
        if (typeof command === "string") scripts.push({ package: typeof json.name === "string" ? json.name : dir || "(project root)", dir, name, command });
    if (typeof json.name !== "string" || !dir) continue; // the root package is the project itself, not something it imports
    const exp = typeof json.exports === "string" ? json.exports : json.exports?.["."];
    const entry = [typeof exp === "string" ? exp : exp?.import ?? exp?.default ?? exp?.types, json.source, json.module, json.main, json.types]
      .find((x): x is string => typeof x === "string");
    packages.push({ name: json.name, dir, entry: entry ?? null });
  }
  scripts.sort((a, b) => Number(!!a.dir) - Number(!!b.dir) || a.dir.localeCompare(b.dir));
  const has = (f: string) => all.includes(f);
  const packageManager = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : has("package-lock.json") || has("package.json") ? "npm" : null;
  const envExamples: EnvExample[] = [];
  for (const rel of all) {
    if (rel.split("/").some((s) => DEFAULT_EXCLUDED_DIRS.includes(s)) || !ENV_EXAMPLE.test(path.posix.basename(rel))) continue;
    try {
      envExamples.push({ file: rel, names: envExampleNames(fs.readFileSync(path.join(root, rel), "utf8")) });
    } catch {
      // unreadable: skipped
    }
  }
  return { scopes, packages, declared, scripts, packageManager, envExamples };
}

// ---- resolving ----

const NODE_BUILTINS = new Set(builtinModules.filter((m) => !m.startsWith("_")));
/** Common standard-library modules, so `import os` is not listed as a third-party package. */
const PY_STDLIB = new Set(("abc argparse array ast asyncio base64 bisect builtins calendar collections concurrent contextlib copy csv ctypes dataclasses datetime decimal difflib "
  + "email enum errno fnmatch fractions functools gc getpass glob gzip hashlib heapq hmac html http importlib inspect io ipaddress itertools json logging math mimetypes "
  + "multiprocessing operator os pathlib pickle platform pprint queue random re secrets select shlex shutil signal socket sqlite3 ssl stat statistics string struct "
  + "subprocess sys tempfile textwrap threading time timeit tkinter traceback types typing unittest urllib uuid warnings weakref xml zipfile zlib __future__").split(" "));

export type ImportTarget =
  | { kind: "file"; file: string; via?: string }
  | { kind: "package"; name: string; builtin: boolean }
  | { kind: "unresolved"; reason: string };

/** The package an import names: "@scope/name" or "name", without a sub-path. */
export const packageName = (spec: string) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!);

export class Resolver {
  constructor(private files: Set<string>, private config: ProjectConfig) {}

  private tryJs(base: string): string | null {
    const b = base.replace(/^\.\//, "").replace(/\/$/, "");
    const stem = b.replace(/\.(js|mjs|cjs|jsx)$/, "");
    const cands = [b, ...RESOLVE_EXT.map((e) => `${b}${e}`), ...[".ts", ".tsx", ".mts", ".cts"].map((e) => `${stem}${e}`), ...JS_EXT.map((e) => `${b}/index${e}`)];
    for (const c of cands) if (this.files.has(c)) return c;
    return null;
  }

  private tryPy(base: string): string | null {
    for (const c of [`${base}.py`, `${base}/__init__.py`]) if (this.files.has(c.replace(/^\//, ""))) return c.replace(/^\//, "");
    return null;
  }

  private scopeFor(from: string): TsConfigScope[] {
    return this.config.scopes.filter((s) => !s.dir || from.startsWith(`${s.dir}/`));
  }

  resolve(from: string, spec: string, names?: string[]): ImportTarget[] {
    if (isPy(from)) return this.resolvePy(from, spec, names);
    const dir = path.posix.dirname(from);
    if (spec.startsWith(".") || spec.startsWith("/")) {
      const target = path.posix.normalize(spec.startsWith("/") ? spec.slice(1) : path.posix.join(dir === "." ? "" : dir, spec));
      const f = target.startsWith("..") ? null : this.tryJs(target);
      return [f ? { kind: "file", file: f } : { kind: "unresolved", reason: "no matching file in the project" }];
    }
    if (spec.startsWith("node:") || NODE_BUILTINS.has(spec) || NODE_BUILTINS.has(spec.split("/")[0]!)) return [{ kind: "package", name: spec.startsWith("node:") ? spec : `node:${spec.split("/")[0]}`, builtin: true }];
    // tsconfig / jsconfig "paths", then baseUrl, from the nearest config that has them.
    for (const scope of this.scopeFor(from)) {
      for (const a of scope.paths) {
        const star = a.pattern.indexOf("*");
        const matched = star === -1 ? (spec === a.pattern ? "" : null)
          : spec.startsWith(a.pattern.slice(0, star)) && spec.endsWith(a.pattern.slice(star + 1)) && spec.length >= a.pattern.length - 1
            ? spec.slice(star, spec.length - (a.pattern.length - star - 1)) : null;
        if (matched === null) continue;
        for (const t of a.targets) {
          const f = this.tryJs(t.replace("*", matched));
          if (f) return [{ kind: "file", file: f, via: `${a.pattern} (${a.config})` }];
        }
        return [{ kind: "unresolved", reason: `matches the alias ${a.pattern} in ${a.config}, but no file was found` }];
      }
      if (scope.baseUrl !== null) {
        const f = this.tryJs(scope.baseUrl ? `${scope.baseUrl}/${spec}` : spec);
        if (f) return [{ kind: "file", file: f, via: `baseUrl (${scope.config})` }];
      }
    }
    // A package in this repository (npm, yarn or pnpm workspaces).
    const name = packageName(spec);
    const local = this.config.packages.find((p) => p.name === name);
    if (local) {
      const sub = spec.slice(name.length).replace(/^\//, "");
      const cands = sub ? [`${local.dir}/${sub}`, `${local.dir}/src/${sub}`] : [local.entry ? path.posix.normalize(`${local.dir}/${local.entry}`) : null, `${local.dir}/src/index`, `${local.dir}/index`];
      for (const c of cands) {
        const f = c && this.tryJs(c);
        if (f) return [{ kind: "file", file: f, via: `workspace package ${name}` }];
      }
      return [{ kind: "unresolved", reason: `workspace package ${name} found in ${local.dir}, but not the file it points to` }];
    }
    return [{ kind: "package", name, builtin: false }];
  }

  private resolvePy(from: string, spec: string, names?: string[]): ImportTarget[] {
    const dots = /^\.*/.exec(spec)![0].length;
    const modPath = spec.slice(dots).replace(/\./g, "/");
    const bases: string[] = [];
    if (dots) {
      let dir = path.posix.dirname(from);
      for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
      bases.push(dir === "." ? "" : dir);
    } else {
      // Absolute imports: from the project root, and from each folder above the importing file (src layouts).
      const parts = path.posix.dirname(from).split("/").filter((p) => p !== ".");
      for (let i = 0; i <= parts.length; i++) bases.push(parts.slice(0, i).join("/"));
    }
    for (const b of bases) {
      const base = [b, modPath].filter(Boolean).join("/");
      const out: ImportTarget[] = [];
      // `from pkg import module` may name modules as well as functions.
      for (const n of names ?? []) {
        const f = this.tryPy([base, n].filter(Boolean).join("/"));
        if (f) out.push({ kind: "file", file: f });
      }
      if (out.length) return out; // `from . import views` points at views.py, not the package's __init__.py
      const f = base ? this.tryPy(base) : null;
      if (f) return [{ kind: "file", file: f }];
    }
    if (dots) return [{ kind: "unresolved", reason: "no matching module in the project" }];
    const top = spec.split(".")[0]!;
    return [{ kind: "package", name: top, builtin: PY_STDLIB.has(top) }];
  }
}

// ---- the graph ----

export interface GraphFile { path: string; language: string; read: boolean }
export interface GraphEdge { from: string; to: string; line: number; via?: string; /** `import type`: needed to compile, gone at runtime. */ typeOnly?: boolean }
export interface DependencyGraph {
  files: GraphFile[];
  edges: GraphEdge[];
  packages: { from: string; name: string; builtin: boolean; line: number }[];
  unresolved: { from: string; spec: string; line: number; reason: string }[];
  env: { file: string; name: string; line: number }[];
  routes: (RouteDecl & { file: string })[];
  config: ProjectConfig;
}

/** One pass over the project: each code file is read once and its imports resolved against the file list. */
export function dependencyGraph(store: Store, projectId: string): DependencyGraph {
  const root = store.getProject(projectId)!.rootPath;
  const list = listCodeFiles(store, projectId);
  const config = readProjectConfig(root, projectPaths(root));
  const resolver = new Resolver(new Set(list.map((f) => f.path)), config);
  const g: DependencyGraph = { files: [], edges: [], packages: [], unresolved: [], env: [], routes: [], config };
  for (const f of list) {
    const read = isJs(f.path) || isPy(f.path);
    g.files.push({ path: f.path, language: f.language, read });
    if (!read) continue;
    let text: string;
    try {
      text = fs.readFileSync(path.join(root, f.path), "utf8");
    } catch {
      continue;
    }
    const facts = fileFacts(f.path, text);
    const seen = new Set<string>();
    // Value imports first, so a file imported both ways counts as a runtime import.
    for (const imp of [...facts.imports].sort((a, b) => Number(!!a.typeOnly) - Number(!!b.typeOnly)))
      for (const t of resolver.resolve(f.path, imp.spec, imp.names)) {
        const key = t.kind === "file" ? `f:${t.file}` : t.kind === "package" ? `p:${t.name}` : `u:${imp.spec}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (t.kind === "file") {
          if (t.file !== f.path) g.edges.push({ from: f.path, to: t.file, line: imp.line, ...(t.via ? { via: t.via } : {}), ...(imp.typeOnly ? { typeOnly: true } : {}) });
        } else if (t.kind === "package") g.packages.push({ from: f.path, name: t.name, builtin: t.builtin, line: imp.line });
        else g.unresolved.push({ from: f.path, spec: imp.spec, line: imp.line, reason: t.reason });
      }
    for (const e of facts.env) g.env.push({ file: f.path, ...e });
    for (const r of facts.routes) g.routes.push({ file: f.path, ...r });
  }
  return g;
}

// ---- the page ----

export const folderOf = (file: string) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "(project root)");

export interface FolderDeps {
  dir: string;
  files: number;
  dependsOn: { dir: string; links: { from: string; to: string }[] }[];
  usedBy: { dir: string; links: { from: string; to: string }[] }[];
  packages: string[];
}
export interface RouteChain {
  file: string;
  routes: RouteDecl[];
  /** Files that import this one, up to a file nothing imports (usually the app's entry). */
  mountedBy: string[];
  /** Import paths from this file into the code it uses, e.g. [controller, service, prisma client]. */
  chains: string[][];
}
export interface DependenciesPage {
  files: number;
  readFiles: number;
  notRead: { language: string; files: number }[];
  edges: number;
  folders: FolderDeps[];
  mostUsed: { file: string; importedBy: string[] }[];
  packages: { name: string; builtin: boolean; declared: "dependencies" | "devDependencies" | null; files: string[] }[];
  /** documented: listed in an example env file; null when the project has none. */
  env: { name: string; uses: { file: string; line: number }[]; documented: boolean | null }[];
  routes: RouteChain[];
  start: StartHere;
  setup: Setup;
  unresolved: { from: string; spec: string; line: number; reason: string }[];
  aliases: { pattern: string; targets: string[]; config: string }[];
  workspacePackages: WorkspacePackage[];
  limits: string[];
}

export type RouteAccess = "login" | "optional" | "open";
export interface StartHere {
  /** Files to read first: nothing imports them, they are not tests or config, and they lead into the code. */
  entries: { file: string; reason: string; reaches: number }[];
  /** One route's way through the code, from the entry file to the last file its imports reach. */
  path: { route: string; files: string[] } | null;
  /** Routes counted by the checks in front of them, judged from middleware names. */
  access: { login: number; optional: number; open: number } | null;
}
export interface Setup {
  packageManager: string | null;
  /** The usual commands (install, dev, start, test, build) for the root package, ready to type. */
  commands: { label: string; command: string; runs: string | null }[];
  scripts: PackageScript[];
  envExamples: string[];
  /** Read by the code but not in any example env file (only when there is one). */
  undocumented: string[];
  /** In an example env file but not read by the code Dena can read. */
  unused: string[];
}

const byCountThenName = <T>(count: (x: T) => number, name: (x: T) => string) => (a: T, b: T) => count(b) - count(a) || name(a).localeCompare(name(b));

function routeChains(g: DependencyGraph): RouteChain[] {
  const out = new Map<string, RouteDecl[]>();
  for (const r of g.routes) out.set(r.file, [...(out.get(r.file) ?? []), { method: r.method, path: r.path, line: r.line, middleware: r.middleware }]);
  const imports = new Map<string, string[]>(), importers = new Map<string, string[]>();
  // Files that use outside packages (a database client, HTTP, …): chains that reach one are shown first.
  const external = new Set(g.packages.filter((p) => !p.builtin).map((p) => p.from));
  for (const e of g.edges) {
    if (!e.typeOnly) imports.set(e.from, [...(imports.get(e.from) ?? []), e.to]);
    importers.set(e.to, [...(importers.get(e.to) ?? []), e.from]);
  }
  return [...out.entries()].map(([file, routes]) => {
    // Upwards: follow the first importer until nothing imports the file (or a loop).
    const mountedBy: string[] = [];
    for (let cur = file, i = 0; i < 6; i++) {
      const up = (importers.get(cur) ?? []).filter((x) => x !== file && !mountedBy.includes(x)).sort((a, b) => (out.has(a) ? 1 : 0) - (out.has(b) ? 1 : 0) || a.localeCompare(b))[0];
      if (!up) break;
      mountedBy.unshift(up);
      cur = up;
    }
    // Downwards: every import path up to three steps, keeping only the longest ones.
    const chains: string[][] = [];
    const walk = (p: string[]) => {
      const next = (imports.get(p[p.length - 1]!) ?? []).filter((x) => !p.includes(x));
      if (!next.length || p.length >= 4) {
        if (p.length > 1) chains.push(p);
        return;
      }
      for (const n of next) walk([...p, n]);
    };
    walk([file]);
    const reachesOut = (c: string[]) => external.has(c[c.length - 1]!);
    chains.sort((a, b) => Number(reachesOut(b)) - Number(reachesOut(a)) || b.length - a.length || a.join().localeCompare(b.join()));
    return { file, routes: routes.sort((a, b) => a.line - b.line), mountedBy, chains: chains.slice(0, 12) };
  }).sort((a, b) => a.file.localeCompare(b.file));
}

/** Judged from middleware names: "auth.optional" → optional, "auth.required", "requireLogin", "jwt", "isAdmin" → login. */
export function routeAccess(middleware: string[]): RouteAccess {
  if (middleware.some((m) => /optional/i.test(m))) return "optional";
  if (middleware.some((m) => /auth|login|logged|jwt|token|protect|guard|session|passport|verify|require|admin|permission|role|authori[sz]/i.test(m))) return "login";
  return "open";
}

const NOT_AN_ENTRY = /(^|\/)(test|tests|__tests__|spec|e2e|__mocks__|fixtures?)\/|\.(test|spec|stories|d)\.[cm]?[jt]sx?$|(^|\/)[^/]*\.config\.[cm]?[jt]s$|(^|\/)(conftest|setup)\.py$/;
const ENTRY_NAME = /(^|\/)(main|index|server|app|cli|manage|wsgi|asgi|__main__)\.[\w]+$/;

/** Every file a file leads to through runtime imports. */
function reachable(from: string, imports: Map<string, string[]>): Set<string> {
  const seen = new Set<string>();
  const todo = [from];
  while (todo.length) for (const n of imports.get(todo.pop()!) ?? []) if (n !== from && !seen.has(n)) seen.add(n), todo.push(n);
  return seen;
}

function startHere(g: DependencyGraph, routes: RouteChain[]): StartHere {
  const imports = new Map<string, string[]>();
  const imported = new Set<string>();
  for (const e of g.edges) {
    imported.add(e.to);
    if (!e.typeOnly) imports.set(e.from, [...(imports.get(e.from) ?? []), e.to]);
  }
  // Files named in a package.json script, e.g. "node dist/server.js" or "ts-node src/server.ts" → src/server.ts.
  const bare = (x: string) => x.replace(/^\.\//, "").replace(/^(src|lib|app|dist|build|out)\//, "").replace(/\.[cm]?[jt]sx?$|\.py$/, "");
  const words = new Set(g.config.scripts.flatMap((s) => s.command.split(/[\s"'=]+/)).filter(Boolean).map(bare));
  const named = new Set(g.files.filter((f) => words.has(bare(f.path))).map((f) => f.path));
  const entries = g.files
    .filter((f) => f.read && !imported.has(f.path) && !NOT_AN_ENTRY.test(f.path) && (imports.get(f.path)?.length ?? 0) > 0)
    .map((f) => ({ file: f.path, reaches: reachable(f.path, imports).size, named: named.has(f.path), byName: ENTRY_NAME.test(f.path) }))
    .sort((a, b) => Number(b.named) - Number(a.named) || Number(b.byName) - Number(a.byName) || b.reaches - a.reaches || a.file.localeCompare(b.file))
    .slice(0, 6)
    .map((x) => ({ file: x.file, reaches: x.reaches,
      reason: `${x.named ? "Named in a package.json script. " : ""}Nothing imports it, and it leads to ${x.reaches} file${x.reaches === 1 ? "" : "s"}.` }));
  // The route whose way through the code is longest and reaches an outside package (often the database).
  let best: StartHere["path"] = null;
  for (const r of routes) {
    const c = r.chains[0];
    const files = [...r.mountedBy, r.file, ...(c ? c.slice(1) : [])];
    if (!best || files.length > best.files.length) best = { route: `${r.routes[0]!.method.toUpperCase()} ${r.routes[0]!.path}`, files };
  }
  const all = routes.flatMap((r) => r.routes);
  const access = all.length ? { login: 0, optional: 0, open: 0 } : null;
  for (const r of all) access![routeAccess(r.middleware)]++;
  return { entries, path: best, access };
}

const USUAL_SCRIPTS: [label: string, names: string[]][] = [["Start while developing", ["dev", "develop", "serve", "start:dev"]], ["Start", ["start"]], ["Test", ["test"]], ["Build", ["build"]]];

function setupFacts(g: DependencyGraph, envNames: string[]): Setup {
  const pm = g.config.packageManager;
  const run = (name: string) => (pm === "yarn" || pm === "pnpm" || pm === "bun" ? `${pm} ${name}` : name === "start" || name === "test" ? `npm ${name}` : `npm run ${name}`);
  const root = g.config.scripts.filter((s) => !s.dir);
  const commands: Setup["commands"] = [];
  if (pm) commands.push({ label: "Install packages", command: pm === "npm" ? "npm install" : `${pm} install`, runs: null });
  for (const [label, names] of USUAL_SCRIPTS) {
    const s = names.map((n) => root.find((x) => x.name === n)).find(Boolean);
    if (s && !commands.some((c) => c.runs === s.command)) commands.push({ label, command: run(s.name), runs: s.command });
  }
  const examples = g.config.envExamples;
  const documented = new Set(examples.flatMap((e) => e.names));
  return {
    packageManager: pm, commands, scripts: g.config.scripts, envExamples: examples.map((e) => e.file),
    undocumented: examples.length ? envNames.filter((n) => !documented.has(n)) : [],
    unused: [...documented].filter((n) => !envNames.includes(n)).sort(),
  };
}

/** Who depends on a file: the files importing it, and the files that reach it through those. */
export function fileDependents(g: DependencyGraph, file: string): { direct: string[]; indirect: string[] } {
  const importers = new Map<string, Set<string>>();
  for (const e of g.edges) importers.set(e.to, (importers.get(e.to) ?? new Set()).add(e.from));
  const direct = [...(importers.get(file) ?? [])].sort();
  const seen = new Set([file, ...direct]);
  const todo = [...direct];
  const indirect: string[] = [];
  while (todo.length)
    for (const n of importers.get(todo.pop()!) ?? []) if (!seen.has(n)) seen.add(n), indirect.push(n), todo.push(n);
  return { direct, indirect: indirect.sort() };
}

export function dependenciesPage(store: Store, projectId: string): DependenciesPage {
  const g = dependencyGraph(store, projectId);
  const folders = new Map<string, FolderDeps>();
  const folder = (dir: string) => {
    let f = folders.get(dir);
    if (!f) folders.set(dir, (f = { dir, files: 0, dependsOn: [], usedBy: [], packages: [] }));
    return f;
  };
  for (const f of g.files) folder(folderOf(f.path)).files++;
  const add = (list: FolderDeps["dependsOn"], dir: string, link: { from: string; to: string }) => {
    const hit = list.find((x) => x.dir === dir);
    if (hit) hit.links.push(link);
    else list.push({ dir, links: [link] });
  };
  for (const e of g.edges) {
    const a = folderOf(e.from), b = folderOf(e.to);
    if (a === b) continue;
    add(folder(a).dependsOn, b, { from: e.from, to: e.to });
    add(folder(b).usedBy, a, { from: e.from, to: e.to });
  }
  for (const p of g.packages) if (!p.builtin) {
    const f = folder(folderOf(p.from));
    if (!f.packages.includes(p.name)) f.packages.push(p.name);
  }
  for (const f of folders.values()) {
    f.dependsOn.sort(byCountThenName((x) => x.links.length, (x) => x.dir));
    f.usedBy.sort(byCountThenName((x) => x.links.length, (x) => x.dir));
    f.packages.sort();
  }

  const importedBy = new Map<string, Set<string>>();
  for (const e of g.edges) importedBy.set(e.to, (importedBy.get(e.to) ?? new Set()).add(e.from));
  const mostUsed = [...importedBy.entries()].map(([file, s]) => ({ file, importedBy: [...s].sort() }))
    .filter((x) => x.importedBy.length > 1).sort(byCountThenName((x) => x.importedBy.length, (x) => x.file)).slice(0, 15);

  const pk = new Map<string, { builtin: boolean; files: Set<string> }>();
  for (const p of g.packages) {
    const hit = pk.get(p.name) ?? { builtin: p.builtin, files: new Set<string>() };
    hit.files.add(p.from);
    pk.set(p.name, hit);
  }
  const packages = [...pk.entries()].map(([name, v]) => ({
    name, builtin: v.builtin, files: [...v.files].sort(),
    declared: v.builtin ? null : g.config.declared.dependencies.has(name) ? "dependencies" as const : g.config.declared.devDependencies.has(name) ? "devDependencies" as const : null,
  })).sort((a, b) => Number(a.builtin) - Number(b.builtin) || b.files.length - a.files.length || a.name.localeCompare(b.name));

  const envMap = new Map<string, { file: string; line: number }[]>();
  for (const e of g.env) {
    const uses = envMap.get(e.name) ?? [];
    if (!uses.some((u) => u.file === e.file && u.line === e.line)) uses.push({ file: e.file, line: e.line });
    envMap.set(e.name, uses);
  }
  const setup = setupFacts(g, [...envMap.keys()].sort());
  const env = [...envMap.entries()].map(([name, uses]) => ({ name, uses, documented: g.config.envExamples.length ? !setup.undocumented.includes(name) : null }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const notRead = new Map<string, number>();
  for (const f of g.files) if (!f.read) notRead.set(f.language, (notRead.get(f.language) ?? 0) + 1);
  const readFiles = g.files.filter((f) => f.read).length;
  const routes = routeChains(g);

  return {
    files: g.files.length, readFiles, edges: g.edges.length,
    notRead: [...notRead.entries()].map(([language, files]) => ({ language, files })).sort((a, b) => b.files - a.files),
    folders: [...folders.values()].sort((a, b) => a.dir.localeCompare(b.dir)),
    mostUsed, packages, env, routes, start: startHere(g, routes), setup, unresolved: g.unresolved,
    aliases: g.config.scopes.flatMap((s) => s.paths.map((a) => ({ pattern: a.pattern, targets: a.targets, config: a.config }))),
    workspacePackages: g.config.packages,
    limits: dependencyLimits(),
  };
}

/** What this page can and cannot show. Shown on the page and in the export. */
export function dependencyLimits(): string[] {
  return [
    `Imports are read for ${IMPORT_LANGUAGES.join(", ")} (import, export … from, require, import() and Python import lines). Other languages' files are counted but their imports are not read.`,
    "This shows which files import which, not what calls what at runtime. A file can import another and never use it, and code can be reached in ways imports do not show (dependency injection, plugins, names built from strings).",
    "Local imports are matched to files through relative paths, tsconfig/jsconfig \"paths\" and baseUrl, and packages that live in this repository (workspaces). Imports that could not be matched are listed as unresolved, not guessed.",
    "Environment variables are found where the code reads them by name (process.env.X, import.meta.env.X, os.environ / os.getenv). Names built at runtime are missed. Values are never read; .env files are not opened.",
    "Route chains are read from Express-style route lines (router.get(\"/path\", …)) and the imports of the file that declares them, so they show where a request can go, not every step it takes.",
    "Whether a route needs a login is judged from the names of the checks in front of it (auth.required, requireLogin, jwt …). A check with an unusual name counts as open, and a check applied to a whole router is not seen.",
    "Starting files are files nothing imports that lead into the code; scripts and tools can look the same. Commands come from package.json scripts; other build tools (Makefile, Python tools) are not read.",
    "Excluded and sensitive files are left out, as everywhere in Dena.",
  ];
}

/** The page as Markdown, for the guide export. Lists are capped so a big project stays readable. */
export function renderDependenciesMarkdown(d: DependenciesPage): string[] {
  const out: string[] = [];
  const code = (s: string) => `\`${s}\``;
  const files = (xs: string[], n = 6) => xs.slice(0, n).map(code).join(", ") + (xs.length > n ? ` and ${xs.length - n} more` : "");
  out.push(`Read from the import lines of ${d.readFiles} of ${d.files} code files, without AI: ${d.edges} imports between files.${d.notRead.length ? ` Imports not read for: ${d.notRead.map((x) => `${x.language} (${x.files})`).join(", ")}.` : ""}`);
  const st = d.start, su = d.setup;
  if (st.entries.length || st.path || su.commands.length) {
    out.push("", "### Start here", "");
    if (st.entries.length) out.push(`Read first: ${st.entries.map((e) => `${code(e.file)} (leads to ${e.reaches} files)`).join(", ")}.`, "");
    if (st.path) out.push(`One request's way through the code, for ${code(st.path.route)}: ${st.path.files.map(code).join(" → ")}.`, "");
    if (st.access) out.push(`Routes: ${st.access.login} need a login, ${st.access.optional} accept one but do not need it, ${st.access.open} have no login check (judged from the names of their checks).`, "");
    if (su.commands.length) {
      out.push("How to run it:", "");
      for (const c of su.commands) out.push(`- ${c.label}: ${code(c.command)}${c.runs ? ` (runs ${code(c.runs)})` : ""}`);
      out.push("");
    }
    if (d.env.length) out.push(su.envExamples.length
      ? su.undocumented.length ? `Not in ${su.envExamples.map(code).join(", ")} but read by the code: ${su.undocumented.map(code).join(", ")}.` : `Every environment variable the code reads is listed in ${su.envExamples.map(code).join(", ")}.`
      : `There is no example env file (such as .env.example), so the ${d.env.length} environment variable${d.env.length === 1 ? "" : "s"} the code reads are not written down for a newcomer.`);
  }
  out.push("", "**What this can and cannot show**", "", ...d.limits.map((l) => `- ${l}`));
  const linked = d.folders.filter((f) => f.dependsOn.length || f.usedBy.length);
  if (linked.length) {
    out.push("", "### Folders", "");
    for (const f of linked) {
      const parts = [f.dependsOn.length && `uses ${f.dependsOn.slice(0, 8).map((x) => `${code(x.dir)} (${x.links.length})`).join(", ")}${f.dependsOn.length > 8 ? ` and ${f.dependsOn.length - 8} more` : ""}`,
        f.usedBy.length && `used by ${f.usedBy.slice(0, 8).map((x) => `${code(x.dir)} (${x.links.length})`).join(", ")}${f.usedBy.length > 8 ? ` and ${f.usedBy.length - 8} more` : ""}`].filter(Boolean);
      out.push(`- ${code(f.dir)} — ${parts.join("; ")}`);
    }
  }
  if (d.mostUsed.length) {
    out.push("", "### Most-used files", "");
    for (const m of d.mostUsed) out.push(`- ${code(m.file)} — imported by ${m.importedBy.length} files: ${files(m.importedBy, 4)}`);
  }
  const ext = d.packages.filter((p) => !p.builtin);
  if (ext.length) {
    out.push("", "### Packages", "");
    for (const p of ext.slice(0, 60)) out.push(`- ${code(p.name)}${p.declared === "devDependencies" ? " *(dev)*" : p.declared ? "" : " *(not in any package.json)*"} — ${files(p.files, 4)}`);
    if (ext.length > 60) out.push(`- …and ${ext.length - 60} more`);
  }
  const builtin = d.packages.filter((p) => p.builtin);
  if (builtin.length) out.push("", `Built into the language: ${builtin.map((p) => code(p.name)).join(", ")}.`);
  if (d.env.length) {
    out.push("", "### Environment variables", "", "Names the code reads. Values are not read.", "");
    for (const e of d.env) out.push(`- ${code(e.name)}${e.documented === false ? " *(not in the example env file)*" : ""} — ${e.uses.slice(0, 5).map((u) => code(`${u.file}:${u.line}`)).join(", ")}${e.uses.length > 5 ? ` and ${e.uses.length - 5} more` : ""}`);
  }
  if (su.unused.length) out.push("", `In the example env file but not read by the code Dena reads: ${su.unused.map(code).join(", ")}.`);
  if (d.routes.length) {
    out.push("", "### Routes", "");
    out.push("Routes declared in each file, the files that lead to it, and where its imports lead. Read from imports, not from running the app.");
    for (const r of d.routes) {
      out.push("", `#### ${code(r.file)}`, "");
      if (r.mountedBy.length) out.push(`Reached through ${[...r.mountedBy, r.file].map(code).join(" → ")}.`, "");
      for (const x of r.routes) out.push(`- ${x.method} ${code(x.path)} (line ${x.line})${x.middleware.length ? ` with ${x.middleware.map(code).join(", ")}` : ""}`);
      if (r.chains.length) out.push("", "Imports lead to:", "", ...r.chains.slice(0, 6).map((c) => `- ${c.slice(1).map(code).join(" → ")}`));
    }
  }
  if (su.scripts.length) {
    out.push("", "### Commands", "", "From the scripts in package.json.", "");
    for (const x of su.scripts.slice(0, 60)) out.push(`- ${x.dir ? `${code(x.package)} ` : ""}${code(x.name)}: ${code(x.command)}`);
    if (su.scripts.length > 60) out.push(`- …and ${su.scripts.length - 60} more`);
  }
  if (d.unresolved.length) {
    out.push("", "### Unresolved imports", "", "Imports Dena could not match to a file or a package. They are listed, not guessed.", "");
    for (const u of d.unresolved.slice(0, 40)) out.push(`- ${code(`${u.from}:${u.line}`)} imports ${code(u.spec)} — ${u.reason}`);
    if (d.unresolved.length > 40) out.push(`- …and ${d.unresolved.length - 40} more`);
  }
  return out;
}
