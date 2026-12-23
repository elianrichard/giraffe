// Claude Code setup for a giraffe project: GENERATES configuration and reports what is in place.
//
// - `.claude/settings.json` (shared project settings): `permissions.deny` Read rules for each value file, the
//   atomic-write temp files (`..env*`) and `.giraffe/**`; Edit rules (Edit covers Write, NotebookEdit and legacy
//   MultiEdit: a `Write(path)` rule matches nothing, so none is written) for the schema, giraffe's state files and the
//   value files (`.env` ALWAYS, present or not, so creating it is denied too) and Claude Code's own config files;
//   project-relative `sandbox.filesystem.denyRead` / `denyWrite` entries.
// - `.claude/settings.local.json` (the user's own, git-ignored file; at the git repository root when Claude Code keeps it
//   there), ONLY with the explicit sandbox consent (`enableSandbox`, never implied by --yes): `sandbox.enabled`, strict
//   mode (`sandbox.allowUnsandboxedCommands: false`) and the per-user absolute launch-folder denyRead entry. Nothing
//   per-user or per-machine goes into the shared, committed file. The launch folder is created (mode 0700) so the entry
//   has an effect on Linux, and the local file is added to .gitignore when git does not ignore it yet.
// - `.mcp.json`: `mcpServers.giraffe`. Never a pre-approval key (`enabledMcpjsonServers`, `enableAllProjectMcpServers`):
//   the user approves the server in Claude Code's own prompt.
//
// Merging: existing keys and list entries are never replaced or removed, unknown keys are kept in order, new entries
// are appended. User settings are never written. Files are strict JSON (Claude Code
// rejects comments and trailing commas), so anything that does not parse, or has the wrong shape, is refused with fixed
// text and left alone. Every read refuses links; every write goes through guardedWrite (no symlink target, the same
// file as planned, atomic rename).
//
// Output never carries a value. Value file NAMES in printed text go through label(); the written files must name them
// literally (a rule has to name the path), so the committed settings file lists which value files exist.
//
// Sources (re-checked 2026-12-22): code.claude.com/docs/en/permissions.md, settings.md, settings-reference.md,
// sandboxing.md, sandbox-setup.md, sandbox-reference.md, mcp.md. See src/agent/limits.ts for what this does not do.

import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gitIgnores, gitLayout, gitTracks, hasGitEntry } from "../core/gitignore-sync.js";
import { WriteGuardError, guardedWrite } from "../core/guarded-write.js";
import { refusedValueFileNames, type Project } from "../core/project.js";
import { readRegularNoFollow } from "../core/secure-read.js";
import { label } from "../core/status.js";
import { ensureLaunchParent, launchParentName } from "../ui/launch-file.js";

/** The one place the MCP server command lives. `giraffe` must be on PATH (or edit the command in .mcp.json). */
export const MCP_SERVER_NAME = "giraffe";
export const MCP_SERVER_ENTRY: Readonly<{ type: "stdio"; command: string; args: readonly string[] }> = Object.freeze({
  type: "stdio",
  command: "giraffe",
  args: Object.freeze(["mcp"]),
});

export type SandboxState = "configured" | "not-configured" | "unverified";

export interface SetupStatus {
  /** The Read deny rules present in the project's settings files (project + local). */
  readDeny: string[];
  /** Value file names (raw: pass through label() before printing; `.env` always counts) and the fixed `.giraffe/**` /
   * `..env*` entries that no Read deny rule covers. */
  readDenyMissing: string[];
  /** Paths (`.env.schema`, `.giraffe/...`, config files, value file names; raw) that no Edit deny rule covers. An
   * absolute path is the repository-root `.claude/settings.local.json` of a nested project. */
  writeDenyMissing: string[];
  /** `configured`: settings say `sandbox.enabled: true` and the denyRead entries are present. Never "running". */
  sandboxReadDeny: SandboxState;
  /** As sandboxReadDeny, for the denyWrite entries. */
  sandboxWriteDeny: SandboxState;
  /** Settings resolve `sandbox.allowUnsandboxedCommands` to false (no retries outside the sandbox). */
  strictMode: boolean;
  /** `.mcp.json` registers `giraffe` with exactly MCP_SERVER_ENTRY. */
  mcpRegistered: boolean;
  /** `.mcp.json` has a `giraffe` server with some other command (left as it is). */
  mcpDifferentCommand: boolean;
  /** Value file names no rule can name exactly (glob or unusual characters): rename them. Raw. */
  uncoverable: string[];
  /** Fixed-text problems (a settings file that cannot be read, sandbox.excludedCommands, ...). */
  problems: string[];
  /** Fixed-text notes that do not fail verify (a key set where Claude Code ignores it, ...). */
  notes: string[];
  /** The project is inside a linked git worktree: the sandbox states and strict mode are unverified. */
  worktree: boolean;
  /** There is a `.git` entry but git could not say what the layout is: the sandbox states and strict mode are unverified. */
  layoutUnknown: boolean;
}

/** Injectable for tests. Defaults: the real user settings path, platform and temp directory. */
export interface SetupEnv {
  /** `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`); null when unknown. Only ever READ. */
  userSettingsPath?: string | null;
  platform?: NodeJS.Platform;
  tmpDir?: string;
  /** TEST SEAM: the git work tree root (null: none). Default: `git rev-parse --show-toplevel`. */
  gitRoot?: string | null;
  /** TEST SEAM: the owner the launch folder must have. Default: this process's uid. */
  uid?: number;
}

export interface ClaudeSetupPlan {
  /** Human-readable proposed changes; value file names labelled. Empty when nothing would change. */
  diff: string;
  /** True when apply() would write anything. */
  changed: boolean;
  /** The separate sandbox proposal that needs its own yes (null when there is nothing to propose). */
  sandboxProposal: string | null;
  /** Writes exactly what `diff` showed; refuses (ClaudeSetupError) if a file changed since the plan. */
  apply: () => void;
  /** The project is inside a linked git worktree (the local file written is this project's copy; see WORKTREE_NOTE). */
  worktree: boolean;
}

/** What giraffe says about a linked git worktree (docs/settings.md: "In a worktree, it uses the file at the main checkout's root"). */
export const WORKTREE_NOTE =
  "This project is in a linked git worktree. Claude Code uses the main checkout's .claude/settings.local.json; its docs say it also reads a copy left in the starting folder and that a value in the main checkout's file wins, which giraffe has not confirmed in a real session. giraffe writes only this project's copy and reports the sandbox as unverified. Sessions started from the Claude desktop app read the main checkout's .claude/settings.json and .mcp.json; run giraffe init there too.";

