import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCheckCommand } from "../../src/cli/check.js";
import { LIMITS_STATEMENT } from "../../src/agent/limits.js";
import { formatCheck, runCheck, startsWithExport, type CheckReport } from "../../src/core/check.js";
import { findProject, type Project } from "../../src/core/project.js";
import { scanCodeForKeys } from "../../src/core/scan.js";
import { loadSchema } from "../../src/core/schema.js";

let dir: string;
let outside: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-check-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-check-outside-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const GITIGNORE = ".env\n.env.*\n!.env.schema\n!.env.example\n";

/** A project in `dir` that is a git repo ignoring its value files, so gitignore warnings do not add noise. */
function project(files: Record<string, string>, opts: { git?: boolean } = {}): Project {
  if (opts.git !== false) {
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, ".gitignore"), GITIGNORE);
  }
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return findProject(dir);
}

const EMPTY: CheckReport = {
  missingValue: [],
  invalidValue: [],
  undeclaredInCode: [],
  undeclaredInValues: [],
  unusedInSchema: [],
  exampleOutOfDate: false,
  parserSensitive: [],
  secretParserWarnings: 0,
  exportLines: [],
  gitignoreWarnings: [],
  unknownDecorators: [],
  schemaUnknownDecorators: [],
  valueFileUnknownDecorators: [],
  headerDecoratorIssues: [],
  hiddenUnknownDecorators: 0,
  shortSecrets: [],
  valueFileNotes: [],
  oddValueFiles: 0,
  cannotVerify: [],
};

// ---------------------------------------------------------------------------------------------------
describe("scanCodeForKeys", () => {
  it("finds every supported access form and the files that use them", () => {
    project({
      ".env.schema": "A=\n",
      "src/a.ts": 'const a = process.env.DOT_KEY; const b = process.env["BRACKET_KEY"]; const c = import.meta.env.VITE_KEY;\n',
      "src/b.py": 'import os\nx = os.environ["PY_BRACKET"]\ny = os.getenv("PY_GETENV")\n',
      "cmd/main.go": 'package main\nvar v = os.Getenv("GO_KEY")\n',
      "src/c.ts": "process.env.DOT_KEY\n",
    });
    const found = scanCodeForKeys(dir);
    expect([...found.keys()].sort()).toEqual(["BRACKET_KEY", "DOT_KEY", "GO_KEY", "PY_BRACKET", "PY_GETENV", "VITE_KEY"]);
    expect(found.get("DOT_KEY")).toEqual(["src/a.ts", "src/c.ts"]);
    expect(found.get("GO_KEY")).toEqual(["cmd/main.go"]);
  });

  it("skips node_modules, .git, dist and every file whose name starts with .env", () => {
    project({
      ".env.schema": "A=\n",
      "src/ok.ts": "process.env.WANTED\n",
      "node_modules/pkg/i.js": "process.env.FROM_NODE_MODULES\n",
      "dist/out.js": "process.env.FROM_DIST\n",
      "sub/node_modules/x.js": "process.env.FROM_NESTED_NODE_MODULES\n",
      ".git/hooks/h.js": "process.env.FROM_GIT\n",
      ".env.bak.js": "process.env.FROM_ENV_BAK\n",
      ".env.production.local.ts": "process.env.FROM_ENV_PROD\n",
      ".env": "process.env.FROM_DOT_ENV\n",
    });
    expect([...scanCodeForKeys(dir).keys()]).toEqual(["WANTED"]);
  });

  it("never follows symlinks: not out of the root, not in a loop", () => {
    fs.writeFileSync(path.join(outside, "leak.js"), "process.env.OUTSIDE_KEY\n");
    project({ ".env.schema": "A=\n", "src/ok.ts": "process.env.INSIDE_KEY\n" });
    fs.symlinkSync(outside, path.join(dir, "linked-dir"));
    fs.symlinkSync(path.join(outside, "leak.js"), path.join(dir, "linked-file.js"));
    fs.symlinkSync(dir, path.join(dir, "src", "loop"));
    expect([...scanCodeForKeys(dir).keys()]).toEqual(["INSIDE_KEY"]);
  });
});

