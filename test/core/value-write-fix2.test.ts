// Task 13 fix round 2: writeValue does no git work (I2'), every symlinked `.env*` entry gives SYMLINK_TARGET (c), and
// case-variant / odd value-file names fail closed (d). Ordinary other-environment files are NOT blocked.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProject, symlinkedValueFiles } from "../../src/core/project.js";
import { caseVariantValueFiles } from "../../src/core/status.js";
import { writeValue, type ValueWriteResult } from "../../src/core/value-write.js";

const SCHEMA = "# @currentEnv=$APP_ENV @defaultSensitive=false\n\nAPP_ENV=development\n\n# @sensitive\nAPI_KEY=\n";
let dir: string;
const p = (n: string) => path.join(dir, n);
const write = (value = "new") => writeValue(dir, "API_KEY", value, { wait: false });
const code = (r: ValueWriteResult) => (r.status === "refused" ? r.code : r.status);

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-vwf2-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("I2': first save does no git work", () => {
  it("returns created + the created file's name and no warnings; a FIFO .gitignore cannot stall it", () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("mkfifo", [p(".gitignore")]);
    const t0 = Date.now();
    const r = write();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r).toMatchObject({ status: "saved", created: true, createdName: ".env", file: ".env" });
    expect("warnings" in r).toBe(false);
    expect(fs.readFileSync(p(".env"), "utf8")).toBe("API_KEY=new\n");
  });

  it("an existing file: created false, no createdName", () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
    const r = write();
    expect(r).toMatchObject({ status: "saved", created: false });
    expect("createdName" in r && (r as { createdName?: string }).createdName !== undefined).toBe(false);
  });
});

describe("(c) every symlinked .env* entry is a symlink refusal", () => {
  it("dangling, to a directory, and leaving the project: SYMLINK_TARGET (not UNREADABLE); nothing written", () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-vwf2-out-")));
    try {
      fs.writeFileSync(path.join(outside, "x"), "API_KEY=x\n");
      for (const target of [p("nowhere"), outside, path.join(outside, "x")]) {
        fs.symlinkSync(target, p(".env.local"));
        expect(symlinkedValueFiles(findProject(dir))).toEqual([".env.local"]);
        expect(code(write())).toBe("SYMLINK_TARGET");
        fs.rmSync(p(".env.local"));
      }
      fs.symlinkSync(p("nowhere"), p(".ENV.Weird")); // case-insensitive name filter
      expect(symlinkedValueFiles(findProject(dir))).toEqual([".ENV.Weird"]);
      fs.rmSync(p(".ENV.Weird"));
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
    expect(fs.readFileSync(p(".env"), "utf8")).toBe("API_KEY=old\n");
  });

  it("a non-link irregular entry (a directory) stays UNREADABLE", () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
    fs.mkdirSync(p(".env.local"));
    expect(code(write())).toBe("UNREADABLE");
  });
});

describe("(d) case-variant value files fail closed", () => {
  const variants = [".ENV.LOCAL", ".env.LOCAL", ".Env", ".env.Development", ".env.development.Local", ".ENV.production"];
  for (const name of variants) {
    it(`${name}: write refused with ODD_VALUE_FILE and its label; nothing written`, (ctx) => {
      fs.writeFileSync(p(".env"), "API_KEY=base\n", { mode: 0o600 });
      fs.writeFileSync(p(name), "API_KEY=upper\n", { mode: 0o600 });
      const names = fs.readdirSync(dir);
      if (!names.includes(name)) {
        // a case-insensitive volume (APFS, NTFS) folded the name onto .env: there is no second file to refuse
        const reason = `${name} is the same file as .env on this case-insensitive filesystem`;
        console.warn(`[value-write-fix2] skipped: ${reason}`);
        ctx.skip(reason);
      }
      expect(caseVariantValueFiles(findProject(dir))).toEqual([name]);
      const r = write();
      expect(r).toMatchObject({ status: "refused", code: "ODD_VALUE_FILE", file: "an unusually named value file" }); // round 3: neutral label
      expect(fs.readFileSync(p(".env"), "utf8")).toBe("API_KEY=base\n");
      expect(fs.readFileSync(p(name), "utf8")).toBe("API_KEY=upper\n");
    });
  }

  it("ordinary other-environment files and canonical names are NOT blocked", () => {
    fs.writeFileSync(p(".env"), "API_KEY=base\n", { mode: 0o600 });
    for (const n of [".env.local", ".env.development", ".env.development.local", ".env.production", ".env.production.local", ".env.bak"]) {
      fs.writeFileSync(p(n), "OTHER=1\n", { mode: 0o600 });
    }
    expect(caseVariantValueFiles(findProject(dir))).toEqual([]);
    expect(code(write())).toBe("saved");
  });
});

// fix round 3: APFS folds names with full Unicode case folding (`ſ` -> `s`, `ﬆ` -> `st`), which toLowerCase does not.
// Any non-ASCII `.env*` name is treated as odd (fail closed).
describe("(d') Unicode-folding names fail closed for write", () => {
  for (const [env, planted] of [
    ["staging", ".env.\u017ftaging"],
    ["test", ".env.te\ufb06"],
  ] as const) {
    it(`env ${env} with ${JSON.stringify(planted)}: ODD_VALUE_FILE, nothing written`, () => {
      fs.writeFileSync(p(".env.schema"), `# @currentEnv=$APP_ENV @defaultSensitive=false\n\nAPP_ENV=${env}\n\n# @sensitive\nAPI_KEY=\n`);
      fs.writeFileSync(p(".env"), "API_KEY=base\n", { mode: 0o600 });
      fs.writeFileSync(p(planted), "API_KEY=planted\n", { mode: 0o600 });
      expect(caseVariantValueFiles(findProject(dir))).toEqual([planted]);
      expect(write()).toMatchObject({ status: "refused", code: "ODD_VALUE_FILE", file: "an unusually named value file" });
      expect(fs.readFileSync(p(".env"), "utf8")).toBe("API_KEY=base\n");
    });
  }
});

