// Task 18: the deterministic performance budgets (spec, "Performance targets"). No wall-clock timing and no external
// tool here: timing lives in bench/ and only ever warns. One fresh build goes to a temp directory (never the repo's
// dist/), so a stale or missing dist/ can neither pass nor fail these gates.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closure, mcpFiles, ROOT } from "../support/import-graph.js";
import { RUNTIME_DEPENDENCIES } from "../support/runtime-deps.js";

const MAX_UNPACKED_BYTES = 5 * 1024 * 1024;
const WIN = process.platform === "win32";
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string; dependencies?: Record<string, string> };
const tarballs = (dir: string) => fs.readdirSync(dir).filter((f) => f.endsWith(".tgz"));

let scratch: string;
let build: string;

beforeAll(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-budget-")));
  build = path.join(scratch, "pkg");
  fs.mkdirSync(build);
  // The project's own build script, run on a copy: nothing here restates what a build consists of.
  fs.cpSync(path.join(ROOT, "src"), path.join(build, "src"), { recursive: true });
  for (const f of ["package.json", "tsconfig.json", "tsconfig.build.json", "README.md", "LICENSE", "NOTICE", "CHANGELOG.md"]) fs.copyFileSync(path.join(ROOT, f), path.join(build, f));
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(build, "node_modules"), "junction");
  execFileSync("npm", ["run", "build"], { cwd: build, stdio: "pipe", shell: WIN });
}, 120_000);

afterAll(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

describe("package budgets", () => {
  it("runtime dependency count is exactly 3", () => {
    expect(RUNTIME_DEPENDENCIES).toHaveLength(3);
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...RUNTIME_DEPENDENCIES].sort());
  });

  it("npm pack --dry-run unpacked size is at most 5 MB, for a package that holds the built CLI and nothing from bench/", () => {
    const before = tarballs(ROOT);
    const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--offline"], { cwd: build, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: WIN });
    const [packed] = JSON.parse(out) as [{ unpackedSize: number; files: { path: string; size: number }[] }];
    const files = packed.files.map((f) => f.path);
    for (const f of ["dist/cli/main.js", "dist/mcp/server.js", "dist/ui/public/app.js"]) expect(files).toContain(f);
    // "files" is a whitelist: dist/ and NOTICE, plus the documents npm always adds
    expect(files.filter((f) => !f.startsWith("dist/")).sort()).toEqual(["LICENSE", "NOTICE", "README.md", "package.json"]);
    expect(packed.unpackedSize).toBe(packed.files.reduce((n, f) => n + f.size, 0));
    expect(packed.unpackedSize).toBeGreaterThan(0);
    expect(packed.unpackedSize).toBeLessThanOrEqual(MAX_UNPACKED_BYTES);
    expect(tarballs(build)).toEqual([]);
    expect(tarballs(ROOT)).toEqual(before);
  }, 60_000);
});

describe("import budgets", () => {
  it("the MCP entry's static import graph does not include src/ui, src/core/scan or src/core/docker-parity", () => {
    const entries = mcpFiles();
    expect(entries).toContain("src/mcp/server.ts");
    const reach = [...closure(entries, (e) => !e.dynamic)];
    expect(reach.length).toBeGreaterThan(entries.length); // edges were really followed
    expect(reach.filter((f) => f.startsWith("src/ui/") || f === "src/core/scan.ts" || f === "src/core/docker-parity.ts")).toEqual([]);
    // the banned names still exist, so a rename cannot turn this gate into a no-op
    for (const f of ["src/ui/server.ts", "src/core/scan.ts", "src/core/docker-parity.ts"]) expect(fs.existsSync(path.join(ROOT, f)), f).toBe(true);
  });

  /** Runs the built CLI with a resolve hook that logs every module URL the process resolves (import and require). */
  function loadedBy(args: string[]): { status: number | null; stdout: string; urls: string[] } {
    const hook = path.join(scratch, "hook.mjs");
    const log = path.join(scratch, "loaded.log");
    fs.writeFileSync(
      hook,
      `import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
registerHooks({ resolve(spec, ctx, next) { const r = next(spec, ctx); appendFileSync(process.env.LOAD_LOG, r.url + "\\n"); return r; } });
`,
    );
    fs.writeFileSync(log, "");
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, path.join(build, "dist/cli/main.js"), ...args], {
      cwd: scratch,
      encoding: "utf8",
      env: { ...process.env, LOAD_LOG: log },
    });
    return { status: r.status, stdout: r.stdout, urls: [...new Set(fs.readFileSync(log, "utf8").split("\n").filter(Boolean))] };
  }
  const has = (urls: string[], dep: string) => urls.some((u) => u.includes(`/node_modules/${dep}/`));

  it("giraffe --version does not load the schema parser or MCP SDK", () => {
    const v = loadedBy(["--version"]);
    expect(v.status).toBe(0);
    expect(v.stdout.trim()).toBe(pkg.version);
    for (const dep of RUNTIME_DEPENDENCIES) expect(has(v.urls, dep), dep).toBe(false);
    // stronger: the only files loaded are the entry and the command table
    const local = v.urls.filter((u) => u.startsWith("file:")).map((u) => path.relative(build, fileURLToPath(u)).split(path.sep).join("/"));
    expect(local.sort()).toEqual(["dist/cli/index.js", "dist/cli/main.js"]);
  });

  it("the same hook does see both packages when a command loads them (positive control)", () => {
    const m = loadedBy(["mcp", "unexpected-argument"]); // loads the command, then exits 2 on usage
    expect(m.status).toBe(2);
    expect(has(m.urls, "@env-spec/parser")).toBe(true);
    expect(has(m.urls, "@modelcontextprotocol/sdk")).toBe(true);
  });
});
