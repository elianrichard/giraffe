// The SYNCHRONOUS .gitignore check, for the CLI only (`giraffe check`, `giraffe set`). It blocks the thread for up to
// GIT_TIMEOUT_MS per file, so nothing a server route reaches may import this module (test/ui/api-fix2.test.ts scans
// the import closure of src/ui). Servers use gitignoreWarningsAsync in project.ts.
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { GIT_TIMEOUT_MS, gitEnv, type Project } from "./project.js";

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

/** Run git synchronously with the same hardening as gitignoreWarnings. Throws on any failure. */
function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
    env: gitEnv(),
    encoding: "utf8",
  });
}

/**
 * Parse `git rev-parse --show-toplevel --git-dir --git-common-dir` output, run in `cwd`. Pure. Accepts only exactly 3
 * non-empty lines, none starting with `-` (old git, before 2.31, echoes an unknown flag back as an output line, which
 * would shift the lines); anything else is null. `--git-dir` / `--git-common-dir` may be relative to `cwd`, so both are
 * resolved against it. A linked worktree (`git worktree add`) has a git dir that differs from the common git dir; a
 * submodule does not (both are .git/modules/<name>).
 */
export function parseGitLayout(stdout: string, cwd: string): { top: string; linkedWorktree: boolean } | null {
  const lines = stdout.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length !== 3) return null;
  if (lines.some((l) => l === "" || l.startsWith("-"))) return null;
  const [top, gitDirLine, commonDirLine] = lines as [string, string, string];
  const real = (p: string) => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const gitDir = real(path.resolve(cwd, gitDirLine));
  const commonDir = real(path.resolve(cwd, commonDirLine));
  return { top, linkedWorktree: gitDir !== commonDir };
}

/**
 * The git work tree holding `cwd`: its root, and whether it is a LINKED worktree. Null when `cwd` is not in a work
 * tree, git fails, or its output is not the expected shape. Never throws.
 */
export function gitLayout(cwd: string): { top: string; linkedWorktree: boolean } | null {
  try {
    return parseGitLayout(gitSync(cwd, ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"]), cwd);
  } catch {
    return null;
  }
}

/**
 * Whether `cwd` or a folder above it has a `.git` entry of any kind (a folder, or the file of a linked worktree or
 * submodule). Tells "not in git" from "git could not answer" when gitLayout is null. An entry that cannot be checked
 * counts as present. Never throws.
 */
export function hasGitEntry(cwd: string): boolean {
  for (let dir = path.resolve(cwd); ; ) {
    try {
      lstatSync(path.join(dir, ".git"));
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return true;
    }
    const up = path.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

/**
 * Whether git TRACKS `rel` (relative to `cwd`; it is in the index, whatever .gitignore says): true, false, or null when
 * that cannot be checked. Never throws.
 */
export function gitTracks(cwd: string, rel: string): boolean | null {
  try {
    gitSync(cwd, ["ls-files", "--error-unmatch", "--", rel]);
    return true;
  } catch (e) {
    return (e as { status?: number }).status === 1 ? false : null;
  }
}

/**
 * Whether the ignore rules match `rel` (relative to `cwd`): true, false, or null when that cannot be checked. True says
 * nothing about a file git already tracks (see gitTracks). Never throws.
 */
export function gitIgnores(cwd: string, rel: string): boolean | null {
  try {
    execFileSync("git", ["-c", "core.fsmonitor=false", "check-ignore", "-q", "--no-index", "--", rel], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      stdio: "ignore",
      env: gitEnv(),
    });
    return true;
  } catch (e) {
    return (e as { status?: number }).status === 1 ? false : null;
  }
}
