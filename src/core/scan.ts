// Code scan: which environment variable names does the source use? Plain regex scanning (no AST): dynamic
// access such as `process.env[name]` is a documented miss. Reads source files only, never value files.

import { type Dirent, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "dist", ".venv", "__pycache__", ".next", "coverage"]);
const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro", ".py", ".go",
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 40;

const NAME = "([A-Za-z_][A-Za-z0-9_]*)";
const QUOTED = `\\[\\s*["'\`]${NAME}["'\`]\\s*\\]`;
const PATTERNS: RegExp[] = [
  new RegExp(`\\bprocess\\.env\\.${NAME}`, "g"),
  new RegExp(`\\bprocess\\.env${QUOTED}`, "g"),
  new RegExp(`\\bimport\\.meta\\.env\\.${NAME}`, "g"),
  new RegExp(`\\bimport\\.meta\\.env${QUOTED}`, "g"),
  new RegExp(`\\bos\\.environ${QUOTED}`, "g"),
  new RegExp(`\\bos\\.environ\\.get\\(\\s*["']${NAME}["']`, "g"),
  new RegExp(`\\bos\\.getenv\\(\\s*["']${NAME}["']`, "g"),
  new RegExp(`\\bos\\.Getenv\\(\\s*"${NAME}"`, "g"),
];

const extension = (name: string) => {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i).toLowerCase();
};

/**
 * Key name -> relative files (forward slashes, sorted) that read it. Symlinks are never followed (a link
 * could leave the root or loop). Skips node_modules, .git, dist (and a few other dependency/cache
 * directories) and every file whose name starts with `.env` (`.env.bak` holds secrets).
 */
export function scanCodeForKeys(root: string): Map<string, string[]> {
  const found = new Map<string, Set<string>>();
  const walk = (abs: string, rel: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      const lower = d.name.toLowerCase();
      const childRel = rel === "" ? d.name : `${rel}/${d.name}`;
      const childAbs = join(abs, d.name);
      // Dirent reports the entry itself: a symlink is neither isDirectory() nor isFile().
      if (d.isDirectory()) {
        if (!SKIP_DIRS.has(lower)) walk(childAbs, childRel, depth + 1);
      } else if (d.isFile()) {
        if (lower.startsWith(".env") || !CODE_EXTENSIONS.has(extension(lower))) continue;
        try {
          const st = lstatSync(childAbs);
          if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
          const text = readFileSync(childAbs, "utf8");
          for (const re of PATTERNS) {
            for (const m of text.matchAll(re)) {
              const key = m[1]!;
              const files = found.get(key) ?? new Set<string>();
              files.add(childRel);
              found.set(key, files);
            }
          }
        } catch {
          // unreadable file: skipped (a miss, not a leak)
        }
      }
    }
  };
  walk(root, "", 0);
  return new Map([...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, [...v].sort()]));
}
