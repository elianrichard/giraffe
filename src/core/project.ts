// Project discovery and path safety: decides which files giraffe may read or write.
//
// The allowlist is the project's own list (valueFiles + the schema). A request is accepted only if it
// names one of them, and the file it resolves to (realpath) lies inside the project root. Callers
// must use the RETURNED real path for every read and write, never the name they asked for.

import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

/**
 * varlock's value files, lowest to highest precedence (the schema, `.env.schema`, is below all of these).
 * `[env]` is the value of the schema's `@currentEnv`. Source: varlock@1.26.0 skills/varlock/SKILL.md:
 * `.env.schema` < `.env` < `.env.local` < `.env.[currentEnv]` < `.env.[currentEnv].local` < process.env.
 * `.env.example` is a legacy file varlock does not load as values.
 */
export const VALUE_FILE_LOAD_ORDER = [".env", ".env.local", ".env.[env]", ".env.[env].local"] as const;

const SCHEMA_NAME = ".env.schema";
const NOT_VALUE_FILES: ReadonlySet<string> = new Set([SCHEMA_NAME, ".env.example"]); // compared lowercased (case-insensitive filesystems)
const GIT_TIMEOUT_MS = 5000;

export interface Project {
  /** Real path of the directory holding .env.schema. */
  root: string;
  schemaPath: string;
  /** File names (not paths) of the value files present in root, in load order, then alphabetical. */
  valueFiles: string[];
}

export class NoSchemaError extends Error {
  /** @param refused a .env.schema IS present but unacceptable (fixed text, never the link target) */
  constructor(readonly refused = false) {
    super(
      refused
        ? "The .env.schema here resolves outside the project or is not a regular file, so giraffe will not use it."
        : 'No .env.schema found here or in any parent directory. Run "varlock init" to create one.',
    );
    this.name = "NoSchemaError";
    this.stack = `${this.name}: ${this.message}`; // a user-facing condition, not a crash: no stack frames
  }
}

/** Fixed text on purpose: it must not reveal whether a name exists, or where a link points. */
export class PathNotAllowedError extends Error {
  constructor() {
    super("That path is not an allowed project file.");
    this.name = "PathNotAllowedError";
  }
}

const rank = (name: string) => {
  const i = (VALUE_FILE_LOAD_ORDER as readonly string[]).indexOf(name);
  return i < 0 ? VALUE_FILE_LOAD_ORDER.length : i;
};

const isInside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** Any `.git` path segment below the root, compared case-insensitively (`.GIT` is `.git` on macOS/Windows), so nested repos count too. */
const hasGitSegment = (realRoot: string, real: string) =>
  relative(realRoot, real).split(sep).some((seg) => seg.toLowerCase() === ".git");

/**
 * The real path of `<root>/<name>` if giraffe may touch it: a regular file whose realpath is inside the
 * real root and not under `<root>/.git` (a link into .git/config plus a value write could plant
 * `core.fsmonitor`, i.e. code execution). Otherwise undefined. The one predicate behind valueFiles,
 * the schema marker and resolveAllowedPath.
 */
