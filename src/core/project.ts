// Project discovery and path safety: decides which files giraffe may read or write.
//
// The allowlist is the project's own list (valueFiles + the schema). A request is accepted only if it
// names one of them, and the file it resolves to (realpath) lies inside the project root. Callers
// must use the RETURNED real path for every read and write, never the name they asked for.

import { execFile } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { LinkedFileError, readRegularNoFollow, type SecureRead } from "./secure-read.js";

/**
 * varlock's value files, lowest to highest precedence (the schema, `.env.schema`, is below all of these).
 * `[env]` is the value of the schema's `@currentEnv`. Source: varlock@1.26.0 skills/varlock/SKILL.md:
 * `.env.schema` < `.env` < `.env.local` < `.env.[currentEnv]` < `.env.[currentEnv].local` < process.env.
 * `.env.example` is a legacy file varlock does not load as values.
 */
export const VALUE_FILE_LOAD_ORDER = [".env", ".env.local", ".env.[env]", ".env.[env].local"] as const;

const SCHEMA_NAME = ".env.schema";
const NOT_VALUE_FILES: ReadonlySet<string> = new Set([SCHEMA_NAME, ".env.example"]); // compared lowercased (case-insensitive filesystems)
export const GIT_TIMEOUT_MS = 5000;

export interface Project {
  /** Real path of the directory holding .env.schema. */
  root: string;
  /**
   * Always `<root>/.env.schema` (discovery refuses anything else). Informational only: no code reads the schema through
   * this field. Every schema read is readSchemaFile(project), which opens `join(root, ".env.schema")` (Task 14 fix round 4).
   */
  schemaPath: string;
  /** File names (not paths) of the value files present in root, in load order, then alphabetical. */
  valueFiles: string[];
}

