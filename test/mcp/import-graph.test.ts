// Task 14 carry (1) and the Task 18 budget: what the MCP entry can reach, read from the source.
//
// - The STATIC import graph of the MCP entry (src/cli/mcp.ts and src/mcp/**) holds nothing under src/ui and neither
//   src/core/scan.ts nor src/core/value-write.ts. `import type` is erased and does not count.
// - Dynamic import() literals from src/mcp/** and src/cli/mcp.ts: exactly ONE target lies under src/ui, and it is
//   src/ui/server.ts (startUi for request_value). Following every edge (static and dynamic) WITHOUT descending into that
//   one exception never reaches src/ui/routes/** or src/core/value-write.ts.
// - Symbol level: src/mcp and src/cli/mcp.ts import from schema-edit only submitAiChange, readChangeLog and
//   SchemaChangeError (plus types), never `import *`, and never name the user-only functions or readValues/writeValue.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const rel = (abs: string) => path.relative(ROOT, abs).split(path.sep).join("/");

interface Edge {
  target: string; // repo-relative .ts path, or a package specifier
  dynamic: boolean;
  names: string[] | "*" | null; // null: side-effect / dynamic
  typeOnly: boolean;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function edgesOf(file: string): Edge[] {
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

function closure(entries: string[], follow: (e: Edge, from: string) => boolean, stopAt: Set<string> = new Set()): Set<string> {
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

const mcpFiles = () => [
  "src/cli/mcp.ts",
  ...fs
    .readdirSync(path.join(ROOT, "src/mcp"), { recursive: true })
    .map(String)
    .filter((n) => n.endsWith(".ts"))
    .map((n) => `src/mcp/${n.split(path.sep).join("/")}`),
];

describe("MCP import graph", () => {
  it("the static graph of the MCP entry holds no src/ui module, no scanner and no value writer", () => {
    const reach = closure(mcpFiles(), (e) => !e.dynamic);
    expect(reach.has("src/mcp/server.ts")).toBe(true);
    expect([...reach].filter((f) => f.startsWith("src/ui/"))).toEqual([]);
    for (const banned of ["src/core/scan.ts", "src/core/value-write.ts", "src/core/check.ts", "src/core/gitignore-sync.ts", "src/core/docker-parity.ts"]) expect(reach.has(banned), banned).toBe(false);
  });

  it("exactly one dynamic import reaches src/ui, and it is src/ui/server.ts", () => {
    const dyn = mcpFiles().flatMap((f) => edgesOf(f).filter((e) => e.dynamic).map((e) => e.target));
    expect(dyn.filter((t) => t.startsWith("src/ui/"))).toEqual(["src/ui/server.ts"]);
    expect([...new Set(dyn)].sort()).toEqual(["src/core/check.ts", "src/core/scan.ts", "src/ui/server.ts"]);
  });

  it("following every edge except into the src/ui/server.ts exception never reaches a route or the value writer", () => {
    const reach = closure(mcpFiles(), () => true, new Set(["src/ui/server.ts"]));
    expect([...reach].filter((f) => f.startsWith("src/ui/") && f !== "src/ui/server.ts")).toEqual([]);
    expect([...reach].filter((f) => f.startsWith("src/ui/routes/"))).toEqual([]);
    expect(reach.has("src/core/value-write.ts")).toBe(false);
  });

  it("src/mcp imports only submitAiChange and readChangeLog (and the error class) from schema-edit, and never names user-only functions", () => {
    const allowed = new Set(["submitAiChange", "readChangeLog", "SchemaChangeError"]);
    for (const f of mcpFiles()) {
      for (const e of edgesOf(f)) {
        if (e.typeOnly) continue;
        expect(e.names, `${f} -> ${e.target}`).not.toBe("*");
        if (e.target === "src/core/schema-edit.ts" && Array.isArray(e.names)) for (const n of e.names) expect(allowed.has(n), `${f} imports ${n}`).toBe(true);
        expect(e.target.startsWith("src/ui/routes"), f).toBe(false);
      }
      const src = stripComments(fs.readFileSync(path.join(ROOT, f), "utf8"));
      for (const banned of ["approvePending", "rejectPending", "undoChange", "writeValue", "readValues", "listPendingChanges", "listUndoable", "withStateLock", "changeHash", "/api/"]) {
        expect(src.includes(banned), `${f} mentions ${banned}`).toBe(false);
      }
    }
  });

  it("the parser in this test sees real imports (guards against a vacuous pass)", () => {
    const e = edgesOf("src/mcp/server.ts");
    expect(e.some((x) => x.target === "src/core/schema-edit.ts" && Array.isArray(x.names) && x.names.includes("submitAiChange"))).toBe(true);
    expect(e.some((x) => x.target === "src/ui/server.ts" && x.typeOnly)).toBe(true);
    expect(e.some((x) => x.target === "src/ui/server.ts" && x.dynamic)).toBe(true);
    expect(edgesOf("src/core/check.ts").some((x) => x.target === "src/core/scan.ts")).toBe(true);
  });
});
