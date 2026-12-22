// Task 16: `giraffe check --docker` feeds the observed parity into the check report. Names are printed only for
// NON-sensitive keys check would list; a sensitive, undeclared or withheld key is a count (naming it would disclose that
// the secret holds a space, `#`, a quote or `$`). Notes about what was skipped are printed but are not problems.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatCheck, hasProblems, runCheck } from "../../src/core/check.js";
import { findProject, type Project } from "../../src/core/project.js";

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-checkparity-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function project(files: Record<string, string>): Project {
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n.env.*\n!.env.schema\n!.env.example\n");
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return findProject(dir);
}

const SCHEMA = "# @defaultSensitive=false\n# ---\nPLAIN=\nOTHER=\n# @sensitive\nSECRET=\n";
const CODE = "process.env.PLAIN; process.env.OTHER; process.env.SECRET;\n";
const TOKEN = "AbCdEfGh1234567890IjKlMnOpQrStUv"; // a token-shaped undeclared name: withheld by listEnvWithNotes
const ok = (key: string) => ({ key, varlock: "same", compose: "same", dockerRun: "same", agree: true });

describe("runCheck with docker parity", () => {
  it("a non-sensitive key that a consumer misreads is named, with the consumers' statuses; docker run feeds parserSensitive", () => {
    const p = project({ ".env.schema": SCHEMA, ".env": "PLAIN=a\nOTHER=b\nSECRET=c\n", "src/a.ts": CODE });
    const r = runCheck(p, {
      parity: {
        results: [{ key: "PLAIN", varlock: "unavailable", compose: "same", dockerRun: "differs", agree: false }, { key: "OTHER", varlock: "missing", compose: "error", dockerRun: "same", agree: false }, ok("SECRET")],
        notes: [],
      },
    });
    expect(r.parity!.mismatches).toEqual(["OTHER: compose error, varlock missing", "PLAIN: docker run differs"]);
    expect(r.parserSensitive).toEqual(["PLAIN"]);
    const out = formatCheck(r);
    expect(out).toContain("- docker parity: PLAIN: docker run differs");
    expect(out).toContain("- docker parity: OTHER: compose error, varlock missing");
    expect(hasProblems(r)).toBe(true);
  });

  it("a sensitive key is counted, never named, and feeds secretParserWarnings", () => {
    const p = project({ ".env.schema": SCHEMA, ".env": "PLAIN=a\nOTHER=b\nSECRET=c\n", "src/a.ts": CODE });
    const r = runCheck(p, { parity: { results: [ok("PLAIN"), ok("OTHER"), { key: "SECRET", varlock: "same", compose: "same", dockerRun: "differs", agree: false }], notes: [] } });
    expect(r.parity!.mismatches).toEqual([]);
    expect(r.parity!.secretMismatches).toBe(1);
    expect(r.secretParserWarnings).toBe(1);
    expect(r.parserSensitive).toEqual([]);
    const out = formatCheck(r);
    expect(out).not.toMatch(/parity: SECRET|SECRET:|misread the value of: SECRET/);
    expect(out).toContain("1 secret values are misread by varlock, compose or docker run (names withheld)");
  });

  it("an undeclared or token-shaped key is counted, never named", () => {
    const p = project({ ".env.schema": SCHEMA, ".env": `PLAIN=a\nEXTRA=1\n${TOKEN}=1\n`, "src/a.ts": CODE });
    const bad = (key: string) => ({ key, varlock: "same", compose: "differs", dockerRun: "same", agree: false });
    const r = runCheck(p, { parity: { results: [ok("PLAIN"), bad("EXTRA"), bad(TOKEN)], notes: [] } });
    expect(r.parity!.secretMismatches).toBe(2);
    const out = formatCheck(r);
    expect(out).not.toContain(TOKEN);
    expect(out).not.toMatch(/docker parity: EXTRA/);
  });

  it("a key the schema leaves non-sensitive but another value file (not applied now) marks @sensitive is counted, never named", () => {
    const p = project({ ".env.schema": SCHEMA, ".env": "PLAIN=a\n", ".env.production": "# @sensitive\nPLAIN=b\n", "src/a.ts": CODE });
    const r = runCheck(p, { parity: { results: [{ key: "PLAIN", varlock: "same", compose: "same", dockerRun: "differs", agree: false }], notes: [] } });
    expect(r.cannotVerify).toEqual([]);
    expect(r.parity!.mismatches).toEqual([]);
    expect(r.parity!.secretMismatches).toBe(1);
    expect(formatCheck(r)).not.toMatch(/PLAIN/);
  });

  it("a whole-file docker run error is not reported as a per-key misread in parserSensitive", () => {
    const p = project({ ".env.schema": SCHEMA, ".env": "PLAIN=a\nOTHER=b\n", "src/a.ts": CODE });
    const err = (key: string) => ({ key, varlock: "same", compose: "same", dockerRun: "error", agree: false });
    const r = runCheck(p, { parity: { results: [err("PLAIN"), err("OTHER")], notes: [] } });
    expect(r.parserSensitive).toEqual([]);
    expect(r.parity!.mismatches).toEqual(["OTHER: docker run error", "PLAIN: docker run error"]);
  });

  it("fix round 1 (I2): an export-line file (docker run error) on a sensitive key is 'could not be checked', never 'misread'", () => {
    const p = project({ ".env.schema": SCHEMA, ".env": "export SECRET=c\nPLAIN=a\n", "src/a.ts": CODE });
    const r = runCheck(p, { parity: { results: [{ key: "SECRET", varlock: "unavailable", compose: "same", dockerRun: "error", agree: false }, ok("PLAIN")], notes: [] } });
    expect(r.parity!.secretMismatches).toBe(0);
    expect(r.parity!.secretUnchecked).toBe(1);
    const out = formatCheck(r);
    expect(out).toContain("1 secret values could not be checked by varlock, compose or docker run (names withheld)");
    expect(out).not.toContain("secret values are misread by");
    expect(out).not.toMatch(/SECRET:|parity: SECRET/);
  });

  it("fix round 1 (I2): a real differs on a sensitive key is 'misread', not 'could not be checked'", () => {
    const p = project({ ".env.schema": SCHEMA, ".env": "SECRET=c\n", "src/a.ts": CODE });
    const r = runCheck(p, { parity: { results: [{ key: "SECRET", varlock: "error", compose: "same", dockerRun: "differs", agree: false }], notes: [] } });
    expect(r.parity!.secretMismatches).toBe(1);
    expect(r.parity!.secretUnchecked).toBe(0);
    expect(formatCheck(r)).toContain("1 secret values are misread by varlock, compose or docker run (names withheld)");
    expect(formatCheck(r)).not.toContain("could not be checked");
  });

  it("notes are printed but are not problems; all-agree says so", () => {
    const p = project({ ".env.schema": "# @defaultSensitive=false\n# ---\nPLAIN=\n", ".env": "PLAIN=a\n", "src/a.ts": "process.env.PLAIN\n" });
    const r = runCheck(p, { parity: { results: [{ key: "PLAIN", varlock: "unavailable", compose: "same", dockerRun: "same", agree: false }], notes: ["varlock is not installed: varlock was not checked"] } });
    expect(hasProblems(r)).toBe(false);
    const out = formatCheck(r);
    expect(out.startsWith("giraffe check: no problems found")).toBe(true);
    expect(out).toContain("docker parity note: varlock is not installed: varlock was not checked");
    expect(out).not.toContain("every key");
  });

  it("when every consumer reads every key the same, the report says so", () => {
    const p = project({ ".env.schema": "# @defaultSensitive=false\n# ---\nPLAIN=\n", ".env": "PLAIN=a\n", "src/a.ts": "process.env.PLAIN\n" });
    const r = runCheck(p, { parity: { results: [ok("PLAIN")], notes: [] } });
    expect(hasProblems(r)).toBe(false);
    expect(formatCheck(r)).toContain("docker parity note: varlock, compose and docker run read every key the same");
  });

  it("when values cannot be verified, parity results are dropped (fail closed)", () => {
    const p = project({ ".env.schema": SCHEMA, ".env": "PLAIN=a\n", ".ENV.LOCAL": "PLAIN=b\n", "src/a.ts": CODE });
    const r = runCheck(p, { parity: { results: [{ key: "PLAIN", varlock: "same", compose: "same", dockerRun: "differs", agree: false }], notes: [] } });
    expect(r.cannotVerify.length).toBeGreaterThan(0);
    expect(r.parity!.mismatches).toEqual([]);
    expect(formatCheck(r)).not.toContain("docker parity: PLAIN");
  });

  it("without the parity option the report has no parity field (bare giraffe check is unchanged)", () => {
    const p = project({ ".env.schema": SCHEMA, ".env": "PLAIN=a\n", "src/a.ts": CODE });
    expect(runCheck(p).parity).toBeUndefined();
  });
});
