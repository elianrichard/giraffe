// Benchmark fixtures: a synthetic project of N source files for `giraffe check` and the MCP server.
//
// Deterministic (no randomness, no clock): the same N always writes the same bytes. Writes ONLY inside the target
// directory, which must be an existing EMPTY directory (or a new one, created here) inside the OS temp directory or
// inside an explicitly allowed root (the CLI's --out). A `..` segment, a symlinked target and a non-empty target are
// refused before anything is written; every file is created with O_EXCL ('wx'), so nothing existing is overwritten
// or followed. Every value is an obvious placeholder ("fake-placeholder-NNNN"), never anything credential-shaped.
//
// Layout for N files:
//   .gitignore, .env.schema (every key the sources read), .env (a placeholder value for each key),
//   node_modules/fake-dep/{package.json,index.js}   (skipped by the scanner; reads NODE_MODULES_ONLY_KEY),
//   src/pkgNNNN/fileNNNNN.<ext>                       (exactly N files, 100 per directory)
// The source files cycle through TypeScript (process.env.X), TSX (import.meta.env.X), JavaScript (process.env["X"]),
// Python (os.environ["X"], os.getenv("X")), Go (os.Getenv("X")) and shell (${X}). The scanner does not read shell
// files (.sh is not a code extension), so those are realistic noise only.
//
// CLI: node bench/generate-fixtures.ts --files <N> --out <empty or new directory>
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

export const KEY_COUNT = 500;
export const FILES_PER_DIR = 100;
export const MAX_FILES = 100_000;
export const NODE_MODULES_KEY = "NODE_MODULES_ONLY_KEY";

const pad = (n: number, w: number) => String(n).padStart(w, "0");
export const keyName = (i: number) => `BENCH_KEY_${pad(i % KEY_COUNT, 3)}`;

export interface GenerateOptions {
  /** The target must be inside this directory (or be it). Default: the OS temp directory. */
  allowedRoot?: string;
}

function isInside(child: string, parent: string): boolean {
  const r = path.relative(parent, child);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
}

/** Validates the target and returns its real path, creating it (one level, never recursively) when absent. */
function prepareTarget(dir: string, allowedRoot: string): string {
  if (typeof dir !== "string" || dir === "") throw new Error("generateRepo: no target directory");
  if (dir.split(/[\\/]+/).includes("..")) throw new Error("generateRepo: refusing a path with a '..' segment");
  const root = fs.realpathSync(allowedRoot);
  const abs = path.resolve(dir);
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(abs);
  } catch {
    st = undefined;
  }
  if (st) {
    if (st.isSymbolicLink()) throw new Error("generateRepo: refusing a symlinked target");
    if (!st.isDirectory()) throw new Error("generateRepo: target is not a directory");
    const real = fs.realpathSync(abs);
    if (!isInside(real, root) || real === root) throw new Error("generateRepo: target is outside the allowed root");
    if (fs.readdirSync(real).length > 0) throw new Error("generateRepo: target directory is not empty");
    return real;
  }
  const parent = fs.realpathSync(path.dirname(abs));
  const real = path.join(parent, path.basename(abs));
  if (!isInside(real, root) || real === root) throw new Error("generateRepo: target is outside the allowed root");
  fs.mkdirSync(real); // not recursive: the parent must exist; fails if something appeared meanwhile
  return real;
}

function sourceFile(i: number): { ext: string; text: string } {
  const a = keyName(i);
  const b = keyName(i * 7 + 3);
  const c = keyName(i * 13 + 5);
  // ~30 lines of filler so the scan reads realistic amounts of text, not just the matches
  const filler = (comment: string) => Array.from({ length: 24 }, (_, j) => `${comment} filler line ${j} of generated file ${i}`).join("\n");
  switch (i % 6) {
    case 0:
      return { ext: ".ts", text: `${filler("//")}\nexport const a${i} = process.env.${a};\nexport const b${i} = process.env.${b} ?? "x";\nexport const c${i} = process.env.${c};\n` };
    case 1:
      return { ext: ".tsx", text: `${filler("//")}\nexport const A${i} = () => import.meta.env.${a};\nexport const B${i} = import.meta.env.${b};\nconst c = import.meta.env["${c}"];\n` };
    case 2:
      return { ext: ".js", text: `${filler("//")}\nmodule.exports = { a: process.env["${a}"], b: process.env.${b}, c: process.env.${c} };\n` };
    case 3:
      return { ext: ".py", text: `${filler("#")}\nimport os\nA = os.environ["${a}"]\nB = os.getenv("${b}")\nC = os.environ.get("${c}")\n` };
    case 4:
      return { ext: ".go", text: `${filler("//")}\npackage p${i}\n\nimport "os"\n\nvar A = os.Getenv("${a}")\nvar B = os.Getenv("${b}")\nvar C = os.Getenv("${c}")\n` };
    default:
      return { ext: ".sh", text: `${filler("#")}\necho "\${${a}}" "\${${b}:-default}" "$${c}"\n` };
  }
}

/** Writes the fixture project into `dir` (see the header for layout and refusals). */
export function generateRepo(dir: string, files: number, options: GenerateOptions = {}): void {
  if (!Number.isInteger(files) || files < 1 || files > MAX_FILES) throw new Error(`generateRepo: files must be an integer from 1 to ${MAX_FILES}`);
  const root = prepareTarget(dir, options.allowedRoot ?? os.tmpdir());
  const write = (rel: string, text: string) => fs.writeFileSync(path.join(root, rel), text, { flag: "wx", mode: 0o600 });
  const mkdir = (rel: string) => fs.mkdirSync(path.join(root, rel));

  write(".gitignore", "node_modules/\n.env\n.env.*\n!.env.schema\n");
  const keys = Array.from({ length: KEY_COUNT }, (_, i) => keyName(i));
  const schema = ["# Benchmark fixture schema (generated; every value is a placeholder).", ""];
  keys.forEach((k, i) => {
    schema.push(`# Generated benchmark key ${i}`);
    if (i % 4 === 0) schema.push("# @sensitive=false");
    schema.push(`${k}=`, "");
  });
  write(".env.schema", schema.join("\n"));
  write(".env", keys.map((k, i) => `${k}=fake-placeholder-${pad(i, 4)}`).join("\n") + "\n");

  mkdir("node_modules");
  mkdir("node_modules/fake-dep");
  write("node_modules/fake-dep/package.json", '{ "name": "fake-dep", "version": "0.0.0" }\n');
  write("node_modules/fake-dep/index.js", `module.exports = process.env.${NODE_MODULES_KEY};\n`);

  mkdir("src");
  for (let i = 0; i < files; i++) {
    const d = `src/pkg${pad(Math.floor(i / FILES_PER_DIR), 4)}`;
    if (i % FILES_PER_DIR === 0) mkdir(d);
    const { ext, text } = sourceFile(i);
    write(`${d}/file${pad(i, 5)}${ext}`, text);
  }
}

function main(argv: string[]): number {
  let files: number | undefined;
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--files") files = Number(argv[++i]);
    else if (argv[i] === "--out") out = argv[++i];
    else {
      process.stderr.write("Usage: node bench/generate-fixtures.ts --files <N> --out <empty or new directory>\n");
      return 2;
    }
  }
  if (files === undefined || out === undefined) {
    process.stderr.write("Usage: node bench/generate-fixtures.ts --files <N> --out <empty or new directory>\n");
    return 2;
  }
  // An explicit --out is its own allowed root: the directory itself (empty or new), never anything beside it.
  const parent = path.dirname(path.resolve(out));
  generateRepo(out, files, { allowedRoot: parent });
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
