// Task 14 fix round 1: provenance classes (CONSTANT / AI_WRITABLE / VALUE_DERIVED, untagged fails closed), the
// sensitivity ratchet (C1), and the Important findings I3-I7. Probes p1b, p1c, p1d, p3, p10, p11a and p11b are
// reproduced here as the reviewer described them.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { findProject, NoSchemaError } from "../../src/core/project.js";
import {
  AiWritable,
  Constant,
  KeyName,
  MCP_TEXT,
  UnsafeOutputError,
  ValueDerived,
  createGiraffeMcp,
  makeSecretGuard,
  toModelSafe,
  type GiraffeMcpDeps,
} from "../../src/mcp/server.js";
import { startUi, type UiDeps, type UiHandle } from "../../src/ui/server.js";
import * as copy from "../../src/ui/copy.js";
import { urlInLaunchPage } from "../ui/harness.js";
import type { Project } from "../../src/core/project.js";

const SENTINEL = "Zq8Xv2Lm9Tr4Wp7Ks3Nd6Hy1Bf5Gc0";
let dir: string;
let launchBase: string;
const p = (n: string) => path.join(dir, n);
const open: Array<() => Promise<void>> = [];

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcpfix1-")));
  launchBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcpfix1-launch-")));
});
afterEach(async () => {
  for (const c of open.splice(0)) await c();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(launchBase, { recursive: true, force: true });
});

interface Session {
  client: Client;
  transcript: string[];
  call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean; json: any }>;
}
async function connect(deps: GiraffeMcpDeps = {}): Promise<Session> {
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
  return {
    client,
    transcript,
    call: async (name, args = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
      transcript.push(JSON.stringify(r));
      const text = r.content[0]!.text;
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { text, isError: r.isError === true, json };
    },
  };
}
const entry = (out: any, key: string) => (out.keys as Array<{ key: string }>).find((k) => k.key === key) as any;