function allowedRealPath(realRoot: string, name: string): string | undefined {
  try {
    const real = realpathSync.native(join(realRoot, name));
    if (!isInside(realRoot, real) || hasGitSegment(realRoot, real) || !statSync(real).isFile()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

/**
 * True for a name varlock may load as a value file: `.env` or `.env.*`, compared CASE-INSENSITIVELY (on macOS/Windows
 * `.ENV.LOCAL` is `.env.local`), except the schema and `.env.example`. A name that is not exactly one of the load-order
 * names is listed but never applied, so callers that need certainty fail closed on it.
 */
export function isValueFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (lower === ".env" || lower.startsWith(".env.")) && !NOT_VALUE_FILES.has(lower);
}

function listValueFiles(realRoot: string): string[] {
  const names = readdirSync(realRoot, { withFileTypes: true })
    .filter((d) => (d.isFile() || d.isSymbolicLink()) && isValueFileName(d.name))
    .map((d) => d.name)
    .filter((n) => allowedRealPath(realRoot, n) !== undefined);
  return names.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Walk up from startDir to the directory holding .env.schema. Starts from the real path, so symlink loops
 * cannot spin. A `.env.schema` that is present but not acceptable (a link leaving the root, dangling, a
 * directory) is NOT a marker and ends the search with NoSchemaError: silently continuing upward could
 * adopt an unrelated parent project. `schemaPath` and `root` are real paths.
 */
export function findProject(startDir: string): Project {
  let dir: string;
  try {
    dir = realpathSync.native(startDir);
  } catch {
    throw new NoSchemaError();
  }
  for (;;) {
    let present = true;
    try {
      lstatSync(join(dir, SCHEMA_NAME));
    } catch {
      present = false;
    }
    if (present) {
      const schemaPath = allowedRealPath(dir, SCHEMA_NAME);
      if (schemaPath === undefined) throw new NoSchemaError(true);
      return { root: dir, schemaPath, valueFiles: listValueFiles(dir) };
    }
    const parent = dirname(dir);
    if (parent === dir) throw new NoSchemaError(); // filesystem root
    dir = parent;
  }
}

/**
 * The project rooted at `root` itself (no walk upward), re-read from disk now: `.env.schema` must be an acceptable
 * marker there (NoSchemaError otherwise) and the value files are listed afresh. Long-running servers use this instead of
 * a Project snapshot taken at startup.
 */
export function projectAtRoot(root: string): Project {
  let dir: string;
  try {
    dir = realpathSync.native(root);
  } catch {
    throw new NoSchemaError();
  }
  const schemaPath = allowedRealPath(dir, SCHEMA_NAME);
  if (schemaPath === undefined) {
    let present = true;
    try {
      lstatSync(join(dir, SCHEMA_NAME));
    } catch {
      present = false;
    }
    throw new NoSchemaError(present); // absent: "run varlock init"; present but unacceptable: refused
  }
  return { root: dir, schemaPath, valueFiles: listValueFiles(dir) };
}

/**
 * `.env*` entries in the root that look like value files but are NOT on the project's allowlist (a link leaving the
 * project, a directory, a broken link): their values cannot be verified. Null when the root cannot be listed.
 */
export function refusedValueFileNames(project: Project): string[] | null {
  try {
    const allowed = new Set(project.valueFiles);
    return readdirSync(project.root, { withFileTypes: true })
      .filter((d) => isValueFileName(d.name) && !allowed.has(d.name))
      .map((d) => d.name);
  } catch {
    return null;
  }
}

/**
 * Resolve `requested` (a file name from the project's list, or its absolute path) to the REAL path of
 * that file. Anything else, and any file whose realpath leaves the root, throws PathNotAllowedError.
 */
export function resolveAllowedPath(project: Project, requested: string): string {
  const name = isAbsolute(requested) ? relative(project.root, requested) : requested;
  const allowed = new Set([...project.valueFiles, SCHEMA_NAME]);
  if (allowed.has(name)) {
    try {
      const real = allowedRealPath(realpathSync.native(project.root), name);
      if (real !== undefined) return real;
    } catch {
      // fall through
    }
  }
  throw new PathNotAllowedError();
}

const CREATABLE_NAMES: ReadonlySet<string> = new Set([".env", ".env.local"]); // nameable without an environment

/**
 * Path for CREATING a value file that may not exist yet (first save). Only `.env` / `.env.local`; the
 * entry must be absent or an existing regular non-symlink file (a symlink, even dangling, or a directory
 * is refused). Returns `<real root>/<name>`.
 */
export function resolveCreatablePath(project: Project, name: string): string {
  if (!CREATABLE_NAMES.has(name)) throw new PathNotAllowedError();
  try {
    const target = join(realpathSync.native(project.root), name);
    try {
      if (!lstatSync(target).isFile()) throw new PathNotAllowedError(); // lstat: a symlink is not isFile()
    } catch (e) {
      if (e instanceof PathNotAllowedError || (e as NodeJS.ErrnoException).code !== "ENOENT") throw new PathNotAllowedError();
    }
    return target;
  } catch {
    throw new PathNotAllowedError();
  }
}

/**
 * Path for writing `.env.example` (a committed, secret-free file, not a value file). Same safety as
 * resolveCreatablePath with the fixed name `.env.example`: absent or an existing regular non-symlink file.
 */
export function resolveExamplePath(project: Project): string {
  try {
    const target = join(realpathSync.native(project.root), ".env.example");
    try {
      if (!lstatSync(target).isFile()) throw new PathNotAllowedError();
    } catch (e) {
      if (e instanceof PathNotAllowedError || (e as NodeJS.ErrnoException).code !== "ENOENT") throw new PathNotAllowedError();
    }
    return target;
  } catch {
    throw new PathNotAllowedError();
  }
}

/** The environment for git: ours, minus variables that would point git at some other repository. */
function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete env[k];
  return env;
}

/**
 * One warning per value file git does not ignore (it may hold secrets and could be committed).
 * Uses `git check-ignore` (exit 0 ignored, 1 not ignored). If git is missing, the root is not a repo,
 * or anything else goes wrong, returns a single "cannot verify" warning. Never throws.
 * `display` maps a file name to the text shown (check passes status's `label`, so env-specific names are never printed).
 */
export function gitignoreWarnings(project: Project, display: (name: string) => string = (n) => n): string[] {
  try {
    const warnings: string[] = [];
    for (const name of project.valueFiles) {
      try {
        execFileSync("git", ["-c", "core.fsmonitor=false", "check-ignore", "-q", "--", name], {
          cwd: project.root,
          timeout: GIT_TIMEOUT_MS,
          stdio: "ignore",
          env: gitEnv(),
        });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ETIMEDOUT") {
          return ["Cannot verify .gitignore coverage of the value files (git timed out)."];
        }
        if ((e as { status?: number }).status === 1) {
          warnings.push(`${display(name)} is not ignored by git: it may hold secrets and could be committed.`);
        } else {
          return ["Cannot verify .gitignore coverage of the value files (git unavailable or not a git repository)."];
        }
      }
    }
    return warnings;
  } catch {
    return ["Cannot verify .gitignore coverage of the value files."];
  }
}