// ---------------------------------------------------------------------------------------------------
describe("runCheck drift", () => {
  it("reports a key used in code but not in the schema", () => {
    const r = runCheck(project({ ".env.schema": "# @sensitive=false\nKNOWN=\n", "src/a.ts": "process.env.KNOWN; process.env.MISSING_FROM_SCHEMA;\n" }));
    expect(r.undeclaredInCode).toEqual(["MISSING_FROM_SCHEMA"]);
  });

  it("reports a schema key never used", () => {
    const r = runCheck(project({ ".env.schema": "# @sensitive=false\nUSED=\n\n# @sensitive=false\nNEVER=\n", "src/a.ts": "process.env.USED\n" }));
    expect(r.unusedInSchema).toEqual(["NEVER"]);
  });

  it("reports a required key with no value", () => {
    const r = runCheck(
      project({
        ".env.schema": "# @required\nNEEDED=\n\n# @required\nHAVE=\n\n# @required\nMANAGED=concat(a,b)\n\nOPTIONAL=\n",
        ".env": "HAVE=value-long-enough-here\n",
      }),
    );
    expect(r.missingValue).toEqual(["NEEDED"]);
  });

  it("uses a bare KEY= in a value file as unset, a quoted empty string as unset", () => {
    const r = runCheck(project({ ".env.schema": "# @required\nA=\n\n# @required\nB=\n", ".env": "A=\nB=\"\"\n" }));
    expect(r.missingValue).toEqual(["A", "B"]);
  });

  it("lists keys whose values need quoting that docker run cannot read (parserSensitive)", () => {
    const r = runCheck(
      project({
        ".env.schema": "# @defaultSensitive=false\n\nPLAIN=\n\nSPACED=\n\nHASHED=\n",
        ".env": "PLAIN=simple\nSPACED='hello big world'\nHASHED='a #b'\n",
      }),
    );
    expect(r.parserSensitive).toEqual(["HASHED", "SPACED"]);
    expect(r.secretParserWarnings).toBe(0);
  });

  it("for sensitive keys the report carries a count only: never the name, never the value", () => {
    const r = runCheck(
      project({
        ".env.schema": "# @sensitive\nTOKEN_WITH_SPACE=\n\n# @sensitive\nTOKEN_WITH_HASH=\n\n# @sensitive\nTOKEN_PLAIN=\n",
        ".env": "TOKEN_WITH_SPACE='has a space in the value'\nTOKEN_WITH_HASH='x#y-secret-value-here'\nTOKEN_PLAIN=plainvalue-long-enough\nUNDECLARED=\"with space inside\"\n",
        "src/a.ts": "process.env.TOKEN_WITH_SPACE; process.env.TOKEN_WITH_HASH; process.env.TOKEN_PLAIN; process.env.UNDECLARED;\n",
      }),
    );
    expect(r.secretParserWarnings).toBe(3); // two declared + the undeclared key (always sensitive)
    expect(r.parserSensitive).toEqual([]);
    const text = JSON.stringify(r) + formatCheck(r);
    expect(text).not.toContain("TOKEN_WITH_SPACE");
    expect(text).not.toContain("TOKEN_WITH_HASH");
    expect(text).not.toContain("has a space");
    expect(formatCheck(r)).toContain("3 secret values may be misread by docker run; open giraffe ui to see which");
  });

  it("warns when a value file has export lines", () => {
    const r = runCheck(project({ ".env.schema": "# @sensitive=false\nA=\n", ".env": "A=1\n", ".env.local": "export A=2\n" }));
    expect(r.exportLines).toEqual([".env.local"]);
  });

  it("shortSecrets lists the key only, from the <8 and 8-15 length buckets of sensitive values", () => {
    const r = runCheck(
      project({
        ".env.schema": "# @sensitive\nTINY=\n\n# @sensitive\nMEDIUM=\n\n# @sensitive\nBIGGER=\n\n# @sensitive\nLONG=\n\n# @sensitive=false\nPUBLIC_SHORT=\n",
        ".env": "TINY=abc\nMEDIUM=abcdefghijkl\nBIGGER=abcdefghijklmnopqr\nLONG=abcdefghijklmnopqrstuvwxyz\nPUBLIC_SHORT=a\n",
      }),
    );
    expect(r.shortSecrets).toEqual(["MEDIUM", "TINY"]);
    expect(formatCheck(r)).not.toMatch(/\b(length|characters|chars)\b|<8|8-15/);
  });

  it("reports unknown decorators prominently, including misspelled markers that stay sensitive", () => {
    const r = runCheck(
      project({
        ".env.schema": "# @defaultSensitive=false\n\n# @Sensitive\nTYPO=\n\n# @flavor=spicy\n# @icon=x\n# @optional\nOTHER=\n\n# @required\nFINE=\n",
        ".env": "FINE=1\n",
      }),
    );
    expect(r.unknownDecorators).toEqual(["OTHER @flavor", "TYPO @Sensitive"]);
    expect(r.schemaUnknownDecorators).toEqual([{ key: "OTHER", decorator: "flavor" }, { key: "TYPO", decorator: "Sensitive" }]); // Task 14 I7
    expect(formatCheck(r)).toContain("unknown decorator: TYPO @Sensitive");
  });

  it("exampleOutOfDate compares key names of an existing .env.example with the schema, never its values", () => {
    const schema = "# @sensitive=false\nA=\n\n# @sensitive=false\nB=\n";
    expect(runCheck(project({ ".env.schema": schema, ".env.example": "A=\nB=\n" })).exampleOutOfDate).toBe(false);
    fs.writeFileSync(path.join(dir, ".env.example"), "A=1\nOLD=sk-example-never-print-this\n");
    const stale = runCheck(findProject(dir));
    expect(stale.exampleOutOfDate).toBe(true);
    expect(JSON.stringify(stale) + formatCheck(stale)).not.toContain("never-print");
    fs.rmSync(path.join(dir, ".env.example"));
    expect(runCheck(findProject(dir)).exampleOutOfDate).toBe(false); // no example: nothing to be out of date
  });

  it("an unparseable .env.example cannot be verified", () => {
    const r = runCheck(project({ ".env.schema": "A=\n", ".env.example": 'A="unterminated\n' }));
    expect(r.cannotVerify.join("\n")).toContain(".env.example");
  });

  it("reports a non-sensitive value that fails its @type by key only, and never lists a sensitive key as invalid", () => {
    const r = runCheck(
      project({
        ".env.schema": "# @sensitive=false\n# @type=port\nPORT=\n\n# @sensitive\n# @type=enum(a,b)\nMODE=\n",
        ".env": "PORT=notaport\nMODE=zzz\n",
      }),
    );
    expect(r.invalidValue).toEqual(["PORT"]);
  });

  it("lists undeclared keys in value files (declared names only, as listEnv does)", () => {
    const r = runCheck(project({ ".env.schema": "A=\n", ".env": "A=1\nSTRAY_KEY=1\n" }));
    expect(r.undeclaredInValues).toEqual(["STRAY_KEY"]);
  });

  it("a clean project has no problems and says so", () => {
    const p = project({
      ".env.schema": "# @sensitive=false\n# @required\nA=\n",
      ".env": "A=1\n",
      "src/a.ts": "process.env.A\n",
      ".env.example": "A=\n",
    });
    const r = runCheck(p);
    expect(r).toEqual(EMPTY);
    expect(formatCheck(r)).toBe("giraffe check: no problems found");
  });
});

