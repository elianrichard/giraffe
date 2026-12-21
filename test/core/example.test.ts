import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseEnvSpecDotEnvFile } from "@env-spec/parser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runExampleCommand } from "../../src/cli/example.js";
import { runCheck } from "../../src/core/check.js";
import { GENERATED_HEADER, renderExample, writeExample } from "../../src/core/example.js";
import { findProject, PathNotAllowedError, type Project } from "../../src/core/project.js";
import { loadSchema } from "../../src/core/schema.js";

let dir: string;
let outside: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-example-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-example-outside-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const SCHEMA = [
  "# @defaultSensitive=true",
  "# ---",
  "",
  "# The public URL.",
  "# Second line.",
  "# @sensitive=false",
  "# @example=https://example.com",
  "APP_URL=",
  "",
  "# @sensitive=false",
  "PLAIN=",
  "",
  "# Signing key.",
  "# @example=sk_live_abcdef123456",
  "API_KEY=",
  "",
].join("\n");

function project(schema = SCHEMA, files: Record<string, string> = {}): Project {
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n.env.*\n!.env.schema\n!.env.example\n");
  fs.writeFileSync(path.join(dir, ".env.schema"), schema);
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
  return findProject(dir);
}
const items = (p: Project) => loadSchema(p.schemaPath);
const exFile = () => path.join(dir, ".env.example");

describe("renderExample", () => {
  it("renders the description above each key", () => {
    const out = renderExample(items(project()));
    expect(out).toContain("# The public URL.\n# Second line.\nAPP_URL=https://example.com\n");
    expect(out).toContain("# Signing key.\nAPI_KEY=\n");
  });

  it("starts with the header, a blank line, ends with one newline, and has no CR", () => {
    const out = renderExample(items(project()));
    expect(out.startsWith(`${GENERATED_HEADER}\n\n`)).toBe(true);
    expect(out.endsWith("\n")).toBe(true);
    expect(out.endsWith("\n\n")).toBe(false);
    expect(out).not.toContain("\r");
  });

  it("is deterministic", () => {
    const p = project();
    expect(renderExample(items(p))).toBe(renderExample(items(p)));
  });

  it("sensitive keys never carry a real value, even with an @example", () => {
    const out = renderExample(items(project()));
    expect(out).toContain("\nAPI_KEY=\n");
    expect(out).not.toContain("sk_live_abcdef123456");
  });

  it("non-sensitive keys without an @example are empty", () => {
    expect(renderExample(items(project()))).toContain("\nPLAIN=\n");
  });

  it("a multi-line description (CRLF too) can never inject a non-comment line", () => {
    const out = renderExample([
      { key: "A", description: "one\r\nINJECTED=1\ntwo", sensitive: false, required: false, managed: false, unknownDecorators: [] },
    ]);
    expect(out).toContain("# one\n# INJECTED=1\n# two\nA=\n");
    expect(out).not.toContain("\r");
  });

  it("encodes a non-sensitive @example that needs quoting, and drops one that cannot be represented", () => {
    const base = { description: "", sensitive: false, required: false, managed: false, unknownDecorators: [] };
    const out = renderExample([
      { ...base, key: "A", example: "has space" },
      { ...base, key: "B", example: "line1\nline2" },
    ]);
    expect(out).toContain("A='has space'\n");
    expect(out).toContain("\nB=\n");
  });
});

describe("line-break safety", () => {
  const SEPS: [string, string][] = [["LS", "\u2028"], ["PS", "\u2029"], ["NEL", "\u0085"], ["VT", "\v"], ["FF", "\f"], ["NUL", "\0"], ["CR", "\r"], ["FS", "\x1c"], ["GS", "\x1d"], ["RS", "\x1e"], ["US", "\x1f"]];
  const base = { required: false, managed: false, unknownDecorators: [] };
  for (const [name, ch] of SEPS) {
    it(`a description or @example containing ${name} yields exactly the schema keys`, () => {
      const out = renderExample([
        { ...base, key: "A", description: `a${ch}EVIL=1`, sensitive: false, example: `x${ch}EVIL2=1` },
        { ...base, key: "B", description: `b${ch}`, sensitive: false },
      ]);
      const viaRegex = [...out.matchAll(/^[A-Z_0-9]+(?==)/gm)].map((m) => m[0]);
      expect(viaRegex).toEqual(["A", "B"]);
      const viaParser = parseEnvSpecDotEnvFile(out).configItems.map((i) => i.key);
      expect(viaParser).toEqual(["A", "B"]);
    });
  }
});

