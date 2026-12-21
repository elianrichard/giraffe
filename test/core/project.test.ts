import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { guardedWrite } from "../../src/core/guarded-write.js";
import { setLiteralValue } from "../../src/core/line-editor.js";
import {
  findProject,
  gitignoreWarnings,
  NoSchemaError,
  resolveAllowedPath,
  VALUE_FILE_LOAD_ORDER,
} from "../../src/core/project.js";

let dir: string; // the temp dir as created
let outside: string; // a sibling temp dir, outside every project root
let root: string; // realpath of `dir` (os.tmpdir() may itself be a symlink, e.g. macOS /var)

const touch = (name: string, content = "") => fs.writeFileSync(path.join(dir, name), content);
const thrown = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a throw");
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-proj-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-out-"));
  root = fs.realpathSync(dir);
  touch(".env.schema", "A=\n");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("findProject", () => {
  it("root is the directory holding .env.schema", () => {
    fs.mkdirSync(path.join(dir, "a", "b"), { recursive: true });
    const p = findProject(path.join(dir, "a", "b"));
    expect(p.root).toBe(root);
    expect(p.schemaPath).toBe(path.join(root, ".env.schema"));
  });

  it("valueFiles lists .env and .env.* but not .env.schema or .env.example", () => {
    touch(".env");
    touch(".env.local");
    touch(".env.production");
    touch(".env.example");
    touch(".envrc");
    touch("other.txt");
    fs.mkdirSync(path.join(dir, ".env.d"));
    expect(findProject(dir).valueFiles).toEqual([".env", ".env.local", ".env.production"]);
  });

  it("valueFiles order is deterministic: varlock load order first, then the rest alphabetically", () => {
    for (const n of [".env.staging.local", ".env.production", ".env.local", ".env", ".env.staging"]) touch(n);
    expect(findProject(dir).valueFiles).toEqual([
      ".env",
      ".env.local",
      ".env.production",
      ".env.staging",
      ".env.staging.local",
    ]);
  });

  it("encodes varlock's load order in one constant", () => {
    expect(VALUE_FILE_LOAD_ORDER).toEqual([".env", ".env.local", ".env.[env]", ".env.[env].local"]);
  });

  it("NoSchemaError message tells the user to run \"varlock init\" and shows no stack", () => {
    const err = thrown(() => findProject(outside));
    expect(err).toBeInstanceOf(NoSchemaError);
    expect(err.name).toBe("NoSchemaError");
    expect(err.message).toContain("varlock init");
    expect(err.stack ?? "").not.toMatch(/\n\s+at /);
  });

  it("walks up to the nearest schema, not past it", () => {
    fs.mkdirSync(path.join(dir, "pkg"));
    fs.writeFileSync(path.join(dir, "pkg", ".env.schema"), "");
    expect(findProject(path.join(dir, "pkg")).root).toBe(path.join(root, "pkg"));
  });

  it("does not hang or crash on a symlink loop in the start path", () => {
    fs.symlinkSync("loop2", path.join(outside, "loop1"));
    fs.symlinkSync("loop1", path.join(outside, "loop2"));
    expect(thrown(() => findProject(path.join(outside, "loop1"))).message).toContain("varlock init");
  });
});