// ---------------------------------------------------------------------------------------------------
describe("formatCheck", () => {
  it("formatCheck output for the drift fixture matches the snapshot", () => {
    fs.cpSync(new URL("../fixtures/drift", import.meta.url), dir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, ".gitignore"), GITIGNORE);
    fs.writeFileSync(
      path.join(dir, ".env"),
      [
        "PORT=3000",
        "API_TOKEN=sk_live_abcdefghijklmnopqrstuvwxyz",
        "SPACED_SECRET='has a space in this secret value'",
        "SHORT_SECRET=abc",
        "SITE_URL=not-a-url",
        "TYPO_KEY=typo-secret-value-1234567890",
        "UNUSED_KEY=x",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(dir, ".env.local"), "export NOTE_TEXT='hello big world'\n");
    const report = runCheck(findProject(dir));
    const out = formatCheck(report);

    expect(out).toBe(
      [
        "giraffe check: 11 problems found",
        "- missing value: DB_PASSWORD (required)",
        "- invalid value: SITE_URL",
        "- used in code, not in .env.schema: PY_ONLY_KEY",
        "- used in code, not in .env.schema: UNDECLARED_IN_CODE",
        "- in .env.schema, never used in code: UNUSED_KEY",
        "- unknown decorator: TYPO_KEY @Sensitive (a misspelled marker: the key is treated as sensitive)",
        "- short secret: SHORT_SECRET",
        "- docker run may misread the value of: NOTE_TEXT",
        "- 1 secret values may be misread by docker run; open giraffe ui to see which",
        "- export line in .env.local",
        "- .env.example keys differ from .env.schema",
        "Run giraffe ui to fix values.",
      ].join("\n"),
    );

    // The sensitive key with a space is counted, never named; no secret value appears anywhere.
    expect(report.secretParserWarnings).toBe(1);
    expect(report.parserSensitive).toEqual(["NOTE_TEXT"]);
    const everything = JSON.stringify(report) + out;
    for (const leak of ["SPACED_SECRET", "has a space", "sk_live_", "abc", "typo-secret", "must-never-print", "3000"]) {
      expect(everything).not.toContain(leak);
    }
  });
});

