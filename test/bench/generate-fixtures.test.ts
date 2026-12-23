import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateRepo } from "../../bench/generate-fixtures.js";
import { runCheck } from "../../src/core/check.js";
import { findProject } from "../../src/core/project.js";
import { scanCodeForKeys } from "../../src/core/scan.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-gen-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Relative path -> content, for every file. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of fs.readdirSync(dir, { recursive: true }).map(String).sort()) {
    const abs = path.join(dir, n);
    const st = fs.lstatSync(abs);
    expect(st.isSymbolicLink(), n).toBe(false);
    if (st.isFile()) out[n.split(path.sep).join("/")] = fs.readFileSync(abs, "utf8");
  }
  return out;
}

describe("generateRepo", () => {
  it("writes exactly N source files plus .gitignore, schema, placeholder values and node_modules", () => {
    const dir = path.join(tmp, "a");
    generateRepo(dir, 150);
    const t = tree(dir);
    const src = Object.keys(t).filter((f) => f.startsWith("src/"));
    expect(src).toHaveLength(150);
    expect(new Set(src.map((f) => path.posix.extname(f)))).toEqual(new Set([".ts", ".tsx", ".js", ".py", ".go", ".sh"]));
    expect(Object.keys(t).filter((f) => !f.startsWith("src/")).sort()).toEqual([".env", ".env.schema", ".gitignore", "node_modules/fake-dep/index.js", "node_modules/fake-dep/package.json"]);
    expect(t[".gitignore"]).toMatch(/^node_modules\/$/m);
    expect(t[".gitignore"]).toMatch(/^\.env$/m);
    for (const line of t[".env"]!.trim().split("\n")) expect(line).toMatch(/^BENCH_KEY_\d{3}=fake-placeholder-\d{4}$/);
    const all = Object.values(t).join("\n");
    for (const use of ["process.env.BENCH", 'process.env["BENCH', "import.meta.env.BENCH", 'os.environ["BENCH', 'os.getenv("BENCH', 'os.Getenv("BENCH', "${BENCH"]) expect(all, use).toContain(use);
  });

  it("is deterministic", () => {
    generateRepo(path.join(tmp, "a"), 50);
    generateRepo(path.join(tmp, "b"), 50);
    expect(tree(path.join(tmp, "a"))).toEqual(tree(path.join(tmp, "b")));
  });

  it("is a project giraffe really checks: every language is scanned, node_modules is not, every key is declared and set", () => {
    const dir = path.join(tmp, "a");
    generateRepo(dir, 50);
    const found = scanCodeForKeys(dir);
    const exts = new Set([...found.values()].flat().map((f) => path.posix.extname(f)));
    expect(exts).toEqual(new Set([".ts", ".tsx", ".js", ".py", ".go"])); // shell files are not scanned
    expect(found.has("NODE_MODULES_ONLY_KEY")).toBe(false);
    const report = runCheck(findProject(dir), { gitignore: false });
    expect(report.undeclaredInCode).toEqual([]);
    expect(report.missingValue).toEqual([]);
    expect(report.cannotVerify).toEqual([]);
    // 50 files read only some of the 500 keys, so unusedInSchema is not empty here; from 500 files on it is, and
    // bench/run.ts refuses to time a fixture whose `check` does not exit 0.
  });

  it("accepts an existing empty directory", () => {
    const dir = path.join(tmp, "empty");
    fs.mkdirSync(dir);
    generateRepo(dir, 1);
    expect(fs.existsSync(path.join(dir, ".env.schema"))).toBe(true);
  });

  it("refuses a non-empty directory, a file, a symlink, '..' and a missing parent, and writes nothing", () => {
    const full = path.join(tmp, "full");
    fs.mkdirSync(full);
    fs.writeFileSync(path.join(full, "keep"), "x");
    const real = path.join(tmp, "real");
    fs.mkdirSync(real);
    const link = path.join(tmp, "link");
    fs.symlinkSync(real, link, "junction");
    const before = tree(full);
    expect(() => generateRepo(full, 5)).toThrow(/not empty/);
    expect(() => generateRepo(path.join(full, "keep"), 5)).toThrow(/not a directory/);
    expect(() => generateRepo(link, 5)).toThrow(/symlink/);
    expect(() => generateRepo(`${tmp}/real/../other`, 5)).toThrow(/'\.\.'/);
    expect(() => generateRepo(path.join(tmp, "no", "parent"), 5)).toThrow();
    expect(fs.readdirSync(real)).toEqual([]);
    expect(fs.readdirSync(tmp).sort()).toEqual(["full", "link", "real"]);
    expect(tree(full)).toEqual(before);
  });

  it("refuses a target outside the temp directory, directly or through a linked parent, and the root itself", () => {
    const outside = path.join(tmp, "outside");
    const root = path.join(tmp, "root");
    fs.mkdirSync(outside);
    fs.mkdirSync(root);
    fs.symlinkSync(outside, path.join(root, "escape"), "junction");
    const allowedRoot = root;
    expect(() => generateRepo(path.join(outside, "x"), 5, { allowedRoot })).toThrow(/outside/);
    expect(() => generateRepo(outside, 5, { allowedRoot })).toThrow(/outside/);
    expect(() => generateRepo(path.join(root, "escape", "x"), 5, { allowedRoot })).toThrow(/outside/);
    expect(() => generateRepo(root, 5, { allowedRoot })).toThrow(/outside/);
    expect(fs.readdirSync(outside)).toEqual([]);
    const inRepo = path.resolve("giraffe-gen-must-not-exist");
    expect(() => generateRepo(inRepo, 5)).toThrow(/outside/); // the default root is the OS temp directory
    expect(fs.existsSync(inRepo)).toBe(false);
  });

  it("refuses a bad file count before creating anything", () => {
    for (const n of [0, -1, 1.5, Number.NaN, 100_001]) expect(() => generateRepo(path.join(tmp, "n"), n)).toThrow(/files must be/);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it("the command line writes to an explicit --out and prints usage on bad arguments", () => {
    const script = path.resolve("bench/generate-fixtures.ts");
    const ok = spawnSync(process.execPath, [script, "--files", "7", "--out", path.join(tmp, "cli")], { encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(Object.keys(tree(path.join(tmp, "cli"))).filter((f) => f.startsWith("src/"))).toHaveLength(7);
    expect(spawnSync(process.execPath, [script, "--files", "7"], { encoding: "utf8" }).status).toBe(2);
  });
});
