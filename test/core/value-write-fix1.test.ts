// Task 13 fix round 1: symlinked value targets (C1), saved-but-not-effective (minor 1), empty value, lone surrogate (minor 2).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProject, PathNotAllowedError, symlinkedValueFiles, writableValueFilePath } from "../../src/core/project.js";
import { readValues } from "../../src/core/status.js";
import { writeValue, type ValueWriteResult } from "../../src/core/value-write.js";

// After a successful guardedWrite, make the effective-value read report a different value (an override).
const hook = vi.hoisted(() => ({ overrideAfterWrite: null as string | null, written: false }));
vi.mock("../../src/core/guarded-write.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/guarded-write.js")>();
  return {
    ...actual,
    guardedWrite: (...a: Parameters<typeof actual.guardedWrite>) => {
      hook.written = true;
      return actual.guardedWrite(...a);
    },
  };
});
vi.mock("../../src/core/status.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/status.js")>();
  return {
    ...actual,
    readValues: (...a: Parameters<typeof actual.readValues>) => {
      const m = actual.readValues(...a);
      if (hook.written && hook.overrideAfterWrite !== null && a[1] === undefined) m.set("API_KEY", hook.overrideAfterWrite);
      return m;
    },
  };
});

const SCHEMA = "# @defaultSensitive=false\n# @sensitive\nAPI_KEY=\nPORT=3000\n";
const SECRET = "sk_live_USER_SECRET_1234";
let dir: string;
const p = (n: string) => path.join(dir, n);
const write = (key: string, value: unknown, acknowledged = false) => writeValue(dir, key, value, { wait: false, acknowledged });
const code = (r: ValueWriteResult) => (r.status === "refused" ? r.code : r.status);

/** Every entry under the project (recursively), with link targets and file bytes. */
function snapshotAll(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const n of fs.readdirSync(path.join(dir, rel))) {
      const r = path.join(rel, n);
      const st = fs.lstatSync(p(r));
      if (st.isSymbolicLink()) out[r] = `link:${fs.readlinkSync(p(r))}`;
      else if (st.isDirectory()) {
        out[r] = "dir";
        walk(r);
      } else out[r] = fs.readFileSync(p(r)).toString("base64");
    }
  };
  walk("");
  return out;
}

