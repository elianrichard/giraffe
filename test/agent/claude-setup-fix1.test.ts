// Task 15 fix round 1: `.env` always denied (C1), per-user sandbox settings in settings.local.json (I1), honest MCP
// sentence (I2), verify strictness (I3), launch folder created on the consent path (I4), nested project in a git repo (I5).
// Config generation and merge behaviour only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ClaudeSetupError, formatSetupStatus, planClaudeSetup, setupIncomplete, verifyClaudeSetup, type SetupEnv } from "../../src/agent/claude-setup.js";
import { LIMITS_DETAILS } from "../../src/agent/limits.js";
import { findProject } from "../../src/core/project.js";
import { launchParentName } from "../../src/ui/launch-file.js";
import { isolateGit } from "../git-env.js";

let base: string; // a fresh temp folder; the project is `dir` (base itself, or base/pkg in a git repo)
let dir: string;
let home: string;
let tmp: string;
let env: SetupEnv;
let gitHome: string;
let restoreGit: () => void;
const p = (...n: string[]) => path.join(dir, ...n);
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, any>;
const shared = () => readJson(p(".claude", "settings.json"));
const localAt = (d: string) => readJson(path.join(d, ".claude", "settings.local.json"));
const launch = () => path.join(fs.realpathSync(tmp), launchParentName());
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd, stdio: "pipe" }).toString();

function project(files: Record<string, string>) {
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(p(name)), { recursive: true });
    fs.writeFileSync(p(name), body, { mode: 0o600 });
  }
  return findProject(dir);
}

beforeEach(() => {
  // a global excludes file that already ignores .claude/settings.local.json would change what the setup writes
  gitHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-fix1-git-")));
  restoreGit = isolateGit(gitHome);
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-fix1-")));
  dir = base;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-fix1-home-")));
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-fix1-tmp-")));
  env = { userSettingsPath: path.join(home, "settings.json"), platform: "darwin", tmpDir: tmp };
});
afterEach(() => {
  restoreGit();
  for (const d of [base, home, tmp, gitHome]) fs.rmSync(d, { recursive: true, force: true });
});

describe("C1: creating .env is denied even when the project has no .env", () => {
  for (const [what, files] of [
    ["only .env.local", { ".env.schema": "A=\n", ".env.local": "A=1\n" }],
    ["no value files at all", { ".env.schema": "A=\n" }],
  ] as const) {
    it(`${what}: Read/Edit rules and both sandbox lists name ./.env`, () => {
      const proj = project(files);
      planClaudeSetup(proj, { env }).apply();
      const s = shared();
      expect(s.permissions.deny).toContain("Read(./.env)");
      expect(s.permissions.deny).toContain("Edit(./.env)");
      expect(s.sandbox.filesystem.denyRead).toContain("./.env");
      expect(s.sandbox.filesystem.denyWrite).toContain("./.env");
      expect(verifyClaudeSetup(findProject(dir), env).readDenyMissing).toEqual([]);
      s.permissions.deny = s.permissions.deny.filter((r: string) => r !== "Read(./.env)" && r !== "Edit(./.env)");
      fs.writeFileSync(p(".claude", "settings.json"), JSON.stringify(s));
      const st = verifyClaudeSetup(findProject(dir), env);
      expect(st.readDenyMissing).toEqual([".env"]);
      expect(st.writeDenyMissing).toEqual([".env"]);
    });
  }
});