export class NoSchemaError extends Error {
  /** @param refused a .env.schema IS present but unacceptable (fixed text, never the link target) */
  constructor(readonly refused = false) {
    super(
      refused
        ? "The .env.schema here is a link, has more than one hard link, resolves outside the project or is not a regular file, so giraffe will not use it."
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

/**
 * TEST SEAM ONLY (Task 14 fix round 4): `markerBetween` runs in schemaMarkerPath between its lstat and its realpath, so
 * tests can replace `.env.schema` in that window deterministically. Production code never sets it. No prototype.
 */
export interface ProjectHooks {
  markerBetween?: (realRoot: string) => void;
}
export const projectHooks: ProjectHooks = Object.create(null) as ProjectHooks;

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
 * The schema marker: as allowedRealPath, and ALSO a regular file that is not itself a link (no symlink) and has exactly
 * one hard link (Task 14 I6). A `.env.schema` that is a symlink or hard link to a value file would turn every schema
 * reader (and the MCP's verbatim schema text) into a value reader. Value files keep their own rules.
 */
function schemaMarkerPath(realRoot: string): string | undefined {
  try {
    const st = lstatSync(join(realRoot, SCHEMA_NAME));
    if (!st.isFile() || st.nlink !== 1) return undefined;
  } catch {
    return undefined;
  }
  projectHooks.markerBetween?.(realRoot);
  // Task 14 fix round 4: the lstat above and the realpath below are separate syscalls. If `.env.schema` is replaced by
  // a link between them, the realpath is the link's target (e.g. `<root>/.env.local`, which passes every check in
  // allowedRealPath). So the resolved path must BE `<root>/.env.schema`: anything else is refused.
  const expected = join(realRoot, SCHEMA_NAME);
  return allowedRealPath(realRoot, SCHEMA_NAME) === expected ? expected : undefined;
}

/**
 * THE way to read the schema (Task 14 fix round 2): one O_NOFOLLOW open of `<root>/.env.schema`, fstat of that fd
 * (regular, one hard link), bytes read from the same fd. A schema swapped for a link after discovery is refused with
 * NoSchemaError(true); a missing one with NoSchemaError(). Other I/O errors propagate (callers map them to fixed text).
 * Never re-read the path after this: pass the bytes on.
 */
export function readSchemaFile(project: Project): SecureRead {
  try {
    return readRegularNoFollow(join(project.root, SCHEMA_NAME));
  } catch (e) {
    if (e instanceof LinkedFileError) throw new NoSchemaError(true);
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new NoSchemaError();
    throw e;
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
      const schemaPath = schemaMarkerPath(dir);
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
  const schemaPath = schemaMarkerPath(dir);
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
      // the schema keeps the marker rule (no symlink, one hard link); value files keep theirs
      const realRoot = realpathSync.native(project.root);
      const real = name === SCHEMA_NAME ? schemaMarkerPath(realRoot) : allowedRealPath(realRoot, name);
      if (real !== undefined) return real;
    } catch {
      // fall through
    }
  }
  throw new PathNotAllowedError();
}

/**
 * THE rule for writing (or revealing through) value files: a value file that is a symbolic link is never written or read
 * for a value, even when it points inside the project (a planted `.env.local -> notes.txt` would otherwise receive the
 * user's secret). Returns the names of every `.env*` directory entry (the same case-insensitive filter as
 * refusedValueFileNames, so dangling links, links to directories and links leaving the project count too) that is a
 * link, plus any listed value file that is no longer a regular file. Callers refuse ALL value writes and reveals while
 * this is non-empty (fail closed). Never throws: an entry that cannot be lstat-ed, or a root that cannot be listed, is
 * reported.
 */
export function symlinkedValueFiles(project: Project): string[] {
  const out = new Set<string>();
  try {
    for (const d of readdirSync(project.root, { withFileTypes: true })) {
      if (isValueFileName(d.name) && d.isSymbolicLink()) out.add(d.name);
    }
  } catch {
    out.add(".env");
  }
  for (const name of project.valueFiles) {
    try {
      const st = lstatSync(join(project.root, name));
      if (st.isSymbolicLink() || !st.isFile()) out.add(name);
    } catch {
      out.add(name);
    }
  }
  return [...out].sort();
}

/**
 * The UNRESOLVED path `<root>/<name>` of an existing value file that may be written: a listed value file whose entry
 * is a regular file (not a link) inside the real root. Throws PathNotAllowedError otherwise. Pass this path (never a
 * realpath) to guardedWrite so its own symlink check sees the real directory entry.
 */
export function writableValueFilePath(project: Project, name: string): string {
  if (!project.valueFiles.includes(name)) throw new PathNotAllowedError();
  try {
    const root = realpathSync.native(project.root);
    const target = join(root, name);
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile() || realpathSync.native(target) !== target) throw new PathNotAllowedError();
    return target;
  } catch {
    throw new PathNotAllowedError();
  }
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
export function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete env[k];
  return env;
}

/** At most this many value files are checked for .gitignore coverage per call (a project with more gets a note). */
export const GITIGNORE_CHECK_CAP = 32;
export const GITIGNORE_CAPPED_NOTE = `More than ${GITIGNORE_CHECK_CAP} value files: only the first ${GITIGNORE_CHECK_CAP} were checked for .gitignore coverage.`;
const GITIGNORE_CACHE_TTL_MS = 5_000;
const ignoreCache = new Map<string, { signature: string; at: number; ignored: Set<string> }>();

/**
 * ASYNC gitignoreWarnings for servers (never blocks the event loop): one `git check-ignore --stdin -z` for up to
 * GITIGNORE_CHECK_CAP names, with the same hardening (core.fsmonitor=false, GIT_* repository variables removed,
 * timeout). Results are cached per root for a few seconds, keyed by the names and their size/mtime. Never rejects.
 */
export async function gitignoreWarningsAsync(project: Project, display: (name: string) => string = (n) => n): Promise<string[]> {
  const names = project.valueFiles.slice(0, GITIGNORE_CHECK_CAP);
  const capped = project.valueFiles.length > GITIGNORE_CHECK_CAP ? [GITIGNORE_CAPPED_NOTE] : [];
  if (names.length === 0) return capped;
  const signature = names
    .map((n) => {
      try {
        const st = lstatSync(join(project.root, n));
        return `${n}:${st.size}:${st.mtimeMs}`;
      } catch {
        return `${n}:?`;
      }
    })
    .join("\0");
  const hit = ignoreCache.get(project.root);
  let ignored: Set<string>;
  if (hit && hit.signature === signature && Date.now() - hit.at < GITIGNORE_CACHE_TTL_MS) {
    ignored = hit.ignored;
  } else {
    const result = await new Promise<Set<string> | string>((resolve) => {
      try {
        const child = execFile(
          "git",
          ["-c", "core.fsmonitor=false", "check-ignore", "--stdin", "-z"],
          { cwd: project.root, timeout: GIT_TIMEOUT_MS, env: gitEnv(), encoding: "utf8", maxBuffer: 1024 * 1024 },
          (err, stdout) => {
            const code: unknown = err ? (err as { code?: unknown }).code : 0;
            if (err && (err as { killed?: boolean }).killed) return resolve("Cannot verify .gitignore coverage of the value files (git timed out).");
            if (err && code !== 1) return resolve("Cannot verify .gitignore coverage of the value files (git unavailable or not a git repository).");
            resolve(new Set(String(stdout).split("\0").filter((x) => x !== "")));
          },
        );
        child.stdin?.on("error", () => {});
        child.stdin?.end(names.map((n) => `${n}\0`).join(""));
      } catch {
        resolve("Cannot verify .gitignore coverage of the value files.");
      }
    });
    if (typeof result === "string") return [result, ...capped];
    ignored = result;
    ignoreCache.set(project.root, { signature, at: Date.now(), ignored });
  }
  return [
    ...names.filter((n) => !ignored.has(n)).map((n) => `${display(n)} is not ignored by git: it may hold secrets and could be committed.`),
    ...capped,
  ];
}
