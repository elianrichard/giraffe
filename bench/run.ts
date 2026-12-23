// The whole benchmark harness: `npm run bench` (builds first). Prints a table; `--json <file>` also writes the result.
//
//   node bench/run.ts [--sizes 500,5000,50000] [--json result.json]
//
// CLI timings use hyperfine (--warmup 3 --runs 30) when it is on PATH. When it is not, the harness says so and falls
// back to a plain spawn loop with fewer runs. It never installs or downloads anything. Fixtures are written to a
// private directory under the OS temp directory and removed at the end.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "dist/cli/main.js");
const FALLBACK_RUNS = { version: 20, small: 10, large: 5 };

// git (called by `check`) must not read this machine's configuration
const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];

interface Row {
  name: string;
  unit: "ms" | "MB";
  p50: number;
  p95: number | null;
  runs: number;
  tool: string;
}
const rows: Row[] = [];

/** Nearest-rank percentile. */
function percentile(samples: number[], p: number): number {
  const s = [...samples].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)]!;
}
function add(name: string, samplesMs: number[], tool: string): void {
  if (samplesMs.length === 0) throw new Error(`no samples for ${name}`);
  rows.push({ name, unit: "ms", p50: percentile(samplesMs, 50), p95: percentile(samplesMs, 95), runs: samplesMs.length, tool });
}

function parseArgs(argv: string[]): { sizes: number[]; json?: string } | null {
  const out: { sizes: number[]; json?: string } = { sizes: [500, 5000, 50_000] };
  for (let i = 0; i < argv.length; i += 2) {
    const v = argv[i + 1];
    if (v === undefined) return null;
    if (argv[i] === "--json") out.json = path.resolve(v);
    else if (argv[i] === "--sizes") out.sizes = v.split(",").map(Number);
    else return null;
  }
  return out.sizes.length > 0 && out.sizes.every((n) => Number.isInteger(n) && n > 0) ? out : null;
}

const args = parseArgs(process.argv.slice(2));
if (args === null) {
  process.stderr.write("Usage: node bench/run.ts [--sizes 500,5000,50000] [--json <file>]\n");
  process.exit(2);
}
if (!fs.existsSync(CLI)) {
  process.stderr.write("dist/ is missing: run `npm run build` first (or `npm run bench`)\n");
  process.exit(2);
}

const hyperfine = spawnSync("hyperfine", ["--version"], { stdio: "ignore" }).status === 0;
if (!hyperfine) console.log("hyperfine: SKIPPED (not on PATH); CLI timings use the fallback spawn loop with fewer runs\n");

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-bench-")));

function timeCli(name: string, cliArgs: string[], cwd: string, fallbackRuns: number): void {
  if (hyperfine) {
    const out = path.join(scratch, "hyperfine.json");
    const command = [process.execPath, CLI, ...cliArgs].map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");
    execFileSync("hyperfine", ["--shell=none", "--warmup", "3", "--runs", "30", "--export-json", out, command], { cwd, env, stdio: "ignore" });
    const { results } = JSON.parse(fs.readFileSync(out, "utf8")) as { results: [{ times: number[] }] };
    add(name, results[0].times.map((s) => s * 1000), "hyperfine");
    return;
  }
  const once = () => {
    const t = performance.now();
    const r = spawnSync(process.execPath, [CLI, ...cliArgs], { cwd, env, stdio: "ignore" });
    const ms = performance.now() - t;
    if (r.status !== 0) throw new Error(`${name}: exit ${r.status}`);
    return ms;
  };
  once(); // warm the file cache
  add(name, Array.from({ length: fallbackRuns }, once), "fallback loop");
}