/** What giraffe says when there is a `.git` entry but git is missing, timed out, refused or printed something unexpected. */
export const LAYOUT_UNKNOWN_NOTE =
  "giraffe could not read this project's git layout (git is missing, timed out, refused, or gave an unexpected answer). It cannot tell whether this is a linked worktree, which .claude/settings.local.json Claude Code reads, or whether git ignores or tracks that file, so it reports the sandbox as unverified. Check that git works here, make sure .claude/settings.local.json is not committed, and run giraffe init --verify again.";

/** A refusal with fixed text only (never file content, never a value). */
export class ClaudeSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeSetupError";
  }
}

const SETTINGS_REL = ".claude/settings.json";
const LOCAL_REL = ".claude/settings.local.json";
const MCP_REL = ".mcp.json";
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;

/** A name a rule can carry literally: no glob, escape, comment or negation character, ASCII only. */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const STATE_EDIT_TARGETS = [".env.schema", ".giraffe/pending.json", ".giraffe/changes.jsonl", ".giraffe/snapshots/**"] as const;
/**
 * Claude Code's own config files that hold this setup (controller ruling on Task 15): the agent's file tools must not
 * remove the deny rules, sandbox settings or MCP registration. The user edits them by hand or with `giraffe init` from a
 * terminal, which these rules do not affect.
 */
const CONFIG_EDIT_TARGETS = [SETTINGS_REL, LOCAL_REL, MCP_REL] as const;
const WRITE_DENY_FIXED: readonly string[] = [...STATE_EDIT_TARGETS, ...CONFIG_EDIT_TARGETS];
const TEMP_READ = "./..env*"; // atomicWriteFile temp files: `.<name>.<hex>.tmp` next to the target
const STATE_DIR = "./.giraffe/**";
const NEW_ENV_EDIT = "Edit(./.env.*)"; // creating a new .env.<name> with the file tools (not `.env*`: .envrc is not ours)...
const NEW_ENV_EDIT_CARVE = "Edit(!.env.example)"; // ...except .env.example (a `!` rule carves out of rules BEFORE it)
const NEW_ENV_WRITE = "./.env.*"; // sandbox denyWrite wildcard (macOS; on Linux/WSL2 only a trailing /** works)

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const own = (o: Json, k: string) => Object.hasOwn(o, k);

interface Env {
  userSettingsPath: string | null;
  platform: NodeJS.Platform;
  tmpDir: string;
  gitRoot: string | null | undefined;
  uid: number | undefined;
}