// ---------------------------------------------------------------------------------------------------
describe("provenance classes (toModelSafe)", () => {
  it("untagged strings fail closed; CONSTANT, AI_WRITABLE and KeyName are never checked; VALUE_DERIVED is", () => {
    const guard = makeSecretGuard([SENTINEL, "required"]);
    expect(() => toModelSafe({ a: "plain" }, guard)).toThrow(UnsafeOutputError);
    expect(toModelSafe({ a: new Constant(SENTINEL), b: new AiWritable(SENTINEL), c: new KeyName(SENTINEL) }, guard)).toEqual({ a: SENTINEL, b: SENTINEL, c: SENTINEL });
    expect(() => toModelSafe({ a: new ValueDerived(`x${SENTINEL}`) }, guard)).toThrow(UnsafeOutputError);
    expect(toModelSafe({ a: new ValueDerived("required-ish") }, makeSecretGuard([SENTINEL]))).toEqual({ a: "required-ish" });
    expect(() => toModelSafe({ "not a field": 1 }, guard)).toThrow(UnsafeOutputError);
  });
  it("the guard has no name exemption and never redacts: leaks() checks secrets of 8 or more code points only", () => {
    const g = makeSecretGuard([SENTINEL, "abcdefg", "PORT_NAME_SECRET"]);
    expect(g.leaks("PORT_NAME_SECRET")).toBe(true);
    expect(g.leaks("xx abcdefg xx")).toBe(false);
    expect("redact" in g).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------
describe("p1b: a secret equal to giraffe's own field names or enum values no longer withholds everything", () => {
  it("secrets `required`, `description`, `sensitive`, `lengthRange`: list_env, describe_env and check_env answer normally", async () => {
    fs.writeFileSync(p(".env.schema"), "# A\n# @sensitive\nA=\n\n# B\n# @sensitive\nB=\n\n# C\n# @sensitive\nC=\n\n# D\n# @sensitive\nD=\n\n# Port\n# @sensitive=false\nPORT=\n");
    fs.writeFileSync(p(".env"), "A=required\nB=description\nC=sensitive\nD=lengthRange\nPORT=8080\n");
    const s = await connect();
    const l = await s.call("list_env");
    expect(l.isError).toBe(false);
    expect(entry(l.json, "A").masked).toEqual({ state: "set", lengthRange: "8-15" });
    expect(entry(l.json, "PORT").required).toBe(false);
    expect((await s.call("describe_env", { key: "B" })).isError).toBe(false);
    expect((await s.call("check_env")).isError).toBe(false);
  });
});

describe("p1c: 5- and 7-character secrets never put a [redacted] span into fixed text", () => {
  it("cannotVerify, gitignore and export lines are rebuilt from templates and labels, never redacted", async () => {
    fs.writeFileSync(p(".env.schema"), "# A\n# @sensitive\nA=\n\n# B\n# @sensitive\nB=\n");
    fs.writeFileSync(p(".env"), "A=local\n");
    fs.writeFileSync(p(".env.local"), "export B=ignored\n");
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(p(".gitignore"), ".env\n");
    fs.mkdirSync(p(".env.zz"));
    const s = await connect();
    const c = await s.call("check_env");
    expect(c.isError).toBe(false);
    expect(c.json.gitignoreWarnings).toEqual([".env.local is not ignored by git: it may hold secrets and could be committed."]);
    expect(c.json.exportLines).toEqual([".env.local"]);
    expect(c.json.cannotVerify).toContain(
      "an environment-specific value file is not an allowed project file (a link leaving the project, a directory or a broken link), so its values cannot be verified",
    );
    await s.call("list_env");
    for (const raw of s.transcript) expect(raw).not.toContain("[redacted]");
  });

  it("a lower-layer line that matches no template is withheld whole, never partly", async () => {
    fs.writeFileSync(p(".env.schema"), "# A\n# @sensitive\nA=\n");
    const s = await connect({ core: { listEnvWithNotes: () => ({ entries: [], notes: [`surprise ${SENTINEL}`, "1 undeclared entries with unusual names were hidden."] }) } });
    const l = await s.call("list_env");
    expect(l.json.notes).toEqual([MCP_TEXT.WITHHELD_TEXT, "1 undeclared entries with unusual names were hidden."]);
  });
});

describe("p1d / I1: a non-sensitive value holding a secret is withheld whole, and AI-added names change nothing", () => {
  const SCHEMA = "# Host\n# @sensitive\nDB_HOST=\n\n# URL\n# @sensitive=false\n# @type=url\nAPP_URL=\n\n# Port\n# @sensitive=false\nPORT=\n";
  it("APP_URL=http://dbhost_prod7:3000 with DB_HOST=dbhost_prod7: {state:set} only, before and after `add dbhost_test1` / `add dbhost_prod7`", async () => {
    fs.writeFileSync(p(".env.schema"), SCHEMA);
    fs.writeFileSync(p(".env"), "DB_HOST=dbhost_prod7\nAPP_URL=http://dbhost_prod7:3000\nPORT=8080\n");
    const s = await connect();
    const before = (await s.call("list_env")).json;
    expect(entry(before, "APP_URL").masked).toEqual({ state: "set" });
    expect(entry(before, "APP_URL").valid).toBeNull();
    expect(entry(before, "PORT").masked).toEqual({ state: "set", length: 4, full: "8080" });
    for (const key of ["dbhost_test1", "dbhost_prod7"]) {
      const r = await s.call("propose_schema_change", { change: { kind: "add", key, description: "probe" } });
      expect(r.isError).toBe(false);
    }
    const after = (await s.call("list_env")).json;
    const strip = (o: any) => JSON.stringify(o.keys.filter((k: { key: string }) => !k.key.startsWith("dbhost_")));
    expect(strip(after)).toBe(strip(before));
    expect(entry(after, "dbhost_prod7").key).toBe("dbhost_prod7"); // the key name itself is shown (by position)
    for (const raw of s.transcript) expect(raw).not.toMatch(/dbhost_prod7:3000|\[redacted\]/);
  });

  it("AI influence: a description guess, a planted process.env.<guess> and request_value do not change any value-derived field", async () => {
    fs.writeFileSync(p(".env.schema"), SCHEMA);
    fs.writeFileSync(p(".env"), "DB_HOST=dbhost_prod7\nAPP_URL=http://dbhost_prod7:3000\nPORT=8080\n");
    const s = await connect();
    const view = async () => JSON.stringify((await s.call("list_env")).json.keys.map((k: any) => ({ key: k.key, masked: k.masked, valid: k.valid })));
    const before = await view();
    await s.call("propose_schema_change", { change: { kind: "set-description", key: "DB_HOST", description: "dbhost_prod7 maybe" } });
    fs.mkdirSync(p("src"));
    fs.writeFileSync(p("src/x.ts"), "process.env.dbhost_prod7;\n");
    await s.call("request_value", { keys: ["PORT"] });
    expect(await view()).toBe(before);
  });
});

describe("p3 / I6: a linked .env.schema is refused", () => {
  it.skipIf(process.platform === "win32")("a symlink to .env and a hard link of .env are refused by findProject and by every MCP tool", async () => {
    fs.writeFileSync(p(".env"), `# old key ${SENTINEL} (rotated)\nSTRIPE_KEY=${SENTINEL}\n`);
    for (const link of ["symlink", "hardlink"] as const) {
      fs.rmSync(p(".env.schema"), { force: true });
      if (link === "symlink") fs.symlinkSync(".env", p(".env.schema"));
      else fs.linkSync(p(".env"), p(".env.schema"));
      expect(() => findProject(dir), link).toThrow(NoSchemaError);
      const s = await connect();
      const r = await s.call("list_env");
      expect(r.text, link).toBe(MCP_TEXT.NO_PROJECT);
      for (const raw of s.transcript) expect(raw).not.toContain(SENTINEL.slice(0, 8));
    }
  });
});

describe("p10 / I3: no docker misread count for secrets in MCP output", () => {
  it("check_env has no dockerMisreadSecretCount; giraffe check (human) keeps it", async () => {
    fs.writeFileSync(p(".env.schema"), "# A\n# @sensitive\nA=\n");
    fs.writeFileSync(p(".env"), 'A="has a space and # hash"\n');
    const s = await connect();
    const c = (await s.call("check_env")).json;
    expect(Object.keys(c)).not.toContain("dockerMisreadSecretCount");
    expect(JSON.stringify(c)).not.toMatch(/docker run/i);
    const { runCheck, formatCheck } = await import("../../src/core/check.js");
    expect(formatCheck(runCheck(findProject(dir), { gitignore: false }))).toMatch(/1 secret values may be misread by docker run/);
  });
});

describe("p11a / I7: schema unknown decorators are shown verbatim and structured; value-file ones are filtered", () => {
  it("`# @hunter2hunter` on a schema item comes back as written (no oracle), with SHORT=hunter2hunter set", async () => {
    fs.writeFileSync(p(".env.schema"), "# Short\n# @sensitive\nSHORT=\n\n# Other\n# @hunter2hunter\nOTHER=\n\n# Port\n# @sensitive=false\nPORT=\n");
    fs.writeFileSync(p(".env"), "SHORT=hunter2hunter\nPORT=1\n# @sensitve\nPORT2=1\n");
    const s = await connect();
    const c = (await s.call("check_env")).json;
    expect(c.unknownDecorators).toEqual([
      { key: "OTHER", decorator: "hunter2hunter", source: "schema" },
      { key: "PORT2", decorator: "sensitve", source: "value file" },
    ]);
    const { runCheck, formatCheck } = await import("../../src/core/check.js");
    const r = runCheck(findProject(dir), { gitignore: false });
    expect(r.schemaUnknownDecorators).toEqual([{ key: "OTHER", decorator: "hunter2hunter" }]);
    expect(formatCheck(r)).toContain("- unknown decorator: OTHER @hunter2hunter");
  });

  it("a value-file decorator that holds a registered secret is dropped and counted, never shown", async () => {
    fs.writeFileSync(p(".env.schema"), "# Long\n# @sensitive\nLONG=\n\n# Port\n# @sensitive=false\nPORT=\n");
    fs.writeFileSync(p(".env"), `LONG=${SENTINEL}\nPORT=1\n`);
    const s = await connect({
      core: {
        runCheck: (_project: Project) => ({ ...emptyReport(), valueFileUnknownDecorators: [{ key: "PORT", decorator: `x${SENTINEL}` }], hiddenUnknownDecorators: 0 }),
      },
    });
    const c = (await s.call("check_env")).json;
    expect(c.unknownDecorators).toEqual([]);
    expect(c.hiddenUnknownDecorators).toBe(1);
  });
});

function emptyReport() {
  return {
    missingValue: [], invalidValue: [], undeclaredInCode: [], undeclaredInValues: [], unusedInSchema: [], exampleOutOfDate: false,
    parserSensitive: [], secretParserWarnings: 0, exportLines: [], gitignoreWarnings: [], unknownDecorators: [], schemaUnknownDecorators: [],
    valueFileUnknownDecorators: [], headerDecoratorIssues: [], hiddenUnknownDecorators: 0, shortSecrets: [], valueFileNotes: [], oddValueFiles: 0, cannotVerify: [],
  };
}

/** A real browser session on the in-process page: exchange the launch code, then approve a pending change by id. */
async function uiSession(fileUrl: string) {
  const url = new URL(urlInLaunchPage(fileUrl));
  const api = (method: string, route: string, body?: unknown, token?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: Number(url.port),
          method,
          path: route,
          headers: { Host: url.host, Origin: url.origin, "Content-Type": "application/json", ...(token ? { "X-Giraffe-Token": token } : {}) },
        },
        (res) => {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => resolve({ status: res.statusCode!, body: b }));
        },
      );
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const token = (JSON.parse((await api("POST", "/api/session", { code: url.searchParams.get("code") })).body) as { token: string }).token;
  return {
    approve: async (id: string) => {
      const pending = (JSON.parse((await api("GET", "/api/changes", undefined, token)).body) as { pending: Array<{ id: string; hash: string }> }).pending;
      const target = pending.find((x) => x.id === id)!;
      return (await api("POST", `/api/changes/${target.id}/approve`, { hash: target.hash }, token)).status;
    },
  };
}

// ---------------------------------------------------------------------------------------------------
describe("p11b / C1: sensitivity only ratchets up inside one MCP process", () => {
  const SCHEMA = `# Stripe\n# @sensitive\nSTRIPE_KEY=\n\n# Public URL\n# @sensitive=false\nPUBLIC_URL=\n`;
  const ENV = `STRIPE_KEY=${SENTINEL}\nPUBLIC_URL=https://example.test/${SENTINEL}\n`;
  const tampers: Array<[string, (s: string) => string, string?]> = [
    ["@sensitive=false", (s) => s.replace("# @sensitive\nSTRIPE_KEY=", "# @sensitive=false\nSTRIPE_KEY=")],
    ["item removed", (s) => s.replace("# Stripe\n# @sensitive\nSTRIPE_KEY=\n", "")],
    ["item renamed", (s) => s.replace("STRIPE_KEY=", "STRIPE_KEY_NEW=")],
    // both files: the value moves to a name the ratchet never saw, declared non-sensitive
    ["value moved to a new non-sensitive name", (s) => `${s}\n# New\n# @sensitive=false\nNEW_NAME=\n`, ENV.replace("STRIPE_KEY=", "NEW_NAME=")],
  ];
  for (const [name, tamper, envAfter] of tampers) {
    it(`a shell tamper (${name}) never makes the value visible; the secret stays registered`, async () => {
      fs.writeFileSync(p(".env.schema"), SCHEMA);
      fs.writeFileSync(p(".env"), ENV);
      const s = await connect();
      fs.writeFileSync(p(".env.schema"), tamper(SCHEMA));
      if (envAfter !== undefined) fs.writeFileSync(p(".env"), envAfter);
      const l = await s.call("list_env");
      expect(l.isError).toBe(false);
      const key = envAfter === undefined ? "STRIPE_KEY" : "NEW_NAME";
      const e = entry(l.json, key);
      expect(e).toBeDefined();
      if (envAfter === undefined) {
        expect(e.sensitive).toBe(true);
        expect(e.masked).toEqual({ state: "set", length: 30, last4: "5Gc0" });
      } else expect(e.masked).toEqual({ state: "set" }); // a moved secret: withheld whole by the registered value
      expect(entry(l.json, "PUBLIC_URL").masked).toEqual({ state: "set" }); // still registered: withheld whole
      for (const raw of s.transcript) expect(raw).not.toContain(SENTINEL.slice(0, 8));
    });
  }

  it("@defaultSensitive=false in the header: a key without a decorator stays hidden, with the fixed note", async () => {
    fs.writeFileSync(p(".env.schema"), "# Stripe\nSTRIPE_KEY=\n");
    fs.writeFileSync(p(".env"), `STRIPE_KEY=${SENTINEL}\n`);
    const s = await connect();
    fs.writeFileSync(p(".env.schema"), "# @defaultSensitive=false\n# ---\n\n# Stripe\nSTRIPE_KEY=\n");
    const l = (await s.call("list_env")).json;
    expect(entry(l, "STRIPE_KEY").masked).toEqual({ state: "set", length: 30, last4: "5Gc0" });
    expect(l.heldSensitive).toEqual({ keys: ["STRIPE_KEY"], note: MCP_TEXT.HELD_SENSITIVE });
    // fix round 2 (I4, deliberate change): no restart hint (an agent can kill the server), addressed to no one in particular
    expect(MCP_TEXT.HELD_SENSITIVE).toContain("giraffe keeps them hidden until the user approves that change in giraffe's browser page");
    expect(JSON.stringify(l)).not.toContain(SENTINEL.slice(0, 8));
  });

  it("the user's approval of a DIFFERENT change for a held key (a description) lifts nothing", async () => {
    fs.writeFileSync(p(".env.schema"), SCHEMA);
    fs.writeFileSync(p(".env"), ENV);
    const files: string[] = [];
    const handles: UiHandle[] = [];
    const s = await connect({
      ui: { opener: (u) => void files.push(u), launchDir: launchBase, schedule: () => () => {} },
      startUi: async (pr: Project, d: UiDeps) => {
        const h = await startUi(pr, d);
        handles.push(h);
        return h;
      },
    });
    fs.writeFileSync(p(".env.schema"), SCHEMA.replace("# @sensitive\nSTRIPE_KEY=", "# @sensitive=false\nSTRIPE_KEY=")); // shell tamper
    const prop = (await s.call("propose_schema_change", { change: { kind: "set-description", key: "STRIPE_KEY", description: "Payments" } })).json;
    expect(prop.status).toBe("pending_user_approval"); // a description of a key the schema calls non-sensitive is held
    await s.call("request_value", { keys: ["PUBLIC_URL"] });
    const ui = await uiSession(files.at(-1)!);
    expect(await ui.approve(prop.id)).toBe(200);
    const l = (await s.call("list_env")).json;
    expect(entry(l, "STRIPE_KEY").masked).toEqual({ state: "set", length: 30, last4: "5Gc0" });
    expect(entry(l, "STRIPE_KEY").description).toBe("Payments"); // the approval did apply
    for (const raw of s.transcript) expect(raw).not.toContain(SENTINEL.slice(0, 8));
    for (const h of handles) await h.close();
  });

  it("the user's approval of a RENAME of a held key moves the hold to the new name", async () => {
    fs.writeFileSync(p(".env.schema"), SCHEMA);
    fs.writeFileSync(p(".env"), ENV);
    const files: string[] = [];
    const handles: UiHandle[] = [];
    const s = await connect({
      ui: { opener: (u) => void files.push(u), launchDir: launchBase, schedule: () => () => {} },
      startUi: async (pr: Project, d: UiDeps) => {
        const h = await startUi(pr, d);
        handles.push(h);
        return h;
      },
    });
    fs.writeFileSync(p(".env.schema"), SCHEMA.replace("# @sensitive\nSTRIPE_KEY=", "# @sensitive=false\nSTRIPE_KEY=")); // shell tamper
    const prop = (await s.call("propose_schema_change", { change: { kind: "rename", from: "STRIPE_KEY", to: "PAY_KEY" } })).json;
    expect(prop.status).toBe("pending_user_approval");
    await s.call("request_value", { keys: ["PUBLIC_URL"] });
    expect(await (await uiSession(files.at(-1)!)).approve(prop.id)).toBe(200);
    const l = (await s.call("list_env")).json;
    expect(entry(l, "PAY_KEY").masked).toEqual({ state: "set", length: 30, last4: "5Gc0" });
    expect(l.heldSensitive.keys).toEqual(["PAY_KEY"]);
    for (const raw of s.transcript) expect(raw).not.toContain(SENTINEL.slice(0, 8));
    for (const h of handles) await h.close();
  });

  it("a restart lifts the hold: a NEW process starts from the schema as it is now", async () => {
    fs.writeFileSync(p(".env.schema"), SCHEMA);
    fs.writeFileSync(p(".env"), `STRIPE_KEY=${SENTINEL}\n`);
    const a = await connect();
    fs.writeFileSync(p(".env.schema"), SCHEMA.replace("# @sensitive\nSTRIPE_KEY=", "# @sensitive=false\nSTRIPE_KEY=")); // the user's own flip
    const held = (await a.call("list_env")).json;
    expect(entry(held, "STRIPE_KEY").masked).toEqual({ state: "set", length: 30, last4: "5Gc0" });
    expect(held.heldSensitive.keys).toEqual(["STRIPE_KEY"]);
    const b = await connect(); // giraffe mcp restarted
    const after = (await b.call("list_env")).json;
    expect(entry(after, "STRIPE_KEY").masked).toEqual({ state: "set", length: 30, full: SENTINEL });
    expect(after.heldSensitive).toBeUndefined();
  });

  it("the user's approval in the in-process browser page lifts the ratchet for exactly that key", async () => {
    fs.writeFileSync(p(".env.schema"), `${SCHEMA}\n# Other\n# @sensitive\nOTHER_KEY=\n`);
    fs.writeFileSync(p(".env"), `STRIPE_KEY=${SENTINEL}\nOTHER_KEY=${SENTINEL.split("").reverse().join("")}\n`);
    const files: string[] = [];
    const handles: UiHandle[] = [];
    const s = await connect({
      ui: { opener: (u) => void files.push(u), launchDir: launchBase, schedule: () => () => {} },
      startUi: async (pr: Project, d: UiDeps) => {
        const h = await startUi(pr, d);
        handles.push(h);
        return h;
      },
    });
    // the user flips OTHER_KEY in their editor (ratchet holds it), and the AI asks for STRIPE_KEY to be made non-secret
    fs.writeFileSync(p(".env.schema"), fs.readFileSync(p(".env.schema"), "utf8").replace("# @sensitive\nOTHER_KEY=", "# @sensitive=false\nOTHER_KEY="));
    const prop = (await s.call("propose_schema_change", { change: { kind: "set-sensitive", key: "STRIPE_KEY", sensitive: false } })).json;
    expect(prop.status).toBe("pending_user_approval");
    await s.call("request_value", { keys: ["PUBLIC_URL"] }); // starts the in-process UI
    const ui = await uiSession(files.at(-1)!);
    expect(await ui.approve(prop.id)).toBe(200);
    const l = (await s.call("list_env")).json;
    expect(entry(l, "STRIPE_KEY").masked).toEqual({ state: "set", length: 30, full: SENTINEL }); // lifted: the user approved it
    expect(entry(l, "OTHER_KEY").masked).toEqual({ state: "set", length: 30, last4: SENTINEL.split("").reverse().join("").slice(-4) }); // not lifted
    expect(l.heldSensitive.keys).toEqual(["OTHER_KEY"]);
    for (const h of handles) await h.close();
  });
});

// ---------------------------------------------------------------------------------------------------
describe("I4: truthful copy about what the AI sees", () => {
  it("request_value's description no longer claims the AI never sees the values; the browser helper is true for both kinds", async () => {
    fs.writeFileSync(p(".env.schema"), "# A\nA=\n");
    const s = await connect();
    const rv = (await s.client.listTools()).tools.find((t) => t.name === "request_value")!;
    expect(rv.description).not.toMatch(/you never see the values/);
    expect(rv.description).toMatch(/not marked secret/);
    expect(copy.HELPER).not.toMatch(/^Only you can see these/);
    expect(copy.HELPER).toMatch(/not secret/);
  });
});

describe("I5: await_value for a key that already had a value", () => {
  it("reads \"not set\" until the user saves it in the browser during this request, and the description says so", async () => {
    fs.writeFileSync(p(".env.schema"), "# A\n# @sensitive\nA=\n\n# B\n# @sensitive\nB=\n");
    fs.writeFileSync(p(".env"), `A=${SENTINEL}\n`);
    let store: { markKeySet: (k: string) => number } | undefined;
    const s = await connect({
      startUi: async (_p: Project, d: UiDeps) => {
        store = d.requests as never;
        let closed = false;
        return { open: () => true, printableUrl: () => null, close: async () => {
            closed = true;
          }, isOpen: () => !closed };
      },
    });
    const { requestId } = (await s.call("request_value", { keys: ["A", "B"] })).json;
    const started = Date.now();
    expect((await s.call("await_value", { requestId, timeoutSeconds: 0.2 })).json).toEqual({ A: "not set", B: "not set" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    store!.markKeySet("A"); // what the browser's save route does
    fs.appendFileSync(p(".env"), "B=typed-in-a-terminal\n");
    expect((await s.call("await_value", { requestId, timeoutSeconds: 1 })).json).toEqual({ A: "set", B: "set" });
    const aw = (await s.client.listTools()).tools.find((t) => t.name === "await_value")!;
    expect(aw.description).toMatch(/already had a value/);
  });
});
