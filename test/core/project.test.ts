import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { guardedWrite } from "../../src/core/guarded-write.js";
import { setLiteralValue } from "../../src/core/line-editor.js";
import { gitignoreWarnings } from "../../src/core/gitignore-sync.js";
import {
  findProject,
  NoSchemaError,
  projectAtRoot,
  resolveAllowedPath,
  resolveCreatablePath,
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
  root = fs.realpathSync.native(dir);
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

describe("findProject: schema marker", () => {
  it("a .env.schema symlink resolving outside the root is not accepted (NoSchemaError), nothing outside is read", () => {
    fs.mkdirSync(path.join(dir, "p2"));
    fs.writeFileSync(path.join(outside, "schema"), "X=\n");
    fs.symlinkSync(path.join(outside, "schema"), path.join(dir, "p2", ".env.schema"));
    const err = thrown(() => findProject(path.join(dir, "p2")));
    expect(err).toBeInstanceOf(NoSchemaError);
    expect(err.message).not.toContain("varlock init"); // a schema IS present: do not claim none was found
    expect(err.message).toMatch(/is a link, has more than one hard link, resolves outside the project or is not a regular file/);
    expect(err.message).not.toContain(outside);
    expect(err.stack ?? "").not.toMatch(/\n\s+at /);
  });

  it("a dangling or directory .env.schema is not a marker either, and does not fall through to a parent project", () => {
    fs.mkdirSync(path.join(dir, "d1", ".env.schema"), { recursive: true });
    fs.mkdirSync(path.join(dir, "d2"));
    fs.symlinkSync("nope", path.join(dir, "d2", ".env.schema"));
    expect(thrown(() => findProject(path.join(dir, "d1")))).toBeInstanceOf(NoSchemaError);
    expect(thrown(() => findProject(path.join(dir, "d2")))).toBeInstanceOf(NoSchemaError);
  });

  // Task 14 I6 (deliberate change): an in-root .env.schema symlink used to be followed to its real path. A schema that
  // is a link (symlink or hard link) to a value file would make every schema reader a value reader, so it is refused.
  it("an in-root .env.schema symlink, or a hard-linked .env.schema, is refused (NoSchemaError, refused)", () => {
    fs.rmSync(path.join(dir, ".env.schema"));
    fs.writeFileSync(path.join(dir, "schema.real"), "A=\n");
    fs.symlinkSync("schema.real", path.join(dir, ".env.schema"));
    touch(".env");
    for (const find of [() => findProject(dir), () => projectAtRoot(dir)]) {
      const err = thrown(find) as NoSchemaError;
      expect(err).toBeInstanceOf(NoSchemaError);
      expect(err.refused).toBe(true);
    }
    fs.rmSync(path.join(dir, ".env.schema"));
    fs.linkSync(path.join(dir, "schema.real"), path.join(dir, ".env.schema"));
    for (const find of [() => findProject(dir), () => projectAtRoot(dir)]) {
      const err = thrown(find) as NoSchemaError;
      expect(err).toBeInstanceOf(NoSchemaError);
      expect(err.refused).toBe(true);
    }
    fs.rmSync(path.join(dir, "schema.real")); // back to one link: accepted again
    expect(findProject(dir).schemaPath).toBe(path.join(root, ".env.schema"));
  });

  it("valueFiles omits symlinks to directories or outside files, and links into .git", () => {
    fs.mkdirSync(path.join(dir, "adir"));
    fs.symlinkSync("adir", path.join(dir, ".env.dirlink"));
    fs.symlinkSync(path.join(outside, "x"), path.join(dir, ".env.dangling"));
    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\n");
    fs.symlinkSync(".git/config", path.join(dir, ".env.local"));
    touch(".env");
    expect(findProject(dir).valueFiles).toEqual([".env"]);
  });
});

describe("resolveAllowedPath: .git", () => {
  it("refuses a value file whose realpath is under <root>/.git", () => {
    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\n");
    fs.symlinkSync(".git/config", path.join(dir, ".env.local"));
    const p = { ...findProject(dir), valueFiles: [".env.local"] }; // even if a caller lists it
    expect(thrown(() => resolveAllowedPath(p, ".env.local")).message).toMatch(/not an allowed/);
    expect(fs.readFileSync(path.join(dir, ".git", "config"), "utf8")).toBe("[core]\n");
  });
});

describe("resolveAllowedPath: .git segments, any case, any depth", () => {
  const NOT_ALLOWED = /not an allowed/;
  /** Plant <dir>/<repoDir>/config, link `.env.local` to <linkTarget>, and expect refusal without touching the config. */
  const expectRefused = (repoDir: string, linkTarget: string) => {
    fs.mkdirSync(path.join(dir, repoDir), { recursive: true });
    fs.writeFileSync(path.join(dir, repoDir, "config"), "[core]\n");
    fs.symlinkSync(linkTarget, path.join(dir, ".env.local"));
    touch(".env");
    const p = findProject(dir);
    expect(p.valueFiles).toEqual([".env"]);
    expect(thrown(() => resolveAllowedPath({ ...p, valueFiles: [".env.local"] }, ".env.local")).message).toMatch(NOT_ALLOWED);
    expect(fs.readFileSync(path.join(dir, repoDir, "config"), "utf8")).toBe("[core]\n");
  };

  // A directory literally named .GIT works on case-sensitive and case-insensitive filesystems alike.
  it("refuses .GIT/config", () => expectRefused(".GIT", ".GIT/config"));
  it("refuses .Git/./config", () => expectRefused(".Git", ".Git/./config"));
  it("refuses a link spelled with a different case than the directory on disk", () => {
    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\n");
    fs.symlinkSync(".GIT/config", path.join(dir, ".env.local")); // dangling where case-sensitive; .git/config where not
    const p = findProject(dir);
    expect(p.valueFiles).not.toContain(".env.local");
    expect(fs.readFileSync(path.join(dir, ".git", "config"), "utf8")).toBe("[core]\n");
  });
  it("refuses a nested repo: sub/.git/config", () => expectRefused("sub/.git", "sub/.git/config"));

  it("still accepts a legit in-root symlink .env.local -> config/real.env", () => {
    fs.mkdirSync(path.join(dir, "config"));
    fs.writeFileSync(path.join(dir, "config", "real.env"), "A=1\n");
    fs.symlinkSync("config/real.env", path.join(dir, ".env.local"));
    const p = findProject(dir);
    expect(p.valueFiles).toEqual([".env.local"]);
    expect(resolveAllowedPath(p, ".env.local")).toBe(path.join(root, "config", "real.env"));
  });

  it("excludes .env.EXAMPLE and .env.Schema from valueFiles, case-insensitively", () => {
    touch(".env.EXAMPLE");
    touch(".env.Schema");
    touch(".env");
    expect(findProject(dir).valueFiles).toEqual([".env"]);
  });
});

describe("resolveCreatablePath", () => {
  const NOT_ALLOWED = /not an allowed/;
  it("returns <real root>/<name> for .env and .env.local, absent or an existing regular file", () => {
    const p = findProject(dir);
    expect(resolveCreatablePath(p, ".env")).toBe(path.join(root, ".env"));
    touch(".env.local", "A=1\n");
    expect(resolveCreatablePath(p, ".env.local")).toBe(path.join(root, ".env.local"));
  });

  it("refuses unknown names with the same fixed text as other refusals", () => {
    const p = findProject(dir);
    const msgs = new Set(
      [".env.production", ".env.schema", "../.env", "sub/.env", "", path.join(root, ".env")].map(
        (n) => thrown(() => resolveCreatablePath(p, n)).message,
      ),
    );
    expect([...msgs]).toEqual([thrown(() => resolveAllowedPath(p, "nope")).message]);
  });

  it("refuses a dangling symlink, a symlink to a file, and a directory, creating nothing", () => {
    const p = findProject(dir);
    fs.symlinkSync(path.join(outside, "target"), path.join(dir, ".env"));
    fs.writeFileSync(path.join(dir, "real"), "");
    fs.symlinkSync("real", path.join(dir, ".env.local"));
    expect(thrown(() => resolveCreatablePath(p, ".env")).message).toMatch(NOT_ALLOWED);
    expect(thrown(() => resolveCreatablePath(p, ".env.local")).message).toMatch(NOT_ALLOWED);
    expect(fs.existsSync(path.join(outside, "target"))).toBe(false);
    fs.rmSync(path.join(dir, ".env"));
    fs.mkdirSync(path.join(dir, ".env"));
    expect(thrown(() => resolveCreatablePath(p, ".env")).message).toMatch(NOT_ALLOWED);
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
    expect(p.valueFiles).not.toContain(".env.production"); // only entries resolveAllowedPath would accept are listed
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

  it("every writer is handed the resolved path (a test writes through an in-root symlink and asserts the link target changed and the link itself is intact)", () => {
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
  const saved = { ...process.env };
  beforeEach(() => {
    // Isolate from the developer machine's git config (and from any GIT_DIR the test runner inherited).
    const cfg = path.join(outside, "gitconfig");
    fs.writeFileSync(cfg, "");
    process.env.GIT_CONFIG_GLOBAL = cfg;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.HOME = outside;
    process.env.XDG_CONFIG_HOME = outside;
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    delete process.env.GIT_INDEX_FILE;
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it("gitignoreWarnings flags a value file that is not ignored", () => {
    git("init", "-q");
    touch(".gitignore", ".env\n");
    touch(".env");
    touch(".env.production");
    const w = gitignoreWarnings(findProject(dir));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(".env.production");
    expect(w[0]).not.toMatch(/cannot verify/i);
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

describe("projectAtRoot (Task 13: the UI server re-reads the project on every request)", () => {
  it("an absent schema is the plain NoSchemaError; a present but unacceptable one is the refused variant", () => {
    expect(projectAtRoot(dir).root).toBe(root);
    fs.rmSync(path.join(dir, ".env.schema"));
    const absent = thrown(() => projectAtRoot(dir)) as NoSchemaError;
    expect(absent).toBeInstanceOf(NoSchemaError);
    expect(absent.refused).toBe(false);
    fs.symlinkSync(path.join(outside, "x"), path.join(dir, ".env.schema"));
    expect((thrown(() => projectAtRoot(dir)) as NoSchemaError).refused).toBe(true);
    fs.rmSync(path.join(dir, ".env.schema"));
    fs.mkdirSync(path.join(dir, ".env.schema"));
    expect((thrown(() => projectAtRoot(dir)) as NoSchemaError).refused).toBe(true);
  });
});