function resolveEnv(env: SetupEnv = {}): Env {
  let user: string | null = null;
  if (env.userSettingsPath !== undefined) user = env.userSettingsPath;
  else {
    try {
      user = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
    } catch {
      user = null;
    }
  }
  return {
    userSettingsPath: user,
    platform: env.platform ?? process.platform,
    tmpDir: env.tmpDir ?? tmpdir(),
    gitRoot: env.gitRoot,
    uid: env.uid ?? process.getuid?.(),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading config files

interface Loaded {
  exists: boolean;
  bytes: Buffer; // empty when absent
  id?: { dev: number; ino: number };
  json: Json;
}

const unreadable = (rel: string) =>
  new ClaudeSetupError(`giraffe init: ${rel} is not a regular file giraffe can read (a link, a hard link, a directory or unreadable), so it was left alone.`);
const unparseable = (rel: string) =>
  new ClaudeSetupError(`giraffe init: ${rel} is not valid JSON (Claude Code settings are strict JSON: no comments or trailing commas), so it was left alone. Fix it and run giraffe init again.`);
const wrongShape = (rel: string, what: string) =>
  new ClaudeSetupError(`giraffe init: ${rel} has an unexpected shape (${what}), so it was left alone. Fix it and run giraffe init again.`);

function readConfig(path: string, rel: string): Loaded {
  let r: ReturnType<typeof readRegularNoFollow>;
  try {
    r = readRegularNoFollow(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, bytes: Buffer.alloc(0), json: {} };
    throw unreadable(rel);
  }
  if (r.bytes.length > MAX_CONFIG_BYTES) throw unreadable(rel);
  let json: unknown;
  try {
    json = JSON.parse(r.bytes.toString("utf8"));
  } catch {
    throw unparseable(rel);
  }
  if (!isObj(json)) throw wrongShape(rel, "not a JSON object");
  return { exists: true, bytes: r.bytes, id: { dev: r.dev, ino: r.ino }, json };
}

function checkSettingsShape(s: Json, rel: string): void {
  if (own(s, "permissions")) {
    const p = s.permissions;
    if (!isObj(p)) throw wrongShape(rel, "permissions is not an object");
    if (own(p, "deny") && !isStrArr(p.deny)) throw wrongShape(rel, "permissions.deny is not a list of strings");
  }
  if (own(s, "sandbox")) {
    const sb = s.sandbox;
    if (!isObj(sb)) throw wrongShape(rel, "sandbox is not an object");
    if (own(sb, "filesystem")) {
      const f = sb.filesystem;
      if (!isObj(f)) throw wrongShape(rel, "sandbox.filesystem is not an object");
      for (const k of ["denyRead", "denyWrite"]) if (own(f, k) && !isStrArr(f[k])) throw wrongShape(rel, `sandbox.filesystem.${k} is not a list of strings`);
    }
  }
}

function checkMcpShape(m: Json): void {
  if (own(m, "mcpServers") && !isObj(m.mcpServers)) throw wrongShape(MCP_REL, "mcpServers is not an object");
}

/** `.claude` must be a real directory (not a link) or absent. guardedWrite checks only the last path component. */
function checkClaudeDir(root: string): "dir" | "absent" {
  try {
    const st = lstatSync(join(root, ".claude"));
    if (st.isSymbolicLink() || !st.isDirectory()) throw unreadable(".claude");
    return "dir";
  } catch (e) {
    if (e instanceof ClaudeSetupError) throw e;
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw unreadable(".claude");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What the setup wants

interface Entry {
  value: string;
  display: string;
}

/** Every `.env*` name in the root: the listed value files and the ones giraffe refuses (links leaving the project, ...). */
function valueFileNames(project: Project): { names: string[]; listed: boolean } {
  const refused = refusedValueFileNames(project);
  return { names: [...new Set([...project.valueFiles, ...(refused ?? [])])].sort(), listed: refused !== null };
}

/** The names rules must cover: `.env` ALWAYS (creating it must be denied too; `.env.*` wildcards do not match it), then the rest. */
const ruleNames = (names: readonly string[]) => [".env", ...names.filter((n) => n !== ".env")];

/** How a rule or entry naming a value file is shown: the literal text for .env / .env.local, else the label. */
const shown = (value: string, name: string, kind: string) => (label(name) === name ? value : `${kind} for ${label(name)}`);

function launchDirs(env: Env): string[] {
  if (env.platform === "win32") return [];
  const out: string[] = [];
  let real: string | undefined;
  try {
    real = realpathSync.native(env.tmpDir);
  } catch {
    real = undefined;
  }
  // the realpath first: a deny entry through a symlinked directory (macOS /var -> /private/var) may not be enforced
  for (const base of [real, env.tmpDir]) {
    if (base === undefined || !base.startsWith("/") || /[*?[\]\\]/.test(base)) continue;
    const p = join(base, launchParentName());
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

const isInside = (outer: string, inner: string) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

/**
 * Where Claude Code keeps `.claude/settings.local.json` (docs/settings.md, "Where Claude Code keeps the local file in a
 * git repository"): the repository root, except outside git, on Windows, when the repository root is the home folder,
 * or when the repository root or its .git or .claude entry is not owned by this user; then next to .claude/settings.json.
 */
function localSettingsDir(root: string, env: Env): { dir: string; worktree: boolean; unknown: boolean } {
  const here = { dir: root, worktree: false, unknown: false };
  if (env.platform === "win32") return here;
  const layout = env.gitRoot !== undefined ? (env.gitRoot === null ? null : { top: env.gitRoot, linkedWorktree: false }) : gitLayout(root);
  // null: not in git, or git could not answer. Only the first is a known layout (the gitRoot: null seam always means it).
  if (layout === null) return { ...here, unknown: env.gitRoot === undefined && hasGitEntry(root) };
  // a linked worktree: Claude Code uses the MAIN checkout's file (plus the starting-directory copy). giraffe never
  // writes the worktree root's file (Claude Code does not use it) and writes only this project's copy.
  if (layout.linkedWorktree) return { dir: root, worktree: true, unknown: false };
  let real: string;
  try {
    real = realpathSync.native(layout.top);
  } catch {
    return here;
  }
  if (real === root || !isInside(real, root)) return here;
  try {
    if (real === realpathSync.native(homedir())) return here;
  } catch {
    // no home folder: keep going
  }
  const uid = process.getuid?.();
  for (const p of [real, join(real, ".git"), join(real, ".claude")]) {
    try {
      if (uid !== undefined && lstatSync(p).uid !== uid) return here;
    } catch {
      // absent: fine
    }
  }
  return { dir: real, worktree: false, unknown: false };
}

/**
 * What can be said about git and the user's local file in `dir`. `ignored` alone is not enough for "not committed": the
 * ignore rules also match a file that is already in the index.
 */
function localFileGit(dir: string): { tracked: boolean; ignored: boolean | null; uncommitted: boolean } {
  const tracked = gitTracks(dir, LOCAL_REL);
  const ignored = gitIgnores(dir, LOCAL_REL);
  // `ignored: false` is fine here: apply() adds the .gitignore line together with the file
  return { tracked: tracked === true, ignored, uncommitted: hasGitEntry(dir) ? tracked === false && ignored !== null : true };
}

const untrackAdvice = (nested: boolean) =>
  `run \`git rm --cached ${LOCAL_REL}\` in ${nested ? "the repository root" : "this project's root"} and commit that (the file itself stays on disk)`;

/** `Edit(//abs)` is an absolute path in a permission rule; a sandbox entry uses the plain absolute path. */
const absEditRule = (abs: string) => `Edit(/${abs})`;

interface Wanted {
  deny: Entry[];
  denyRead: Entry[];
  denyWrite: Entry[];
  uncoverable: string[];
}

/** The shared, committed file: project-relative entries only. */
function wanted(project: Project): Wanted {
  const { names } = valueFileNames(project);
  const safe = ruleNames(names.filter((n) => SAFE_NAME.test(n)));
  const uncoverable = names.filter((n) => !SAFE_NAME.test(n));
  const lit = (value: string): Entry => ({ value, display: value });
  const deny: Entry[] = [
    ...safe.map((n) => ({ value: `Read(./${n})`, display: shown(`Read(./${n})`, n, "Read rule") })),
    lit(`Read(${TEMP_READ})`),
    lit(`Read(${STATE_DIR})`),
    ...STATE_EDIT_TARGETS.map((t) => lit(`Edit(./${t})`)),
    ...CONFIG_EDIT_TARGETS.map((t) => lit(`Edit(./${t})`)),
    ...safe.map((n) => ({ value: `Edit(./${n})`, display: shown(`Edit(./${n})`, n, "Edit rule") })),
    lit(NEW_ENV_EDIT),
    lit(NEW_ENV_EDIT_CARVE),
  ];
  const denyRead: Entry[] = [
    ...safe.map((n) => ({ value: `./${n}`, display: shown(`./${n}`, n, "entry") })),
    lit(TEMP_READ),
    lit(STATE_DIR),
  ];
  const denyWrite: Entry[] = [
    lit("./.env.schema"),
    lit(STATE_DIR),
    ...CONFIG_EDIT_TARGETS.map((t) => lit(`./${t}`)),
    ...safe.map((n) => ({ value: `./${n}`, display: shown(`./${n}`, n, "entry") })),
    { value: NEW_ENV_WRITE, display: `${NEW_ENV_WRITE}  (new .env files, and .env.example too; a wildcard works here on macOS only)` },
  ];
  return { deny, denyRead, denyWrite, uncoverable };
}

// ---------------------------------------------------------------------------------------------------------------
// Plan

/** Entries of `want` not already in `have`, in order. The `!` carve-out always follows its wildcard. */
function missing(have: readonly string[], want: Entry[]): Entry[] {
  const set = new Set(have);
  const out = want.filter((e) => !set.has(e.value));
  if (out.some((e) => e.value === NEW_ENV_EDIT) && !out.some((e) => e.value === NEW_ENV_EDIT_CARVE)) {
    const carve = want.find((e) => e.value === NEW_ENV_EDIT_CARVE);
    if (carve) out.push(carve);
  }
  return out;
}

function indentOf(bytes: Buffer): string | number {
  const m = /^\{\r?\n([ \t]+)"/.exec(bytes.toString("utf8"));
  return m ? m[1]! : 2;
}

const lineCount = (b: Buffer | Uint8Array) => {
  let n = 0;
  for (const x of b) if (x === 0x0a) n++;
  return b.length > 0 && b[b.length - 1] !== 0x0a ? n + 1 : n;
};

const changedAfterPlan = (rel: string) =>
  new ClaudeSetupError(`giraffe init: ${rel} changed after the changes were shown, so nothing more was written. Run giraffe init again.`);

/** Write `next` over the file read as `loaded`, refusing if its bytes differ now. `span` defaults to the whole file. */
function writeFile(path: string, rel: string, loaded: Loaded, next: Buffer, span?: { start: number; oldLines: number; newLines: number }): void {
  try {
    guardedWrite(
      path,
      (original) => {
        if (!Buffer.from(original).equals(loaded.bytes)) throw changedAfterPlan(rel);
        return { bytes: next, span: span ?? { start: 0, oldLines: lineCount(original), newLines: lineCount(next) } };
      },
      loaded.exists ? { identity: loaded.id } : { createIfMissing: true },
    );
  } catch (e) {
    if (e instanceof ClaudeSetupError) throw e;
    if (e instanceof WriteGuardError && e.code === "CONCURRENT_MODIFICATION") throw changedAfterPlan(rel);
    throw new ClaudeSetupError(`giraffe init: could not write ${rel} (it is a link, or the write failed).`);
  }
}

function ensureClaudeDir(dir: string): void {
  if (checkClaudeDir(dir) === "absent") {
    try {
      mkdirSync(join(dir, ".claude"), { mode: 0o755 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new ClaudeSetupError("giraffe init: could not create the .claude folder.");
    }
    checkClaudeDir(dir);
  }
}

const EMPTY = (): Loaded => ({ exists: false, bytes: Buffer.alloc(0), json: {} });

/** A settings file read for planning: strict JSON, the right shape, not a link. `.claude` absent: an empty file. */
function loadSettings(dir: string, file: string, rel: string): Loaded {
  if (checkClaudeDir(dir) === "absent") return EMPTY();
  const l = readConfig(join(dir, ".claude", file), rel);
  checkSettingsShape(l.json, rel);
  return l;
}

/** Push `entries` onto `obj[key]` (an array), creating the array (and parents) only when there is something to add. */
function pushList(obj: Json, path: string[], entries: Entry[]): void {
  if (!entries.length) return;
  let o = obj;
  for (const k of path.slice(0, -1)) {
    if (!isObj(o[k])) o[k] = {} as Json;
    o = o[k] as Json;
  }
  const last = path[path.length - 1]!;
  if (!isStrArr(o[last])) o[last] = [] as string[];
  (o[last] as string[]).push(...entries.map((e) => e.value));
}

const listAt = (obj: Json, path: string[]): string[] => {
  let o: unknown = obj;
  for (const k of path) o = isObj(o) && own(o, k) ? o[k] : undefined;
  return isStrArr(o) ? o : [];
};

const sandboxHas = (j: Json, key: string) => isObj(j.sandbox) && own(j.sandbox, key);

const GITIGNORE_LINE = "/.claude/settings.local.json";

/**
 * Work out the changes without writing. Shared `.claude/settings.json` and `.mcp.json` always; with `enableSandbox` (its
 * own explicit consent, never implied by --yes) also the user's `.claude/settings.local.json` (sandbox switch, strict
 * mode, launch-folder entry; never changing a key that is already set) and a `.gitignore` line for it. Throws
 * ClaudeSetupError (fixed text) for a config file that is a link, not strict JSON, or the wrong shape.
 */
export function planClaudeSetup(project: Project, opts: { enableSandbox?: boolean; env?: SetupEnv } = {}): ClaudeSetupPlan {
  const env = resolveEnv(opts.env);
  const root = project.root;
  const settingsPath = join(root, ".claude", "settings.json");
  const mcpPath = join(root, MCP_REL);
  const settings = loadSettings(root, "settings.json", SETTINGS_REL);
  const mcp = readConfig(mcpPath, MCP_REL);
  checkMcpShape(mcp.json);

  const w = wanted(project);
  const s = settings.json;
  const haveDeny = listAt(s, ["permissions", "deny"]);
  let addDeny = missing(haveDeny, w.deny);
  // `Edit(!.env.example)` carves .env.example out of EVERY earlier Edit rule in this file, the user's too: if the existing
  // list already denies editing .env.example, keep that and add the wildcard without the carve-out.
  if (listCovers(haveDeny, "Edit", ".env.example", false)) addDeny = addDeny.filter((e) => e.value !== NEW_ENV_EDIT_CARVE);
  const addRead = missing(listAt(s, ["sandbox", "filesystem", "denyRead"]), w.denyRead);
  const addWrite = missing(listAt(s, ["sandbox", "filesystem", "denyWrite"]), w.denyWrite);
  pushList(s, ["permissions", "deny"], addDeny);
  pushList(s, ["sandbox", "filesystem", "denyRead"], addRead);
  pushList(s, ["sandbox", "filesystem", "denyWrite"], addWrite);
  const settingsChanged = addDeny.length + addRead.length + addWrite.length > 0;

  const servers = isObj(mcp.json.mcpServers) ? mcp.json.mcpServers : undefined;
  const hasGiraffe = servers !== undefined && own(servers, MCP_SERVER_NAME);
  if (!hasGiraffe) {
    if (!isObj(mcp.json.mcpServers)) mcp.json.mcpServers = {} as Json;
    const sv = mcp.json.mcpServers as Json;
    sv[MCP_SERVER_NAME] = { type: MCP_SERVER_ENTRY.type, command: MCP_SERVER_ENTRY.command, args: [...MCP_SERVER_ENTRY.args] };
  }
  const mcpChanged = !hasGiraffe;

  // the user's own local file (sandbox consent only)
  const { dir: localDir, worktree, unknown } = localSettingsDir(root, env);
  const nested = localDir !== root;
  const inGit = localFileGit(localDir);
  const localRel = nested ? "the repository root's .claude/settings.local.json" : worktree ? "this project's .claude/settings.local.json" : LOCAL_REL;
  const localPath = join(localDir, ".claude", "settings.local.json");
  let local: Loaded | undefined; // read strictly only with consent; a soft read decides what to propose otherwise
  if (opts.enableSandbox) local = loadSettings(localDir, "settings.local.json", localRel);
  let softLocal: Json = {};
  if (!local) {
    try {
      softLocal = loadSettings(localDir, "settings.local.json", localRel).json;
    } catch {
      softLocal = {};
    }
  }
  const lj = local?.json ?? softLocal;
  const launch = launchDirs(env);
  const keys: Entry[] = [];
  if (!sandboxHas(s, "enabled") && !sandboxHas(lj, "enabled")) keys.push({ value: "enabled", display: "sandbox.enabled: true  (turns on Bash sandboxing for this project)" });
  if (!sandboxHas(s, "allowUnsandboxedCommands") && !sandboxHas(lj, "allowUnsandboxedCommands")) {
    keys.push({ value: "allowUnsandboxedCommands", display: "sandbox.allowUnsandboxedCommands: false  (strict mode: no retries outside the sandbox)" });
  }
  const localRead = missing(
    listAt(lj, ["sandbox", "filesystem", "denyRead"]),
    launch.map((d) => ({ value: d, display: `${d}  (giraffe's browser launch folder for you on this machine)` })),
  );
  const repoLocalAbs = join(localDir, ".claude", "settings.local.json");
  const localDeny = nested ? missing(listAt(lj, ["permissions", "deny"]), [{ value: absEditRule(repoLocalAbs), display: `${absEditRule(repoLocalAbs)}  (this file)` }]) : [];
  const localWrite = nested ? missing(listAt(lj, ["sandbox", "filesystem", "denyWrite"]), [{ value: repoLocalAbs, display: `${repoLocalAbs}  (this file)` }]) : [];
  const localWanted = keys.length + localRead.length + localDeny.length + localWrite.length > 0;

  let localChanged = false;
  let ignore: { path: string; loaded: Loaded; next: Buffer; span: { start: number; oldLines: number; newLines: number } } | undefined;
  if (opts.enableSandbox && local) {
    const lo = local.json;
    if (keys.length) {
      if (!isObj(lo.sandbox)) lo.sandbox = {} as Json;
      const box = lo.sandbox as Json;
      for (const k of keys) box[k.value] = k.value === "enabled";
    }
    pushList(lo, ["permissions", "deny"], localDeny);
    pushList(lo, ["sandbox", "filesystem", "denyRead"], localRead);
    pushList(lo, ["sandbox", "filesystem", "denyWrite"], localWrite);
    localChanged = localWanted;
    // keep the local file out of commits (Claude Code adds it to git excludes only when it creates the file itself)
    if (inGit.ignored === false) {
      const gpath = join(localDir, ".gitignore");
      let g: Loaded;
      try {
        const r = readRegularNoFollow(gpath);
        g = { exists: true, bytes: r.bytes, id: { dev: r.dev, ino: r.ino }, json: {} };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw unreadable(nested ? "the repository root's .gitignore" : ".gitignore");
        g = EMPTY();
      }
      const n = lineCount(g.bytes);
      const open = g.bytes.length > 0 && g.bytes[g.bytes.length - 1] !== 0x0a;
      const next = Buffer.concat([g.bytes, Buffer.from(`${open ? "\n" : ""}${GITIGNORE_LINE}\n`)]);
      ignore = { path: gpath, loaded: g, next, span: open ? { start: n - 1, oldLines: 1, newLines: 2 } : { start: n, oldLines: 0, newLines: 1 } };
    }
  }

  const lines: string[] = [];
  const section = (title: string, entries: Entry[]) => {
    if (!entries.length) return;
    lines.push(`  ${title}:`, ...entries.map((e) => `    + ${e.display}`));
  };
  if (settingsChanged) {
    lines.push(`Proposed changes to ${SETTINGS_REL} (shared with your team; merged: existing keys and entries are kept):`);
    section("permissions.deny (Claude's file tools; Edit rules also cover Write and NotebookEdit)", addDeny);
    if (addRead.length || addWrite.length) {
      lines.push("", "Sandbox filesystem entries (these apply only while the Claude Code sandbox is on):");
      section("sandbox.filesystem.denyRead", addRead);
      section("sandbox.filesystem.denyWrite", addWrite);
    }
  }
  if (mcpChanged) {
    if (lines.length) lines.push("");
    lines.push(`Proposed changes to ${MCP_REL}:`, "  mcpServers:", `    + giraffe: ${JSON.stringify(MCP_SERVER_ENTRY)}  (\`giraffe\` must be on your PATH)`);
  }
  if (localChanged) {
    if (lines.length) lines.push("");
    lines.push(`Turning the sandbox on (you agreed to this separately): changes to ${localRel} (your own file${inGit.uncommitted ? ", not committed" : ""}):`);
    if (keys.length) section("sandbox", keys);
    section("permissions.deny", localDeny);
    section("sandbox.filesystem.denyRead", localRead);
    section("sandbox.filesystem.denyWrite", localWrite);
    if (inGit.tracked) lines.push(`  git already tracks this file, so these per-user settings would be committed: ${untrackAdvice(nested)}.`);
    else if (!inGit.uncommitted) lines.push("  giraffe could not check whether git ignores or tracks this file: make sure it is not committed.");
  }
  if (ignore) {
    if (lines.length) lines.push("");
    lines.push(`Proposed change to ${nested ? "the repository root's .gitignore" : ".gitignore"} (${inGit.uncommitted ? "so the local file is never committed" : "it has no effect on a file git already tracks"}):`, `    + ${GITIGNORE_LINE}`);
  }
  if (w.uncoverable.length) {
    if (lines.length) lines.push("");
    lines.push(`Not covered: ${describeNames(w.uncoverable)} (the name has characters a rule would read as a pattern; rename it).`);
  }
  const notes: string[] = [];
  if (opts.enableSandbox) {
    for (const [j, where] of [[s, SETTINGS_REL], [lj, localRel]] as const) {
      if (sandboxHas(j, "enabled") && (j.sandbox as Json).enabled !== true) notes.push(`sandbox.enabled is already set to ${JSON.stringify((j.sandbox as Json).enabled)} in ${where}; giraffe leaves it as it is.`);
      if (sandboxHas(j, "allowUnsandboxedCommands") && (j.sandbox as Json).allowUnsandboxedCommands !== false) notes.push(`sandbox.allowUnsandboxedCommands is already set in ${where}; giraffe leaves it as it is.`);
    }
  }
  if (worktree && opts.enableSandbox) notes.push(WORKTREE_NOTE);
  if (unknown && opts.enableSandbox) notes.push(LAYOUT_UNKNOWN_NOTE);
  if (hasGiraffe && !sameEntry(servers![MCP_SERVER_NAME])) notes.push(`${MCP_REL} already has a "giraffe" server with a different command; giraffe leaves it as it is.`);
  if (notes.length) lines.push(...(lines.length ? [""] : []), ...notes);

  const sandboxProposal =
    !opts.enableSandbox && localWanted
      ? [
          `Separately, giraffe can turn the Claude Code sandbox on for this project (asked on its own; --yes alone never does this). It writes to ${localRel}, your own file (${
            inGit.tracked
              ? `git already tracks it, so it would be committed: first ${untrackAdvice(nested)}`
              : inGit.uncommitted
                ? "git-ignored: giraffe adds it to .gitignore if needed"
                : "giraffe could not check whether git ignores or tracks it: make sure it is not committed"
          }), never to the shared ${SETTINGS_REL}:`,
          ...keys.map((e) => `    + ${e.display}`),
          ...localRead.map((e) => `    + sandbox.filesystem.denyRead: ${e.display}`),
          ...(nested ? [`    + a rule protecting ${localRel} itself`] : []),
          "  With the sandbox on, commands Claude runs (tests, dev servers) cannot read or write the value files either, and strict mode stops Claude from retrying a blocked command outside the sandbox. Restart Claude Code afterwards.",
          ...(worktree ? [`  ${WORKTREE_NOTE}`] : []),
          ...(unknown ? [`  ${LAYOUT_UNKNOWN_NOTE}`] : []),
        ].join("\n")
      : null;

  const settingsNext = Buffer.from(`${JSON.stringify(s, null, indentOf(settings.bytes))}\n`, "utf8");
  const mcpNext = Buffer.from(`${JSON.stringify(mcp.json, null, indentOf(mcp.bytes))}\n`, "utf8");
  const localNext = local ? Buffer.from(`${JSON.stringify(local.json, null, indentOf(local.bytes))}\n`, "utf8") : undefined;

  return {
    diff: lines.join("\n"),
    changed: settingsChanged || mcpChanged || localChanged || ignore !== undefined,
    sandboxProposal,
    worktree,
    apply: () => {
      // the launch folder first: on Linux its sandbox entry has no effect unless the folder exists; refuse before writing
      if (localChanged && launch.length) {
        let real = env.tmpDir;
        try {
          real = realpathSync.native(env.tmpDir);
        } catch {
          // ensureLaunchParent reports the failure
        }
        try {
          ensureLaunchParent(real, env.uid);
        } catch {
          throw new ClaudeSetupError(
            "giraffe init: giraffe's browser launch folder in the temp directory is a link, is not owned by you, or cannot be made private, so the sandbox settings were not written.",
          );
        }
      }
      if (settingsChanged) {
        ensureClaudeDir(root);
        writeFile(settingsPath, SETTINGS_REL, settings, settingsNext);
      }
      if (mcpChanged) writeFile(mcpPath, MCP_REL, mcp, mcpNext);
      if (localChanged && local && localNext) {
        ensureClaudeDir(localDir);
        writeFile(localPath, localRel, local, localNext);
      }
      if (ignore) writeFile(ignore.path, ".gitignore", ignore.loaded, ignore.next, ignore.span);
    },
  };
}

function sameEntry(v: unknown): boolean {
  if (!isObj(v)) return false;
  const typeOk = !own(v, "type") || v.type === "stdio";
  return typeOk && v.command === MCP_SERVER_ENTRY.command && isStrArr(v.args) && v.args.length === 1 && v.args[0] === "mcp";
}

// ---------------------------------------------------------------------------------------------------------------
// Verify

type Read = { state: "absent" } | { state: "ok"; json: Json } | { state: "bad" };

function readForVerify(path: string | null, rel: string, shape: (j: Json, rel: string) => void): Read {
  if (path === null) return { state: "bad" };
  try {
    const l = readConfig(path, rel);
    if (!l.exists) return { state: "absent" };
    shape(l.json, rel);
    return { state: "ok", json: l.json };
  } catch {
    return { state: "bad" };
  }
}

const escapeRe = (s: string) => s.replace(/[.+^${}()|\\]/g, "\\$&");

/** gitignore-style match of one Read/Edit pattern body against a path relative to the project root. */
function patternMatches(pattern: string, rel: string): boolean {
  let p = pattern;
  if (p.startsWith("//") || p.startsWith("~")) return false; // absolute / home patterns: not counted
  if (p.startsWith("./")) p = p.slice(2);
  else if (p.startsWith("/")) p = p.slice(1);
  const anyDepth = !p.includes("/") || p.startsWith("**/");
  if (p.startsWith("**/")) p = p.slice(3);
  const body = p
    .split("**")
    .map((part) => escapeRe(part).replace(/\[/g, "\\[").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]"))
    .join(".*");
  const re = new RegExp(`^${anyDepth ? "(?:.*/)?" : ""}${body}(?:/.*)?$`);
  return re.test(rel);
}

/** Whether one settings file's deny list covers `rel` for `tool`: the last matching rule decides (a `!` rule carves out). */
function listCovers(rules: readonly string[], tool: "Read" | "Edit", rel: string, literalEditOnly = true): boolean {
  let covered = false;
  const prefix = `${tool}(`;
  for (const r of rules) {
    if (!r.startsWith(prefix) || !r.endsWith(")")) continue;
    const body = r.slice(prefix.length, -1);
    // Edit rules also limit sandboxed writes, and on Linux/WSL2 only a trailing /** works there: for Edit, count only
    // rules whose one wildcard is a trailing /** (so `Edit(./.env.*)` never stands in for an explicit entry).
    if (literalEditOnly && tool === "Edit" && /[*?[]/.test(body.replace(/\/\*\*$/, ""))) continue;
    if (body.startsWith("!")) {
      if (covered && patternMatches(body.slice(1), rel)) covered = false;
    } else if (patternMatches(body, rel)) covered = true;
  }
  return covered;
}

/** Normalise a sandbox path entry from project settings to `./rel` (relative to root) or an absolute path. */
function normSandbox(entry: string, root: string): string {
  let e = entry.replace(/\/+$/, "").replace(/\/\*\*$/, "");
  if (e.startsWith("//")) e = e.slice(1);
  if (e.startsWith("/")) {
    if (e.startsWith(`${root}/`)) return `./${e.slice(root.length + 1)}`;
    return e;
  }
  if (e.startsWith("~")) return e;
  return e.startsWith("./") ? e : `./${e}`;
}

function describeNames(names: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(label(n), (counts.get(label(n)) ?? 0) + 1);
  return [...counts].map(([l, c]) => (c > 1 ? `${l} (${c} files)` : l)).join(", ");
}

const READ_FIXED: ReadonlyArray<{ target: string; probe: string }> = [
  { target: ".giraffe/**", probe: ".giraffe/\u0001probe" },
  { target: "..env*", probe: "..env.\u0001probe.tmp" },
];

/** What is in place now, from the project's settings files (and the user file when it can be read safely). */
export function verifyClaudeSetup(project: Project, envIn?: SetupEnv): SetupStatus {
  const env = resolveEnv(envIn);
  const root = project.root;
  const problems: string[] = [];
  let claudeDirOk = true;
  try {
    checkClaudeDir(root);
  } catch {
    claudeDirOk = false;
    problems.push("The .claude folder is a link or not a folder, so giraffe did not read it.");
  }
  const proj: Read = claudeDirOk ? readForVerify(join(root, ".claude", "settings.json"), SETTINGS_REL, checkSettingsShape) : { state: "bad" };
  const local: Read = claudeDirOk ? readForVerify(join(root, ".claude", "settings.local.json"), LOCAL_REL, checkSettingsShape) : { state: "bad" };
  const user: Read = readForVerify(env.userSettingsPath, "user settings", checkSettingsShape);
  if (proj.state === "bad") problems.push(`${SETTINGS_REL} cannot be read or is not valid settings JSON.`);
  if (local.state === "bad" && claudeDirOk) problems.push(`${LOCAL_REL} cannot be read or is not valid settings JSON.`);

  // a project below the git repository root: Claude Code keeps the local file at the repository root (it wins there)
  const { dir: localDir, worktree, unknown } = localSettingsDir(root, env);
  const nested = localDir !== root;
  const notes: string[] = [];
  if (worktree) notes.push(WORKTREE_NOTE);
  if (unknown) notes.push(LAYOUT_UNKNOWN_NOTE);
  if (localFileGit(localDir).tracked) {
    problems.push(`git already tracks ${nested ? "the repository root's " : ""}${LOCAL_REL}, your own per-user settings file, so it is committed whatever .gitignore says: ${untrackAdvice(nested)}.`);
  }
  const repoLocalAbs = join(localDir, ".claude", "settings.local.json");
  let repoLocal: Read = { state: "absent" };
  if (nested) {
    let ok = true;
    try {
      checkClaudeDir(localDir);
    } catch {
      ok = false;
    }
    repoLocal = ok ? readForVerify(repoLocalAbs, "repository settings.local.json", checkSettingsShape) : { state: "bad" };
    if (repoLocal.state === "bad") problems.push("The repository root's .claude/settings.local.json cannot be read or is not valid settings JSON.");
  }

  const { names: listedNames, listed } = valueFileNames(project);
  if (!listed) problems.push("The project folder could not be listed, so value files may be missing from this report.");
  const names = ruleNames(listedNames);
  const uncoverable = names.filter((n) => !SAFE_NAME.test(n));

  const ruleFiles = [proj, local, repoLocal].flatMap((r) => (r.state === "ok" ? [r.json] : []));
  const denyLists = ruleFiles.map((j) => listAt(j, ["permissions", "deny"]));
  const covers = (tool: "Read" | "Edit", rel: string) => denyLists.some((l) => listCovers(l, tool, rel));

  const readDeny = [...new Set(denyLists.flat().filter((r) => r.startsWith("Read(")))];
  const readDenyMissing = [...names.filter((n) => !covers("Read", n)), ...READ_FIXED.filter((f) => !covers("Read", f.probe)).map((f) => f.target)];
  const snapProbe = ".giraffe/snapshots/\u0001probe";
  const writeDenyMissing = [
    ...WRITE_DENY_FIXED.filter((t) => !covers("Edit", t === ".giraffe/snapshots/**" ? snapProbe : t)),
    ...names.filter((n) => !covers("Edit", n)),
  ];
  if (nested && repoLocal.state !== "absent" && !denyLists.some((l) => l.includes(absEditRule(repoLocalAbs)))) writeDenyMissing.push(repoLocalAbs);

  // sandbox: precedence repository-root local > project local > project > user (managed settings are not visible)
  const scopes: Read[] = [repoLocal, local, proj, user];
  const resolve = (path: string[]): { value: unknown; known: boolean } => {
    for (const r of scopes) {
      if (r.state === "bad") return { value: undefined, known: false };
      if (r.state !== "ok") continue;
      let o: unknown = r.json.sandbox;
      let found = true;
      for (const k of path) {
        if (isObj(o) && own(o, k)) o = o[k];
        else {
          found = false;
          break;
        }
      }
      if (found) return { value: o, known: true };
    }
    return { value: undefined, known: true };
  };
  const enabled = resolve(["enabled"]);
  const strict = resolve(["allowUnsandboxedCommands"]);
  // sandbox.filesystem.disabled has Scope "User or managed" (settings-reference): Claude Code ignores it in project and
  // local files, so only the user file counts (managed settings are not visible to giraffe).
  const userSandbox = user.state === "ok" && isObj(user.json.sandbox) ? user.json.sandbox : undefined;
  const fsDisabled = user.state === "bad" ? { value: undefined, known: false } : { value: isObj(userSandbox?.filesystem) ? userSandbox.filesystem.disabled : undefined, known: true };
  for (const [r, name] of [[proj, SETTINGS_REL], [local, LOCAL_REL], [repoLocal, "the repository root's .claude/settings.local.json"]] as const) {
    if (r.state === "ok" && isObj(r.json.sandbox) && isObj(r.json.sandbox.filesystem) && own(r.json.sandbox.filesystem, "disabled")) {
      notes.push(`sandbox.filesystem.disabled in ${name} is ignored: Claude Code reads it only from user or managed settings.`);
    }
  }
  const excluded = [repoLocal, local, proj, user].some((r) => r.state === "ok" && isObj(r.json.sandbox) && Array.isArray(r.json.sandbox.excludedCommands) && r.json.sandbox.excludedCommands.length > 0);
  if (excluded) problems.push("sandbox.excludedCommands lists commands that run outside the sandbox, so the sandbox entries do not apply to them.");
  const sandboxEntries = (list: "denyRead" | "denyWrite"): Set<string> => {
    const out = new Set<string>();
    for (const r of [proj, local, repoLocal, user]) {
      if (r.state !== "ok") continue;
      for (const e of listAt(r.json, ["sandbox", "filesystem", list])) {
        const n = normSandbox(e, root);
        if (r === user && !n.startsWith("/")) continue; // `./` in user settings means ~/.claude
        out.add(n);
      }
    }
    return out;
  };
  const safe = names.filter((n) => SAFE_NAME.test(n));
  const state = (list: "denyRead" | "denyWrite", required: string[], anyOf: string[][] = []): SandboxState => {
    if (env.platform !== "darwin" && env.platform !== "linux") return "unverified";
    if (worktree) return "unverified"; // the main checkout's local file can override this project's copy
    if (unknown) return "unverified"; // it may be a linked worktree
    if (proj.state === "bad" || local.state === "bad" || repoLocal.state === "bad" || !enabled.known || !fsDisabled.known) return "unverified";
    if (enabled.value !== true || fsDisabled.value === true) return "not-configured";
    const have = sandboxEntries(list);
    const ok = required.every((e) => have.has(normSandbox(e, root))) && anyOf.every((alts) => alts.some((a) => have.has(a)));
    return ok ? "configured" : "not-configured";
  };
  const launch = launchDirs(env);
  const sandboxReadDeny = state("denyRead", [...safe.map((n) => `./${n}`), TEMP_READ, STATE_DIR], launch.length ? [launch] : []);
  const sandboxWriteDeny = state("denyWrite", ["./.env.schema", STATE_DIR, ...CONFIG_EDIT_TARGETS.map((t) => `./${t}`), ...safe.map((n) => `./${n}`)]);

  const mcp = readForVerify(join(root, MCP_REL), MCP_REL, checkMcpShape);
  if (mcp.state === "bad") problems.push(`${MCP_REL} cannot be read or is not valid JSON.`);
  const servers = mcp.state === "ok" && isObj(mcp.json.mcpServers) ? mcp.json.mcpServers : undefined;
  const entry = servers && own(servers, MCP_SERVER_NAME) ? servers[MCP_SERVER_NAME] : undefined;
  const mcpRegistered = entry !== undefined && sameEntry(entry);

  return {
    readDeny,
    readDenyMissing,
    writeDenyMissing,
    sandboxReadDeny,
    sandboxWriteDeny,
    strictMode: !worktree && !unknown && strict.known && strict.value === false,
    mcpRegistered,
    mcpDifferentCommand: entry !== undefined && !mcpRegistered,
    uncoverable,
    problems,
    notes,
    worktree,
    layoutUnknown: unknown,
  };
}

/** True when `giraffe init --verify` should exit non-zero. */
export function setupIncomplete(s: SetupStatus): boolean {
  return s.readDenyMissing.length > 0 || s.writeDenyMissing.length > 0 || s.problems.length > 0;
}

const SANDBOX_TEXT: Record<SandboxState, string> = {
  configured: "set in your settings files (sandbox.enabled is true and the entries are there). giraffe cannot tell whether the sandbox is running: check /sandbox or /status in Claude Code.",
  "not-configured": "not set (the sandbox or its filesystem isolation is off in your settings, or giraffe's entries are missing).",
  unverified: "unverified (a settings file could not be read, git could not say whether this project is in a linked worktree, or this platform has no Bash sandbox).",
};

/** How a fixed (non value file) path is named in output. */
const fixedText = (x: string) => (x.startsWith("/") ? "the repository root's .claude/settings.local.json" : x);

/** Plain-language status for `giraffe init --verify`. Value file names go through label(); never a value. */
export function formatSetupStatus(s: SetupStatus): string {
  const out: string[] = ["Claude Code setup for this project:"];
  const split = (xs: string[], fixed: readonly string[]) => {
    const f = xs.filter((x) => fixed.includes(x) || x.startsWith("/"));
    const files = xs.filter((x) => !f.includes(x));
    return [...f.map(fixedText), ...(files.length ? [describeNames(files)] : [])].join(", ");
  };
  out.push(
    s.readDenyMissing.length
      ? `- Read deny rules: MISSING for ${split(s.readDenyMissing, READ_FIXED.map((f) => f.target))}. Run \`giraffe init\` (again after adding a value file).`
      : "- Read deny rules: in place for every value file (and .env), the temp files and .giraffe/.",
  );
  out.push(
    s.writeDenyMissing.length
      ? `- Edit deny rules (they also cover Write and NotebookEdit): MISSING for ${split(s.writeDenyMissing, WRITE_DENY_FIXED)}. Run \`giraffe init\` to add them.`
      : "- Edit deny rules (they also cover Write and NotebookEdit): in place for .env.schema, giraffe's state files, the Claude Code config files that hold this setup and every value file.",
  );
  if (s.uncoverable.length) out.push(`- No rule can name ${describeNames(s.uncoverable)} exactly (its name has pattern characters); rename it.`);
  const wt = "unverified: this project is in a linked git worktree, and the main checkout's .claude/settings.local.json can override this project's sandbox settings.";
  out.push(`- Sandbox read deny: ${s.worktree ? wt : SANDBOX_TEXT[s.sandboxReadDeny]}`);
  out.push(`- Sandbox write deny: ${s.worktree ? wt : SANDBOX_TEXT[s.sandboxWriteDeny]}`);
  out.push(`- Strict sandbox mode (no retries outside the sandbox): ${s.worktree ? "unverified (linked git worktree)." : s.layoutUnknown ? "unverified (git could not say whether this project is in a linked worktree)." : s.strictMode ? "on in your settings." : "off."}`);
  out.push(
    `- giraffe MCP server in ${MCP_REL}: ${
      s.mcpRegistered
        ? "registered (approve it when Claude Code asks)."
        : s.mcpDifferentCommand
          ? "registered with a different command (left as it is)."
          : "not registered."
    }`,
  );
  out.push("- Rules match exact paths: other spellings of the same name (case, Unicode look-alikes) and renamed or linked copies may not be covered.");
  for (const p of s.problems) out.push(`- Problem: ${p}`);
  for (const n of s.notes) out.push(`- Note: ${n}`);
  return out.join("\n");
}
