// Task 14 fix round 2: the schema swap race through MCP (C1 of round 2), the ratchet over keys in value files that
// are not applied (I2), schema-layer defaults are AI_WRITABLE (I3: no group-testing oracle), and no restart hint (I4).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runCheck } from "../../src/core/check.js";
import type { Project } from "../../src/core/project.js";
import { submitAiChange, type SchemaChange } from "../../src/core/schema-edit.js";
import { listEnvWithNotes } from "../../src/core/status.js";
import { MCP_TEXT, createGiraffeMcp, type GiraffeMcpDeps } from "../../src/mcp/server.js";

const SECRET = "Zq8Xv2Lm9Tr4Wp7Ks3Nd6Hy1Bf5Gc0";
let dir: string;
let launchBase: string;
const p = (n: string) => path.join(dir, n);
const open: Array<() => Promise<void>> = [];

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcpfix2-")));
  launchBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcpfix2-launch-")));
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
  const transcript: string[] = [];
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    transcript.push(JSON.stringify(r));
    const text = r.content[0]!.text;
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { text, isError: r.isError === true, json };
  };
  return { client, call, transcript };
}
const entry = (out: any, key: string) => (out.keys as Array<{ key: string }>).find((k) => k.key === key) as any;

// ---------------------------------------------------------------------------------------------------
describe("C1 (round 2): a .env.schema swapped for a link between discovery and read, through MCP", () => {
  const SCHEMA = "# Stripe key\n# @sensitive\nSTRIPE_KEY=\n\n# Port\n# @sensitive=false\nPORT=\n";
  const LOCAL = `# ${SECRET}\nPORT=${SECRET}\n`;
  const setup = () => {
    fs.writeFileSync(p(".env.schema"), SCHEMA);
    fs.writeFileSync(p(".env"), "PORT=8080\n");
    fs.writeFileSync(p(".env.local"), LOCAL);
  };
  const swap = (kind: "symlink" | "hardlink") => () => {
    fs.rmSync(p(".env.schema"), { force: true });
    if (kind === "symlink") fs.symlinkSync(".env.local", p(".env.schema"));
    else fs.linkSync(p(".env.local"), p(".env.schema"));
  };
  for (const kind of ["symlink", "hardlink"] as const) {
    it(`${kind}: list_env, describe_env and check_env refuse with fixed text; the secret never reaches the model`, async () => {
      setup();
      const doSwap = swap(kind);
      let armed = false;
      const s = await connect({
        core: {
          listEnvWithNotes: (pr: Project) => {
            if (armed) doSwap();
            armed = false;
            return listEnvWithNotes(pr);
          },
          runCheck: (pr: Project) => {
            if (armed) doSwap();
            armed = false;
            return runCheck(pr, { gitignore: false });
          },
        },
      });
      for (const [name, args] of [["list_env", {}], ["describe_env", { key: "PORT" }], ["check_env", {}]] as const) {
        setup();
        armed = true;
        const r = await s.call(name, args);
        if (name === "check_env") expect(r.isError || r.json.complete === false, name).toBe(true);
        else expect(r.text, name).toBe(MCP_TEXT.NO_PROJECT);
      }
      for (const raw of s.transcript) expect(raw).not.toContain(SECRET.slice(0, 8));
    });

    it(`${kind}: propose_schema_change add writes nothing into .env.local and no snapshot holds its bytes`, async () => {
      setup();
      const s = await connect({
        core: {
          submitAiChange: (pr: Project, c: SchemaChange) => {
            swap(kind)();
            return submitAiChange(pr, c);
          },
        },
      });
      const r = await s.call("propose_schema_change", { change: { kind: "add", key: "NEW_KEY", description: "probe", sensitive: true } });
      expect(r.isError).toBe(true);
      expect(fs.readFileSync(p(".env.local"), "utf8")).toBe(LOCAL);
      const snaps = p(".giraffe/snapshots");
      if (fs.existsSync(snaps)) for (const f of fs.readdirSync(snaps)) expect(fs.readFileSync(path.join(snaps, f), "utf8")).not.toContain(SECRET);
      for (const raw of s.transcript) expect(raw).not.toContain(SECRET.slice(0, 8));
    });
  }
});