describe("writeExample", () => {
  it("creates a missing file, and check then sees it as up to date", () => {
    const p = project();
    expect(writeExample(p, { force: false })).toBe("written");
    expect(fs.readFileSync(exFile(), "utf8")).toBe(renderExample(items(p)));
    expect(runCheck(p).exampleOutOfDate).toBe(false);
  });

  it("check reports exampleOutOfDate after a key is added to the schema", () => {
    const p = project();
    writeExample(p, { force: false });
    fs.appendFileSync(path.join(dir, ".env.schema"), "# @sensitive=false\nNEW_KEY=\n");
    expect(runCheck(findProject(dir)).exampleOutOfDate).toBe(true);
  });

  it("a hand-written example with the same key set is not out of date", () => {
    const p = project(SCHEMA, { ".env.example": "APP_URL=x\nPLAIN=\nAPI_KEY=\n" });
    expect(runCheck(p).exampleOutOfDate).toBe(false);
  });

  it("refuses to overwrite a hand-written .env.example without --force", () => {
    const p = project(SCHEMA, { ".env.example": "MY_SECRET=hunter2-hand-written\n" });
    expect(writeExample(p, { force: false })).toBe("refused");
    expect(fs.readFileSync(exFile(), "utf8")).toBe("MY_SECRET=hunter2-hand-written\n");
  });

  it("overwrites a file that starts with GENERATED_HEADER", () => {
    const p = project(SCHEMA, { ".env.example": `${GENERATED_HEADER}\n\nOLD=1\n` });
    expect(writeExample(p, { force: false })).toBe("written");
    expect(fs.readFileSync(exFile(), "utf8")).toBe(renderExample(items(p)));
  });

  it("--force overwrites a hand-written file", () => {
    const p = project(SCHEMA, { ".env.example": "HAND=1\n" });
    expect(writeExample(p, { force: true })).toBe("written");
    expect(fs.readFileSync(exFile(), "utf8")).toBe(renderExample(items(p)));
  });

  it("never reads value files", () => {
    const p = project(SCHEMA, { ".env": "API_KEY=real-secret-value\nPLAIN=real-plain\nAPP_URL=real-url\n" });
    writeExample(p, { force: false });
    const out = fs.readFileSync(exFile(), "utf8");
    expect(out).not.toContain("real-secret-value");
    expect(out).not.toContain("real-plain");
    expect(out).not.toContain("real-url");
  });

  it("refuses a symlinked .env.example (and does not write through it)", () => {
    const p = project();
    const target = path.join(outside, "victim");
    fs.writeFileSync(target, "untouched");
    fs.symlinkSync(target, exFile());
    expect(() => writeExample(p, { force: true })).toThrow(PathNotAllowedError);
    expect(fs.readFileSync(target, "utf8")).toBe("untouched");
  });

  it("refuses a dangling symlink and a directory", () => {
    const p = project();
    fs.symlinkSync(path.join(outside, "nope"), exFile());
    expect(() => writeExample(p, { force: true })).toThrow(PathNotAllowedError);
    fs.unlinkSync(exFile());
    fs.mkdirSync(exFile());
    expect(() => writeExample(p, { force: true })).toThrow(PathNotAllowedError);
  });
});

describe("giraffe example (CLI)", () => {
  const run = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runExampleCommand(dir, args, { out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, text: [...out, ...err].join("\n") };
  };

  it("writes and reports a fixed line with the key count", async () => {
    project();
    const r = await run([]);
    expect(r.code).toBe(0);
    expect(r.text).toBe("Wrote .env.example (3 keys).");
  });

  it("refuses a hand-written file with exit 1, without echoing its content", async () => {
    project(SCHEMA, { ".env.example": "TOKEN=hunter2-hand-written\n" });
    const r = await run([]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("--force");
    expect(r.text).not.toContain("hunter2");
    expect(fs.readFileSync(exFile(), "utf8")).toBe("TOKEN=hunter2-hand-written\n");
  });

  it("--force overwrites", async () => {
    project(SCHEMA, { ".env.example": "TOKEN=hunter2\n" });
    expect((await run(["--force"])).code).toBe(0);
    expect(fs.readFileSync(exFile(), "utf8")).not.toContain("hunter2");
  });

  it("a symlink prints fixed text and exits 1", async () => {
    project();
    fs.symlinkSync(path.join(outside, "x"), exFile());
    const r = await run(["--force"]);
    expect(r.code).toBe(1);
    expect(r.text).not.toContain(outside);
  });

  it("an unparseable schema prints a fixed, accurate line (exit 1)", async () => {
    project();
    fs.chmodSync(path.join(dir, ".env.schema"), 0o000); // unreadable: loadSchema throws (message would carry the path)
    const r = await run([]);
    fs.chmodSync(path.join(dir, ".env.schema"), 0o600);
    expect(r.code).toBe(1);
    expect(r.text).toBe("Could not read .env.schema; fix it and try again.");
  });

  it("unknown flags are a usage error (2)", async () => {
    project();
    expect((await run(["--bogus"])).code).toBe(2);
    expect((await run(["--force", "extra"])).code).toBe(2);
  });
});