describe("resolveAllowedPath", () => {
  const NOT_ALLOWED = /not an allowed/;

  it("accepts names from the project's own list and returns the real path", () => {
    touch(".env", "A=1\n");
    const p = findProject(dir);
    expect(resolveAllowedPath(p, ".env")).toBe(path.join(root, ".env"));
    expect(resolveAllowedPath(p, ".env.schema")).toBe(path.join(root, ".env.schema"));
    expect(resolveAllowedPath(p, path.join(root, ".env"))).toBe(path.join(root, ".env"));
  });

  it("resolveAllowedPath only accepts names from the project's own list", () => {
    touch(".env");
    touch("notes.txt", "x");
    touch(".env.example");
    fs.mkdirSync(path.join(dir, "sub"));
    touch("sub/.env", "x");
    const p = findProject(dir);
    for (const bad of ["notes.txt", ".env.example", ".env.nope", "sub/.env", "./sub/.env", "", ".env/", "sub"]) {
      expect(thrown(() => resolveAllowedPath(p, bad)).message, bad).toMatch(NOT_ALLOWED);
    }
  });

  it("resolveAllowedPath rejects .., absolute paths outside root, and a symlinked value file pointing outside the root", () => {
    touch(".env");
    fs.writeFileSync(path.join(outside, "secret.env"), "S=1\n");
    fs.symlinkSync(path.join(outside, "secret.env"), path.join(dir, ".env.production"));
    const p = findProject(dir);
    expect(p.valueFiles).toContain(".env.production");
    const bad = [
      "../.env",
      `../${path.basename(root)}/.env`,
      path.join(outside, "secret.env"),
      path.join(root, "..", ".env"),
      ".env.production",
    ];
    for (const b of bad) expect(thrown(() => resolveAllowedPath(p, b)).message, b).toMatch(NOT_ALLOWED);
    expect(fs.readFileSync(path.join(outside, "secret.env"), "utf8")).toBe("S=1\n");
  });

  it("refuses a dangling in-root symlink and an allowed name that does not exist", () => {
    fs.symlinkSync("missing.env", path.join(dir, ".env"));
    const p = findProject(dir);
    expect(thrown(() => resolveAllowedPath(p, ".env")).message).toMatch(NOT_ALLOWED);
    expect(thrown(() => resolveAllowedPath({ ...p, valueFiles: [".env.gone"] }, ".env.gone")).message).toMatch(NOT_ALLOWED);
  });

  it("an unknown name and an off-limits name give the SAME error text, with no names in it", () => {
    fs.writeFileSync(path.join(outside, "secret.env"), "S=1\n");
    fs.symlinkSync(path.join(outside, "secret.env"), path.join(dir, ".env.production"));
    const p = findProject(dir);
    const msgs = new Set(
      ["totally-unknown", ".env.production", "../x", path.join(outside, "secret.env")].map(
        (n) => thrown(() => resolveAllowedPath(p, n)).message,
      ),
    );
    expect([...msgs]).toHaveLength(1);
    const msg = [...msgs][0]!;
    expect(msg).not.toContain("production");
    expect(msg).not.toContain("secret");
    expect(msg).not.toContain(outside);
  });

  it("resolveAllowedPath returns the realpath of an in-root symlink target and refuses it if the realpath is outside the root", () => {
    fs.writeFileSync(path.join(dir, "real.env"), "A=1\n");
    fs.symlinkSync("real.env", path.join(dir, ".env"));
    const p = findProject(dir);
    expect(resolveAllowedPath(p, ".env")).toBe(path.join(root, "real.env"));

    fs.rmSync(path.join(dir, ".env"));
    fs.writeFileSync(path.join(outside, "real.env"), "A=1\n");
    fs.symlinkSync(path.join(outside, "real.env"), path.join(dir, ".env"));
    expect(thrown(() => resolveAllowedPath(findProject(dir), ".env")).message).toMatch(NOT_ALLOWED);
  });

  it("every writer is handed the resolved path: writing through an in-root symlink changes the target and keeps the link intact", () => {
    fs.writeFileSync(path.join(dir, "real.env"), "A=old\n");
    fs.symlinkSync("real.env", path.join(dir, ".env"));
    const resolved = resolveAllowedPath(findProject(dir), ".env");
    guardedWrite(resolved, (o) => setLiteralValue(o, "A", "new"));
    expect(fs.readFileSync(path.join(dir, "real.env"), "utf8")).toBe("A=new\n");
    expect(fs.lstatSync(path.join(dir, ".env")).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(dir, ".env"))).toBe("real.env");
  });
});

describe("gitignoreWarnings", () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });

  it("gitignoreWarnings flags a value file that is not ignored", () => {
    git("init", "-q");
    touch(".gitignore", ".env\n");
    touch(".env");
    touch(".env.production");
    const w = gitignoreWarnings(findProject(dir));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(".env.production");
    expect(w[0]).not.toContain("cannot verify");
  });

  it("returns no warnings when every value file is ignored", () => {
    git("init", "-q");
    touch(".gitignore", ".env*\n!.env.schema\n");
    touch(".env");
    touch(".env.local");
    expect(gitignoreWarnings(findProject(dir))).toEqual([]);
  });

  it("outside a git repo it never throws and says it cannot verify", () => {
    touch(".env");
    const w = gitignoreWarnings(findProject(dir));
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/cannot verify/i);
  });

  it("never throws, even when the root has vanished", () => {
    touch(".env");
    const p = findProject(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    const w = gitignoreWarnings(p);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/cannot verify/i);
  });

  it("does nothing when there are no value files", () => {
    expect(gitignoreWarnings(findProject(dir))).toEqual([]);
  });
});
