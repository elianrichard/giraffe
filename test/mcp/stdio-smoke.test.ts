// Task 14 smoke test: the COMPILED `giraffe mcp` over real stdio, in a scratch project with a sentinel secret in .env.
// Every byte on stdout must be a JSON-RPC message; nothing the server writes (stdout or stderr) holds a 5-character
// window of the sentinel other than its last 4 characters, a path, or a URL.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

const SENTINEL = "Zq8Xv2Lm9Tr4Wp7Ks3Nd6Hy1Bf5Gc0";
const BUILD_VERSION = "9.8.7-smoke";
let build: string;
let project: string;
let child: ChildProcessWithoutNullStreams | undefined;

beforeAll(() => {
  build = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcpbuild-")));
  execFileSync("npx", ["tsc", "-p", "tsconfig.build.json", "--outDir", path.join(build, "dist")], { stdio: "ignore" });
  fs.cpSync(path.resolve("src/ui/public"), path.join(build, "dist/ui/public"), { recursive: true, filter: (f) => !f.endsWith(".d.ts") });
  fs.symlinkSync(path.resolve("node_modules"), path.join(build, "node_modules"));
  // a version the repository's own package.json does not have, so a hard-coded one in the server cannot pass
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as Record<string, unknown>;
  fs.writeFileSync(path.join(build, "package.json"), JSON.stringify({ ...pkg, version: BUILD_VERSION }));
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcpsmoke-")));
  fs.writeFileSync(path.join(project, ".env.schema"), "# Stripe key\n# @sensitive\nSTRIPE_KEY=\n\n# Port\n# @sensitive=false\nPORT=\n");
  fs.writeFileSync(path.join(project, ".env"), `STRIPE_KEY=${SENTINEL}\nPORT=8080\n`);
}, 120_000);

afterAll(() => {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  if (build) fs.rmSync(build, { recursive: true, force: true });
  if (project) fs.rmSync(project, { recursive: true, force: true });
});

describe("giraffe mcp over stdio (compiled)", () => {
  it("initialize, tools/list and list_env: protocol-only stdout, nothing of the sentinel but its last 4, exits on stdin end", async () => {
    child = spawn(process.execPath, [path.join(build, "dist/cli/main.js"), "mcp"], { cwd: project, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    const exited = new Promise<number | null>((r) => child!.on("exit", (code) => r(code)));
    const send = (m: object) => child!.stdin.write(`${JSON.stringify(m)}\n`);
    const waitFor = async (id: number) => {
      const end = Date.now() + 20_000;
      while (Date.now() < end) {
        const hit = stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id?: number }).find((m) => m.id === id);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`no response ${id}`);
    };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
    const init = (await waitFor(1)) as { result?: { serverInfo?: { name: string; version: string } } };
    expect(init.result?.serverInfo).toEqual({ name: "giraffe", version: BUILD_VERSION });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const list = (await waitFor(2)) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name).sort()).toEqual(["await_value", "check_env", "describe_env", "list_env", "propose_schema_change", "request_value"]);
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_env", arguments: {} } });
    const r = (await waitFor(3)) as { result: { content: Array<{ text: string }> } };
    const out = JSON.parse(r.result.content[0]!.text) as { keys: Array<{ key: string; masked: unknown }> };
    expect(out.keys.find((k) => k.key === "STRIPE_KEY")!.masked).toEqual({ state: "set", length: 30, last4: "5Gc0" });
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "describe_env", arguments: { key: "NOPE" } } });
    await waitFor(4);
    child.stdin.end();
    expect(await exited).toBe(0);
    // every stdout line is a JSON-RPC message
    for (const line of stdout.split("\n").filter(Boolean)) expect((JSON.parse(line) as { jsonrpc: string }).jsonrpc).toBe("2.0");
    for (let i = 0; i + 5 <= SENTINEL.length; i++) {
      const w = SENTINEL.slice(i, i + 5);
      expect(stdout, w).not.toContain(w);
      expect(stderr).not.toContain(w);
    }
    expect(stdout).not.toContain(project);
    expect(stdout).not.toMatch(/https?:|file:/);
    expect(stderr).toBe("");
  }, 60_000);
});
