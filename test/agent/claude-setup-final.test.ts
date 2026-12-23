// Final review B4: `giraffe init` and `--verify` never say more than they know.
//  (a) plain init in a linked worktree says that Claude desktop app sessions read the main checkout's files;
//  (b) git missing, or printing something unexpected, next to a `.git` entry is an UNKNOWN layout: never "configured";
//  (c) a settings.local.json git already tracks is never called "not committed".
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatSetupStatus, planClaudeSetup, setupIncomplete, verifyClaudeSetup, type SetupEnv } from "../../src/agent/claude-setup.js";
import { runInitCommand } from "../../src/cli/init.js";
import { gitTracks } from "../../src/core/gitignore-sync.js";
import { findProject } from "../../src/core/project.js";
import { isolateGit } from "../git-env.js";

const LOCAL = ".claude/settings.local.json";
const UNTRACK = `git rm --cached ${LOCAL}`;
const BASIC = { ".env.schema": "A=\n", ".env": "A=1\n" };
let base: string;
let dir: string;
let home: string;
let tmp: string;
let gitHome: string;
let env: SetupEnv;
let restoreGit: () => void;
const p = (...n: string[]) => path.join(dir, ...n);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" }).toString();
function project(files: Record<string, string> = BASIC) {
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(p(name)), { recursive: true });
    fs.writeFileSync(p(name), body, { mode: 0o600 });
  }
  return findProject(dir);
}
const verify = () => verifyClaudeSetup(findProject(dir), env);
const init = async (...args: string[]) => {
  const out: string[] = [];
  const io = { out: (s: string) => void out.push(s), err: (s: string) => void out.push(s) };
  const code = await runInitCommand(dir, args, io, { isTTY: false, ask: async () => null }, env);
  return { code, text: out.join("\n") };
};
/** PATH holds only a folder with this `git` script, or nothing at all. isolateGit's restore puts PATH back. */
const useGit = (script: string | null) => {
  const bin = path.join(gitHome, "bin");
  fs.mkdirSync(bin, { recursive: true });
  if (script !== null) fs.writeFileSync(path.join(bin, "git"), script, { mode: 0o755 });
  process.env.PATH = bin;
};

beforeEach(() => {
  gitHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-final-git-")));
  restoreGit = isolateGit(gitHome);
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-final-")));
  dir = base;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-final-home-")));
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-final-tmp-")));
  env = { userSettingsPath: path.join(home, "settings.json"), platform: "darwin", tmpDir: tmp };
});
afterEach(() => {
  restoreGit();
  for (const d of [base, home, tmp, gitHome]) fs.rmSync(d, { recursive: true, force: true });
});

/** `dir` becomes a linked worktree of the repository at `base`. */
function worktree() {
  git(base, "init", "-q");
  git(base, "commit", "-q", "--allow-empty", "-m", "init");
  dir = path.join(base, "wt");
  git(base, "worktree", "add", "-q", dir);
}

