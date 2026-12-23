// Task 14 fix round 3: the window INSIDE the one secure open. A hard link to a value file renamed over `.env.schema`
// before the open, then a regular file renamed over the name after it, leaves the opened inode at nlink 1 by the time
// of fstat. Driven deterministically through the test seam in secure-read.ts (no timing race decides pass or fail).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { writeExample } from "../../src/core/example.js";
import { guardedWrite, WriteGuardError } from "../../src/core/guarded-write.js";
import { findProject, NoSchemaError } from "../../src/core/project.js";
import { submitAiChange } from "../../src/core/schema-edit.js";
import { LinkedFileError, readRegularNoFollow, secureReadHooks } from "../../src/core/secure-read.js";
import { collectSecrets, listEnvWithNotes, readValues, ValueFileError } from "../../src/core/status.js";
import { MCP_TEXT, createGiraffeMcp } from "../../src/mcp/server.js";

const SECRET = "Zq8Xv2Lm9Tr4Wp7Ks3Nd6Hy1Bf5Gc0";
const SCHEMA = "# Stripe key\n# @sensitive\nSTRIPE_KEY=\n\n# Port\n# @sensitive=false\nPORT=\n";
const LOCAL = `# ${SECRET}\nPORT=${SECRET}\n`;
let dir: string;
const p = (n: string) => path.join(dir, n);

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-window-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
  fs.writeFileSync(p(".env"), "PORT=8080\n");
  fs.writeFileSync(p(".env.local"), LOCAL);
});
afterEach(() => {
  for (const k of Object.keys(secureReadHooks)) delete (secureReadHooks as Record<string, unknown>)[k];
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Step 1 of the race: a hard link to .env.local renamed over .env.schema (that inode now has 2 names). */
const linkOver = () => {
  fs.linkSync(p(".env.local"), p("tmp_h"));
  fs.renameSync(p("tmp_h"), p(".env.schema"));
};
/** Step 3: a regular file renamed over the name, so the value file's inode is back at 1 name. */
const regularOver = (text = SCHEMA) => {
  fs.writeFileSync(p("tmp_r"), text);
  fs.renameSync(p("tmp_r"), p(".env.schema"));
};
/** Arms the 4-step race for the NEXT secure read of .env.schema only. */
const armRace = () => {
  let armed = true;
  secureReadHooks.beforeOpen = (file) => {
    if (armed && path.basename(file) === ".env.schema") linkOver();
  };
  secureReadHooks.afterOpen = (file) => {
    if (armed && path.basename(file) === ".env.schema") {
      armed = false;
      regularOver();
    }
  };
};

describe("the primitive", () => {
  it("the 4-step hard-link race: the opened inode is .env.local's at nlink 1; refused, no bytes returned", () => {
    armRace();
    let got: unknown = "nothing";
    expect(() => (got = readRegularNoFollow(p(".env.schema")))).toThrow(LinkedFileError);
    expect(got).toBe("nothing");
    expect(fs.statSync(p(".env.local")).nlink).toBe(1); // the race really put the value file back at one name
  });

  it("the name changes after the read (a different file now): refused", () => {
    secureReadHooks.afterRead = () => regularOver(); // same bytes, a new inode at the name
    expect(() => readRegularNoFollow(p(".env.schema"))).toThrow(LinkedFileError);
  });

  it("a second name appears after the read (nlink 2 at the post-check): refused", () => {
    secureReadHooks.afterRead = () => fs.linkSync(p(".env.schema"), p("second"));
    expect(() => readRegularNoFollow(p(".env.schema"))).toThrow(LinkedFileError);
  });
});

describe("every reader, through the race", () => {
  it("listEnvWithNotes and readValues refuse with the fixed text; collectSecrets stays quiet; nothing holds the secret", () => {
    const project = findProject(dir);
    armRace();
    expect(() => listEnvWithNotes(project)).toThrow(NoSchemaError);
    armRace();
    expect(() => readValues(project)).toThrow(ValueFileError);
    armRace();
    expect(collectSecrets(project)).not.toContain(`# ${SECRET}`);
  });

  it("giraffe example (writeExample) never writes the value file's bytes into .env.example", () => {
    const project = findProject(dir);
    armRace();
    try {
      writeExample(project, { force: true });
    } catch {
      // refused: fine
    }
    if (fs.existsSync(p(".env.example"))) expect(fs.readFileSync(p(".env.example"), "utf8")).not.toContain(SECRET);
  });

  it("MCP list_env / describe_env / check_env: fixed text, the secret never reaches the model", async () => {
    const launch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-window-l-")));
    const mcp = createGiraffeMcp(dir, { ui: { opener: () => {}, launchDir: launch, schedule: () => () => {} } });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await mcp.server.connect(s);
    await client.connect(c);
    try {
      for (const [name, args] of [["list_env", {}], ["describe_env", { key: "PORT" }], ["check_env", {}]] as const) {
        regularOver();
        armRace();
        const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
        const text = r.content[0]!.text;
        expect(text, name).not.toContain(SECRET.slice(0, 8));
        if (name !== "check_env") expect(text, name).toBe(MCP_TEXT.NO_PROJECT);
      }
    } finally {
      await client.close();
      await mcp.close();
      fs.rmSync(launch, { recursive: true, force: true });
    }
  });
});

describe("snapshots are created only after the schema's identity is re-verified", () => {
  it("the name is replaced after every verified read: no snapshot directory is ever created, .env.local untouched", () => {
    const project = findProject(dir);
    let kept = 0;
    secureReadHooks.afterCheck = (file) => {
      if (path.basename(file) !== ".env.schema") return;
      // same bytes, new inode; every replaced file is kept, so a freed inode can never come back at the name (ext4)
      const text = fs.readFileSync(file, "utf8");
      fs.renameSync(file, p(`kept-${kept++}`));
      regularOver(text);
    };
    expect(() => submitAiChange(project, { kind: "add", key: "NEW_KEY", description: "probe", sensitive: true })).toThrow();
    expect(kept).toBeGreaterThan(0);
    expect(fs.existsSync(p(".giraffe/snapshots"))).toBe(false);
    expect(fs.readFileSync(p(".env.local"), "utf8")).toBe(LOCAL);
  });

  it("the race during propose: no snapshot directory, nothing written into .env.local", () => {
    const project = findProject(dir);
    armRace();
    try {
      submitAiChange(project, { kind: "add", key: "NEW_KEY", description: "probe", sensitive: true });
    } catch {
      // refused: fine
    }
    expect(fs.readFileSync(p(".env.local"), "utf8")).toBe(LOCAL);
    const snaps = p(".giraffe/snapshots");
    if (fs.existsSync(snaps)) for (const f of fs.readdirSync(snaps)) expect(fs.readFileSync(path.join(snaps, f), "utf8")).not.toContain(SECRET);
  });
});

describe("the write path (guardedWrite with an identity)", () => {
  const appendLine = (o: Uint8Array) => ({ bytes: new Uint8Array([...o, 0x0a]), span: { start: 7, oldLines: 0, newLines: 1 } });
  const idOf = () => {
    const r = readRegularNoFollow(p(".env.schema"));
    return { dev: r.dev, ino: r.ino };
  };

  it("a veto right before the rename is reported as is: no restore writes anything over what is at the name (R13)", () => {
    const identity = idOf();
    let reads = 0;
    secureReadHooks.afterCheck = () => {
      if (++reads === 2) regularOver("ATTACKER=1\n"); // after guardedWrite's last re-read, before the rename
    };
    let err: unknown;
    try {
      guardedWrite(p(".env.schema"), appendLine, { identity });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WriteGuardError);
    expect((err as WriteGuardError).code).toBe("CONCURRENT_MODIFICATION");
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe("ATTACKER=1\n"); // never "restored" with bytes giraffe read
  });

  it("stale check: the file replaced (new inode) after the read and before the write is refused; nothing written", () => {
    const identity = idOf();
    expect(() =>
      guardedWrite(
        p(".env.schema"),
        (o) => {
          regularOver(`${SCHEMA}# changed\n`);
          return appendLine(o);
        },
        { identity },
      ),
    ).toThrow(WriteGuardError);
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe(`${SCHEMA}# changed\n`);
  });

  it("stale check: the same file edited in place after the read is refused by the content compare; nothing written", () => {
    const identity = idOf();
    expect(() =>
      guardedWrite(
        p(".env.schema"),
        (o) => {
          fs.appendFileSync(p(".env.schema"), "# changed\n");
          return appendLine(o);
        },
        { identity },
      ),
    ).toThrow(WriteGuardError);
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe(`${SCHEMA}# changed\n`);
  });

  it("R4 boundary: a write aimed at .env.local with the schema's identity is refused; .env.local untouched", () => {
    const identity = idOf();
    expect(() => guardedWrite(p(".env.local"), appendLine, { identity })).toThrow(WriteGuardError);
    expect(fs.readFileSync(p(".env.local"), "utf8")).toBe(LOCAL);
  });
});

describe("R15: an unparseable schema is bounded (fixed text, names only, never read through a link)", () => {
  it("readValues fails closed with the schema's label; listEnvWithNotes gives a path-only error; collectSecrets registers nothing from the schema", () => {
    fs.writeFileSync(p(".env.schema"), `# @bad(\n${SECRET}=\n`);
    const project = findProject(dir);
    expect(() => readValues(project)).toThrow("Could not parse value file: .env.schema");
    expect(() => listEnvWithNotes(project)).toThrow(/^Failed to parse schema file: /);
    try {
      listEnvWithNotes(project);
    } catch (e) {
      expect((e as Error).message).not.toContain(SECRET);
    }
    expect(collectSecrets(project)).not.toContain(SECRET.slice(0, 20));
  });
});
