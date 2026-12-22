// Task 14: the MCP server never writes a value file. submitAiChange (the only schema-edit entry point MCP reaches)
// HOLDS every AI rename that would rename a line in a value file, so that write happens only when the user approves it
// in the browser. At HEAD (77ce4a3) other rules (widening by effect, fail-closed allowlist) already held every probed
// case; prepare() now also holds it explicitly, so the invariant does not depend on those rules. These tests pin it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProject } from "../../src/core/project.js";
import { approvePending, listPendingChanges, submitAiChange } from "../../src/core/schema-edit.js";

let dir: string;
const p = (name: string) => path.join(dir, name);
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-se14-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const SCHEMA = "# Port\n# @sensitive=false\nPORT=\n\n# Mode\n# @sensitive=false\nMODE=\n";

describe("AI renames never write a value file", () => {
  it("a rename of a NON-sensitive key that has a line in .env is held, and .env is untouched", () => {
    fs.writeFileSync(p(".env.schema"), SCHEMA);
    fs.writeFileSync(p(".env"), "PORT=8080\n");
    const schemaBefore = fs.readFileSync(p(".env.schema"));
    const envBefore = fs.readFileSync(p(".env"));
    const r = submitAiChange(findProject(dir), { kind: "rename", from: "PORT", to: "APP_PORT" });
    expect(r.status).toBe("pending");
    expect(fs.readFileSync(p(".env")).equals(envBefore)).toBe(true);
    expect(fs.readFileSync(p(".env.schema")).equals(schemaBefore)).toBe(true);
    // the user's approval (browser) is what renames the value-file line
    const pr = findProject(dir);
    const hash = listPendingChanges(pr).find((e) => e.id === r.id)!.hash;
    approvePending(pr, r.id, hash);
    expect(fs.readFileSync(p(".env"), "utf8")).toBe("APP_PORT=8080\n");
  });

  it("a bare `KEY=` line in a value file also holds the rename (the file would be rewritten)", () => {
    fs.writeFileSync(p(".env.schema"), SCHEMA);
    fs.writeFileSync(p(".env.local"), "MODE=\n");
    const before = fs.readFileSync(p(".env.local"));
    expect(submitAiChange(findProject(dir), { kind: "rename", from: "MODE", to: "APP_MODE" }).status).toBe("pending");
    expect(fs.readFileSync(p(".env.local")).equals(before)).toBe(true);
  });

  it("sensitive keys: a line in ANY value file (applied or not, bare or set) holds the rename; nothing is written", () => {
    for (const [file, text] of [[".env", "SECRET=\n"], [".env", 'SECRET=""\n'], [".env.local", "SECRET=abcdefghijklmnopqrstuvwxyz\n"], [".env.bak", "SECRET=abc\n"]] as const) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      fs.writeFileSync(p(".env.schema"), "# Secret\n# @sensitive\nSECRET=\n");
      fs.writeFileSync(p(file), text);
      const before = fs.readFileSync(p(file));
      expect(submitAiChange(findProject(dir), { kind: "rename", from: "SECRET", to: "NEW_SECRET" }).status, `${file} ${text}`).toBe("pending");
      expect(fs.readFileSync(p(file)).equals(before)).toBe(true);
    }
  });

  it("a NON-sensitive key whose only line is in a file that is not applied (.env.bak, another env) is held too", () => {
    for (const [file, text] of [[".env.bak", "MODE=x\n"], [".env.production", "MODE=x\n"], [".env.bak", "MODE=\n"]] as const) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      fs.writeFileSync(p(".env.schema"), "# Mode\n# @sensitive=false\nMODE=\n");
      fs.writeFileSync(p(file), text);
      const before = fs.readFileSync(p(file));
      expect(submitAiChange(findProject(dir), { kind: "rename", from: "MODE", to: "APP_MODE" }).status, `${file} ${text}`).toBe("pending");
      expect(fs.readFileSync(p(file)).equals(before)).toBe(true);
    }
  });

  it("a rename of a sensitive key with no line in any value file is still applied (R1: the feature stays useful)", () => {
    fs.writeFileSync(p(".env.schema"), "# Secret\n# @sensitive\nSECRET=\n");
    fs.writeFileSync(p(".env"), "OTHER=1\n");
    const before = fs.readFileSync(p(".env"));
    expect(submitAiChange(findProject(dir), { kind: "rename", from: "SECRET", to: "NEW_SECRET" }).status).toBe("applied");
    expect(fs.readFileSync(p(".env")).equals(before)).toBe(true);
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toContain("NEW_SECRET=");
  });
});