// ---------------------------------------------------------------------------------------------------
describe("I2 (round 2): keys that live only in a value file that is not applied are held too", () => {
  const PIN = "pin123"; // under 8 code points: the secret union cannot catch it, only the key hold can
  const TOKEN = "Ab3dEf6hIj9lMn2pQr5tUv8xYz1bCd";
  for (const file of [".env.production", ".env.production.local"]) {
    it(`the reviewer's repro: @currentEnv retargeted by a shell write after the seed; PROD_PIN in ${file} stays hidden`, async () => {
      fs.writeFileSync(p(".env.schema"), "# App env\n# @sensitive=false\nAPP_ENV=development\n");
      fs.writeFileSync(p(file), `PROD_PIN=${PIN}\nPROD_TOKEN=${TOKEN}\n`);
      const s = await connect();
      fs.writeFileSync(
        p(".env.schema"),
        "# @currentEnv=$ENVSEL\n# ---\n\n# Selector\n# @sensitive=false\nENVSEL=production\n\n# Pin\n# @sensitive=false\nPROD_PIN=\n\n# Token\n# @sensitive=false\nPROD_TOKEN=\n",
      );
      const l = (await s.call("list_env")).json;
      expect(entry(l, "PROD_PIN").masked).toEqual({ state: "set", lengthRange: "<8" });
      expect(entry(l, "PROD_PIN").sensitive).toBe(true);
      expect(l.heldSensitive.keys).toEqual(expect.arrayContaining(["PROD_PIN", "PROD_TOKEN"]));
      for (const raw of s.transcript) expect(raw).not.toMatch(new RegExp(`${PIN}|${TOKEN.slice(0, 8)}`));
    });
  }

  it("variant: a key only in .env.test, declared non-sensitive and selected later, stays hidden", async () => {
    fs.writeFileSync(p(".env.schema"), "# @currentEnv=$APP_ENV\n# ---\n\n# App env\n# @sensitive=false\nAPP_ENV=development\n");
    fs.writeFileSync(p(".env.test"), `TEST_PIN=${PIN}\n`);
    const s = await connect();
    fs.writeFileSync(p(".env.schema"), "# @currentEnv=$APP_ENV\n# ---\n\n# App env\n# @sensitive=false\nAPP_ENV=test\n\n# Pin\n# @sensitive=false\nTEST_PIN=\n");
    const l = (await s.call("list_env")).json;
    expect(entry(l, "TEST_PIN").masked).toEqual({ state: "set", lengthRange: "<8" });
    for (const raw of s.transcript) expect(raw).not.toContain(PIN);
  });
});

// ---------------------------------------------------------------------------------------------------
describe("I3 (round 2): a schema-layer default is AI_WRITABLE: shown verbatim, never checked, never a secret source", () => {
  const WORD = "dictionary1"; // the 11-character secret of the reviewer's probe
  it("the group-testing probe: 3 list_env calls of 50 candidates each; matching and non-matching candidates look the same", async () => {
    fs.writeFileSync(p(".env.schema"), "# Secret\n# @sensitive\nWORD=\n");
    fs.writeFileSync(p(".env"), `WORD=${WORD}\n`);
    const s = await connect();
    const candidates = Array.from({ length: 150 }, (_, i) => (i === 77 ? WORD : `candidat${String(i).padStart(3, "0")}`));
    for (let call = 0; call < 3; call++) {
      const batch = candidates.slice(call * 50, call * 50 + 50);
      const items = batch.map((c, i) => `# Guess ${i}\n# @sensitive=false\nG${i}=${c}\n`).join("\n");
      fs.writeFileSync(p(".env.schema"), `# Secret\n# @sensitive\nWORD=\n\n${items}`);
      const l = (await s.call("list_env")).json;
      expect(l).toBeDefined();
      batch.forEach((c, i) => {
        expect(entry(l, `G${i}`).masked, c).toEqual({ state: "set", length: c.length, full: c }); // verbatim, whatever it is
      });
    }
  });

  it("a schema default never registers as a secret: a value-file value containing it is still shown", async () => {
    fs.writeFileSync(p(".env.schema"), `# Planted\n# @sensitive\nPLANT=guessword99\n\n# URL\n# @sensitive=false\nURL=\n`);
    fs.writeFileSync(p(".env"), "URL=https://example.test/guessword99\n");
    const s = await connect();
    expect(entry((await s.call("list_env")).json, "URL").masked).toEqual({ state: "set", length: 32, full: "https://example.test/guessword99" });
  });

  it("a value-FILE value is classified by its winning layer: equal to the schema default, still value-derived and withheld on a hit", async () => {
    fs.writeFileSync(p(".env.schema"), `# Secret\n# @sensitive\nTOKEN=\n\n# URL\n# @sensitive=false\nURL=https://example.test/${SECRET}\n`);
    fs.writeFileSync(p(".env"), `TOKEN=${SECRET}\n`);
    const s = await connect();
    // the schema default wins: AI-writable, shown as written
    expect(entry((await s.call("list_env")).json, "URL").masked.full).toBe(`https://example.test/${SECRET}`);
    fs.appendFileSync(p(".env"), `URL=https://example.test/${SECRET}\n`); // the same text, now from a value file
    expect(entry((await s.call("list_env")).json, "URL").masked).toEqual({ state: "set" });
  });
});

// ---------------------------------------------------------------------------------------------------
describe("I4 (round 2): no restart hint in model-facing text", () => {
  it("HELD_SENSITIVE and every fixed text and tool description never mention restarting", async () => {
    fs.writeFileSync(p(".env.schema"), "# A\nA=\n");
    const s = await connect();
    const all = [...Object.values(MCP_TEXT).flatMap((v) => (typeof v === "string" ? [v] : Object.values(v))), ...(await s.client.listTools()).tools.map((t) => t.description ?? "")];
    for (const t of all) expect(t).not.toMatch(/restart/i);
    expect(MCP_TEXT.HELD_SENSITIVE).toMatch(/until the user approves/);
    expect(MCP_TEXT.HELD_SENSITIVE).not.toMatch(/\byou\b/);
  });
});
