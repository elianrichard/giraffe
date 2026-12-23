// Final review, MCP side: one dotted or dashed schema key no longer disables list_env (B2), LOG_FAILED has its own
// model-facing text (B1), and a change-log id is never a reason to withhold list_env (M6).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SchemaChangeError } from "../../src/core/schema-edit.js";
import { MCP_TEXT, createGiraffeMcp, type GiraffeMcpDeps } from "../../src/mcp/server.js";

const SECRET = "Zq8Xv2Lm9Tr4Wp7Ks3Nd6Hy1Bf5Gc0";
let dir: string;
let launchBase: string;
const p = (n: string) => path.join(dir, n);
const open: Array<() => Promise<void>> = [];

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcpfinal-")));
  launchBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcpfinal-launch-")));
});
afterEach(async () => {
  for (const c of open.splice(0)) await c();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(launchBase, { recursive: true, force: true });
});

async function connect(deps: GiraffeMcpDeps = {}) {
  const mcp = createGiraffeMcp(dir, { ui: { opener: () => {}, launchDir: launchBase, schedule: () => () => {} }, pollMs: 20, ...deps });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await mcp.server.connect(s);
  await client.connect(c);
  open.push(async () => {
    await client.close();
    await mcp.close();
  });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    const text = r.content[0]!.text;
    return { text, isError: r.isError === true, json: r.isError ? undefined : JSON.parse(text) };
  };
}
const names = (out: any) => (out.keys as Array<{ key: string }>).map((k) => k.key);

describe("B2: schema keys that are not plain identifiers", () => {
  it("list_env lists every other key and says, with one fixed note, that some are left out", async () => {
    fs.writeFileSync(p(".env.schema"), "# @defaultSensitive=false\n# ---\n\n# Port\nPORT=\n\nMY-KEY=\n\nA.B=\n\nA.B-C=\n\n# Stripe\n# @sensitive\nSTRIPE_KEY=\n");
    fs.writeFileSync(p(".env"), `PORT=8080\nSTRIPE_KEY=${SECRET}\n`);
    const call = await connect();
    const r = await call("list_env");
    expect(r.isError).toBe(false);
    expect(names(r.json).sort()).toEqual(["PORT", "STRIPE_KEY"]);
    expect(r.json.notes.filter((n: string) => n === MCP_TEXT.UNLISTED_NAMES)).toHaveLength(1);
    expect(MCP_TEXT.UNLISTED_NAMES).not.toMatch(/\d/); // no count
    for (const n of ["MY-KEY", "A.B"]) expect(r.text).not.toContain(n);
  });

  it("an odd key that was secret and is then marked non-secret (heldSensitive) does not disable list_env either", async () => {
    fs.writeFileSync(p(".env.schema"), "# Port\n# @sensitive=false\nPORT=\n\n# K\n# @sensitive\nMY-KEY=\n\n# S\n# @sensitive\nSTRIPE_KEY=\n");
    fs.writeFileSync(p(".env"), "PORT=8080\n");
    const call = await connect(); // seeds the ratchet: MY-KEY and STRIPE_KEY were secret
    fs.writeFileSync(p(".env.schema"), "# Port\n# @sensitive=false\nPORT=\n\n# K\n# @sensitive=false\nMY-KEY=\n\n# S\n# @sensitive=false\nSTRIPE_KEY=\n");
    const r = await call("list_env");
    expect(r.isError).toBe(false);
    expect(r.json.heldSensitive).toEqual({ keys: ["STRIPE_KEY"], note: MCP_TEXT.HELD_SENSITIVE });
    expect(r.text).not.toContain("MY-KEY");
  });

  it("only an odd key held: no heldSensitive block, and the note is there", async () => {
    fs.writeFileSync(p(".env.schema"), "# K\n# @sensitive\nMY-KEY=\n");
    const call = await connect();
    fs.writeFileSync(p(".env.schema"), "# K\n# @sensitive=false\nMY-KEY=\n");
    const r = await call("list_env");
    expect(r.isError).toBe(false);
    expect(r.json.keys).toEqual([]);
    expect(r.json.heldSensitive).toBeUndefined();
    expect(r.json.notes).toContain(MCP_TEXT.UNLISTED_NAMES);
  });

  it("no note when every key is a plain identifier", async () => {
    fs.writeFileSync(p(".env.schema"), "# Port\n# @sensitive=false\nPORT=\n");
    const r = await (await connect())("list_env");
    expect(r.json.notes).toEqual([]);
  });
});

describe("B1: LOG_FAILED through MCP", () => {
  it("says the change may have been made and to call list_env first, not the generic text", async () => {
    fs.writeFileSync(p(".env.schema"), "# Port\n# @sensitive=false\nPORT=\n");
    const call = await connect({
      core: {
        submitAiChange: () => {
          throw new SchemaChangeError("LOG_FAILED");
        },
      },
    });
    const r = await call("propose_schema_change", { change: { kind: "add", key: "NEW", description: "x" } });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(MCP_TEXT.change.LOG_FAILED);
    expect(r.text).toMatch(/may have been made/);
    expect(r.text).toMatch(/list_env/);
    expect(r.text).not.toBe(MCP_TEXT.FAILED);
  });
});

describe("M6: change-log ids", () => {
  it("a log line whose UUID holds a registered secret does not withhold list_env", async () => {
    const id = "1a2b3c4d-1111-4222-8333-deadbeefcafe";
    fs.writeFileSync(p(".env.schema"), "# K\n# @sensitive\nAPI_KEY=\n");
    fs.writeFileSync(p(".env"), "API_KEY=deadbeefcafe\n");
    fs.mkdirSync(p(".giraffe"), { mode: 0o700 });
    const line = { id, at: "2026-01-01T00:00:00.000Z", actor: "ai", change: { kind: "remove", key: "X" }, status: "applied" };
    fs.writeFileSync(p(".giraffe/changes.jsonl"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    const r = await (await connect())("list_env");
    expect(r.isError).toBe(false);
    expect(r.json.schemaChanges).toEqual([{ id, kind: "remove", status: "applied" }]);
  });
});
