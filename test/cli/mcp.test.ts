// `giraffe mcp`: argument and no-schema handling print only fixed text; a session over injected stdio streams ends
// cleanly when stdin ends, and nothing but protocol is written to stdout.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { runMcpCommand } from "../../src/cli/mcp.js";

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcpcmd-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) } };
};

describe("giraffe mcp", () => {
  it("bad arguments exit 2 with the usage line; no schema exits 1 with fixed text and no path", async () => {
    const a = capture();
    expect(await runMcpCommand(dir, ["--port", "1"], a.io)).toBe(2);
    expect(a.err).toEqual(["Usage: giraffe mcp"]);
    const b = capture();
    expect(await runMcpCommand(dir, [], b.io)).toBe(1);
    expect(b.err.join("")).toMatch(/varlock init/);
    expect(b.err.join("") + b.out.join("")).not.toContain(dir);
    expect(b.out).toEqual([]);
  });

  it("serves over the given streams, writes only JSON-RPC to stdout, and returns 0 when stdin ends", async () => {
    fs.writeFileSync(path.join(dir, ".env.schema"), "# A key\nA_KEY=\n");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let written = "";
    stdout.setEncoding("utf8").on("data", (c: string) => (written += c));
    const c = capture();
    const done = runMcpCommand(dir, [], c.io, { stdin, stdout });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_env", arguments: {} } })}\n`);
    const end = Date.now() + 5000;
    while (!written.includes('"id":2') && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    stdin.end();
    expect(await done).toBe(0);
    const lines = written.split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const l of lines) expect((JSON.parse(l) as { jsonrpc: string }).jsonrpc).toBe("2.0");
    expect(written).toContain("A_KEY");
    expect(c.out).toEqual([]);
    expect(c.err).toEqual([]);
  });
});
