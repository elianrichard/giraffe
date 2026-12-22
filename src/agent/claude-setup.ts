// Claude Code setup for a giraffe project: GENERATES configuration and reports what is in place.
//
// - `.claude/settings.json` (shared project settings): `permissions.deny` Read rules for each value file, the
//   atomic-write temp files (`..env*`) and `.giraffe/**`; Edit rules (Edit covers Write, NotebookEdit and legacy
//   MultiEdit: a `Write(path)` rule matches nothing, so none is written) for the schema, giraffe's state files and the
//   value files; `sandbox.filesystem.denyRead` / `denyWrite` entries. `sandbox.enabled` and strict mode
//   (`sandbox.allowUnsandboxedCommands: false`) are written ONLY with their own explicit consent (`enableSandbox`).
// - `.mcp.json`: `mcpServers.giraffe`. Never a pre-approval key (`enabledMcpjsonServers`, `enableAllProjectMcpServers`):
//   the user approves the server in Claude Code's own prompt.
//
// Merging: existing keys and list entries are never replaced or removed, unknown keys are kept in order, new entries
// are appended. User settings and `.claude/settings.local.json` are never written. Files are strict JSON (Claude Code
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
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { WriteGuardError, guardedWrite } from "../core/guarded-write.js";
import { refusedValueFileNames, type Project } from "../core/project.js";
import { readRegularNoFollow } from "../core/secure-read.js";
import { label } from "../core/status.js";
import { launchParentName } from "../ui/launch-file.js";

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
  /** Value file names (raw: pass through label() before printing) that no Read deny rule covers. */
  readDenyMissing: string[];
  /** Paths (`.env.schema`, `.giraffe/...`, value file names; raw) that no Edit deny rule covers. */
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
  /** Fixed-text problems (a settings file that cannot be read, ...). */
  problems: string[];
}

/** Injectable for tests. Defaults: the real user settings path, platform and temp directory. */
export interface SetupEnv {
  /** `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`); null when unknown. Only ever READ. */
  userSettingsPath?: string | null;
  platform?: NodeJS.Platform;
  tmpDir?: string;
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
}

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

