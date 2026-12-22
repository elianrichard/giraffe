// Task 16 carry (1): nothing in runParity is reachable from src/mcp or src/ui. Read from the source: following EVERY
// edge (static, dynamic, and even `import type`) from the MCP and UI entries never reaches src/core/docker-parity.ts.
// The only importer of docker-parity is the CLI `check` command, and only through a dynamic import().
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const PARITY = "src/core/docker-parity.ts";
const rel = (abs: string) => path.relative(ROOT, abs).split(path.sep).join("/");

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** Every local module specifier in a file: import/export ... from, side-effect imports, and import() literals. */
function targets(file: string): { target: string; dynamic: boolean }[] {
  const src = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
  const resolve = (spec: string) => rel(path.resolve(path.dirname(path.join(ROOT, file)), spec).replace(/\.js$/, ".ts"));
  const out: { target: string; dynamic: boolean }[] = [];
  for (const m of src.matchAll(/\b(?:import|export)\s+[^;]*?\s+from\s+["'](\.[^"']+)["']/g)) out.push({ target: resolve(m[1]!), dynamic: false });
  for (const m of src.matchAll(/^\s*import\s+["'](\.[^"']+)["']/gm)) out.push({ target: resolve(m[1]!), dynamic: false });
  for (const m of src.matchAll(/\bimport\(\s*["'](\.[^"']+)["']\s*\)/g)) out.push({ target: resolve(m[1]!), dynamic: true });
  expect(src.match(/\bimport\(\s*[^"'\s)]/g), `${file}: non-literal import()`).toBeNull();
  return out;
}

const filesUnder = (d: string) =>
  fs
    .readdirSync(path.join(ROOT, d), { recursive: true })
    .map(String)
    .filter((n) => n.endsWith(".ts"))
    .map((n) => `${d}/${n.split(path.sep).join("/")}`);

function closure(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const todo = [...entries];
  while (todo.length) {
    const f = todo.pop()!;
    if (seen.has(f) || !fs.existsSync(path.join(ROOT, f))) continue;
    seen.add(f);
    for (const e of targets(f)) todo.push(e.target);
  }
  return seen;
}

describe("docker-parity import graph", () => {
  it("every edge from the MCP and UI entries (static, dynamic and type-only) never reaches docker-parity", () => {
    const entries = ["src/cli/mcp.ts", "src/cli/ui.ts", ...filesUnder("src/mcp"), ...filesUnder("src/ui")];
    const reach = closure(entries);
    expect(reach.has("src/mcp/server.ts")).toBe(true);
    expect(reach.has("src/core/check.ts")).toBe(true); // the graph is really followed (MCP imports check dynamically)
    expect(reach.has(PARITY)).toBe(false);
  });

  it("the only importer of docker-parity is src/cli/check.ts, through import()", () => {
    const importers = filesUnder("src").flatMap((f) => targets(f).filter((e) => e.target === PARITY).map((e) => ({ f, dynamic: e.dynamic })));
    expect(importers).toEqual([{ f: "src/cli/check.ts", dynamic: true }]);
  });
});
