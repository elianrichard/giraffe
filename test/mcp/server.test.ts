// Task 14: the secret-blind MCP server, driven through the official SDK client over a linked in-memory transport.
//
// What the AI may learn about a sensitive value: set / not set, and for a value of 20 or more code points its exact
// length and last 4 characters (shorter: a length bucket). Nothing else, through any tool, on any path.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { findProject } from "../../src/core/project.js";
import { approvePending, listPendingChanges, rejectPending, type SchemaChange } from "../../src/core/schema-edit.js";
import { collectSecrets } from "../../src/core/status.js";
import {
  KeyName,
  MCP_TEXT,
  OPEN_MIN_GAP_MS,
  OPEN_REUSE_MS,
  TOOL_NAMES,
  UnsafeOutputError,
  ValueDerived,
  Verbatim,
  createGiraffeMcp,
  makeSecretGuard,
  toModelSafe,
  type GiraffeMcpDeps,
} from "../../src/mcp/server.js";
import { startUi, type UiDeps, type UiHandle } from "../../src/ui/server.js";
import type { Project } from "../../src/core/project.js";

// A 30-character sentinel secret. Its last 4 characters ("5Gc0") are the only part the AI may see.
const SENTINEL = "Zq8Xv2Lm9Tr4Wp7Ks3Nd6Hy1Bf5Gc0";
const SHORT_SECRET = "hunter2hunter"; // 13 code points: only "set" and the 8-15 bucket
const WITHHELD = "AbCdEfGh12345678"; // a token-shaped undeclared name: listEnv withholds it

const SCHEMA = [
  "# The Stripe secret key",
  "# @sensitive",
  "STRIPE_KEY=",
  "",
  "# The port the app listens on",
  "# @sensitive=false",
  "# @type=port",
  "PORT=",
  "",
  "# A short password",
  "# @sensitive",
  "SHORT_PASS=",
  "",
  "# Not set yet",
  "# @sensitive",
  "# @required",
  "MISSING_KEY=",
  "",
  "# Managed by varlock",
  "# @sensitive",
  "MANAGED_KEY=",
  "",
].join("\n");
const ENV = `STRIPE_KEY=${SENTINEL}\nPORT=8080\nSHORT_PASS=${SHORT_SECRET}\nMANAGED_KEY=concat("a", "b")\n${WITHHELD}=x\n`;

let dir: string;
let launchBase: string;
const p = (name: string) => path.join(dir, name);
const open: Array<{ close: () => Promise<void> }> = [];

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcp-")));
  launchBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcp-launch-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
  fs.writeFileSync(p(".env"), ENV);
  fs.mkdirSync(p("src"));
  fs.writeFileSync(p("src/app.ts"), "process.env.STRIPE_KEY; process.env.PORT; process.env.UNDECLARED_IN_CODE;\n");
});
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
  for (const d of [dir, launchBase]) {
    try {
      fs.chmodSync(d, 0o700);
    } catch {
      // already gone
    }
    fs.rmSync(d, { recursive: true, force: true });
  }
});

interface Session {
  client: Client;
  transcript: string[];
  call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean; json: unknown }>;
}

const quietUi = (): NonNullable<GiraffeMcpDeps["ui"]> => ({ opener: () => {}, launchDir: launchBase, schedule: () => () => {} });

async function connect(deps: GiraffeMcpDeps = {}, root = dir): Promise<Session> {
  const mcp = createGiraffeMcp(root, { ui: quietUi(), pollMs: 20, ...deps });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await mcp.server.connect(serverSide);
  await client.connect(clientSide);
  open.push({
    close: async () => {
      await client.close();
      await mcp.close();
    },
  });
  const transcript: string[] = [];
  const call: Session["call"] = async (name, args = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
    transcript.push(JSON.stringify(r));
    expect(r.content).toHaveLength(1);
    expect(r.content[0]!.type).toBe("text");
    const text = r.content[0]!.text;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { text, isError: r.isError === true, json };
  };
  return { client, transcript, call };
}

/** Every string of the result with any `last4` field removed (a JSON-escaped last4 next to a quote is a benign window). */
function withoutLast4(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutLast4);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => k !== "last4").map(([k, x]) => [k, withoutLast4(x)]));
  return v;
}
function stripped(raw: string): string {
  const outer = JSON.parse(raw) as { content: Array<{ text: string }> };
  return outer.content
    .map((c) => {
      try {
        return JSON.stringify(withoutLast4(JSON.parse(c.text)));
      } catch {
        return c.text;
      }
    })
    .join("\n");
}
/** No 5-character window of the sentinel appears (the last 4 characters alone are allowed). */
function expectNoSentinelWindow(text: string): void {
  for (let i = 0; i + 5 <= SENTINEL.length; i++) expect(text, `window ${SENTINEL.slice(i, i + 5)}`).not.toContain(SENTINEL.slice(i, i + 5));
}
function expectTranscriptBlind(s: Session): void {
  expect(s.transcript.length).toBeGreaterThan(0);
  for (const raw of s.transcript) {
    expectNoSentinelWindow(stripped(raw));
    expect(raw).not.toContain(SHORT_SECRET);
    expect(raw).not.toContain(WITHHELD);
    expect(raw).not.toContain(dir); // no paths
    expect(raw).not.toContain(".giraffe");
  }
}

const tryUntil = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

