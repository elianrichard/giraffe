// Compares one benchmark result with the rolling median of recent `main` runs. It only ever WARNS (a GitHub
// `::warning` line) and exits 0: timing on shared runners is noisy and must not block a merge.
//
//   node bench/compare.ts --history history.json result.json            compare
//   node bench/compare.ts --history history.json --record result.json   append only (pushes to main)
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

/** Metric name -> value; lower is better for every metric. */
export type Metrics = Record<string, number>;
export interface Regression {
  metric: string;
  value: number;
  median: number;
  runs: number;
}

export const HISTORY_LIMIT = 20;
export const MIN_RUNS = 3;
export const THRESHOLD = 1.25;

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The metrics more than THRESHOLD times the median; a metric with fewer than MIN_RUNS past values is skipped. */
export function compare(current: Metrics, history: Metrics[]): Regression[] {
  const out: Regression[] = [];
  for (const [metric, value] of Object.entries(current)) {
    const past = history.map((h) => h[metric]).filter((v): v is number => typeof v === "number");
    const m = median(past);
    if (m !== null && past.length >= MIN_RUNS && value > m * THRESHOLD) out.push({ metric, value, median: m, runs: past.length });
  }
  return out;
}

export function record(history: Metrics[], current: Metrics): Metrics[] {
  return [...history, current].slice(-HISTORY_LIMIT);
}

function readHistory(file: string): Metrics[] {
  try {
    const h: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(h) ? h.filter((x): x is Metrics => typeof x === "object" && x !== null) : [];
  } catch {
    return []; // the first run, or an unreadable cache
  }
}

function main(argv: string[]): number {
  const args = [...argv];
  const rec = args.indexOf("--record");
  if (rec >= 0) args.splice(rec, 1);
  const [flag, historyFile, resultFile] = args;
  if (flag !== "--history" || !historyFile || !resultFile || args.length !== 3) {
    process.stderr.write("Usage: node bench/compare.ts --history <file> [--record] <result.json>\n");
    return 2;
  }
  const { metrics } = JSON.parse(fs.readFileSync(resultFile, "utf8")) as { metrics: Metrics };
  const history = readHistory(historyFile);
  if (rec >= 0) {
    fs.mkdirSync(path.dirname(path.resolve(historyFile)), { recursive: true });
    fs.writeFileSync(historyFile, `${JSON.stringify(record(history, metrics))}\n`);
    console.log(`recorded run ${Math.min(history.length + 1, HISTORY_LIMIT)} of at most ${HISTORY_LIMIT}`);
    return 0;
  }
  if (history.length < MIN_RUNS) console.log(`not enough history to compare (${history.length} of ${MIN_RUNS} runs)`);
  const slower = compare(metrics, history);
  for (const r of slower) console.log(`::warning title=Benchmark::${r.metric} is ${r.value.toFixed(1)}, over ${THRESHOLD}x the median ${r.median.toFixed(1)} of ${r.runs} main runs`);
  if (history.length >= MIN_RUNS && slower.length === 0) console.log(`no metric is over ${THRESHOLD}x the median of recent main runs`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
