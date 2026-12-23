// Times the built MCP server over stdio, as an agent sees it: process start to `initialize` reply to the first
// `list_env` reply (cold), further `list_env` calls on the same connection (warm), and the server's resident memory
// (POSIX only, through `ps`): idle, IDLE_MS after its first `list_env`; and busy, right after the warm calls.
//
//   node bench/mcp-latency.ts <project directory> [cold runs] [warm calls]     (needs `npm run build` first)
//
// Prints one JSON object of raw samples: { coldMs, warmMs, idleRssMb, busyRssMb }. No reply is ever printed.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import { createInterface } from "node:readline";

const CLI = path.resolve(import.meta.dirname, "../dist/cli/main.js");
const TIMEOUT_MS = 60_000;
const IDLE_MS = 10_000;

async function session(project: string, warmCalls: number, idleMs = 0): Promise<{ cold: number; warm: number[]; rssMb: number | null }> {
  const t0 = performance.now();
  const child = spawn(process.execPath, [CLI, "mcp"], { cwd: project, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map<number, { resolve: (m: { result?: { isError?: boolean } }) => void; reject: (e: Error) => void }>();
  const failAll = (why: string) => {
    for (const w of waiting.values()) w.reject(new Error(why));
    waiting.clear();
  };
  const exited = once(child, "exit").then(() => failAll("the MCP server exited early"));
  child.stdin.on("error", () => {}); // reported through the exit above
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line) as { id?: number; result?: { isError?: boolean } };
    if (m.id === undefined) return;
    waiting.get(m.id)?.resolve(m);
    waiting.delete(m.id);
  });
  const timer = setTimeout(() => {
    failAll("the MCP server did not answer in time");
    child.kill("SIGKILL");
  }, TIMEOUT_MS);
  let id = 0;
  const send = (m: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  const request = async (method: string, params: object) => {
    const n = ++id;
    const reply = new Promise<{ result?: { isError?: boolean } }>((resolve, reject) => waiting.set(n, { resolve, reject }));
    send({ id: n, method, params });
    const m = await reply;
    if (!m.result || m.result.isError) throw new Error(`${method} failed`); // never time an error reply
  };
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "0" } });
    send({ method: "notifications/initialized" });
    await request("tools/call", { name: "list_env", arguments: {} });
    const cold = performance.now() - t0;
    const warm: number[] = [];
    for (let i = 0; i < warmCalls; i++) {
      const t = performance.now();
      await request("tools/call", { name: "list_env", arguments: {} });
      warm.push(performance.now() - t);
    }
    if (idleMs > 0) await new Promise((r) => setTimeout(r, idleMs));
    const rssMb = process.platform === "win32" ? null : Number(execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8" })) / 1024;
    return { cold, warm, rssMb };
  } finally {
    child.stdin.end();
    await exited;
    clearTimeout(timer);
  }
}

const [project, coldRuns = "20", warmCalls = "100"] = process.argv.slice(2);
if (project === undefined) {
  process.stderr.write("Usage: node bench/mcp-latency.ts <project directory> [cold runs] [warm calls]\n");
  process.exitCode = 2;
} else {
  await session(project, 0); // warm the file cache
  const coldMs: number[] = [];
  for (let i = 0; i < Number(coldRuns); i++) coldMs.push((await session(project, 0)).cold);
  const { warm, rssMb } = await session(project, Number(warmCalls));
  const idle = await session(project, 0, IDLE_MS);
  console.log(JSON.stringify({ coldMs, warmMs: warm, idleRssMb: idle.rssMb, busyRssMb: rssMb }));
}