// ---------------------------------------------------------------------------------------------------
describe("fail closed", () => {
  const TOKEN_NAME = "Xq9TokenBody7zQ"; // `Xq9TokenBody7zQ==` pasted on its own line parses as this key with value "="
  const SCHEMA = "# @required\n# @type=enum(alpha,beta)\nMODE=\n\n# @required\nAPI_KEY=\n";
  const ENV = `MODE=zzz-not-an-option\nAPI_KEY=a-long-secret-value-0123456789\n${TOKEN_NAME}==\n`;
  const noOk = (text: string) => {
    expect(text).not.toMatch(/\bOK\b/i);
    expect(text).not.toContain("all required keys are set");
    expect(text).not.toContain("no problems");
  };

  it("check fails closed on a broken layer and prints nothing it must not", async () => {
    project({ ".env.schema": SCHEMA, ".env": ENV, ".env.local": 'BROKEN="unterminated\n', "src/a.ts": "process.env.MODE; process.env.API_KEY;\n" });
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCheckCommand(dir, [], { out: (s) => out.push(s), err: (s) => err.push(s) });
    const text = [...out, ...err].join("\n");

    expect(code).toBe(1);
    expect(text).toContain("cannot verify");
    expect(text).toContain(".env.local"); // the file NAME only
    noOk(text);
    expect(text).not.toContain(TOKEN_NAME);
    expect(text).not.toMatch(/invalid/i); // no validity line for the sensitive enum key
    expect(text).not.toContain("zzz-not-an-option");
    expect(text).not.toContain("unterminated");
    expect(text).not.toContain("missing value"); // no value-derived list from a layer that cannot be trusted

    const report = runCheck(findProject(dir));
    expect(report.cannotVerify.length).toBeGreaterThan(0);
    expect(JSON.stringify(report)).not.toContain(TOKEN_NAME);
  });

  it("with every layer readable, a withheld token name and a sensitive key's validity are still never printed", () => {
    project({ ".env.schema": SCHEMA, ".env": ENV, "src/a.ts": "process.env.MODE; process.env.API_KEY;\n" });
    const r = runCheck(findProject(dir));
    const text = JSON.stringify(r) + formatCheck(r);
    expect(r.invalidValue).toEqual([]);
    expect(r.undeclaredInValues).toEqual([]);
    expect(text).not.toContain(TOKEN_NAME);
    expect(text).not.toContain("MODE");
    expect(formatCheck(r)).not.toMatch(/invalid/i);
    expect(text).toContain("hidden"); // the count-only note
  });

  it("an unreadable schema cannot be verified either", async () => {
    project({ ".env.schema": 'A="unterminated\n', ".env": "A=1\n" });
    const r = runCheck(findProject(dir));
    expect(r.cannotVerify.length).toBeGreaterThan(0);
    const text = formatCheck(r);
    noOk(text);
    expect(text).not.toContain("unterminated");
  });

  it("an environment-specific file that is not applied makes the result unverifiable", () => {
    project({ ".env.schema": "# @currentEnv=$APP_ENV\n\n# @required\nAPP_ENV=\n", ".env.staging": "APP_ENV=x\n" });
    const r = runCheck(findProject(dir));
    expect(r.cannotVerify.length).toBeGreaterThan(0);
    noOk(formatCheck(r));
  });
});