// ---------------------------------------------------------------------------------------------------
describe("tool list", () => {
  it('the tool list is exactly these six names; no tool name or schema contains "value" as a writable field except request_value\'s key list', async () => {
    const s = await connect();
    const { tools } = await s.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["await_value", "check_env", "describe_env", "list_env", "propose_schema_change", "request_value"]);
    expect([...TOOL_NAMES].sort()).toEqual(tools.map((t) => t.name).sort());
    const props: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const n of node) walk(n);
        return;
      }
      if (!node || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node)) {
        if (k === "properties" && v && typeof v === "object") props.push(...Object.keys(v));
        walk(v);
      }
    };
    for (const t of tools) walk(t.inputSchema);
    expect(props.filter((n) => /value/i.test(n))).toEqual([]);
    const rv = tools.find((t) => t.name === "request_value")!;
    expect(Object.keys(rv.inputSchema.properties ?? {})).toEqual(["keys"]);
    // only the two request/await tools carry "value" in their NAME, and neither takes a value
    expect(tools.filter((t) => /value/i.test(t.name)).map((t) => t.name).sort()).toEqual(["await_value", "request_value"]);
    for (const t of tools) expect(t.outputSchema).toBeUndefined();
  });

  it("tool descriptions are static: identical for two different projects", async () => {
    const a = await connect();
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-mcp-other-")));
    try {
      fs.writeFileSync(path.join(other, ".env.schema"), "# Totally different\nOTHER_KEY=\n");
      const b = await connect({}, other);
      expect(JSON.stringify((await a.client.listTools()).tools)).toBe(JSON.stringify((await b.client.listTools()).tools));
      expect(JSON.stringify((await a.client.listTools()).tools)).not.toMatch(/STRIPE|Stripe|OTHER_KEY/);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------------
describe("list_env and describe_env", () => {
  it("list_env output with a seeded 30-character sentinel secret contains no 5-character substring of it other than the last 4 characters", async () => {
    expect(Array.from(SENTINEL)).toHaveLength(30);
    const s = await connect();
    const r = await s.call("list_env");
    expect(r.isError).toBe(false);
    const out = r.json as { keys: Array<Record<string, unknown> & { key: string; masked: Record<string, unknown> }>; notes: string[] };
    const stripe = out.keys.find((k) => k.key === "STRIPE_KEY")!;
    expect(stripe.masked).toEqual({ state: "set", length: 30, last4: "5Gc0" });
    expect(stripe.description).toBe("The Stripe secret key");
    expect(out.keys.find((k) => k.key === "SHORT_PASS")!.masked).toEqual({ state: "set", lengthRange: "8-15" });
    expect(out.keys.find((k) => k.key === "PORT")!.masked).toEqual({ state: "set", length: 4, full: "8080" });
    expect(out.keys.find((k) => k.key === "MISSING_KEY")!.masked).toEqual({ state: "unset" });
    expect(out.keys.find((k) => k.key === "MANAGED_KEY")!.managed).toBe(true);
    expect(out.keys.map((k) => k.key)).not.toContain(WITHHELD);
    expect(out.notes.join("\n")).toMatch(/1 undeclared entries with unusual names were hidden/);
    expectTranscriptBlind(s);
  });

  it("the same assertion for describe_env", async () => {
    const s = await connect();
    const r = await s.call("describe_env", { key: "STRIPE_KEY" });
    expect(r.isError).toBe(false);
    const out = r.json as Record<string, unknown> & { masked: unknown; usedIn: string[] };
    expect(out.key).toBe("STRIPE_KEY");
    expect(out.masked).toEqual({ state: "set", length: 30, last4: "5Gc0" });
    expect(out.usedIn).toEqual(["src/app.ts"]);
    for (const key of ["PORT", "SHORT_PASS", "MISSING_KEY", "MANAGED_KEY"]) expect((await s.call("describe_env", { key })).isError).toBe(false);
    expectTranscriptBlind(s);
  });

  it("carry 2: the project is re-read on every call (a value file created after the first call counts)", async () => {
    const s = await connect();
    const first = (await s.call("list_env")).json as { keys: Array<{ key: string; masked: { state: string } }> };
    expect(first.keys.find((k) => k.key === "MISSING_KEY")!.masked.state).toBe("unset");
    fs.writeFileSync(p(".env.local"), "MISSING_KEY=now-set-in-a-new-file\n");
    const second = (await s.call("list_env")).json as { keys: Array<{ key: string; masked: { state: string } }> };
    expect(second.keys.find((k) => k.key === "MISSING_KEY")!.masked.state).toBe("set");
    expect(((await s.call("describe_env", { key: "MISSING_KEY" })).json as { masked: { state: string } }).masked.state).toBe("set");
    expect(((await s.call("check_env")).json as { missingValue: string[] }).missingValue).toEqual([]);
  });

  it("an unknown key and an off-limits key return byte-identical error text", async () => {
    const s = await connect();
    const texts: string[] = [];
    for (const key of ["NO_SUCH_KEY", WITHHELD, "not a key", "__proto__", "constructor", ""]) {
      const r = await s.call("describe_env", { key });
      expect(r.isError).toBe(true);
      texts.push(r.text);
    }
    for (const keys of [["NO_SUCH_KEY"], [WITHHELD], ["MANAGED_KEY"], ["STRIPE_KEY", "NO_SUCH_KEY"], ["__proto__"]]) {
      const r = await s.call("request_value", { keys });
      expect(r.isError).toBe(true);
      texts.push(r.text);
    }
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toBe(MCP_TEXT.UNKNOWN_KEY);
    expectTranscriptBlind(s);
  });

  it("no varlock item error or validity message is surfaced for a sensitive key; a sensitive key's validity is always null", async () => {
    fs.writeFileSync(p(".env.schema"), `${SCHEMA}\n# A secret port\n# @sensitive\n# @type=port\nSECRET_PORT=\n`);
    fs.appendFileSync(p(".env"), "SECRET_PORT=notaport\n");
    const s = await connect();
    const out = (await s.call("list_env")).json as { keys: Array<{ key: string; valid: unknown; sensitive: boolean }> };
    for (const k of out.keys.filter((x) => x.sensitive)) expect(k.valid).toBeNull();
    const check = (await s.call("check_env")).json as { invalidValue: string[] };
    expect(check.invalidValue).not.toContain("SECRET_PORT");
    for (const raw of s.transcript) expect(raw).not.toMatch(/characters long|never redacted|notaport/);
  });
});

// ---------------------------------------------------------------------------------------------------
describe("check_env", () => {
  it("the same assertion for check_env", async () => {
    const s = await connect();
    const r = await s.call("check_env");
    expect(r.isError).toBe(false);
    const out = r.json as Record<string, unknown>;
    expect(out.missingValue).toEqual(["MISSING_KEY"]);
    expect(out.undeclaredInCode).toEqual(["UNDECLARED_IN_CODE"]);
    expect(out.shortSecrets).toEqual(["SHORT_PASS"]);
    expect(typeof out.complete).toBe("boolean");
    expect(JSON.stringify(out)).not.toMatch(/Run giraffe ui to fix values/); // CLI copy is never relayed
    expectTranscriptBlind(s);
  });

  it("unknown value-file decorators appear only as counts (or near-misses of listed keys), never token-shaped names", async () => {
    fs.writeFileSync(p(".env"), `${ENV}# @${"Tk9" + SENTINEL.slice(0, 12)}\nPORT2=1\n`);
    const s = await connect();
    const out = (await s.call("check_env")).json as { hiddenUnknownDecorators: number; unknownDecorators: string[] };
    expect(out.hiddenUnknownDecorators).toBeGreaterThanOrEqual(1);
    expect(out.unknownDecorators.join(" ")).not.toContain("Tk9");
    expectTranscriptBlind(s);
  });

  it("an odd value-file name (bidi override) is reported through its label and a count, never the raw name", async () => {
    fs.writeFileSync(p(".env.\u202Eevil"), "PORT=1\n");
    const s = await connect();
    const r = await s.call("check_env");
    expect(r.isError).toBe(false);
    const out = r.json as { oddValueFiles: number; cannotVerify: string[]; complete: boolean };
    expect(out.oddValueFiles).toBe(1);
    expect(out.complete).toBe(false);
    expect(out.cannotVerify.join("\n")).toContain("an unusually named value file");
    for (const raw of s.transcript) {
      expect(raw).not.toContain("\u202E");
      expect(raw).not.toContain("\\u202e");
      expect(raw.toLowerCase()).not.toContain("evil");
    }
  });

  it("gitignore warnings use labels (async check), never an environment-specific file name", async () => {
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(p(".gitignore"), ".env\n");
    fs.writeFileSync(p(".env.zqprodenv"), "PORT=1\n");
    const s = await connect();
    const out = (await s.call("check_env")).json as { gitignoreWarnings: string[] };
    expect(out.gitignoreWarnings).toEqual(["an environment-specific value file is not ignored by git: it may hold secrets and could be committed."]);
    for (const raw of s.transcript) expect(raw).not.toContain("zqprodenv");
  });
});

// ---------------------------------------------------------------------------------------------------
describe("propose_schema_change", () => {
  it("propose_schema_change set-sensitive false returns pending_user_approval and does not change the schema", async () => {
    const before = fs.readFileSync(p(".env.schema"));
    const s = await connect();
    const r = await s.call("propose_schema_change", { change: { kind: "set-sensitive", key: "STRIPE_KEY", sensitive: false } });
    expect(r.isError).toBe(false);
    const out = r.json as { status: string; id: string };
    expect(Object.keys(out).sort()).toEqual(["id", "status"]);
    expect(out.status).toBe("pending_user_approval");
    expect(out.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(fs.readFileSync(p(".env.schema")).equals(before)).toBe(true);
    expectTranscriptBlind(s);
  });

  it("a safe change is applied and returns only status and id", async () => {
    const s = await connect();
    const r = await s.call("propose_schema_change", { change: { kind: "set-description", key: "STRIPE_KEY", description: "The live Stripe key" } });
    expect(r.json).toEqual({ status: "applied", id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toContain("# The live Stripe key");
    expect(fs.readFileSync(p(".env")).toString()).toBe(ENV);
  });

  it("refusals use giraffe's MCP text, never the lower layer's message", async () => {
    const s = await connect();
    const cases: Array<[unknown, string]> = [
      [{ kind: "add", key: "1bad", description: "x" }, MCP_TEXT.change.INVALID_KEY!],
      [{ kind: "add", key: "NEW_KEY", description: "line\nbreak" }, MCP_TEXT.change.INVALID_TEXT!],
      [{ kind: "set-constraint", key: "PORT", decorator: "@sensitive=false" }, MCP_TEXT.change.INVALID_DECORATOR!],
      [{ kind: "remove", key: "NOPE" }, MCP_TEXT.change.KEY_MISSING!],
      [{ kind: "add", key: "PORT", description: "dup" }, MCP_TEXT.change.KEY_EXISTS!],
      [{ kind: "explode" }, MCP_TEXT.change.INVALID_INPUT!],
      ["not an object", MCP_TEXT.change.INVALID_INPUT!],
    ];
    for (const [change, text] of cases) {
      const r = await s.call("propose_schema_change", { change });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(text);
    }
    expectTranscriptBlind(s);
  });

  it("carry 4: an approved held rename that went STALE and a user-rejected one look identical to the AI", async () => {
    fs.writeFileSync(p(".env.schema"), `${SCHEMA}\n# Mode\n# @sensitive=false\nMODE=\n\n# Level\n# @sensitive=false\nLEVEL=\n`);
    const s = await connect();
    const a = (await s.call("propose_schema_change", { change: { kind: "rename", from: "MODE", to: "APP_MODE" } })).json as { id: string; status: string };
    const b = (await s.call("propose_schema_change", { change: { kind: "rename", from: "LEVEL", to: "APP_LEVEL" } })).json as { id: string; status: string };
    expect([a.status, b.status]).toEqual(["pending_user_approval", "pending_user_approval"]);
    const pr = () => findProject(dir);
    // the user rejects b; a becomes STALE (its key disappears by hand) and is then approved
    rejectPending(pr(), b.id, listPendingChanges(pr()).find((e) => e.id === b.id)!.hash);
    fs.writeFileSync(p(".env.schema"), fs.readFileSync(p(".env.schema"), "utf8").replace("# Mode\n# @sensitive=false\nMODE=\n", ""));
    expect(() => approvePending(pr(), a.id, listPendingChanges(pr()).find((e) => e.id === a.id)!.hash)).toThrow();
    const out = (await s.call("list_env")).json as { schemaChanges: Array<{ id: string; kind: string; status: string }> };
    const ofA = out.schemaChanges.find((c) => c.id === a.id)!;
    const ofB = out.schemaChanges.find((c) => c.id === b.id)!;
    expect(JSON.stringify({ ...ofA, id: "" })).toBe(JSON.stringify({ ...ofB, id: "" }));
    expect(ofA.status).toBe("decided_by_user");
    // and an approved (applied) held change reads the same
    const c = (await s.call("propose_schema_change", { change: { kind: "set-sensitive", key: "STRIPE_KEY", sensitive: false } })).json as { id: string };
    approvePending(pr(), c.id, listPendingChanges(pr()).find((e) => e.id === c.id)!.hash);
    const out2 = (await s.call("list_env")).json as { schemaChanges: Array<{ id: string; status: string }> };
    expect(out2.schemaChanges.find((x) => x.id === c.id)!.status).toBe("decided_by_user");
    expect(JSON.stringify(out2.schemaChanges)).not.toMatch(/STALE|USER_REJECTED|reason|rejected/);
  });
});

// ---------------------------------------------------------------------------------------------------
describe("request_value and await_value", () => {
  it("request_value returns only a requestId and the opener is called, with no URL anywhere in the output", async () => {
    const opened: string[] = [];
    const s = await connect({ ui: { ...quietUi(), opener: (u) => void opened.push(u) } });
    const r = await s.call("request_value", { keys: ["MISSING_KEY"] });
    expect(r.isError).toBe(false);
    expect(Object.keys(r.json as object)).toEqual(["requestId"]);
    expect((r.json as { requestId: string }).requestId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^file:\/\//);
    for (const raw of s.transcript) {
      expect(raw).not.toMatch(/https?:|file:|127\.0\.0\.1|localhost|code=|token/i);
    }
    expectTranscriptBlind(s);
  });

  it("await_value times out with \"not set\"", async () => {
    const s = await connect();
    const { requestId } = (await s.call("request_value", { keys: ["MISSING_KEY", "STRIPE_KEY"] })).json as { requestId: string };
    const r = await s.call("await_value", { requestId, timeoutSeconds: 0.2 });
    expect(r.isError).toBe(false);
    expect(r.json).toEqual({ MISSING_KEY: "not set", STRIPE_KEY: "not set" }); // fix round 1 I5: STRIPE_KEY already had a value
    expectTranscriptBlind(s);
  });

  it("await_value sees a value written by another process (giraffe set): it re-reads the project, not the browser state", async () => {
    const s = await connect({ pollMs: 20 });
    const { requestId } = (await s.call("request_value", { keys: ["MISSING_KEY"] })).json as { requestId: string };
    const pending = s.call("await_value", { requestId, timeoutSeconds: 5 });
    await new Promise((r) => setTimeout(r, 100));
    fs.appendFileSync(p(".env"), "MISSING_KEY=typed-by-the-user-in-a-terminal\n");
    const started = Date.now();
    const r = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.json).toEqual({ MISSING_KEY: "set" });
    expect(r.text).not.toContain("typed-by-the-user");
  });

  it("a key await_value finds set is marked set in the shared store (the browser stops asking; idle shutdown can resume)", async () => {
    const fake = fakeUi();
    const s = await connect({ startUi: fake.start });
    const { requestId } = (await s.call("request_value", { keys: ["MISSING_KEY"] })).json as { requestId: string };
    const store = fake.state.deps[0]!.requests!;
    expect(store.hasPending()).toBe(true);
    fs.appendFileSync(p(".env"), "MISSING_KEY=set-elsewhere\n");
    expect((await s.call("await_value", { requestId, timeoutSeconds: 1 })).json).toEqual({ MISSING_KEY: "set" });
    expect(store.hasPending()).toBe(false);
  });

  // fix round 1 I5 (deliberate change): an already-set key used to read "set" at once (file-based). It now reads "set"
  // only once the browser saved it during this request; it is still never marked from the file.
  it("a re-entry request for an ALREADY-set key stays open in the browser: await_value reads \"not set\" until a browser save, and never marks it", async () => {
    const fake = fakeUi();
    const s = await connect({ startUi: fake.start });
    const { requestId } = (await s.call("request_value", { keys: ["STRIPE_KEY", "MISSING_KEY"] })).json as { requestId: string };
    const store = fake.state.deps[0]!.requests!;
    expect((await s.call("await_value", { requestId, timeoutSeconds: 0.05 })).json).toEqual({ STRIPE_KEY: "not set", MISSING_KEY: "not set" });
    expect(store.openRequests()).toEqual([{ id: requestId, keys: ["STRIPE_KEY", "MISSING_KEY"], set: [] }]);
    fs.appendFileSync(p(".env"), "MISSING_KEY=now-set\n");
    await s.call("await_value", { requestId, timeoutSeconds: 0.05 });
    expect(store.openRequests()).toEqual([{ id: requestId, keys: ["STRIPE_KEY", "MISSING_KEY"], set: ["MISSING_KEY"] }]);
  });

  it("await_value: an unknown or malformed id and bad arguments get fixed text", async () => {
    const s = await connect();
    expect((await s.call("await_value", { requestId: "nope" })).text).toBe(MCP_TEXT.UNKNOWN_REQUEST);
    await s.call("request_value", { keys: ["MISSING_KEY"] });
    expect((await s.call("await_value", { requestId: "AAAAAAAAAAAAAAAAAAAAAA" })).text).toBe(MCP_TEXT.UNKNOWN_REQUEST);
    for (const args of [{}, { requestId: 5 }, { requestId: "x", timeoutSeconds: -1 }, { requestId: "x", timeoutSeconds: "10" }, { requestId: "x", timeoutSeconds: Number.MAX_VALUE }, { requestId: "x", extra: 1 }]) {
      const r = await s.call("await_value", args);
      expect(r.isError).toBe(true);
      expect([MCP_TEXT.INVALID_ARGUMENTS, MCP_TEXT.UNKNOWN_REQUEST]).toContain(r.text);
    }
  });

  it("checks requested keys against a FRESH listEnv before creating a request (a key removed from the schema is refused)", async () => {
    const fake = fakeUi();
    const s = await connect({ startUi: fake.start });
    expect((await s.call("request_value", { keys: ["MISSING_KEY"] })).isError).toBe(false);
    const store = fake.state.deps[0]!.requests!;
    expect(store.openRequests()).toHaveLength(1);
    fs.writeFileSync(p(".env.schema"), SCHEMA.replace("# Not set yet\n# @sensitive\n# @required\nMISSING_KEY=\n", ""));
    const r = await s.call("request_value", { keys: ["MISSING_KEY"] });
    expect(r.text).toBe(MCP_TEXT.UNKNOWN_KEY);
    for (const keys of [["NO_SUCH_KEY"], [WITHHELD], ["MANAGED_KEY"]]) await s.call("request_value", { keys });
    expect(store.openRequests()).toHaveLength(1); // nothing was created for a refused key
  });

  it("when the browser cannot be opened: the requestId plus fixed text naming giraffe ui, never a URL", async () => {
    const fake = fakeUi(false);
    const s = await connect({ startUi: fake.start });
    const r = await s.call("request_value", { keys: ["MISSING_KEY"] });
    expect(r.isError).toBe(false);
    const out = r.json as { requestId: string; note: string };
    expect(out.note).toBe(MCP_TEXT.BROWSER_UNAVAILABLE);
    expect(out.note).toContain("giraffe ui");
    expect(r.text).not.toMatch(/https?:|file:|code=/);
  });
});

/** A fake UI handle: counts opens, can be closed like the idle shutdown does. */
function fakeUi(openResult = true) {
  const state = { starts: 0, opens: [] as number[], handles: [] as Array<UiHandle & { kill: () => void }>, deps: [] as UiDeps[] };
  const start = async (_project: Project, deps: UiDeps): Promise<UiHandle> => {
    state.starts++;
    state.deps.push(deps);
    let closed = false;
    const h = {
      open: () => (closed ? false : (state.opens.push(state.starts), openResult)),
      printableUrl: () => null,
      close: async () => {
        if (!closed) {
          closed = true;
          deps.onClose?.();
        }
      },
      isOpen: () => !closed,
      kill: () => void h.close(),
    };
    state.handles.push(h);
    return h;
  };
  return { ...state, state, start };
}

describe("open() policy (Task 12 carry): no tab per call", () => {
  it("reuses a tab opened recently for the same keys, coalesces new keys into one deferred open, reopens after the window", async () => {
    let t = 1_000_000;
    const timers: Array<{ at: number; fn: () => void }> = [];
    const fake = fakeUi();
    const s = await connect({
      startUi: fake.start,
      now: () => t,
      setTimer: (fn, ms) => {
        const entry = { at: t + ms, fn };
        timers.push(entry);
        return () => void timers.splice(timers.indexOf(entry), 1);
      },
    });
    await s.call("request_value", { keys: ["MISSING_KEY"] });
    expect(fake.state.opens).toHaveLength(1);
    t += 1_000;
    await s.call("request_value", { keys: ["MISSING_KEY"] }); // same key, shown a second ago: reuse
    expect(fake.state.opens).toHaveLength(1);
    expect(timers).toHaveLength(0);
    t += 1_000;
    await s.call("request_value", { keys: ["STRIPE_KEY"] }); // a new key, inside the minimum gap: deferred
    t += 1_000;
    await s.call("request_value", { keys: ["PORT"] }); // coalesced into the same deferred open
    expect(fake.state.opens).toHaveLength(1);
    expect(timers).toHaveLength(1);
    t = timers[0]!.at;
    timers.shift()!.fn();
    expect(fake.state.opens).toHaveLength(2);
    t += OPEN_REUSE_MS + 1;
    await s.call("request_value", { keys: ["MISSING_KEY"] }); // the reuse window has passed: a fresh tab
    expect(fake.state.opens).toHaveLength(3);
    expect(OPEN_MIN_GAP_MS).toBeLessThan(OPEN_REUSE_MS);
    expect(fake.state.deps[0]!.isTTY!()).toBe(false);
  });

  it("onClose drops the cached handle: after an idle shutdown the next request_value starts the UI again and opens", async () => {
    let t = 5_000_000;
    const fake = fakeUi();
    const s = await connect({ startUi: fake.start, now: () => t, setTimer: () => () => {} });
    await s.call("request_value", { keys: ["MISSING_KEY"] });
    expect(fake.state.starts).toBe(1);
    fake.state.handles[0]!.kill(); // what the 15-minute idle tick does
    t += 1_000; // well inside the reuse window: a dead tab must not count
    await s.call("request_value", { keys: ["MISSING_KEY"] });
    expect(fake.state.starts).toBe(2);
    expect(fake.state.opens).toEqual([1, 2]);
  });

  it("closing the MCP connection closes the UI server", async () => {
    const handles: UiHandle[] = [];
    const s = await connect({
      startUi: async (pr, d) => {
        const h = await startUi(pr, d);
        handles.push(h);
        return h;
      },
    });
    await s.call("request_value", { keys: ["MISSING_KEY"] });
    expect(handles[0]!.isOpen()).toBe(true);
    await s.client.close();
    await tryUntil(() => !handles[0]!.isOpen());
    expect(handles[0]!.isOpen()).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------
describe("no writes, no leaks", () => {
  it("no tool writes a value file", async () => {
    fs.writeFileSync(p(".env.local"), "PORT=9090\n");
    const files = [".env", ".env.local"];
    const before = files.map((f) => fs.readFileSync(p(f)));
    const s = await connect();
    await s.call("list_env");
    for (const key of ["STRIPE_KEY", "PORT", "NOPE"]) await s.call("describe_env", { key });
    await s.call("check_env");
    const changes: SchemaChange[] = [
      { kind: "add", key: "NEW_KEY", description: "A new key" },
      { kind: "set-description", key: "STRIPE_KEY", description: "Changed" },
      { kind: "set-sensitive", key: "STRIPE_KEY", sensitive: false },
      { kind: "set-constraint", key: "STRIPE_KEY", decorator: "@required" },
      { kind: "rename", from: "PORT", to: "APP_PORT" }, // PORT has lines in .env and .env.local: held, never renamed by MCP
      { kind: "rename", from: "STRIPE_KEY", to: "STRIPE_SECRET" },
      { kind: "remove", key: "SHORT_PASS" },
    ];
    for (const change of changes) await s.call("propose_schema_change", { change });
    const { requestId } = (await s.call("request_value", { keys: ["MISSING_KEY"] })).json as { requestId: string };
    await s.call("await_value", { requestId, timeoutSeconds: 0.05 });
    for (const [i, f] of files.entries()) expect(fs.readFileSync(p(f)).equals(before[i]!), f).toBe(true);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith(".env") && n !== ".env.schema").sort()).toEqual([".env", ".env.local"]);
    expectTranscriptBlind(s);
  });

  it("no output contains any hash, fingerprint or digest of a value", async () => {
    const s = await connect();
    await s.call("list_env");
    await s.call("describe_env", { key: "STRIPE_KEY" });
    await s.call("check_env");
    const digests: string[] = [];
    for (const v of [SENTINEL, SHORT_SECRET, "8080"]) {
      for (const alg of ["sha256", "sha1", "md5", "sha512"]) {
        const d = createHash(alg).update(v).digest();
        digests.push(d.toString("hex"), d.toString("base64"), d.toString("base64url"), d.toString("hex").slice(0, 6), d.toString("hex").slice(0, 8));
      }
    }
    for (const raw of s.transcript) {
      for (const d of digests) expect(raw).not.toContain(d);
      expect(raw).not.toMatch(/[0-9a-f]{16,}/i); // no hex digest-looking run at all (ids are dashed UUIDs)
    }
  });

  it("no success message from any tool contains a value", async () => {
    const s = await connect();
    const results = [
      await s.call("list_env"),
      await s.call("describe_env", { key: "STRIPE_KEY" }),
      await s.call("describe_env", { key: "SHORT_PASS" }),
      await s.call("check_env"),
      await s.call("propose_schema_change", { change: { kind: "set-description", key: "STRIPE_KEY", description: "New text" } }),
      await s.call("request_value", { keys: ["STRIPE_KEY", "SHORT_PASS"] }),
    ];
    const { requestId } = results.at(-1)!.json as { requestId: string };
    results.push(await s.call("await_value", { requestId, timeoutSeconds: 0 }));
    for (const r of results) {
      expect(r.isError).toBe(false);
      expect(r.text).not.toContain(SENTINEL);
      expect(r.text).not.toContain(SHORT_SECRET);
      expect(r.text).not.toContain("STRIPE_KEY=");
    }
    expect(results.at(-1)!.json).toEqual({ STRIPE_KEY: "not set", SHORT_PASS: "not set" }); // I5: both already had values
  });

  it("a lower-layer error (for example a write failure) reaches the model only as a fixed message", async () => {
    const leaky = () => {
      throw Object.assign(new Error(`EIO: write failed at ${dir}/.env.schema near ${SENTINEL}`), { found: SENTINEL });
    };
    const s = await connect({ core: { submitAiChange: leaky, listEnvWithNotes: leaky } });
    const r1 = await s.call("propose_schema_change", { change: { kind: "remove", key: "PORT" } });
    expect(r1).toMatchObject({ isError: true, text: MCP_TEXT.FAILED });
    for (const [name, args] of [["list_env", {}], ["describe_env", { key: "PORT" }], ["request_value", { keys: ["PORT"] }]] as const) {
      expect(await s.call(name, args)).toMatchObject({ isError: true, text: MCP_TEXT.FAILED });
    }
    expectTranscriptBlind(s);
  });

  it.skipIf(process.getuid?.() === 0)("a real write failure (read-only project directory) and an unreadable schema give fixed text on every tool", async () => {
    const s = await connect();
    fs.chmodSync(dir, 0o500);
    const r = await s.call("propose_schema_change", { change: { kind: "add", key: "NEW_KEY", description: "x" } });
    expect(r.isError).toBe(true);
    expect(Object.values(MCP_TEXT).filter((v) => typeof v === "string")).toContain(r.text);
    fs.chmodSync(dir, 0o700);
    fs.chmodSync(p(".env.schema"), 0o000);
    for (const [name, args] of [["list_env", {}], ["describe_env", { key: "PORT" }], ["request_value", { keys: ["PORT"] }]] as const) {
      const e = await s.call(name, args);
      expect(e.isError, name).toBe(true);
      expect([MCP_TEXT.FAILED, MCP_TEXT.NO_PROJECT]).toContain(e.text);
    }
    // check_env reports it as a check it could not complete (fixed core text), not as a failure
    const c = await s.call("check_env");
    expect(c.json).toMatchObject({ complete: false, cannotVerify: ["the schema could not be read or parsed"] });
    fs.chmodSync(p(".env.schema"), 0o600);
    fs.rmSync(p(".env.schema"));
    expect((await s.call("list_env")).text).toBe(MCP_TEXT.NO_PROJECT);
    expectTranscriptBlind(s);
  });

  it("every error path is blind: unknown tool, bad arguments, unknown key, unknown request", async () => {
    const s = await connect();
    const r = (await s.client.callTool({ name: "reveal_value", arguments: { key: "STRIPE_KEY" } })) as { content: Array<{ text: string }>; isError?: boolean };
    s.transcript.push(JSON.stringify(r));
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe(MCP_TEXT.UNKNOWN_TOOL);
    for (const [name, args] of [
      ["describe_env", { key: SENTINEL }],
      ["describe_env", { key: 1 }],
      ["describe_env", { key: "STRIPE_KEY", value: SENTINEL }],
      ["list_env", { extra: true }],
      ["request_value", { keys: [SENTINEL] }],
      ["request_value", { keys: "STRIPE_KEY" }],
      ["request_value", { keys: [] }],
      ["await_value", { requestId: SENTINEL }],
      ["propose_schema_change", { change: { kind: "add", key: SENTINEL, description: SENTINEL } }],
      ["propose_schema_change", {}],
    ] as const) {
      const e = await s.call(name, args as Record<string, unknown>);
      expect(e.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    // the AI's own input is never echoed back either
    for (const raw of s.transcript) expect(raw).not.toContain(SENTINEL.slice(0, 8));
    expectTranscriptBlind(s);
  });

  it("the final gate: a lower layer returning a secret in any field is withheld with fixed text", async () => {
    const s = await connect({ core: { submitAiChange: () => ({ status: "applied", id: SENTINEL }) } });
    const r = await s.call("propose_schema_change", { change: { kind: "remove", key: "PORT" } });
    expect(r).toMatchObject({ isError: true, text: MCP_TEXT.UNSAFE_OUTPUT });
    expectTranscriptBlind(s);
  });

  // Task 14 fix round 1 (deliberate change): key names are exempt BY POSITION (KeyName), no longer by string equality,
  // and a secret equal to a key name stays registered (it used to be dropped from the list).
  it("a value equal to a key name does not mangle that key name (key names are exempt by position)", async () => {
    // SHORT_PASS's value IS the key name STRIPE_KEY (10 code points); MISSING_KEY's value is a substring of it
    fs.writeFileSync(p(".env"), `${ENV}MISSING_KEY=STRIPE_KE\n`.replace("SHORT_PASS=hunter2hunter", "SHORT_PASS=STRIPE_KEY"));
    const s = await connect();
    const r = await s.call("list_env");
    expect(r.isError).toBe(false);
    const out = r.json as { keys: Array<{ key: string }> };
    expect(out.keys.map((k) => k.key)).toEqual(expect.arrayContaining(["PORT", "STRIPE_KEY", "SHORT_PASS", "MISSING_KEY"]));
    expect((await s.call("describe_env", { key: "STRIPE_KEY" })).isError).toBe(false);
    expect((await s.call("check_env")).isError).toBe(false);
    const requestId = ((await s.call("request_value", { keys: ["STRIPE_KEY"] })).json as { requestId: string }).requestId;
    // STRIPE_KEY already had a value: "set" only after a browser save in this request (I5)
    expect((await s.call("await_value", { requestId, timeoutSeconds: 0 })).json).toEqual({ STRIPE_KEY: "not set" });
    // the secret that equals a key name is still registered: value-derived text holding it is rejected
    expect(() => toModelSafe({ full: new ValueDerived("x STRIPE_KEY") }, makeSecretGuard(collectSecrets(findProject(dir))))).toThrow(UnsafeOutputError);
  });
});

// ---------------------------------------------------------------------------------------------------
// Controller ruling on concern 1 (Option A): text read verbatim from .env.schema or a code path is NEVER redacted or
// checked. The AI can write it (propose_schema_change, its shell) and can read .env.schema directly, so redacting it
// would only be a guessing oracle (a right guess came back "[redacted]", a wrong one verbatim). Everything derived from
// values or lower layers is still filtered.
describe("schema and code-path text round-trips unredacted; value-derived text is still filtered", () => {
  it("a description holding a guess of a short secret comes back verbatim, right guess or wrong (no oracle)", async () => {
    const s = await connect();
    const description = `maybe ${SHORT_SECRET} or wrongguess1`;
    const r = await s.call("propose_schema_change", { change: { kind: "set-description", key: "SHORT_PASS", description } });
    expect((r.json as { status: string }).status).toBe("applied");
    const out = (await s.call("list_env")).json as { keys: Array<{ key: string; description: string }> };
    expect(out.keys.find((k) => k.key === "SHORT_PASS")!.description).toBe(description);
    expect(((await s.call("describe_env", { key: "SHORT_PASS" })).json as { description: string }).description).toBe(description);
  });

  it("a description, a type and a code path holding a long secret round-trip verbatim (not withheld, not redacted)", async () => {
    fs.writeFileSync(p(".env.schema"), `${SCHEMA}\n# Mirrors ${SENTINEL} for docs\n# @sensitive=false\n# @type=${SHORT_SECRET}\nDOC_KEY=\n`);
    fs.writeFileSync(p(`src/${SHORT_SECRET}.ts`), "process.env.DOC_KEY;\n");
    const s = await connect();
    const list = await s.call("list_env");
    expect(list.isError).toBe(false);
    const doc = (list.json as { keys: Array<{ key: string; description: string; type: string }> }).keys.find((k) => k.key === "DOC_KEY")!;
    expect(doc.description).toBe(`Mirrors ${SENTINEL} for docs`);
    expect(doc.type).toBe(SHORT_SECRET); // a custom type name that equals a secret: shown as written
    const d = await s.call("describe_env", { key: "DOC_KEY" });
    expect(d.isError).toBe(false);
    expect((d.json as { usedIn: string[] }).usedIn).toEqual([`src/${SHORT_SECRET}.ts`]);
  });

  // Task 14 fix round 1 (deliberate change): a NON-sensitive value holding a registered secret used to come back with
  // the secret replaced by "[redacted]" (a partial value, and an oracle). It is now withheld WHOLE: {state:"set"} only.
  it("a value-derived field is still filtered: a NON-sensitive value holding a secret is withheld whole, and the final gate still rejects", async () => {
    fs.writeFileSync(p(".env.schema"), `${SCHEMA}\n# A public URL\n# @sensitive=false\nPUBLIC_URL=\n`);
    fs.appendFileSync(p(".env"), `PUBLIC_URL=https://example.test/${SENTINEL}\n`);
    const s = await connect();
    const out = (await s.call("list_env")).json as { keys: Array<{ key: string; masked: { full?: string } }> };
    expect(out.keys.find((k) => k.key === "PUBLIC_URL")!.masked).toEqual({ state: "set" });
    expectTranscriptBlind(s);
    const g = await connect({ core: { submitAiChange: () => ({ status: "applied", id: SENTINEL }) } });
    expect(await g.call("propose_schema_change", { change: { kind: "remove", key: "PORT" } })).toMatchObject({ isError: true, text: MCP_TEXT.UNSAFE_OUTPUT });
  });

  it("the Verbatim marker is positional: a value-derived string equal to a schema description is still checked", () => {
    const guard = makeSecretGuard([SENTINEL]);
    expect(toModelSafe({ d: new Verbatim(`x ${SENTINEL}`) }, guard)).toEqual({ d: `x ${SENTINEL}` });
    expect(() => toModelSafe({ d: new Verbatim(`x ${SENTINEL}`), full: new ValueDerived(`x ${SENTINEL}`) }, guard)).toThrow(UnsafeOutputError);
  });
});

// ---------------------------------------------------------------------------------------------------
describe("toModelSafe", () => {
  // Task 14 fix round 1: no name exemption and no redaction; values are checked by provenance (ValueDerived).
  const guard = makeSecretGuard([SENTINEL, "abc", "PORT_VALUE_SECRET", "MY_KEY_AS_SECRET"]);
  const vd = (t: string) => new ValueDerived(t);

  it("rejects any value-derived string containing a known secret of 8 or more code points, at any depth", () => {
    expect(() => toModelSafe({ a: [{ b: vd(`x${SENTINEL}y`) }] }, guard)).toThrow(UnsafeOutputError);
    expect(() => toModelSafe([vd("PORT_VALUE_SECRET")], guard)).toThrow(UnsafeOutputError);
    expect(() => toModelSafe({ [SENTINEL]: 1 }, guard)).not.toThrow(); // identifier-shaped property names are field or key names
    expect(() => toModelSafe({ [`${SENTINEL}-x`]: 1 }, guard)).toThrow(UnsafeOutputError); // anything else is not
  });

  it("ignores secrets under 8 code points; a key name in a key position is never checked; a raw string is never allowed", () => {
    expect(toModelSafe({ a: vd("abc and more") }, guard)).toEqual({ a: "abc and more" });
    expect(toModelSafe({ key: new KeyName("MY_KEY_AS_SECRET"), n: 3, b: true, z: null }, guard)).toEqual({ key: "MY_KEY_AS_SECRET", n: 3, b: true, z: null });
    expect(() => toModelSafe({ key: vd("MY_KEY_AS_SECRET") }, guard)).toThrow(UnsafeOutputError); // same text, value position
    expect(() => toModelSafe({ key: new KeyName("not a key") }, guard)).toThrow(UnsafeOutputError);
    expect(() => toModelSafe({ key: "MY_KEY" }, guard)).toThrow(UnsafeOutputError);
  });

  it("listEnv-backed guard: secrets come from every value file", () => {
    const g = makeSecretGuard(collectSecrets(findProject(dir)));
    expect(() => toModelSafe(vd(SENTINEL.slice(2)), g)).not.toThrow(); // a fragment is not the registered secret (documented limit)
    expect(() => toModelSafe(vd(SENTINEL), g)).toThrow(UnsafeOutputError);
  });

  it("documented limits: transformed forms are not caught (JSON-escaped, one PEM line, NFC/NFD, case)", () => {
    // These pass the gate on purpose: they are not registered forms. The output builders never produce them.
    const pem = "-----BEGIN KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf\n-----END KEY-----";
    const g = makeSecretGuard([pem, "caf\u00e9-secret-value"]);
    expect(() => toModelSafe(new ValueDerived("MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf"), g)).not.toThrow();
    expect(() => toModelSafe(new ValueDerived("cafe\u0301-secret-value"), g)).not.toThrow();
    expect(() => toModelSafe(new ValueDerived(SENTINEL.toLowerCase()), makeSecretGuard([SENTINEL]))).not.toThrow();
    expect(vi.isMockFunction(toModelSafe)).toBe(false);
  });
});