try {
  timeCli("version", ["--version"], scratch, FALLBACK_RUNS.version);

  // Writes the process's own peak resident set size at exit.
  const rssHook = path.join(scratch, "rss.mjs");
  fs.writeFileSync(rssHook, `import { writeFileSync } from "node:fs";\nprocess.on("exit", () => writeFileSync(process.env.RSS_OUT, String(process.resourceUsage().maxRSS)));\n`);

  for (const size of args.sizes) {
    const project = path.join(scratch, `files-${size}`);
    execFileSync(process.execPath, [path.join(ROOT, "bench/generate-fixtures.ts"), "--files", String(size), "--out", project], { stdio: "inherit" });
    execFileSync("git", ["init", "-q", "--template="], { cwd: project, env, stdio: "ignore" });
    // A fixture that `check` rejects would time an early exit or an error report.
    const probe = spawnSync(process.execPath, [CLI, "check"], { cwd: project, env, encoding: "utf8" });
    if (probe.status !== 0) throw new Error(`check on ${size} files exits ${probe.status}: ${probe.stdout.split("\n").slice(0, 3).join(" | ")}`);
    timeCli(`check ${size} files`, ["check"], project, size > 10_000 ? FALLBACK_RUNS.large : FALLBACK_RUNS.small);
    const rssOut = path.join(scratch, "rss");
    execFileSync(process.execPath, ["--import", pathToFileURL(rssHook).href, CLI, "check"], { cwd: project, env: { ...env, RSS_OUT: rssOut }, stdio: "ignore" });
    rows.push({ name: `check ${size} files peak memory`, unit: "MB", p50: Number(fs.readFileSync(rssOut, "utf8")) / 1024, p95: null, runs: 1, tool: "process.resourceUsage" });
  }

  const mcpProject = path.join(scratch, `files-${args.sizes[0]}`);
  const mcp = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, "bench/mcp-latency.ts"), mcpProject], { env, encoding: "utf8" })) as { coldMs: number[]; warmMs: number[]; idleRssMb: number | null; busyRssMb: number | null };
  add("mcp cold start to first list_env", mcp.coldMs, "mcp-latency.ts");
  add("list_env over stdio (500 variables)", mcp.warmMs, "mcp-latency.ts");
  if (mcp.idleRssMb !== null) rows.push({ name: "mcp idle memory (10 s after the first list_env)", unit: "MB", p50: mcp.idleRssMb, p95: null, runs: 1, tool: "ps" });
  if (mcp.busyRssMb !== null) rows.push({ name: "mcp memory after 100 list_env calls", unit: "MB", p50: mcp.busyRssMb, p95: null, runs: 1, tool: "ps" });

  const samplesFile = path.join(scratch, "in-process.json");
  execFileSync(process.execPath, [path.join(ROOT, "node_modules/vitest/vitest.mjs"), "bench", "--run", "bench/in-process.bench.ts"], { cwd: ROOT, env: { ...env, GIRAFFE_BENCH_OUT: samplesFile }, stdio: ["ignore", "ignore", "inherit"] });
  const inProcess = JSON.parse(fs.readFileSync(samplesFile, "utf8")) as { listEnv: number[]; formSave: number[] };
  add("list_env in process (500 variables)", inProcess.listEnv, "vitest bench");
  add("ui form save", inProcess.formSave, "vitest bench");
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

const machine = `${process.platform} ${process.arch}, ${os.cpus()[0]?.model ?? "unknown CPU"}, ${Math.round(os.totalmem() / 2 ** 30)} GB, Node ${process.version}`;
console.log(`${machine}\n\n| Metric | p50 | p95 | Runs | Measured with |\n|---|---|---|---|---|`);
for (const r of rows) console.log(`| ${r.name} | ${r.p50.toFixed(1)} ${r.unit} | ${r.p95 === null ? "-" : `${r.p95.toFixed(1)} ${r.unit}`} | ${r.runs} | ${r.tool} |`);

if (args.json) {
  const metrics = Object.fromEntries(rows.map((r) => [`${r.name} ${r.p95 === null ? "" : "p50 "}${r.unit}`, r.p50]));
  fs.writeFileSync(args.json, `${JSON.stringify({ machine, metrics, rows }, null, 2)}\n`);
}