describe("I1: per-user sandbox settings go to .claude/settings.local.json, only with consent", () => {
  const BASIC = { ".env.schema": "A=\n", ".env": "A=1\n" };

  it("the shared file never holds sandbox.enabled, strict mode or the absolute launch path; --yes alone writes no local file", () => {
    const proj = project(BASIC);
    planClaudeSetup(proj, { env }).apply();
    expect(fs.existsSync(p(".claude", "settings.local.json"))).toBe(false);
    planClaudeSetup(findProject(dir), { env, enableSandbox: true }).apply();
    const text = fs.readFileSync(p(".claude", "settings.json"), "utf8");
    expect(text).not.toMatch(/"enabled"|allowUnsandboxedCommands/);
    expect(text).not.toContain(launchParentName());
    const l = localAt(dir);
    expect(l.sandbox.enabled).toBe(true);
    expect(l.sandbox.allowUnsandboxedCommands).toBe(false);
    expect(l.sandbox.filesystem.denyRead).toContain(launch());
  });

  it("re-running with consent is idempotent and an existing local file keeps its keys", () => {
    const proj = project({ ...BASIC, ".claude/settings.local.json": JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, outputStyle: "x" }) });
    planClaudeSetup(proj, { env, enableSandbox: true }).apply();
    const before = fs.readFileSync(p(".claude", "settings.local.json"), "utf8");
    const again = planClaudeSetup(findProject(dir), { env, enableSandbox: true });
    expect(again.changed).toBe(false);
    again.apply();
    expect(fs.readFileSync(p(".claude", "settings.local.json"), "utf8")).toBe(before);
    const l = localAt(dir);
    expect(l.permissions.allow).toEqual(["Bash(ls)"]);
    expect(l.outputStyle).toBe("x");
    expect(Object.keys(l).slice(0, 2)).toEqual(["permissions", "outputStyle"]);
  });

  it("the local file gets the same merge safety: not strict JSON, a link, or changed after the plan is refused", () => {
    let proj = project({ ...BASIC, ".claude/settings.local.json": "{ // x\n}" });
    expect(() => planClaudeSetup(proj, { env, enableSandbox: true })).toThrow(ClaudeSetupError);
    fs.rmSync(p(".claude", "settings.local.json"));
    fs.writeFileSync(path.join(home, "elsewhere.json"), "{}");
    fs.symlinkSync(path.join(home, "elsewhere.json"), p(".claude", "settings.local.json"));
    proj = findProject(dir);
    expect(() => planClaudeSetup(proj, { env, enableSandbox: true }).apply()).toThrow(ClaudeSetupError);
    expect(fs.readFileSync(path.join(home, "elsewhere.json"), "utf8")).toBe("{}");
    fs.rmSync(p(".claude", "settings.local.json"));
    fs.writeFileSync(p(".claude", "settings.local.json"), "{}");
    const plan = planClaudeSetup(findProject(dir), { env, enableSandbox: true });
    fs.writeFileSync(p(".claude", "settings.local.json"), '{"a":1}');
    expect(() => plan.apply()).toThrow(ClaudeSetupError);
    expect(fs.readFileSync(p(".claude", "settings.local.json"), "utf8")).toBe('{"a":1}');
  });

  it("an existing sandbox.enabled in the shared file is not overridden from the local file", () => {
    const proj = project({ ...BASIC, ".claude/settings.json": '{"sandbox": {"enabled": false}}' });
    planClaudeSetup(proj, { env, enableSandbox: true }).apply();
    expect(localAt(dir).sandbox?.enabled).toBeUndefined();
  });

  it("in a git repository the local file is git-ignored (entry added once; left alone when already ignored)", () => {
    git(dir, "init", "-q");
    const proj = project(BASIC);
    const plan = planClaudeSetup(proj, { env, enableSandbox: true });
    expect(plan.diff).toContain(".gitignore");
    plan.apply();
    expect(fs.readFileSync(p(".gitignore"), "utf8")).toBe("/.claude/settings.local.json\n");
    expect(() => git(dir, "check-ignore", "-q", ".claude/settings.local.json")).not.toThrow();
    planClaudeSetup(findProject(dir), { env, enableSandbox: true }).apply();
    expect(fs.readFileSync(p(".gitignore"), "utf8")).toBe("/.claude/settings.local.json\n");
  });

  it("an existing .gitignore without a trailing newline keeps its lines; one that already ignores the file is untouched", () => {
    git(dir, "init", "-q");
    let proj = project({ ...BASIC, ".gitignore": "node_modules" });
    planClaudeSetup(proj, { env, enableSandbox: true }).apply();
    expect(fs.readFileSync(p(".gitignore"), "utf8")).toBe("node_modules\n/.claude/settings.local.json\n");
    fs.rmSync(p(".claude"), { recursive: true });
    fs.writeFileSync(p(".gitignore"), "**/.claude/settings.local.json\n");
    proj = findProject(dir);
    planClaudeSetup(proj, { env, enableSandbox: true }).apply();
    expect(fs.readFileSync(p(".gitignore"), "utf8")).toBe("**/.claude/settings.local.json\n");
  });

  it("the consent text says what goes where", () => {
    const plan = planClaudeSetup(project(BASIC), { env });
    expect(plan.sandboxProposal).toContain(".claude/settings.local.json");
    expect(plan.sandboxProposal).toMatch(/not committed|git-ignored|gitignore/i);
  });
});

describe("I2: the MCP sentence is accurate", () => {
  it("LIMITS_DETAILS carries the exact text and not the old claim", () => {
    const all = LIMITS_DETAILS.join("\n");
    expect(all).toContain(
      "giraffe's MCP server is trusted code that never returns a whole secret value: Claude sees whether each secret is set, its length (a range if it is under 20 characters) and, for long ones, the last 4 characters. Values that are not secret are shown in full.",
    );
    expect(all).not.toContain("never returns stored values");
  });
});

