import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "@dena/core";
import { dependenciesPage, dependencyGraph, envExampleNames, exportGuideHtml, exportGuideMarkdown, fileFacts, fileLinks, maskSource, routeAccess } from "../src/index.ts";

let home: string;
let root: string;
let store: Store;
let pid: string;

const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "dena-deps-"));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "dena-deps-root-"));
  store = new Store(home);
  pid = store.createProject("p", root).id;
});
afterEach(() => {
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

const edges = () => dependencyGraph(store, pid).edges.map((e) => `${e.from} -> ${e.to}${e.via ? ` [${e.via}]` : ""}`).sort();

describe("import resolution", () => {
  it("follows tsconfig paths and baseUrl, through extends, scoped to the config's folder", () => {
    write("tsconfig.base.json", `{ // comments are allowed\n "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"], "~config": ["src/config/index.ts"] } } }`);
    write("tsconfig.json", `{ "extends": "./tsconfig.base.json" }`);
    write("src/lib/db.ts", "export const db = 1;\n");
    write("src/config/index.ts", "export const c = 1;\n");
    write("src/app/page.tsx", `import { db } from "@/lib/db";\nimport c from "~config";\nimport x from "src/lib/db";\nimport missing from "@/lib/nope";\n`);
    // A second app with its own jsconfig: its "@/*" means its own folder, not the root's.
    write("web/jsconfig.json", `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./*"] } } }`);
    write("web/util.js", "export const u = 1;\n");
    write("web/index.js", `import { u } from "@/util";\n`);
    expect(edges()).toEqual([
      "src/app/page.tsx -> src/config/index.ts [~config (tsconfig.json)]",
      "src/app/page.tsx -> src/lib/db.ts [@/* (tsconfig.json)]", // also imported through baseUrl: one edge per pair of files
      "web/index.js -> web/util.js [@/* (web/jsconfig.json)]",
    ]);
    const d = dependenciesPage(store, pid);
    expect(d.unresolved).toEqual([expect.objectContaining({ from: "src/app/page.tsx", spec: "@/lib/nope", line: 4, reason: expect.stringContaining("alias @/*") })]);
    expect(d.aliases).toContainEqual({ pattern: "@/*", targets: ["src/*"], config: "tsconfig.json" });
    expect(d.aliases).toContainEqual({ pattern: "@/*", targets: ["web/*"], config: "web/jsconfig.json" });
    expect(d.packages).toEqual([]); // aliases are not mistaken for npm packages
  });

  it("resolves workspace packages to their files, entry and sub-paths", () => {
    write("package.json", JSON.stringify({ name: "mono", workspaces: ["packages/*"], devDependencies: { vitest: "1" } }));
    write("packages/core/package.json", JSON.stringify({ name: "@acme/core", exports: { ".": "./src/index.ts" }, dependencies: { zod: "3" } }));
    write("packages/core/src/index.ts", `import { z } from "zod";\nexport const core = 1;\n`);
    write("packages/core/src/util.ts", "export const util = 1;\n");
    write("packages/web/package.json", JSON.stringify({ name: "@acme/web" }));
    write("packages/web/src/main.ts", `import { core } from "@acme/core";\nimport { util } from "@acme/core/util";\nimport fs from "node:fs";\nimport path from "path";\nimport { it } from "vitest";\nimport chalk from "chalk";\n`);
    expect(edges()).toEqual([
      "packages/web/src/main.ts -> packages/core/src/index.ts [workspace package @acme/core]",
      "packages/web/src/main.ts -> packages/core/src/util.ts [workspace package @acme/core]",
    ]);
    const d = dependenciesPage(store, pid);
    expect(d.workspacePackages.map((p) => p.name).sort()).toEqual(["@acme/core", "@acme/web"]);
    const pk = Object.fromEntries(d.packages.map((p) => [p.name, p]));
    expect(pk.zod).toMatchObject({ builtin: false, declared: "dependencies", files: ["packages/core/src/index.ts"] });
    expect(pk.vitest).toMatchObject({ declared: "devDependencies" });
    expect(pk.chalk).toMatchObject({ declared: null }); // imported but not declared anywhere
    expect(pk["node:fs"]).toMatchObject({ builtin: true });
    expect(pk["node:path"]).toMatchObject({ builtin: true });
    expect(d.folders.find((f) => f.dir === "packages/web/src")!.dependsOn).toEqual([{ dir: "packages/core/src", links: expect.arrayContaining([{ from: "packages/web/src/main.ts", to: "packages/core/src/util.ts" }]) }]);
  });

  it("reads relative, require, dynamic and re-export imports, and Python imports", () => {
    write("src/a.ts", `export * from "./b";\nconst c = require("./c.js");\nconst d = await import("./d");\nimport "./side";\n`);
    for (const f of ["b.ts", "c.ts", "d/index.ts", "side.ts"]) write(`src/${f}`, "export {};\n");
    write("app/__init__.py", "");
    write("app/models.py", "x = 1\n");
    write("app/views.py", "from . import models\nfrom .models import x\nimport os, requests\n");
    write("main.py", "from app.views import *\nimport app.models\n");
    expect(edges()).toEqual([
      "app/views.py -> app/models.py",
      "main.py -> app/models.py",
      "main.py -> app/views.py",
      "src/a.ts -> src/b.ts", "src/a.ts -> src/c.ts", "src/a.ts -> src/d/index.ts", "src/a.ts -> src/side.ts",
    ]);
    const pk = dependenciesPage(store, pid).packages;
    expect(pk.find((p) => p.name === "requests")).toMatchObject({ builtin: false });
    expect(pk.find((p) => p.name === "os")).toMatchObject({ builtin: true });
  });

  it("ignores imports in comments and in template text", () => {
    write("src/a.ts", "// import x from './gone'\n/* require('./gone2') */\nconst sample = `import y from \"./gone3\"`;\nimport { b } from './b';\n");
    write("src/b.ts", "export const b = 1;\n");
    const d = dependenciesPage(store, pid);
    expect(edges()).toEqual(["src/a.ts -> src/b.ts"]);
    expect(d.unresolved).toEqual([]);
  });
});

describe("environment variables", () => {
  it("finds names read in code, with their lines, but not in comments or strings", () => {
    write("src/config.ts", [
      "const port = process.env.PORT ?? 3000;",
      "const key = process.env['API_KEY'];",
      "const url = import.meta.env.VITE_URL;",
      "const { DB_HOST, DB_PORT: dbPort = 5432 } = process.env;",
      "// process.env.IN_A_COMMENT",
      "const help = \"set process.env.IN_A_STRING\";",
      "const banner = `listening on ${process.env.HOST}`;",
    ].join("\n"));
    write("app.py", "import os\nkey = os.environ['SECRET_KEY']\ndebug = os.getenv(\"DEBUG\", \"0\")\nmode = os.environ.get('MODE')\n# os.getenv('NOPE')\n");
    write(".env", "PORT=1\nSHOULD_NOT_APPEAR=1\n");
    const env = Object.fromEntries(dependenciesPage(store, pid).env.map((e) => [e.name, e.uses]));
    expect(Object.keys(env).sort()).toEqual(["API_KEY", "DB_HOST", "DB_PORT", "DEBUG", "HOST", "MODE", "PORT", "SECRET_KEY", "VITE_URL"]);
    expect(env.PORT).toEqual([{ file: "src/config.ts", line: 1 }]);
    expect(env.HOST).toEqual([{ file: "src/config.ts", line: 7 }]);
    expect(env.SECRET_KEY).toEqual([{ file: "app.py", line: 2 }]);
  });

  it("masks comments and strings without moving anything", () => {
    const src = "a // b\n'c' /* d\ne */ `f ${g} h`";
    const m = maskSource(src, false, true);
    expect(m.length).toBe(src.length);
    expect(m.split("\n").length).toBe(3);
    expect(m).toContain("${g}");
    expect(m).not.toMatch(/[bcdefh]/);
  });
});

describe("routes and the graph", () => {
  beforeEach(() => {
    write("package.json", JSON.stringify({ dependencies: { express: "4", "@prisma/client": "5" } }));
    write("src/main.ts", `import express from "express";\nimport routes from "./routes";\nconst app = express();\napp.use(routes);\napp.listen(process.env.PORT);\n`);
    write("src/routes.ts", `import { Router } from "express";\nimport articles from "./article/article.controller";\nexport default Router().use("/api", articles);\n`);
    write("src/article/article.controller.ts", [
      `import { Router } from "express";`,
      `import auth from "../auth/auth";`,
      `import { list, create } from "./article.service";`,
      `import type { Article } from "./article.model";`,
      `const router = Router();`,
      `router.get("/articles", auth.optional, async (req, res) => res.json(await list()));`,
      `router.post(`,
      `  "/articles",`,
      `  auth.required,`,
      `  async (req, res, next) => res.json(await create(req.body)),`,
      `);`,
      `const cache = new Map(); cache.get("/not-a-route");`,
      `export default router;`,
    ].join("\n"));
    write("src/article/article.service.ts", `import prisma from "../db/prisma";\nimport type { Article } from "./article.model";\nexport const list = () => prisma.article.findMany();\nexport const create = (a: Article) => a;\n`);
    write("src/article/article.model.ts", "export interface Article { id: number }\n");
    write("src/auth/auth.ts", "export default { optional: () => {}, required: () => {} };\n");
    write("src/db/prisma.ts", `import { PrismaClient } from "@prisma/client";\nexport default new PrismaClient();\n`);
  });

  it("reads Express-style routes with their middleware, how they are reached, and where their imports lead", () => {
    const d = dependenciesPage(store, pid);
    expect(d.routes).toHaveLength(1);
    const r = d.routes[0]!;
    expect(r.file).toBe("src/article/article.controller.ts");
    expect(r.routes).toEqual([
      { method: "GET", path: "/articles", line: 6, middleware: ["auth.optional"] },
      { method: "POST", path: "/articles", line: 7, middleware: ["auth.required"] },
    ]);
    expect(r.mountedBy).toEqual(["src/main.ts", "src/routes.ts"]);
    // The chain that reaches the database client comes first; type-only imports are not followed.
    expect(r.chains[0]).toEqual(["src/article/article.controller.ts", "src/article/article.service.ts", "src/db/prisma.ts"]);
    expect(r.chains.flat()).not.toContain("src/article/article.model.ts");
    expect(dependencyGraph(store, pid).edges.find((e) => e.to === "src/article/article.model.ts" && e.from.endsWith("controller.ts"))).toMatchObject({ typeOnly: true });
  });

  it("summarises folders and the most-used files", () => {
    write("src/article/other.ts", `import prisma from "../db/prisma";\n`);
    const d = dependenciesPage(store, pid);
    expect(d.mostUsed).toContainEqual({ file: "src/db/prisma.ts", importedBy: ["src/article/article.service.ts", "src/article/other.ts"] });
    const art = d.folders.find((f) => f.dir === "src/article")!;
    expect(art.dependsOn.map((x) => [x.dir, x.links.length])).toEqual([["src/db", 2], ["src/auth", 1]]);
    expect(art.usedBy.map((x) => x.dir)).toEqual(["src"]);
    expect(art.packages).toEqual(["express"]);
    expect(d.readFiles).toBe(d.files);
  });

  it("parses each file once per text and reflects edits", () => {
    const text = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
    expect(fileFacts("src/main.ts", text)).toBe(fileFacts("src/main.ts", text));
    write("src/main.ts", `import routes from "./routes";\n`);
    expect(dependenciesPage(store, pid).env).toEqual([]);
  });

  it("says where to start: the entry file, one request's way through the code, and which routes need a login", () => {
    const { start } = dependenciesPage(store, pid);
    expect(start.entries[0]).toMatchObject({ file: "src/main.ts", reaches: 5 });
    expect(start.entries.map((e) => e.file)).not.toContain("src/article/article.model.ts"); // imported (as a type), so not a start
    expect(start.path).toEqual({ route: "GET /articles",
      files: ["src/main.ts", "src/routes.ts", "src/article/article.controller.ts", "src/article/article.service.ts", "src/db/prisma.ts"] });
    expect(start.access).toEqual({ login: 1, optional: 1, open: 0 });
    expect(routeAccess(["requireLogin"])).toBe("login");
    expect(routeAccess(["isAdmin"])).toBe("login");
    expect(routeAccess(["passport.authenticate"])).toBe("login");
    expect(routeAccess(["auth.optional"])).toBe("optional");
    expect(routeAccess(["bodyParser"])).toBe("open");
    expect(routeAccess([])).toBe("open");
  });

  it("does not take tests, config or unconnected files as places to start", () => {
    write("src/article/article.test.ts", `import { list } from "./article.service";\n`);
    write("vite.config.ts", `import { defineConfig } from "vite";\nimport x from "./src/db/prisma";\n`);
    write("src/lonely.ts", "export const x = 1;\n");
    expect(dependenciesPage(store, pid).start.entries.map((e) => e.file)).toEqual(["src/main.ts"]);
  });

  it("lists the commands to run it and checks env variables against the example file, without reading values", () => {
    write("package.json", JSON.stringify({ dependencies: { express: "4", "@prisma/client": "5" }, scripts: { dev: "ts-node src/main.ts", test: "vitest", lint: "eslint ." } }));
    write("package-lock.json", "{}");
    write("packages/ui/package.json", JSON.stringify({ name: "@acme/ui", scripts: { build: "tsc" } }));
    write("src/db/prisma.ts", `import { PrismaClient } from "@prisma/client";\nexport default new PrismaClient({ url: process.env.DATABASE_URL });\n`);
    write(".env.example", "# copy to .env\nPORT=3000\nexport SECRET_KEY=very-secret-value\n");
    const d = dependenciesPage(store, pid);
    expect(d.setup.packageManager).toBe("npm");
    expect(d.setup.commands).toEqual([
      { label: "Install packages", command: "npm install", runs: null },
      { label: "Start while developing", command: "npm run dev", runs: "ts-node src/main.ts" },
      { label: "Test", command: "npm test", runs: "vitest" },
    ]);
    expect(d.setup.scripts.map((x) => `${x.dir}:${x.name}`)).toEqual([":dev", ":test", ":lint", "packages/ui:build"]);
    expect(d.start.entries[0]!.reason).toContain("Named in a package.json script");
    expect(d.setup.envExamples).toEqual([".env.example"]);
    expect(d.setup.undocumented).toEqual(["DATABASE_URL"]);
    expect(d.setup.unused).toEqual(["SECRET_KEY"]);
    expect(d.env.map((e) => [e.name, e.documented])).toEqual([["DATABASE_URL", false], ["PORT", true]]);
    expect(JSON.stringify(d)).not.toContain("very-secret-value");
    expect(envExampleNames("A=1\n  # B=2\nexport C = 3\nnot a line\nA=again\n")).toEqual(["A", "C"]);
    const { markdown } = exportGuideMarkdown(store, pid);
    expect(markdown).toContain("- Start while developing: `npm run dev` (runs `ts-node src/main.ts`)");
    expect(markdown).toContain("Not in `.env.example` but read by the code: `DATABASE_URL`.");
    expect(markdown).toContain("- `@acme/ui` `build`: `tsc`");
  });

  it("says when there is no example env file", () => {
    const d = dependenciesPage(store, pid);
    expect(d.env).toEqual([{ name: "PORT", uses: [{ file: "src/main.ts", line: 5 }], documented: null }]);
    expect(d.setup.undocumented).toEqual([]);
    expect(exportGuideMarkdown(store, pid).markdown).toContain("There is no example env file (such as .env.example), so the 1 environment variable the code reads are not written down");
  });

  it("gives each file page the files that use it, directly and through others", () => {
    const l = fileLinks(store, pid, "src/db/prisma.ts");
    expect(l.importedBy).toEqual(["src/article/article.service.ts"]);
    expect(l.alsoAffects).toEqual(["src/article/article.controller.ts", "src/main.ts", "src/routes.ts"]);
    expect(l.imports).toEqual({ local: [], packages: ["@prisma/client"] });
    const c = fileLinks(store, pid, "src/article/article.controller.ts");
    expect(c.imports.local).toEqual(["src/auth/auth.ts", "src/article/article.service.ts", "src/article/article.model.ts"]);
    expect(c.importedBy).toEqual(["src/routes.ts"]);
    expect(c.alsoAffects).toEqual(["src/main.ts"]);
  });

  it("goes into the Markdown and HTML exports, with its limits", () => {
    const { markdown, counts } = exportGuideMarkdown(store, pid, { generatedAt: "2026-12-10T00:00:00Z" });
    expect(counts.dependencyFiles).toBe(7);
    expect(markdown).toContain("- [Dependencies](#dependencies)");
    expect(markdown).toContain("not what calls what at runtime");
    expect(markdown).toContain("#### `src/article/article.controller.ts`");
    expect(markdown).toContain("- POST `/articles` (line 7) with `auth.required`");
    expect(markdown).toContain("- `PORT` — `src/main.ts:5`");
    expect(markdown).toContain("### Start here");
    expect(markdown).toContain("Routes: 1 need a login, 1 accept one but do not need it, 0 have no login check");
    const { html } = exportGuideHtml(store, pid);
    expect(html).toContain('<h2 id="dependencies">Dependencies</h2>');
    expect(html).toContain("<code>auth.required</code>");
  });
});

describe("a project with nothing to read", () => {
  it("leaves the section out of the export", () => {
    write("main.go", "package main\nimport \"fmt\"\n");
    const d = dependenciesPage(store, pid);
    expect(d).toMatchObject({ files: 1, readFiles: 0, notRead: [{ language: "Go", files: 1 }] });
    expect(exportGuideMarkdown(store, pid).markdown).not.toContain("## Dependencies");
  });
});
