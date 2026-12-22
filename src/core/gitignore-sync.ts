// The SYNCHRONOUS .gitignore check, for the CLI only (`giraffe check`, `giraffe set`). It blocks the thread for up to
// GIT_TIMEOUT_MS per file, so nothing a server route reaches may import this module (test/ui/api-fix2.test.ts scans
// the import closure of src/ui). Servers use gitignoreWarningsAsync in project.ts.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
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
 * The git work tree holding `cwd`: its root, and whether it is a LINKED worktree (`git worktree add`), i.e. its git dir
 * differs from the common git dir. Null when `cwd` is not in a work tree or git fails. Never throws.
 */
export function gitLayout(cwd: string): { top: string; linkedWorktree: boolean } | null {
  try {
    const [top, gitDir, commonDir] = gitSync(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"])
      .split(/\r?\n/)
      .filter((l) => l !== "");
    if (!top || !gitDir || !commonDir) return null;
    const real = (p: string) => {
      try {
        return realpathSync.native(p);
      } catch {
        return p;
      }
    };
    return { top, linkedWorktree: real(gitDir) !== real(commonDir) };
  } catch {
    return null;
  }
}

/** Whether git ignores `rel` (relative to `cwd`): true, false, or null when that cannot be checked. Never throws. */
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