describe("I3: verify does not report success while required entries are missing or switched off", () => {
  const BASIC = { ".env.schema": "A=\n", ".env": "A=1\n" };
  const edit = (f: (s: Record<string, any>) => void, file = p(".claude", "settings.json")) => {
    const s = readJson(file);
    f(s);
    fs.writeFileSync(file, JSON.stringify(s));
  };

  it("(a) the fixed Read rules for .giraffe/** and ..env* are required", () => {
    planClaudeSetup(project(BASIC), { env }).apply();
    edit((s) => (s.permissions.deny = s.permissions.deny.filter((r: string) => r !== "Read(./.giraffe/**)" && r !== "Read(./..env*)")));
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.readDenyMissing).toEqual([".giraffe/**", "..env*"]);
    expect(setupIncomplete(st)).toBe(true);
    expect(formatSetupStatus(st)).toContain(".giraffe/**");
  });

  it("(b) the ./..env* denyRead entry is required for a configured sandbox read deny", () => {
    planClaudeSetup(project(BASIC), { env, enableSandbox: true }).apply();
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("configured");
    edit((s) => (s.sandbox.filesystem.denyRead = s.sandbox.filesystem.denyRead.filter((e: string) => e !== "./..env*")));
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("not-configured");
  });

  it("(c) sandbox.filesystem.disabled: true is not configured (set in user settings: its Scope is User or managed)", () => {
    planClaudeSetup(project(BASIC), { env, enableSandbox: true }).apply();
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ sandbox: { filesystem: { disabled: true } } }));
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.sandboxReadDeny).toBe("not-configured");
    expect(st.sandboxWriteDeny).toBe("not-configured");
  });

  it("(d) sandbox.excludedCommands is reported as a problem, never silently configured", () => {
    planClaudeSetup(project(BASIC), { env, enableSandbox: true }).apply();
    edit((s) => (s.sandbox.excludedCommands = ["docker compose *"]));
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.problems.join("\n")).toContain("sandbox.excludedCommands");
    expect(setupIncomplete(st)).toBe(true);
    expect(formatSetupStatus(st)).toContain("sandbox.excludedCommands");
  });
});

describe("I4: the launch folder exists once the sandbox entry is written", () => {
  const BASIC = { ".env.schema": "A=\n", ".env": "A=1\n" };

  it("consent creates <tmp>/giraffe-launch-<uid> as a private folder", () => {
    planClaudeSetup(project(BASIC), { env, enableSandbox: true }).apply();
    const st = fs.lstatSync(launch());
    expect(st.isDirectory()).toBe(true);
    expect(st.mode & 0o777).toBe(0o700);
  });

  it("without consent no folder is created", () => {
    planClaudeSetup(project(BASIC), { env }).apply();
    expect(fs.existsSync(launch())).toBe(false);
  });

  it("a launch folder that is a link is refused and the local settings are not written", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-fix1-other-"));
    try {
      fs.symlinkSync(other, launch());
      expect(() => planClaudeSetup(project(BASIC), { env, enableSandbox: true }).apply()).toThrow(ClaudeSetupError);
      expect(fs.existsSync(p(".claude", "settings.local.json"))).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("a launch folder owned by someone else is refused", () => {
    const uid = process.getuid!();
    expect(() => planClaudeSetup(project(BASIC), { env: { ...env, uid: uid + 1 }, enableSandbox: true }).apply()).toThrow(ClaudeSetupError);
    expect(fs.existsSync(p(".claude", "settings.local.json"))).toBe(false);
  });
});

describe("I5: a project below the git repository root", () => {
  const BASIC = { ".env.schema": "A=\n", ".env": "A=1\n" };
  beforeEach(() => {
    git(base, "init", "-q");
    dir = path.join(base, "pkg");
    fs.mkdirSync(dir);
  });

  it("consent writes the local file at the repository root, protects it, and verify reads it", () => {
    planClaudeSetup(project(BASIC), { env, enableSandbox: true }).apply();
    expect(fs.existsSync(p(".claude", "settings.local.json"))).toBe(false);
    const l = localAt(base);
    expect(l.sandbox.enabled).toBe(true);
    expect(l.permissions.deny).toContain(`Edit(/${base}/.claude/settings.local.json)`);
    expect(l.sandbox.filesystem.denyWrite).toContain(`${base}/.claude/settings.local.json`);
    expect(fs.readFileSync(path.join(base, ".gitignore"), "utf8")).toBe("/.claude/settings.local.json\n");
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.sandboxReadDeny).toBe("configured");
    expect(st.writeDenyMissing).toEqual([]);
  });

  it("the repository-root local file wins over the project's own local file", () => {
    planClaudeSetup(project(BASIC), { env, enableSandbox: true }).apply();
    fs.mkdirSync(p(".claude"), { recursive: true });
    fs.writeFileSync(p(".claude", "settings.local.json"), '{"sandbox": {"enabled": true}}');
    const l = localAt(base);
    l.sandbox.enabled = false;
    fs.writeFileSync(path.join(base, ".claude", "settings.local.json"), JSON.stringify(l));
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("not-configured");
  });

  it("a repository-root local file without giraffe's protection rule is reported", () => {
    planClaudeSetup(project(BASIC), { env }).apply();
    fs.mkdirSync(path.join(base, ".claude"));
    fs.writeFileSync(path.join(base, ".claude", "settings.local.json"), '{"sandbox": {"enabled": true}}');
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.writeDenyMissing).toEqual([`${base}/.claude/settings.local.json`]);
    expect(formatSetupStatus(st)).toContain("repository root");
  });
});