beforeEach(() => {
  hook.overrideAfterWrite = null;
  hook.written = false;
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-vwf1-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("C1: a value file that is a symlink is never written through", () => {
  const cases: Array<[string, string, () => void]> = [
    [".env.local", "notes.txt", () => fs.writeFileSync(p("notes.txt"), "my notes\n")],
    [".env.local", ".env.schema", () => {}],
    [".env", ".env.example", () => fs.writeFileSync(p(".env.example"), "API_KEY=\n")],
    [".env", "public/robots.txt", () => (fs.mkdirSync(p("public")), fs.writeFileSync(p("public/robots.txt"), "User-agent: *\n"))],
  ];
  for (const [link, target, setup] of cases) {
    it(`${link} -> ${target}: refused with SYMLINK_TARGET; nothing anywhere changes`, () => {
      setup();
      if (link === ".env.local") fs.writeFileSync(p(".env"), "PORT=1\n", { mode: 0o600 });
      fs.symlinkSync(target, p(link));
      expect(symlinkedValueFiles(findProject(dir))).toEqual([link]);
      const before = snapshotAll();
      for (const key of ["API_KEY", "PORT"]) {
        const r = write(key, SECRET);
        expect(code(r)).toBe("SYMLINK_TARGET");
        expect(JSON.stringify(r)).not.toContain(SECRET);
      }
      expect(snapshotAll()).toEqual(before);
    });
  }

  it("a dangling symlink or a symlink to a directory also blocks every write (nothing created)", () => {
    fs.writeFileSync(p(".env"), "PORT=1\n", { mode: 0o600 });
    fs.symlinkSync("missing-target", p(".env.local"));
    let before = snapshotAll();
    expect(code(write("API_KEY", SECRET))).toBe("SYMLINK_TARGET"); // round 2 (c)
    expect(snapshotAll()).toEqual(before);
    expect(fs.existsSync(p("missing-target"))).toBe(false);
    fs.rmSync(p(".env.local"));
    fs.mkdirSync(p("adir"));
    fs.symlinkSync("adir", p(".env.local"));
    before = snapshotAll();
    expect(code(write("API_KEY", SECRET))).toBe("SYMLINK_TARGET"); // round 2 (c)
    expect(snapshotAll()).toEqual(before);
  });

  it("the first-save path refuses a symlinked .env (no file created through it)", () => {
    fs.symlinkSync("created-elsewhere.txt", p(".env"));
    const before = snapshotAll();
    expect(code(write("API_KEY", SECRET))).toBe("SYMLINK_TARGET"); // round 2 (c)
    expect(snapshotAll()).toEqual(before);
  });

  it("source: guardedWrite receives the UNRESOLVED path (its own SYMLINK_TARGET check sees the link)", () => {
    const src = fs.readFileSync(path.resolve("src/core/value-write.ts"), "utf8");
    expect(src).not.toMatch(/resolveAllowedPath\(/);
    expect(src).toMatch(/symlinkedValueFiles\(/);
  });
});

describe("minor 1: saved but not effective", () => {
  it('saving "" writes the quoted empty form (it overrides lower layers) and needs the docker-run acknowledgement', () => {
    fs.writeFileSync(p(".env"), "API_KEY=base_value\n", { mode: 0o600 });
    fs.writeFileSync(p(".env.local"), "API_KEY=local_value\n", { mode: 0o600 });
    expect(write("API_KEY", "")).toEqual({ status: "needs-ack", misreadBy: ["docker-run"], reason: "empty" });
    const r = write("API_KEY", "", true);
    expect(r).toMatchObject({ status: "saved", effective: true });
    expect(fs.readFileSync(p(".env.local"), "utf8")).toBe('API_KEY=""\n');
    expect(readValues(findProject(dir)).get("API_KEY")).toBe("");
  });

  it("a write that another layer still overrides is reported as saved but not effective (post-write check)", () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
    hook.overrideAfterWrite = "someone_elses_value";
    const r = write("API_KEY", "newvalue");
    expect(r).toMatchObject({ status: "saved", effective: false });
    expect(JSON.stringify(r)).not.toContain("someone_elses_value");
    hook.overrideAfterWrite = null;
    expect(write("API_KEY", "newvalue2")).toMatchObject({ status: "saved", effective: true });
  });
});

describe("minor 2: lone surrogates", () => {
  it("a value that is not well-formed Unicode is INVALID_VALUE (not 'can't safely edit this file')", () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
    for (const v of ["\ud800", "a\udc00b", "x\ud83d"]) expect(code(write("API_KEY", v))).toBe("INVALID_VALUE");
    expect(fs.readFileSync(p(".env"), "utf8")).toBe("API_KEY=old\n");
  });
});

describe("writableValueFilePath (the write-time path check, independent of the pre-lock scan)", () => {
  it("returns the unresolved path of a regular file and refuses a link, a directory and an unlisted name", () => {
    fs.writeFileSync(p(".env"), "API_KEY=a\n", { mode: 0o600 });
    fs.writeFileSync(p("real.txt"), "API_KEY=b\n", { mode: 0o600 });
    fs.symlinkSync(p("real.txt"), p(".env.local"));
    fs.mkdirSync(p(".env.dev"));
    const project = findProject(dir);
    const root = fs.realpathSync(dir);
    expect(writableValueFilePath(project, ".env")).toBe(path.join(root, ".env"));
    for (const n of [".env.local", ".env.dev", ".env.nope"]) {
      expect(() => writableValueFilePath({ ...project, valueFiles: [...project.valueFiles, n] }, n)).toThrow(PathNotAllowedError);
    }
  });
});