describe("(a) plain init in a linked worktree", () => {
  it("says that Claude desktop app sessions read the main checkout's settings.json and .mcp.json", async () => {
    worktree();
    project();
    const r = await init("--yes");
    expect(r.text).toMatch(/Claude desktop app read the main checkout's \.claude\/settings\.json and \.mcp\.json/);
    expect(r.text).toMatch(/run giraffe init there too/);
  });

  it("does not say it outside a worktree", async () => {
    git(dir, "init", "-q");
    project();
    expect((await init("--yes")).text).not.toMatch(/desktop app/);
  });
});

describe("(b) the git layout cannot be determined", () => {
  const cases: Array<[string, string | null]> = [
    ["git is missing", null],
    ["git prints something unexpected", "#!/bin/sh\necho surprise\n"],
    ["git fails", "#!/bin/sh\nexit 128\n"],
  ];
  const expectUnknown = () => {
    const st = verify();
    expect(st.layoutUnknown).toBe(true);
    expect([st.sandboxReadDeny, st.sandboxWriteDeny]).toEqual(["unverified", "unverified"]);
    expect(st.strictMode).toBe(false);
    const text = formatSetupStatus(st);
    expect(text).toMatch(/- Sandbox read deny: unverified \(.*git/);
    expect(text).toMatch(/- Sandbox write deny: unverified \(.*git/);
    expect(text).toMatch(/- Strict sandbox mode[^\n]*: unverified/);
    expect(text).not.toMatch(/: set in your settings files|: on in your settings|: off\./);
    expect(text).toMatch(/- Note: giraffe could not read this project's git layout/);
    expect(text).not.toContain(base);
  };

  for (const [what, script] of cases) {
    for (const nested of [false, true]) {
      it.skipIf(process.platform === "win32")(`${what}, in a real linked worktree${nested ? " (project in a subfolder)" : ""}: unverified, never configured`, () => {
        worktree();
        if (nested) dir = path.join(dir, "pkg");
        fs.mkdirSync(dir, { recursive: true });
        planClaudeSetup(project(), { env, enableSandbox: true }).apply();
        useGit(script);
        expectUnknown();
      });
    }
  }

  it("a normal repository with git missing is unknown too, and the consent text makes no claim about commits", () => {
    git(dir, "init", "-q");
    project();
    useGit(null);
    const proposal = planClaudeSetup(findProject(dir), { env }).sandboxProposal!;
    expect(proposal).not.toMatch(/git-ignored:/);
    expect(proposal).toMatch(/could not/);
    const plan = planClaudeSetup(findProject(dir), { env, enableSandbox: true });
    expect(plan.diff).not.toMatch(/own file, not committed|never committed/);
    expect(plan.diff).toMatch(/could not read this project's git layout/);
    plan.apply();
    expectUnknown();
  });

  it("git missing and no .git anywhere: not in git, as before (configured)", () => {
    project();
    useGit(null);
    const plan = planClaudeSetup(findProject(dir), { env, enableSandbox: true });
    expect(plan.diff).toMatch(/your own file, not committed/);
    plan.apply();
    const st = verify();
    expect(st.layoutUnknown).toBe(false);
    expect([st.sandboxReadDeny, st.sandboxWriteDeny, st.strictMode]).toEqual(["configured", "configured", true]);
  });

  it("the gitRoot: null seam still means not in git, whatever is on disk", () => {
    git(dir, "init", "-q");
    env = { ...env, gitRoot: null };
    planClaudeSetup(project(), { env, enableSandbox: true }).apply();
    useGit(null);
    const st = verify();
    expect(st.layoutUnknown).toBe(false);
    expect(st.sandboxReadDeny).toBe("configured");
  });
});

describe("(c) settings.local.json that git already tracks", () => {
  /** A repository at `base` that tracks its settings.local.json; `ignored` also lists it in .gitignore. */
  const track = (ignored: boolean) => {
    git(base, "init", "-q");
    fs.mkdirSync(path.join(base, ".claude"));
    fs.writeFileSync(path.join(base, LOCAL), "{}\n");
    if (ignored) fs.writeFileSync(path.join(base, ".gitignore"), `/${LOCAL}\n`);
    git(base, "add", "-f", LOCAL);
    git(base, "commit", "-q", "-m", "track the local file");
  };

  for (const ignored of [true, false]) {
    it(`${ignored ? "listed in" : "not in"} .gitignore: no "not committed" claim, the advice is printed, verify reports a problem until it is untracked`, async () => {
      track(ignored);
      project();
      const proposal = planClaudeSetup(findProject(dir), { env }).sandboxProposal!;
      expect(proposal).toContain(UNTRACK);
      expect(proposal).not.toMatch(/git-ignored:/);
      const r = await init("--yes", "--sandbox");
      expect(r.text).toContain(UNTRACK);
      expect(r.text).not.toMatch(/own file, not committed|never committed/);
      expect(r.code).toBe(1);
      const st = verify();
      expect(st.problems.join("\n")).toContain(UNTRACK);
      expect(setupIncomplete(st)).toBe(true);
      git(base, "rm", "-q", "--cached", LOCAL);
      expect(verify().problems).toEqual([]);
    });
  }

  it("a project below the repository root: the root's file is the one checked, and the advice says where to run it", () => {
    track(true);
    dir = path.join(base, "pkg");
    project();
    const plan = planClaudeSetup(findProject(dir), { env, enableSandbox: true });
    expect(plan.diff).toContain(UNTRACK);
    expect(plan.diff).toMatch(/in the repository root/);
    expect(plan.diff).not.toMatch(/own file, not committed|never committed/);
    expect(verify().problems.join("\n")).toMatch(/in the repository root/);
  });

  it("not tracked: the text still says it is not committed", () => {
    git(dir, "init", "-q");
    const plan = planClaudeSetup(project(), { env, enableSandbox: true });
    expect(plan.diff).toMatch(/your own file, not committed/);
    expect(plan.diff).not.toContain("git rm");
  });

  it("gitTracks: true, false, and null when git cannot say", () => {
    track(false);
    expect(gitTracks(base, LOCAL)).toBe(true);
    expect(gitTracks(base, ".env.schema")).toBe(false);
    expect(gitTracks(home, LOCAL)).toBeNull(); // not a repository
    useGit(null);
    expect(gitTracks(base, LOCAL)).toBeNull();
  });
});
