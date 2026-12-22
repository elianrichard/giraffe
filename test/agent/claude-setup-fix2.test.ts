// Task 15 fix round 2: sandbox.filesystem.disabled is read only where Claude Code reads it (user settings; the docs give
// it Scope "User or managed"), and a project inside a linked git worktree never reports the sandbox as configured.
// Config generation and verification only; real temp git repositories, no seams for the worktree cases.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatSetupStatus, planClaudeSetup, verifyClaudeSetup, type SetupEnv } from "../../src/agent/claude-setup.js";
import { LIMITS_DETAILS } from "../../src/agent/limits.js";
import { findProject } from "../../src/core/project.js";
import { isolateGit } from "../git-env.js";

let base: string;
let dir: string;
let home: string;
let tmp: string;
let env: SetupEnv;
const p = (...n: string[]) => path.join(dir, ...n);
const userFile = () => path.join(home, "settings.json");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" }).toString();
const BASIC = { ".env.schema": "A=\n", ".env": "A=1\n" };

function project(files: Record<string, string>) {
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(p(name)), { recursive: true });
    fs.writeFileSync(p(name), body, { mode: 0o600 });
  }
  return findProject(dir);
}
const editJson = (file: string, f: (s: Record<string, any>) => void) => {
  const s = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  f(s);
  fs.writeFileSync(file, JSON.stringify(s));
};

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-fix2-")));
  dir = base;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-fix2-home-")));
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-fix2-tmp-")));
  env = { userSettingsPath: userFile(), platform: "darwin", tmpDir: tmp };
});
afterEach(() => {
  for (const d of [base, home, tmp]) fs.rmSync(d, { recursive: true, force: true });
});

describe("sandbox.filesystem.disabled is read from user settings only (Scope: User or managed)", () => {
  beforeEach(() => {
    planClaudeSetup(project(BASIC), { env, enableSandbox: true }).apply();
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("configured");
  });

  it("a user-file true is not hidden by a project-file false", () => {
    fs.writeFileSync(userFile(), JSON.stringify({ sandbox: { filesystem: { disabled: true } } }));
    editJson(p(".claude", "settings.json"), (s) => (s.sandbox.filesystem.disabled = false));
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.sandboxReadDeny).toBe("not-configured");
    expect(st.sandboxWriteDeny).toBe("not-configured");
  });

  it("a user-file true alone is not configured", () => {
    fs.writeFileSync(userFile(), JSON.stringify({ sandbox: { filesystem: { disabled: true } } }));
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("not-configured");
  });

  it("a project-file or local-file true alone has no effect there: still configured, and noted as ignored", () => {
    editJson(p(".claude", "settings.json"), (s) => (s.sandbox.filesystem.disabled = true));
    editJson(p(".claude", "settings.local.json"), (s) => {
      s.sandbox.filesystem ??= {};
      s.sandbox.filesystem.disabled = true;
    });
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.sandboxReadDeny).toBe("configured");
    expect(st.sandboxWriteDeny).toBe("configured");
    expect(st.notes.join("\n")).toMatch(/sandbox\.filesystem\.disabled.*ignored/);
    expect(formatSetupStatus(st)).toMatch(/sandbox\.filesystem\.disabled.*ignored/);
  });

  it("an unreadable user settings file makes the sandbox states unverified", () => {
    fs.writeFileSync(path.join(home, "real.json"), "{}");
    fs.symlinkSync(path.join(home, "real.json"), userFile());
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.sandboxReadDeny).toBe("unverified");
    expect(st.sandboxWriteDeny).toBe("unverified");
  });
});

describe("a project inside a linked git worktree", () => {
  let main: string;
  let wt: string;
  let gitHome: string;
  let restoreGit: () => void;
  beforeEach(() => {
    gitHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-fix2-git-")));
    restoreGit = isolateGit(gitHome); // no global config, hooks or inherited GIT_DIR / GIT_INDEX_FILE
    main = base;
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    wt = path.join(main, ".claude", "worktrees", "x");
    git(main, "worktree", "add", "-q", wt);
  });
  afterEach(() => {
    restoreGit();
    fs.rmSync(gitHome, { recursive: true, force: true });
  });

  for (const where of ["at the worktree root", "nested in the worktree"] as const) {
    it(`${where}: sandbox settings go to this project's own copy, never the worktree root's; verify is unverified, never configured`, () => {
      dir = where === "at the worktree root" ? wt : path.join(wt, "pkg");
      fs.mkdirSync(dir, { recursive: true });
      const plan = planClaudeSetup(project(BASIC), { env, enableSandbox: true });
      expect(plan.diff).toMatch(/worktree/);
      expect(plan.diff).toMatch(/main checkout/);
      plan.apply();
      expect(JSON.parse(fs.readFileSync(p(".claude", "settings.local.json"), "utf8")).sandbox.enabled).toBe(true);
      if (dir !== wt) expect(fs.existsSync(path.join(wt, ".claude", "settings.local.json"))).toBe(false);
      expect(fs.existsSync(path.join(main, ".claude", "settings.local.json"))).toBe(false);
      const st = verifyClaudeSetup(findProject(dir), env);
      expect(st.sandboxReadDeny).toBe("unverified");
      expect(st.sandboxWriteDeny).toBe("unverified");
      expect(st.strictMode).toBe(false);
      const text = formatSetupStatus(st);
      expect(text).toMatch(/- Sandbox read deny: unverified: this project is in a linked git worktree/);
      expect(text).toMatch(/- Sandbox write deny: unverified: this project is in a linked git worktree/);
      expect(text).toMatch(/main checkout's \.claude\/settings\.local\.json/);
      expect(text).not.toContain(main); // no raw path
      expect(text).not.toMatch(/: set in your settings files/);
    });
  }

  it("a normal nested project (not a worktree) is unchanged: local file at the repository root, configured", () => {
    dir = path.join(main, "pkg");
    fs.mkdirSync(dir);
    planClaudeSetup(project(BASIC), { env, enableSandbox: true }).apply();
    expect(fs.existsSync(path.join(main, ".claude", "settings.local.json"))).toBe(true);
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.sandboxReadDeny).toBe("configured");
    expect(formatSetupStatus(st)).not.toMatch(/worktree/);
  });

  it("LIMITS_DETAILS[0] says what giraffe does in a worktree", () => {
    expect(LIMITS_DETAILS[0]).toMatch(/worktree/);
    expect(LIMITS_DETAILS[0]).toMatch(/main checkout/);
    expect(LIMITS_DETAILS[0]).toMatch(/unverified/);
    expect(LIMITS_DETAILS[0]).not.toMatch(/does not check/);
  });
});