function resolveEnv(env: SetupEnv = {}): Required<SetupEnv> {
  let user: string | null = null;
  if (env.userSettingsPath !== undefined) user = env.userSettingsPath;
  else {
    try {
      user = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
    } catch {
      user = null;
    }
  }
  return { userSettingsPath: user, platform: env.platform ?? process.platform, tmpDir: env.tmpDir ?? tmpdir() };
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
  let r;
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

/** How a rule or entry naming a value file is shown: the literal text for .env / .env.local, else the label. */
const shown = (value: string, name: string, kind: string) => (label(name) === name ? value : `${kind} for ${label(name)}`);

function launchDirs(env: Required<SetupEnv>): string[] {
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

interface Wanted {
  deny: Entry[];
  denyRead: Entry[];
  denyWrite: Entry[];
  uncoverable: string[];
  launch: string[];
}

function wanted(project: Project, env: Required<SetupEnv>): Wanted {
  const { names } = valueFileNames(project);
  const safe = names.filter((n) => SAFE_NAME.test(n));
  const uncoverable = names.filter((n) => !SAFE_NAME.test(n));
  const launch = launchDirs(env);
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
    ...launch.map((d) => ({ value: d, display: `${d}  (giraffe's browser launch folder for this user on this machine)` })),
  ];
  const denyWrite: Entry[] = [
    lit("./.env.schema"),
    lit(STATE_DIR),
    ...CONFIG_EDIT_TARGETS.map((t) => lit(`./${t}`)),
    ...safe.map((n) => ({ value: `./${n}`, display: shown(`./${n}`, n, "entry") })),
    { value: NEW_ENV_WRITE, display: `${NEW_ENV_WRITE}  (new .env files, and .env.example too; a wildcard works here on macOS only)` },
  ];
  return { deny, denyRead, denyWrite, uncoverable, launch };
}

// ---------------------------------------------------------------------------------------------------------------
// Plan

/** Entries of `want` not already in `have`, in order. The `!` carve-out always follows its wildcard. */
function missing(have: readonly string[], want: Entry[]): Entry[] {
  const set = new Set(have);
  const out = want.filter((e) => !set.has(e.value));
  if (out.some((e) => e.value === NEW_ENV_EDIT) && !out.some((e) => e.value === NEW_ENV_EDIT_CARVE)) {
    out.push(want.find((e) => e.value === NEW_ENV_EDIT_CARVE)!);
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

function writeFile(path: string, rel: string, loaded: Loaded, next: Buffer): void {
  try {
    guardedWrite(
      path,
      (original) => {
        if (!Buffer.from(original).equals(loaded.bytes)) {
          throw new ClaudeSetupError(`giraffe init: ${rel} changed after the changes were shown, so nothing more was written. Run giraffe init again.`);
        }
        return { bytes: next, span: { start: 0, oldLines: lineCount(original), newLines: lineCount(next) } };
      },
      loaded.exists ? { identity: loaded.id } : { createIfMissing: true },
    );
  } catch (e) {
    if (e instanceof ClaudeSetupError) throw e;
    if (e instanceof WriteGuardError && e.code === "CONCURRENT_MODIFICATION") {
      throw new ClaudeSetupError(`giraffe init: ${rel} changed after the changes were shown, so nothing more was written. Run giraffe init again.`);
    }
    throw new ClaudeSetupError(`giraffe init: could not write ${rel} (it is a link, or the write failed).`);
  }
}

/**
 * Work out the changes to `.claude/settings.json` and `.mcp.json` without writing. `enableSandbox` (its own explicit
 * consent, never implied by --yes) adds `sandbox.enabled: true` and strict mode when those keys are absent; an existing
 * value is never changed. Throws ClaudeSetupError (fixed text) for a config file that is a link, not strict JSON, or the
 * wrong shape.
 */
export function planClaudeSetup(project: Project, opts: { enableSandbox?: boolean; env?: SetupEnv } = {}): ClaudeSetupPlan {
  const env = resolveEnv(opts.env);
  const root = project.root;
  const dirState = checkClaudeDir(root);
  const settingsPath = join(root, ".claude", "settings.json");
  const mcpPath = join(root, MCP_REL);
  const settings = dirState === "dir" ? readConfig(settingsPath, SETTINGS_REL) : { exists: false, bytes: Buffer.alloc(0), json: {} as Json };
  checkSettingsShape(settings.json, SETTINGS_REL);
  const mcp = readConfig(mcpPath, MCP_REL);
  checkMcpShape(mcp.json);

  const w = wanted(project, env);
  const s = settings.json;
  const perms = isObj(s.permissions) ? s.permissions : undefined;
  const sb = isObj(s.sandbox) ? s.sandbox : undefined;
  const fsys = sb && isObj(sb.filesystem) ? sb.filesystem : undefined;

  const haveDeny = (perms?.deny as string[] | undefined) ?? [];
  let addDeny = missing(haveDeny, w.deny);
  // `Edit(!.env.example)` carves .env.example out of EVERY earlier Edit rule in this file, the user's too: if the existing
  // list already denies editing .env.example, keep that and add the wildcard without the carve-out.
  if (listCovers(haveDeny, "Edit", ".env.example", false)) addDeny = addDeny.filter((e) => e.value !== NEW_ENV_EDIT_CARVE);
  const addRead = missing((fsys?.denyRead as string[] | undefined) ?? [], w.denyRead);
  const addWrite = missing((fsys?.denyWrite as string[] | undefined) ?? [], w.denyWrite);
  const hasEnabled = sb !== undefined && own(sb, "enabled");
  const hasStrict = sb !== undefined && own(sb, "allowUnsandboxedCommands");
  const sandboxKeys: Entry[] = [];
  if (!hasEnabled) sandboxKeys.push({ value: "enabled", display: "sandbox.enabled: true  (turns on Bash sandboxing for this project)" });
  if (!hasStrict) sandboxKeys.push({ value: "allowUnsandboxedCommands", display: "sandbox.allowUnsandboxedCommands: false  (strict mode: no retries outside the sandbox)" });
  const addSandboxKeys = opts.enableSandbox ? sandboxKeys : [];

  // build the merged settings (mutates the freshly parsed object; the plan owns it)
  if (addDeny.length) {
    const p = isObj(s.permissions) ? s.permissions : (s.permissions = {} as Json);
    const d = isStrArr(p.deny) ? p.deny : (p.deny = [] as string[]);
    d.push(...addDeny.map((e) => e.value));
  }
  if (addRead.length || addWrite.length || addSandboxKeys.length) {
    const box = isObj(s.sandbox) ? s.sandbox : (s.sandbox = {} as Json);
    for (const k of addSandboxKeys) box[k.value] = k.value === "enabled";
    if (addRead.length || addWrite.length) {
      const f = isObj(box.filesystem) ? box.filesystem : (box.filesystem = {} as Json);
      if (addRead.length) (isStrArr(f.denyRead) ? f.denyRead : (f.denyRead = [] as string[])).push(...addRead.map((e) => e.value));
      if (addWrite.length) (isStrArr(f.denyWrite) ? f.denyWrite : (f.denyWrite = [] as string[])).push(...addWrite.map((e) => e.value));
    }
  }
  const settingsChanged = addDeny.length + addRead.length + addWrite.length + addSandboxKeys.length > 0;

  const servers = isObj(mcp.json.mcpServers) ? mcp.json.mcpServers : undefined;
  const hasGiraffe = servers !== undefined && own(servers, MCP_SERVER_NAME);
  if (!hasGiraffe) {
    const sv = isObj(mcp.json.mcpServers) ? mcp.json.mcpServers : (mcp.json.mcpServers = {} as Json);
    sv[MCP_SERVER_NAME] = { type: MCP_SERVER_ENTRY.type, command: MCP_SERVER_ENTRY.command, args: [...MCP_SERVER_ENTRY.args] };
  }
  const mcpChanged = !hasGiraffe;

  const lines: string[] = [];
  const section = (title: string, entries: Entry[]) => {
    if (!entries.length) return;
    lines.push(`  ${title}:`, ...entries.map((e) => `    + ${e.display}`));
  };
  if (settingsChanged) {
    lines.push(`Proposed changes to ${SETTINGS_REL} (merged: existing keys and entries are kept):`);
    section("permissions.deny (Claude's file tools; Edit rules also cover Write and NotebookEdit)", addDeny);
    if (addRead.length || addWrite.length) {
      lines.push("", "Sandbox filesystem entries (these apply only while the Claude Code sandbox is on):");
      section("sandbox.filesystem.denyRead", addRead);
      section("sandbox.filesystem.denyWrite", addWrite);
    }
    if (addSandboxKeys.length) {
      lines.push("", "Turning the sandbox on (you agreed to this separately):");
      section("sandbox", addSandboxKeys);
    }
  }
  if (mcpChanged) {
    if (lines.length) lines.push("");
    lines.push(`Proposed changes to ${MCP_REL}:`, "  mcpServers:", `    + giraffe: ${JSON.stringify(MCP_SERVER_ENTRY)}  (\`giraffe\` must be on your PATH)`);
  }
  if (w.uncoverable.length) {
    if (lines.length) lines.push("");
    lines.push(`Not covered: ${describeNames(w.uncoverable)} (the name has characters a rule would read as a pattern; rename it).`);
  }

  const notes: string[] = [];
  if (opts.enableSandbox && hasEnabled && sb!.enabled !== true) notes.push(`sandbox.enabled is already set to ${JSON.stringify(sb!.enabled)} in ${SETTINGS_REL}; giraffe leaves it as it is.`);
  if (opts.enableSandbox && hasStrict && sb!.allowUnsandboxedCommands !== false) notes.push(`sandbox.allowUnsandboxedCommands is already set in ${SETTINGS_REL}; giraffe leaves it as it is.`);
  if (hasGiraffe && !sameEntry(servers![MCP_SERVER_NAME])) notes.push(`${MCP_REL} already has a "giraffe" server with a different command; giraffe leaves it as it is.`);
  if (notes.length) lines.push(...(lines.length ? [""] : []), ...notes);

  const sandboxProposal =
    !opts.enableSandbox && sandboxKeys.length
      ? [
          "Separately, giraffe can turn the Claude Code sandbox on for this project (asked on its own; --yes alone never does this):",
          ...sandboxKeys.map((e) => `    + ${e.display}`),
          "  With the sandbox on, commands Claude runs (tests, dev servers) cannot read or write the value files either, and strict mode stops Claude from retrying a blocked command outside the sandbox.",
        ].join("\n")
      : null;

  const settingsNext = Buffer.from(`${JSON.stringify(s, null, indentOf(settings.bytes))}\n`, "utf8");
  const mcpNext = Buffer.from(`${JSON.stringify(mcp.json, null, indentOf(mcp.bytes))}\n`, "utf8");

  return {
    diff: lines.join("\n"),
    changed: settingsChanged || mcpChanged,
    sandboxProposal,
    apply: () => {
      if (settingsChanged) {
        if (checkClaudeDir(root) === "absent") {
          try {
            mkdirSync(join(root, ".claude"), { mode: 0o755 });
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new ClaudeSetupError("giraffe init: could not create the .claude folder.");
          }
          checkClaudeDir(root);
        }
        writeFile(settingsPath, SETTINGS_REL, settings, settingsNext);
      }
      if (mcpChanged) writeFile(mcpPath, MCP_REL, mcp, mcpNext);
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

  const { names, listed } = valueFileNames(project);
  if (!listed) problems.push("The project folder could not be listed, so value files may be missing from this report.");
  const uncoverable = names.filter((n) => !SAFE_NAME.test(n));

  const projectFiles = [proj, local].flatMap((r) => (r.state === "ok" ? [r.json] : []));
  const denyLists = projectFiles.map((j) => (isObj(j.permissions) && isStrArr(j.permissions.deny) ? j.permissions.deny : []));
  const covers = (tool: "Read" | "Edit", rel: string) => denyLists.some((l) => listCovers(l, tool, rel));

  const readDeny = [...new Set(denyLists.flat().filter((r) => r.startsWith("Read(")))];
  const readDenyMissing = names.filter((n) => !covers("Read", n));
  const snapProbe = ".giraffe/snapshots/\u0001probe";
  const writeDenyMissing = [
    ...WRITE_DENY_FIXED.filter((t) => !covers("Edit", t === ".giraffe/snapshots/**" ? snapProbe : t)),
    ...names.filter((n) => !covers("Edit", n)),
  ];

  // sandbox: precedence local > project > user (managed settings are not visible to giraffe)
  const scopes: Read[] = [local, proj, user];
  const resolve = (key: string): { value: unknown; known: boolean } => {
    for (const r of scopes) {
      if (r.state === "bad") return { value: undefined, known: false };
      if (r.state === "ok" && isObj(r.json.sandbox) && own(r.json.sandbox, key)) return { value: r.json.sandbox[key], known: true };
    }
    return { value: undefined, known: true };
  };
  const enabled = resolve("enabled");
  const strict = resolve("allowUnsandboxedCommands");
  const sandboxEntries = (list: "denyRead" | "denyWrite"): Set<string> => {
    const out = new Set<string>();
    for (const r of [proj, local, user]) {
      if (r.state !== "ok" || !isObj(r.json.sandbox) || !isObj(r.json.sandbox.filesystem)) continue;
      const l = r.json.sandbox.filesystem[list];
      if (!isStrArr(l)) continue;
      for (const e of l) {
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
    if (proj.state === "bad" || local.state === "bad" || !enabled.known) return "unverified";
    if (enabled.value !== true) return "not-configured";
    const have = sandboxEntries(list);
    const ok = required.every((e) => have.has(normSandbox(e, root))) && anyOf.every((alts) => alts.some((a) => have.has(a)));
    return ok ? "configured" : "not-configured";
  };
  const launch = launchDirs(env);
  const sandboxReadDeny = state("denyRead", [...safe.map((n) => `./${n}`), STATE_DIR], launch.length ? [launch] : []);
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
    strictMode: strict.known && strict.value === false,
    mcpRegistered,
    mcpDifferentCommand: entry !== undefined && !mcpRegistered,
    uncoverable,
    problems,
  };
}

/** True when `giraffe init --verify` should exit non-zero. */
export function setupIncomplete(s: SetupStatus): boolean {
  return s.readDenyMissing.length > 0 || s.writeDenyMissing.length > 0 || s.problems.length > 0;
}

const SANDBOX_TEXT: Record<SandboxState, string> = {
  configured: "set in your settings files (sandbox.enabled is true and the entries are there). giraffe cannot tell whether the sandbox is running: check /sandbox or /status in Claude Code.",
  "not-configured": "not set (the sandbox is off in your settings, or giraffe's entries are missing).",
  unverified: "unverified (a settings file could not be read, or this platform has no Bash sandbox).",
};

/** Plain-language status for `giraffe init --verify`. Value file names go through label(); never a value. */
export function formatSetupStatus(s: SetupStatus): string {
  const out: string[] = ["Claude Code setup for this project:"];
  out.push(
    s.readDenyMissing.length
      ? `- Read deny rules: MISSING for ${describeNames(s.readDenyMissing)}. Run \`giraffe init\` again after adding a value file.`
      : "- Read deny rules: every value file has one.",
  );
  if (s.writeDenyMissing.length) {
    const fixed = s.writeDenyMissing.filter((x) => WRITE_DENY_FIXED.includes(x));
    const files = s.writeDenyMissing.filter((x) => !fixed.includes(x));
    const parts = [...fixed, ...(files.length ? [describeNames(files)] : [])];
    out.push(`- Edit deny rules (they also cover Write and NotebookEdit): MISSING for ${parts.join(", ")}. Run \`giraffe init\` to add them.`);
  } else {
    out.push("- Edit deny rules (they also cover Write and NotebookEdit): in place for .env.schema, giraffe's state files, the Claude Code config files that hold this setup and every value file.");
  }
  if (s.uncoverable.length) out.push(`- No rule can name ${describeNames(s.uncoverable)} exactly (its name has pattern characters); rename it.`);
  out.push(`- Sandbox read deny: ${SANDBOX_TEXT[s.sandboxReadDeny]}`);
  out.push(`- Sandbox write deny: ${SANDBOX_TEXT[s.sandboxWriteDeny]}`);
  out.push(`- Strict sandbox mode (no retries outside the sandbox): ${s.strictMode ? "on in your settings." : "off."}`);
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
  return out.join("\n");
}
