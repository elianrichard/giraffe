// Project discovery and path safety: decides which files giraffe may read or write.
//
// The allowlist is the project's own list (valueFiles + the schema). A request is accepted only if it
// names one of them, and the file it resolves to (realpath) lies inside the project root. Callers
// must use the RETURNED real path for every read and write, never the name they asked for.

import { execFileSync } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

/**
 * varlock's value files, lowest to highest precedence (the schema, `.env.schema`, is below all of these).
 * `[env]` is the value of the schema's `@currentEnv`. Source: varlock@1.26.0 skills/varlock/SKILL.md:
 * `.env.schema` < `.env` < `.env.local` < `.env.[currentEnv]` < `.env.[currentEnv].local` < process.env.
 * `.env.example` is a legacy file varlock does not load as values.
 */
export const VALUE_FILE_LOAD_ORDER = [".env", ".env.local", ".env.[env]", ".env.[env].local"] as const;

const SCHEMA_NAME = ".env.schema";
const NOT_VALUE_FILES: ReadonlySet<string> = new Set([SCHEMA_NAME, ".env.example"]);
const GIT_TIMEOUT_MS = 5000;

export interface Project {
  /** Real path of the directory holding .env.schema. */
  root: string;
  schemaPath: string;
  /** File names (not paths) of the value files present in root, in load order, then alphabetical. */
  valueFiles: string[];
}

export class NoSchemaError extends Error {
  constructor() {
    super('No .env.schema found here or in any parent directory. Run "varlock init" to create one.');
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

function isFileAt(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

const rank = (name: string) => {
  const i = (VALUE_FILE_LOAD_ORDER as readonly string[]).indexOf(name);
  return i < 0 ? VALUE_FILE_LOAD_ORDER.length : i;
};

function listValueFiles(root: string): string[] {
  const names = readdirSync(root, { withFileTypes: true })
    .filter((d) => (d.isFile() || d.isSymbolicLink()) && (d.name === ".env" || d.name.startsWith(".env.")))
    .map((d) => d.name)
    .filter((n) => !NOT_VALUE_FILES.has(n));
  return names.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Walk up from startDir to the directory holding .env.schema. Starts from the real path, so symlink loops cannot spin. */
export function findProject(startDir: string): Project {
  let dir: string;
  try {
    dir = realpathSync(startDir);
  } catch {
    throw new NoSchemaError();
  }
  for (;;) {
    if (isFileAt(join(dir, SCHEMA_NAME))) {
      return { root: dir, schemaPath: join(dir, SCHEMA_NAME), valueFiles: listValueFiles(dir) };
    }
    const parent = dirname(dir);
    if (parent === dir) throw new NoSchemaError(); // filesystem root
    dir = parent;
  }
}

const isInside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * Resolve `requested` (a file name from the project's list, or its absolute path) to the REAL path of
 * that file. Anything else, and any file whose realpath leaves the root, throws PathNotAllowedError.
 */
export function resolveAllowedPath(project: Project, requested: string): string {
  const fail = () => new PathNotAllowedError();
  const name = isAbsolute(requested) ? relative(project.root, requested) : requested;
  const allowed = new Set([...project.valueFiles, basename(project.schemaPath)]);
  if (!allowed.has(name)) throw fail();
  try {
    const root = realpathSync(project.root);
    const real = realpathSync(join(root, name));
    if (!isInside(root, real) || !statSync(real).isFile()) throw fail();
    return real;
  } catch {
    throw fail();
  }
}

/**
 * One warning per value file git does not ignore (it may hold secrets and could be committed).
 * Uses `git check-ignore` (exit 0 ignored, 1 not ignored). If git is missing, the root is not a repo,
 * or anything else goes wrong, returns a single "cannot verify" warning. Never throws.
 */
export function gitignoreWarnings(project: Project): string[] {
  try {
    const warnings: string[] = [];
    for (const name of project.valueFiles) {
      try {
        execFileSync("git", ["check-ignore", "-q", "--", name], {
          cwd: project.root,
          timeout: GIT_TIMEOUT_MS,
          stdio: "ignore",
        });
      } catch (e) {
        if ((e as { status?: number }).status === 1) {
          warnings.push(`${name} is not ignored by git: it may hold secrets and could be committed.`);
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
