// Isolates real-git tests from the machine they run on: the developer's global and system git config (hooks,
// commit.gpgsign, core.fsmonitor, init.templateDir) and any GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE inherited from a
// git hook that runs vitest. Production code that calls git inherits process.env, so this changes process.env itself
// (as test/core/project.test.ts does) and returns a function that restores it.
import * as fs from "node:fs";
import * as path from "node:path";

/** Variables that point git at another repository or index; inherited from a hook, they would redirect every call. */
const REPO_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"];

/** `home` must be an empty temp directory owned by the test; an empty gitconfig is written into it. */
export function isolateGit(home: string): () => void {
  const saved = { ...process.env };
  const cfg = path.join(home, "gitconfig");
  fs.writeFileSync(cfg, "");
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  for (const k of REPO_VARS) delete process.env[k];
  return () => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  };
}
