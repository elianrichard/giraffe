// Task 15 fix round 3: gitLayout must not misread git's output. Old git (< 2.31) echoes an unknown flag such as
// `--path-format=absolute` as the first line; relative `--git-dir` / `--git-common-dir` lines are relative to the cwd
// git ran in. parseGitLayout is pure so the old-git case is testable without an old git binary.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gitLayout, parseGitLayout } from "../../src/core/gitignore-sync.js";
import { isolateGit } from "../git-env.js";

describe("parseGitLayout (pure)", () => {
  it("old git output with the unknown flag echoed first is rejected (null), never a linked worktree", () => {
    expect(parseGitLayout("--path-format=absolute\n/repo\n.git\n.git\n", "/repo")).toBeNull();
  });

  it("any line starting with '-' is rejected", () => {
    expect(parseGitLayout("/repo\n--git-dir\n.git\n", "/repo")).toBeNull();
  });

  it("anything but exactly 3 non-empty lines is rejected", () => {
    expect(parseGitLayout("/repo\n.git\n", "/repo")).toBeNull();
    expect(parseGitLayout("/repo\n.git\n.git\n.git\n", "/repo")).toBeNull();
    expect(parseGitLayout("", "/repo")).toBeNull();
    expect(parseGitLayout("/repo\n\n.git\n", "/repo")).toBeNull();
  });

  it("relative .git lines are resolved against the cwd git ran in (not the process cwd): a normal repo", () => {
    const cwd = "/some/where/else/pkg";
    expect(process.cwd()).not.toBe(cwd);
    expect(parseGitLayout("/some/where/else\n../.git\n../.git\n", cwd)).toEqual({ top: "/some/where/else", linkedWorktree: false });
    expect(parseGitLayout("/r\n.git\n/r/.git\n", "/r")).toEqual({ top: "/r", linkedWorktree: false });
  });

  it("a git dir under .git/worktrees/<name> with the common dir elsewhere is a linked worktree", () => {
    expect(parseGitLayout("/r/wt\n/r/.git/worktrees/wt\n/r/.git\n", "/r/wt")).toEqual({ top: "/r/wt", linkedWorktree: true });
  });
});

describe("gitLayout (real git)", () => {
  let base: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "protocol.file.allow=always", ...args], {
      cwd,
      stdio: "pipe",
    }).toString();
  let gitHome: string;
  let restoreGit: () => void;
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-layout-")));
    gitHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-layout-git-")));
    restoreGit = isolateGit(gitHome); // no global config, hooks or inherited GIT_DIR / GIT_INDEX_FILE
  });
  afterEach(() => {
    restoreGit();
    for (const d of [base, gitHome]) fs.rmSync(d, { recursive: true, force: true });
  });

  it("a normal repository, from a subfolder: not a linked worktree", () => {
    const main = path.join(base, "main");
    fs.mkdirSync(path.join(main, "pkg"), { recursive: true });
    git(main, "init", "-q");
    expect(gitLayout(path.join(main, "pkg"))).toEqual({ top: main, linkedWorktree: false });
  });

  it("a normal repository reached through a symlinked folder: not a linked worktree", () => {
    // From a subfolder git prints the git dir as a real absolute path but the common dir relative to the (symlinked) cwd.
    const main = path.join(base, "main");
    fs.mkdirSync(path.join(main, "pkg"), { recursive: true });
    git(main, "init", "-q");
    const link = path.join(base, "link");
    fs.symlinkSync(main, link);
    expect(gitLayout(path.join(link, "pkg"))).toEqual({ top: main, linkedWorktree: false });
  });

  it("a linked worktree (and a folder inside it) is detected", () => {
    const main = path.join(base, "main");
    fs.mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = path.join(base, "wt");
    git(main, "worktree", "add", "-q", wt);
    fs.mkdirSync(path.join(wt, "pkg"));
    expect(gitLayout(wt)).toEqual({ top: wt, linkedWorktree: true });
    expect(gitLayout(path.join(wt, "pkg"))).toEqual({ top: wt, linkedWorktree: true });
  });

  it("a submodule (git dir == common dir under .git/modules/<name>) is NOT a linked worktree", () => {
    const sub = path.join(base, "sub");
    fs.mkdirSync(sub);
    git(sub, "init", "-q");
    git(sub, "commit", "-q", "--allow-empty", "-m", "sub");
    const main = path.join(base, "main");
    fs.mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    git(main, "submodule", "add", "-q", sub, "mod");
    const mod = path.join(main, "mod");
    expect(fs.statSync(path.join(mod, ".git")).isFile()).toBe(true); // a gitfile, like a worktree
    expect(gitLayout(mod)).toEqual({ top: mod, linkedWorktree: false });
  });

  it("outside any repository: null", () => {
    expect(gitLayout(base)).toBeNull();
  });
});