// ---------------------------------------------------------------------------------------------------
describe("giraffe check command", () => {
  const run = async (args: string[] = []) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCheckCommand(dir, args, { out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("exits 0 and prints the clean message when nothing is wrong", async () => {
    project({ ".env.schema": "# @sensitive=false\nA=\n", ".env": "A=1\n", "src/a.ts": "process.env.A\n", ".env.example": "A=\n" });
    expect(await run()).toEqual({ code: 0, out: `giraffe check: no problems found\n\n${LIMITS_STATEMENT}`, err: "" }); // Task 15: check also prints the limits statement
  });

  it("exits 1 and prints the report when a list is non-empty", async () => {
    project({ ".env.schema": "# @required\nA=\n", ".env": "", "src/a.ts": "process.env.A\n" });
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("missing value: A (required)");
    expect(r.out.endsWith(`Run giraffe ui to fix values.\n\n${LIMITS_STATEMENT}`)).toBe(true); // Task 15: then the limits statement
  });

  it("exits 1 with a message when there is no project, and 2 for unexpected arguments", async () => {
    expect((await run()).code).toBe(1);
    expect((await run()).err).toContain(".env.schema");
    expect((await run(["--bogus"])).code).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------
describe("fix round 1", () => {
  const cmd = async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCheckCommand(dir, [], { out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, text: [...out, ...err].join("\n") };
  };

  it("a value file giraffe refuses (link leaving the project) cannot be verified: cannot verify, exit 1, no OK, no link target", async () => {
    const target = path.join(outside, "elsewhere-secret.env");
    fs.writeFileSync(target, "A=\n");
    project({ ".env.schema": "# @required\nA=\n", ".env": "A=1\n", "src/a.ts": "process.env.A\n", ".env.example": "A=\n" });
    fs.symlinkSync(target, path.join(dir, ".env.local"));
    const { code, text } = await cmd();
    expect(code).toBe(1);
    expect(text).toContain("cannot verify");
    expect(text).toContain(".env.local");
    expect(text).not.toContain("elsewhere-secret");
    expect(text).not.toContain(outside);
    expect(text).not.toMatch(/\bOK\b|no problems|all required/i);
    expect(text).not.toContain("missing value");
  });

  it("a directory or a dangling link named like a value file cannot be verified either", async () => {
    project({ ".env.schema": "A=\n", ".env": "A=1\n", "src/a.ts": "process.env.A\n", ".env.example": "A=\n" });
    fs.mkdirSync(path.join(dir, ".env.local"));
    fs.symlinkSync(path.join(outside, "missing-target"), path.join(dir, ".env.staging"));
    const { code, text } = await cmd();
    expect(code).toBe(1);
    expect(text).toContain("cannot verify: .env.local is not an allowed project file");
    expect(text).toContain("cannot verify: an environment-specific value file is not an allowed project file");
    expect(text).not.toContain("missing-target");
    expect(text).not.toContain("no problems");
  });

  it("surfaces an unknown decorator in an applied value file, naming the key", () => {
    const r = runCheck(project({ ".env.schema": "# @sensitive=false\nA=\n", ".env": "# @sensitve=false\nA=abcdefghijklmnopqrstuvwxyz\n", "src/a.ts": "process.env.A\n", ".env.example": "A=\n" }));
    expect(r.unknownDecorators).toEqual(["A @sensitve"]);
    expect([r.schemaUnknownDecorators, r.valueFileUnknownDecorators]).toEqual([[], [{ key: "A", decorator: "sensitve" }]]); // Task 14 I7
    expect(formatCheck(r)).toBe(
      [
        "giraffe check: 1 problem found",
        "- unknown decorator: A @sensitve (a misspelled marker: the key is treated as sensitive)",
        "Run giraffe ui to fix values.",
      ].join("\n"),
    );
  });

  it("never names a withheld token-shaped undeclared key that carries an unknown decorator; counts it instead", () => {
    const name = "Xq9TokenBody7zQ";
    const r = runCheck(project({ ".env.schema": "A=\n", ".env": `A=1\n# @weird\n${name}==\n`, "src/a.ts": "process.env.A\n", ".env.example": "A=\n" }));
    const text = JSON.stringify(r) + formatCheck(r);
    expect(text).not.toContain(name);
    expect(text).not.toContain("@weird");
    expect(r.hiddenUnknownDecorators).toBe(1);
    expect(formatCheck(r)).toContain("1 unknown decorators in value files (names withheld; the keys are treated as sensitive)");
  });

  it("reports a misspelled schema header decorator", () => {
    const r = runCheck(project({ ".env.schema": "# @defaultSensitve=false\n\n# @sensitive=false\nA=\n", "src/a.ts": "process.env.A\n", ".env.example": "A=\n" }));
    expect(formatCheck(r)).toBe(
      [
        "giraffe check: 1 problem found",
        "- schema header: @defaultSensitve (not a recognised header decorator); the defaults stay sensitive",
        "Run giraffe ui to fix values.",
      ].join("\n"),
    );
  });

  it("does not report a header @proxy (varlock allows it at the root), and the defaults still stay sensitive", () => {
    const files = { "src/a.ts": "process.env.A\n", ".env.example": "A=\n", ".env": "A=1\n" };
    const r = runCheck(project({ ...files, ".env.schema": "# @defaultSensitive=false @proxy\n\nA=\n" }));
    expect(r.headerDecoratorIssues).toEqual([]);
    expect(formatCheck(r)).not.toContain("schema header");
    expect(loadSchema(findProject(dir)).map((i) => i.sensitive)).toEqual([true]);
    // only the exact name at the root: another case, or a detached block, is still a mistake varlock rejects
    fs.writeFileSync(path.join(dir, ".env.schema"), "# @Proxy\n\nA=\n");
    expect(runCheck(findProject(dir)).headerDecoratorIssues).toEqual(["@Proxy (an item decorator in the schema header)"]);
    fs.writeFileSync(path.join(dir, ".env.schema"), "A=\n\n# @proxy\n\nB=\n");
    expect(runCheck(findProject(dir)).headerDecoratorIssues).toEqual(["@proxy (in a comment block detached from any item)"]);
  });

  it("reports an item decorator in the header and a decorator in a detached comment block", () => {
    const header = runCheck(project({ ".env.schema": "# @sensitive=false\n\nA=\n", "src/a.ts": "process.env.A\n", ".env.example": "A=\n" }));
    expect(header.headerDecoratorIssues).toEqual(["@sensitive (an item decorator in the schema header)"]);
    fs.writeFileSync(path.join(dir, ".env.schema"), "# @defaultSensitive=false\n\nA=\n\n# @sensitive=false\n\nB=\n");
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "process.env.A; process.env.B;\n");
    fs.writeFileSync(path.join(dir, ".env.example"), "A=\nB=\n");
    const orphan = runCheck(findProject(dir));
    expect(formatCheck(orphan)).toBe(
      [
        "giraffe check: 1 problem found",
        "- schema header: @sensitive (in a comment block detached from any item); the defaults stay sensitive",
        "Run giraffe ui to fix values.",
      ].join("\n"),
    );
  });

  it("an `export` line inside a sensitive multi-line value is not an export line; a genuine one still is", () => {
    const files = {
      ".env.schema": "# @sensitive\nSECRET=\n\n# @sensitive=false\nA=\n",
      ".env": 'SECRET="first line of the key\nexport foo\nlast line"\n',
    };
    expect(runCheck(project(files)).exportLines).toEqual([]);
    fs.writeFileSync(path.join(dir, ".env.local"), "export A=1\n");
    expect(runCheck(findProject(dir)).exportLines).toEqual([".env.local"]);
  });

  it("a project that is not a git repository exits 1 with the gitignore cannot-verify line", async () => {
    project({ ".env.schema": "# @sensitive=false\nA=\n", ".env": "A=1\n", "src/a.ts": "process.env.A\n", ".env.example": "A=\n" }, { git: false });
    const { code, text } = await cmd();
    expect(code).toBe(1);
    expect(text).toContain("Cannot verify .gitignore coverage");
  });
});

describe("fix round 2: export lines below comment blocks", () => {
  const exports = (env: string) =>
    runCheck(project({ ".env.schema": "# @sensitive=false\nA=\n\n# @sensitive=false\nB=\n", ".env": env })).exportLines;
  const LONG = `# ${"a very long description line ".repeat(6)}\n# @sensitive=false\n`;

  it("reports export below a plain comment, a decorator block, and a comment block longer than 64 characters", () => {
    expect(exports("# the A value\nexport A=1\n")).toEqual([".env"]);
    expect(exports("# @sensitive\nexport A=1\n")).toEqual([".env"]);
    expect(exports(`${LONG}export A=1\n`)).toEqual([".env"]);
    expect(exports("# the A value\nexport A=1\n# @sensitive=false\nexport B=2\n")).toEqual([".env"]);
    const r = runCheck(findProject(dir));
    expect(formatCheck(r)).toContain("export line in .env");
  });

  it("a bare export is reported; a quoted multi-line value with an export line, even under a comment, is not", () => {
    expect(exports("export A=1\n")).toEqual([".env"]);
    expect(exports(`${LONG}A="line one\nexport foo\nline three"\n`)).toEqual([]);
    expect(exports('# note\nA="x\n# c\nexport foo"\n')).toEqual([]);
  });
});

describe("fix round 3: export detection is linear", () => {
  it("startsWithExport finishes fast on thousands of indented comment lines, with the right answers", () => {
    for (const n of [30, 5000, 20000]) {
      const block = "  # c\n".repeat(n);
      const t0 = performance.now();
      expect(startsWithExport(`${block}A=1\n`)).toBe(false);
      expect(startsWithExport(`${block}export A=1\n`)).toBe(true);
      expect(startsWithExport(`${"  #\n".repeat(n)}X`)).toBe(false);
      expect(performance.now() - t0).toBeLessThan(500);
    }
    expect(startsWithExport("# a\n  # b\nexport A=1\n")).toBe(true);
    expect(startsWithExport('# a\nA="x\nexport y"\n')).toBe(false);
  });

  it("runCheck stays fast with a long indented comment block above a key (the parser rejects it: cannot verify, not a hang)", () => {
    const env = `${"  # c\n".repeat(5000)}A=1\n`;
    const t0 = performance.now();
    const r = runCheck(project({ ".env.schema": "# @sensitive=false\nA=\n", ".env": env }));
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(r.exportLines).toEqual([]);
    expect(r.cannotVerify.length).toBeGreaterThan(0);
  });

  it("an item's span never starts inside the previous item's quoted value", () => {
    // Probed with the parser: a quoted value holding `\n#` and `export` lines belongs wholly to its own item.
    const env = 'A="x\n#\nexport y"\n# c\nB=2\nC="v\n# d\nexport z\n#"\nD=1\n';
    const r = runCheck(project({ ".env.schema": "# @sensitive=false\nA=\n\n# @sensitive=false\nB=\n\n# @sensitive=false\nC=\n\n# @sensitive=false\nD=\n", ".env": env }));
    expect(r.exportLines).toEqual([]);
    fs.writeFileSync(path.join(dir, ".env"), `${env}# e\nexport E=1\n`);
    expect(runCheck(findProject(dir)).exportLines).toEqual([".env"]);
  });
});


describe("fix round 4: value-file decorator names are never printed unless they are short near-misses", () => {
  const TOKENS = [
    "ghp_Zq8wX3mK7vT2pL9rB4nC6yH1jD5fG0sA8eQw", // ghp_ + 36 alphanumerics
    "sk_live_51HqZr7XkP2mWv9TbN4cJ8dYf",
    "AKIAZQ7XK2MW9TBN4CJ8",
  ];
  const SCHEMA = "# @required\nAPI_KEY=\n";
  const BASE = { ".env.schema": SCHEMA, "src/a.ts": "process.env.API_KEY\n", ".env.example": "API_KEY=\n" };
  const COUNT_LINE = "- 1 unknown decorators in value files (names withheld; the keys are treated as sensitive)";
  const cmd = async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCheckCommand(dir, [], { out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, text: [...out, ...err].join("\n") };
  };

  /** Every 6-character window of `s`: none may appear anywhere in the output. */
  function expectNoPieceOf(s: string, text: string): void {
    for (let i = 0; i + 6 <= s.length; i++) expect(text, `window ${s.slice(i, i + 6)}`).not.toContain(s.slice(i, i + 6));
  }

  for (const file of [".env", ".env.local"]) {
    for (const token of TOKENS) {
      it(`a token-shaped decorator on a listed key in ${file} is counted, never named (${token.slice(0, 4)}...)`, async () => {
        const files: Record<string, string> = { ...BASE, ".env": "API_KEY=abc\n" };
        files[file] = `# @${token}\nAPI_KEY=abcdefghijklmnopqrstuvwxyz\n`;
        const r = runCheck(project(files));
        expect(r.cannotVerify).toEqual([]); // the parser accepted the name: the absence below is not vacuous
        expect(r.hiddenUnknownDecorators).toBe(1);
        expect(r.unknownDecorators).toEqual([]);
        const formatted = formatCheck(r);
        expect(formatted.split("\n")).toContain(COUNT_LINE);
        expectNoPieceOf(token, formatted);
        expectNoPieceOf(token, JSON.stringify(r));
        const { code, text } = await cmd();
        expect(code).toBe(1);
        expect(text).toContain(COUNT_LINE);
        expectNoPieceOf(token, text);
      });
    }
  }

  it("a near-miss of a built-in on a listed key is still named, in .env and in .env.local", () => {
    const r = runCheck(project({ ...BASE, ".env": "# @sensitve=false\nAPI_KEY=abcdefghijklmnopqrstuvwxyz\n", ".env.local": "# @Sensitive\n# @sensitiv\nAPI_KEY=abcdefghijklmnopqrstuvwxyz\n" }));
    expect(r.cannotVerify).toEqual([]);
    expect(r.unknownDecorators).toEqual(["API_KEY @Sensitive", "API_KEY @sensitiv", "API_KEY @sensitve"]);
    expect(r.hiddenUnknownDecorators).toBe(0);
    expect(formatCheck(r)).toContain("- unknown decorator: API_KEY @sensitve (a misspelled marker: the key is treated as sensitive)");
  });

  it("a name far from every built-in, or too long, is counted even on a listed key", () => {
    const r = runCheck(project({ ...BASE, ".env": "# @weird\n# @sensitiveSensitive\nAPI_KEY=abcdefghijklmnopqrstuvwxyz\n" }));
    expect(r.cannotVerify).toEqual([]);
    expect(r.unknownDecorators).toEqual([]);
    expect(r.hiddenUnknownDecorators).toBe(2);
    const text = formatCheck(r) + JSON.stringify(r);
    expect(text).not.toContain("weird");
    expect(text).not.toContain("sensitiveSensitive");
  });

  it("a token-shaped decorator on a withheld token-shaped undeclared key names neither", () => {
    const key = "Xq9TokenBody7zQwErT";
    const token = TOKENS[0]!;
    const r = runCheck(project({ ...BASE, ".env": `API_KEY=abcdefghijklmnopqrstuvwxyz\n# @${token}\n${key}==\n` }));
    expect(r.cannotVerify).toEqual([]);
    expect(r.hiddenUnknownDecorators).toBe(1);
    const formatted = formatCheck(r);
    expect(formatted.split("\n")).toContain(COUNT_LINE);
    for (const text of [formatted, JSON.stringify(r)]) {
      expectNoPieceOf(token, text);
      expectNoPieceOf(key, text);
    }
  });

  it("a near-miss on a withheld key is counted, not named", () => {
    const key = "Xq9TokenBody7zQwErT";
    const r = runCheck(project({ ...BASE, ".env": `API_KEY=abcdefghijklmnopqrstuvwxyz\n# @sensitve\n${key}==\n` }));
    expect(r.cannotVerify).toEqual([]);
    expect(r.unknownDecorators).toEqual([]);
    expect(r.hiddenUnknownDecorators).toBe(1);
    expectNoPieceOf(key, formatCheck(r) + JSON.stringify(r));
  });

  it("schema-file unknown decorators keep being named (the schema holds no secrets)", () => {
    const r = runCheck(project({ ".env.schema": "# @sensitve=false\nA=\n\n# @Sensitive\nB=\n", "src/a.ts": "process.env.A; process.env.B\n", ".env.example": "A=\nB=\n", ".env": "A=1\nB=2\n" }));
    expect(r.unknownDecorators).toEqual(["A @sensitve", "B @Sensitive"]);
    expect(formatCheck(r)).toContain("- unknown decorator: A @sensitve (a misspelled marker: the key is treated as sensitive)");
  });

  it("gitignore warnings never print an environment-specific file name", () => {
    project({ ...BASE, ".env": "API_KEY=abcdefghijklmnopqrstuvwxyz\n", ".env.zqprodenv": "API_KEY=x\n" });
    fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n");
    const r = runCheck(findProject(dir));
    expect(r.gitignoreWarnings).toEqual(["an environment-specific value file is not ignored by git: it may hold secrets and could be committed."]);
    expect(formatCheck(r) + JSON.stringify(r)).not.toContain("zqprodenv");
  });
});

// ---------------------------------------------------------------------------------------------------
// Task 14 carry (after Task 13 rounds 3-4): the odd-value-file block that the browser and `giraffe set` enforce is
// diagnosed by `giraffe check` too, through label() and a count, never the raw file name.
describe("odd value-file names (case variants, non-ASCII)", () => {
  const ODD_BASE = { ".env.schema": "# @sensitive=false\nA=\n", "src/a.ts": "process.env.A\n", ".env.example": "A=\n", ".env": "A=1\n" };
  const BIDI = ".env.\u202Eevil";

  it("a bidi-override file name is reported by label and count only, and the report cannot verify values", () => {
    const r = runCheck(project({ ...ODD_BASE, [BIDI]: "A=2\n" }));
    expect(r.oddValueFiles).toBe(1);
    expect(r.cannotVerify.some((c) => c.includes("an unusually named value file") && c.startsWith("1 value file"))).toBe(true);
    const formatted = formatCheck(r);
    expect(formatted).toMatch(/^giraffe check: could not complete/);
    expect(formatted).toContain("an unusually named value file");
    for (const text of [formatted, JSON.stringify(r)]) {
      expect(text).not.toContain("\u202E");
      expect(text).not.toContain("evil");
    }
  });

  it("case variants are counted per label (.ENV.LOCAL and .env.LOCAL)", () => {
    const r = runCheck(project({ ...ODD_BASE, ".ENV.LOCAL": "A=2\n", ".env.LOCAL": "A=3\n" }));
    // on a case-insensitive volume both names may be the same file: count what the directory lists
    expect(r.oddValueFiles).toBeGreaterThanOrEqual(1);
    expect(r.cannotVerify.join("\n")).toMatch(/\d value files? named with unusual letter case/);
    expect(formatCheck(r) + JSON.stringify(r)).not.toMatch(/\.ENV\.LOCAL|\.env\.LOCAL/);
  });

  it("giraffe check exits 1 and prints the label and count, never the name", async () => {
    project({ ...ODD_BASE, [BIDI]: "A=2\n" });
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCheckCommand(dir, [], { out: (s) => out.push(s), err: (s) => err.push(s) });
    expect(code).toBe(1);
    const text = out.join("\n") + err.join("\n");
    expect(text).toContain("cannot verify: 1 value file named with unusual letter case or non-ASCII characters (an unusually named value file)");
    expect(text).not.toContain("\u202E");
  });

  it("without odd names, nothing changes (count 0)", () => {
    const r = runCheck(project(ODD_BASE));
    expect(r.oddValueFiles).toBe(0);
    expect(r.cannotVerify).toEqual([]);
  });

  it("gitignore: false skips the synchronous git check (the MCP server runs the async one)", () => {
    project(ODD_BASE);
    fs.writeFileSync(path.join(dir, ".gitignore"), "");
    expect(runCheck(findProject(dir)).gitignoreWarnings.length).toBeGreaterThan(0);
    expect(runCheck(findProject(dir), { gitignore: false }).gitignoreWarnings).toEqual([]);
  });
});
