// The source-level import-graph walker shared by test/mcp/import-graph.test.ts (Task 14) and test/repo/budget.test.ts
// (Task 18). It reads `import`/`export ... from`, side-effect imports and literal `import()` calls from the TypeScript
// sources; `import type` (and an all-type brace list) is marked typeOnly. A non-literal import() fails the caller's test.
// (test/core/docker-parity-graph.test.ts keeps its own, stricter walker that also follows type-only edges.)
import * as fs from "node:fs";
import * as path from "node:path";
import { expect } from "vitest";

export const ROOT = path.resolve(import.meta.dirname, "../..");
const rel = (abs: string) => path.relative(ROOT, abs).split(path.sep).join("/");

export interface Edge {
  target: string; // repo-relative .ts path, or a package specifier
  dynamic: boolean;
  names: string[] | "*" | null; // null: side-effect / dynamic
  typeOnly: boolean;
}

export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

export function edgesOf(file: string): Edge[] {
  const src = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
  const out: Edge[] = [];
  const resolve = (spec: string) => {
    if (!spec.startsWith(".")) return spec;
    const abs = path.resolve(path.dirname(path.join(ROOT, file)), spec);
    return rel(abs.replace(/\.js$/, ".ts"));
  };
  // import ... from "x" / export ... from "x"
  const re = /\b(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g;
  for (const m of src.matchAll(re)) {
    const clause = m[3]!.trim();
    let names: string[] | "*" = [];
    if (/\*/.test(clause)) names = "*";
    else {
      const braces = /\{([\s\S]*)\}/.exec(clause);
      const inner = braces ? braces[1]!.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const valueNames = inner.filter((n) => !n.startsWith("type ")).map((n) => n.split(/\s+as\s+/)[0]!.trim());
      const def = clause.replace(/\{[\s\S]*\}/, "").replace(/,/g, "").trim();
      names = def ? [...valueNames, "default"] : valueNames;
    }
    const allTypes = Boolean(m[2]) || (Array.isArray(names) && names.length === 0 && /\{/.test(clause));
    out.push({ target: resolve(m[4]!), dynamic: false, names, typeOnly: allTypes });
  }
  for (const m of src.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) out.push({ target: resolve(m[1]!), dynamic: false, names: null, typeOnly: false });
  for (const m of src.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push({ target: resolve(m[1]!), dynamic: true, names: null, typeOnly: false });
  // any import() whose argument is not a string literal would defeat this test
  expect(src.match(/\bimport\(\s*[^"'\s)]/g), `${file}: non-literal import()`).toBeNull();
  return out;
}

const local = (t: string) => t.startsWith("src/");

/** Every local module reachable from `entries` along non-type edges accepted by `follow`; files in `stopAt` are not descended into. */
export function closure(entries: string[], follow: (e: Edge, from: string) => boolean, stopAt: Set<string> = new Set()): Set<string> {
  const seen = new Set<string>();
  const todo = [...entries];
  while (todo.length) {
    const f = todo.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    if (stopAt.has(f)) continue;
    for (const e of edgesOf(f)) if (local(e.target) && !e.typeOnly && follow(e, f)) todo.push(e.target);
  }
  return seen;
}

/** The MCP entry: the `giraffe mcp` command and every module under src/mcp. */
export const mcpFiles = (): string[] => [
  "src/cli/mcp.ts",
  ...fs
    .readdirSync(path.join(ROOT, "src/mcp"), { recursive: true })
    .map(String)
    .filter((n) => n.endsWith(".ts"))
    .map((n) => `src/mcp/${n.split(path.sep).join("/")}`),
];
