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
import { closure, edgesOf, mcpFiles, ROOT, stripComments } from "../support/import-graph.js";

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
