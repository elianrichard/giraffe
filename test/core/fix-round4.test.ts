// Task 14 fix round 4. Three places where a check and the use that relied on it were separate steps:
//  1. the schema LOCATION: project discovery took `.env.schema`'s realpath in a second syscall after its lstat, and
//     `giraffe example` read the schema at that realpath (project.schemaPath) instead of `<root>/.env.schema`;
//  2. Undo hashed the snapshot bytes from one read and wrote the bytes of a second, unhashed read;
//  3. the change-log append opened `changes.jsonl` for writing and checked it before the write, so the opened file could
//     be another file than the one checked.
// Every replacement is driven deterministically through the test seams (projectHooks, secureReadHooks, stateHooks), and
// every test asserts that its hook actually ran.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runCheck } from "../../src/core/check.js";
import { writeExampleReport } from "../../src/core/example.js";
import { findProject, NoSchemaError, PathNotAllowedError, projectAtRoot, projectHooks, resolveAllowedPath, type Project } from "../../src/core/project.js";
import { loadSchema } from "../../src/core/schema.js";
import {
  listPendingChanges,
  listUndoable,
  readChangeLog,
  SchemaChangeError,
  stateHooks,
  submitAiChange,
  undoChange,
} from "../../src/core/schema-edit.js";
import { secureReadHooks } from "../../src/core/secure-read.js";
import { listEnvWithNotes } from "../../src/core/status.js";
import { createGiraffeMcp, MCP_TEXT } from "../../src/mcp/server.js";
import { runExampleCommand } from "../../src/cli/example.js";

const SECRET = "Qm7Rt2Vx9Lp4Kw8Ns3Hd6Jy1Bc5Fg0";
const SCHEMA = "# Stripe key\n# @sensitive\nSTRIPE_KEY=\n\n# Port\n# @sensitive=false\nPORT=\n";
const LOCAL = `# ${SECRET}\nSTRIPE_KEY=${SECRET}\n`; // a comment and a SENSITIVE value (a non-sensitive PORT value is legitimately shown)
let dir: string;
const p = (n: string) => path.join(dir, n);

const clearHooks = (o: object) => {
  for (const k of Object.keys(o)) delete (o as Record<string, unknown>)[k];
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-r4-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
  fs.writeFileSync(p(".env"), "PORT=8080\n");
  fs.writeFileSync(p(".env.local"), LOCAL);
});
afterEach(() => {
  clearHooks(secureReadHooks);
  clearHooks(projectHooks);
  clearHooks(stateHooks);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Every file under the project except the value file itself: none may hold the value file's text. */
function filesHoldingSecret(): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile() && f !== p(".env.local") && fs.readFileSync(f, "utf8").includes(SECRET)) out.push(path.relative(dir, f));
    }
  };
  walk(dir);
  return out;
}
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return e instanceof SchemaChangeError ? e.code : `other:${(e as Error).name}`;
  }
  return "no error";
};
const localUnchanged = (ino: number) => {
  expect(fs.readFileSync(p(".env.local"), "utf8")).toBe(LOCAL);
  const st = fs.lstatSync(p(".env.local"));
  expect(st.ino).toBe(ino);
  expect(st.nlink).toBe(1);
};

// ---------------------------------------------------------------------------------------------
describe("1. the schema is read at <root>/.env.schema, never at project.schemaPath", () => {
  const forged = (): Project => ({ ...findProject(dir), schemaPath: p(".env.local") });

  it("writeExampleReport with schemaPath pointing at .env.local writes the schema's keys and descriptions only", () => {
    const r = writeExampleReport(forged(), { force: true });
    expect(r.result).toBe("written");
    const ex = fs.readFileSync(p(".env.example"), "utf8");
    expect(ex).not.toContain(SECRET);
    expect(ex).toContain("# Stripe key\nSTRIPE_KEY=");
    expect(filesHoldingSecret()).toEqual([]);
  });

  it("loadSchema(project) reads the schema, not the file at schemaPath", () => {
    const items = loadSchema(forged());
    expect(items.map((i) => i.key)).toEqual(["STRIPE_KEY", "PORT"]);
    expect(JSON.stringify(items)).not.toContain(SECRET);
  });

  it("runCheck and listEnvWithNotes ignore schemaPath (they already read <root>/.env.schema)", () => {
    expect(JSON.stringify(runCheck(forged(), { gitignore: false }))).not.toContain(SECRET);
    const listed = listEnvWithNotes(forged());
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect(listed.entries.map((e) => e.key).sort()).toEqual(["PORT", "STRIPE_KEY"]);
  });
});

describe("1. discovery: .env.schema replaced by a link between its lstat and its realpath", () => {
  /** Replace .env.schema with a symlink to .env.local inside the discovery window, once. Returns a fired counter. */
  const armMarkerSwap = () => {
    const fired = { n: 0 };
    projectHooks.markerBetween = () => {
      if (fired.n++ > 0) return;
      fs.symlinkSync(".env.local", p("tmp_l"));
      fs.renameSync(p("tmp_l"), p(".env.schema"));
    };
    return fired;
  };
  const restoreSchema = () => {
    fs.writeFileSync(p("tmp_r"), SCHEMA);
    fs.renameSync(p("tmp_r"), p(".env.schema"));
  };

  it("findProject and projectAtRoot refuse with the fixed text (the resolved path must be <root>/.env.schema)", () => {
    let fired = armMarkerSwap();
    let err: unknown;
    try {
      findProject(dir);
    } catch (e) {
      err = e;
    }
    expect(fired.n).toBe(1);
    expect(err).toBeInstanceOf(NoSchemaError);
    expect((err as NoSchemaError).refused).toBe(true);
    restoreSchema();
    fired = armMarkerSwap();
    expect(() => projectAtRoot(dir)).toThrow(NoSchemaError);
    expect(fired.n).toBe(1);
  });

  it("resolveAllowedPath(.env.schema) refuses under the same swap", () => {
    const project = findProject(dir);
    const fired = armMarkerSwap();
    expect(() => resolveAllowedPath(project, ".env.schema")).toThrow(PathNotAllowedError);
    expect(fired.n).toBe(1);
  });

  it("an unswapped project still reports schemaPath as <root>/.env.schema", () => {
    expect(findProject(dir).schemaPath).toBe(p(".env.schema"));
  });

  it("giraffe example (CLI) with the swap at discovery: the secret is never written, and the CLI prints fixed text", async () => {
    const fired = armMarkerSwap();
    const out: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => out.push(t) };
    const code = await runExampleCommand(dir, ["--force"], io);
    expect(fired.n).toBe(1);
    expect(code).toBe(1);
    expect(out).toEqual([new NoSchemaError(true).message]);
    expect(filesHoldingSecret()).toEqual([]);
  });

  it("MCP list_env with the swap at discovery: fixed text, the secret never reaches the model", async () => {
    const launch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-r4-l-")));
    const mcp = createGiraffeMcp(dir, { ui: { opener: () => {}, launchDir: launch, schedule: () => () => {} } });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await mcp.server.connect(s);
    await client.connect(c);
    try {
      const fired = armMarkerSwap();
      const r = (await client.callTool({ name: "list_env", arguments: {} })) as { content: Array<{ text: string }> };
      expect(fired.n).toBe(1);
      expect(r.content[0]!.text).toBe(MCP_TEXT.NO_PROJECT);
      expect(filesHoldingSecret()).toEqual([]);
    } finally {
      await client.close();
      await mcp.close();
      fs.rmSync(launch, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("2. Undo writes exactly the snapshot bytes it verified", () => {
  /** An applied AI change, its id and its undo hash. */
  const applied = () => {
    const project = findProject(dir);
    const r = submitAiChange(project, { kind: "add", key: "NEW_KEY", description: "new", sensitive: true });
    expect(r.status).toBe("applied");
    const hash = listUndoable(project).find((u) => u.id === r.id)!.hash;
    return { project, id: r.id, hash, snap: p(`.giraffe/snapshots/${r.id}.schema`) };
  };
  const replaceSnap = (snap: string, text: string) => {
    fs.writeFileSync(p("tmp_s"), text);
    fs.renameSync(p("tmp_s"), snap);
  };

  it("the snapshot replaced after the verified read: the bytes written are the verified ones", () => {
    const { project, id, hash, snap } = applied();
    let reads = 0;
    secureReadHooks.afterCheck = (f) => {
      if (f === snap && ++reads === 1) replaceSnap(snap, "ATTACKER=1\n");
    };
    undoChange(project, id, hash);
    expect(reads).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe(SCHEMA);
  });

  it("a hard-link race on the snapshot after the hashed read never writes the value file into the schema", () => {
    const { project, id, hash, snap } = applied();
    const ino = fs.lstatSync(p(".env.local")).ino;
    const original = fs.readFileSync(snap);
    let opens = 0;
    let raced = false;
    secureReadHooks.beforeOpen = (f) => {
      if (f === snap && ++opens === 2) {
        fs.linkSync(p(".env.local"), p("tmp_h"));
        fs.renameSync(p("tmp_h"), snap);
        raced = true;
      }
    };
    secureReadHooks.afterOpen = (f) => {
      if (f === snap && raced && opens === 2) replaceSnap(snap, original.toString("utf8"));
    };
    let code = "no error";
    try {
      undoChange(project, id, hash);
    } catch (e) {
      code = (e as SchemaChangeError).code;
    }
    expect(opens).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(p(".env.schema"), "utf8")).not.toContain(SECRET);
    expect(code).toBe("no error"); // one read: the verified buffer is the one restored
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe(SCHEMA);
    localUnchanged(ino);
    expect(filesHoldingSecret()).toEqual([]);
  });

  it("the hard-link race on the only snapshot read is refused as STATE_UNSAFE; nothing is written", () => {
    const { project, id, hash, snap } = applied();
    const ino = fs.lstatSync(p(".env.local")).ino;
    const original = fs.readFileSync(snap, "utf8");
    const schemaNow = fs.readFileSync(p(".env.schema"), "utf8");
    let fired = 0;
    secureReadHooks.beforeOpen = (f) => {
      if (f !== snap) return;
      fired++;
      fs.linkSync(p(".env.local"), p("tmp_h"));
      fs.renameSync(p("tmp_h"), snap);
    };
    secureReadHooks.afterOpen = (f) => {
      if (f === snap) replaceSnap(snap, original);
    };
    expect(codeOf(() => undoChange(project, id, hash))).toBe("STATE_UNSAFE");
    expect(fired).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe(schemaNow);
    localUnchanged(ino);
  });

  it("readChangeLog under the hard-link race on changes.jsonl: refused (STATE_UNSAFE), never the value file's lines", () => {
    const { project } = applied();
    const log = p(".giraffe/changes.jsonl");
    const original = fs.readFileSync(log, "utf8");
    let fired = 0;
    secureReadHooks.beforeOpen = (f) => {
      if (f !== log) return;
      fired++;
      fs.linkSync(p(".env.local"), p("tmp_h"));
      fs.renameSync(p("tmp_h"), log);
    };
    secureReadHooks.afterOpen = (f) => {
      if (f !== log) return;
      fs.writeFileSync(p("tmp_s"), original);
      fs.renameSync(p("tmp_s"), log);
    };
    expect(codeOf(() => readChangeLog(project))).toBe("STATE_UNSAFE");
    expect(fired).toBe(3); // raced on every one of the bounded verified reads
  });
});

// ---------------------------------------------------------------------------------------------
describe("3. the change log is never written through a file the name was swapped to", () => {
  const log = () => p(".giraffe/changes.jsonl");
  /** One applied change so the log exists; returns its text. */
  const seed = () => {
    const project = findProject(dir);
    expect(submitAiChange(project, { kind: "add", key: "FIRST_KEY", description: "first", sensitive: true }).status).toBe("applied");
    return { project, before: fs.readFileSync(log(), "utf8") };
  };
  const linkLocalOverLog = () => {
    fs.linkSync(p(".env.local"), p("tmp_h"));
    fs.renameSync(p("tmp_h"), log());
  };

  it("hard link over the log before the write, a regular file back over it before the commit: .env.local untouched", () => {
    const { project, before } = seed();
    const ino = fs.lstatSync(p(".env.local")).ino;
    const fired = { write: 0, commit: 0 };
    stateHooks.beforeLogWrite = () => {
      fired.write++;
      linkLocalOverLog();
    };
    stateHooks.beforeLogCommit = () => {
      fired.commit++;
      fs.writeFileSync(p("tmp_r"), before);
      fs.renameSync(p("tmp_r"), log());
    };
    try {
      submitAiChange(project, { kind: "add", key: "SECOND_KEY", description: "described by the assistant", sensitive: true });
    } catch {
      // a refusal is acceptable; a write into .env.local is not
    }
    expect(fired).toEqual({ write: 1, commit: 1 });
    localUnchanged(ino);
    expect(filesHoldingSecret()).toEqual([]);
  });

  it("the log name is a hard link to .env.local at write time: the link is replaced, .env.local is never written", () => {
    const { project } = seed();
    const ino = fs.lstatSync(p(".env.local")).ino;
    let fired = 0;
    stateHooks.beforeLogWrite = () => {
      fired++;
      linkLocalOverLog();
    };
    try {
      submitAiChange(project, { kind: "add", key: "SECOND_KEY", description: "described by the assistant", sensitive: true });
    } catch {
      // a refusal is acceptable
    }
    expect(fired).toBe(1);
    localUnchanged(ino);
  });

  it("the log read inside the append under the hard-link race: refused; the value file's text never enters the log", () => {
    const { project, before } = seed();
    const ino = fs.lstatSync(p(".env.local")).ino;
    let fired = 0;
    let armed = false;
    secureReadHooks.beforeOpen = (f) => {
      if (f !== log() || !armed) return;
      fired++;
      linkLocalOverLog();
    };
    secureReadHooks.afterOpen = (f) => {
      if (f !== log() || !armed) return;
      fs.writeFileSync(p("tmp_r"), before);
      fs.renameSync(p("tmp_r"), log());
    };
    // armed once the schema has been read, so only the append's read of the log is raced
    secureReadHooks.afterCheck = (f) => {
      if (path.basename(f) === ".env.schema") armed = true;
    };
    try {
      submitAiChange(project, { kind: "add", key: "SECOND_KEY", description: "second", sensitive: true });
    } catch {
      // refused: fine
    }
    expect(fired).toBeGreaterThanOrEqual(1);
    localUnchanged(ino);
    expect(filesHoldingSecret()).toEqual([]);
  });

  it("the log keeps its format: earlier lines first, one JSON line appended, mode 0600", () => {
    const { project, before } = seed();
    submitAiChange(project, { kind: "add", key: "SECOND_KEY", description: "second", sensitive: true });
    const after = fs.readFileSync(log(), "utf8");
    expect(after.startsWith(before)).toBe(true);
    const added = after.slice(before.length).split("\n").filter((l) => l !== "");
    expect(added).toHaveLength(1);
    expect(JSON.parse(added[0]!).change.key).toBe("SECOND_KEY");
    expect(fs.statSync(log()).mode & 0o777).toBe(0o600);
    expect(readChangeLog(project).map((e) => (e.change as { key: string }).key)).toEqual(["FIRST_KEY", "SECOND_KEY"]);
  });
});

describe("round 4: lock and log details", () => {
  it("every append holds .giraffe/lock, including the log entry for a rejected AI input (outside submit's own lock)", () => {
    const project = findProject(dir);
    const held: boolean[] = [];
    stateHooks.beforeLogWrite = () => held.push(fs.existsSync(p(".giraffe/lock")));
    expect(() => submitAiChange(project, { kind: "add", key: "bad key", description: "x" } as never)).toThrow(SchemaChangeError);
    expect(submitAiChange(project, { kind: "add", key: "GOOD_KEY", description: "x", sensitive: true }).status).toBe("applied");
    expect(held).toEqual([true, true]);
    expect(readChangeLog(project).map((e) => e.status)).toEqual(["rejected", "applied"]);
  });

  it("a lock removed by its holder between the read and the post-read check is an unlock, not STATE_UNSAFE", () => {
    const project = findProject(dir);
    fs.mkdirSync(p(".giraffe"), { mode: 0o700 });
    fs.writeFileSync(p(".giraffe/lock"), `${process.pid} ${Date.now()} other`, { mode: 0o600 });
    let fired = 0;
    secureReadHooks.afterRead = (f) => {
      if (f === p(".giraffe/lock") && fired++ === 0) fs.rmSync(f); // the other holder releases
    };
    expect(submitAiChange(project, { kind: "add", key: "NEW_KEY", description: "x", sensitive: true }).status).toBe("applied");
    expect(fired).toBeGreaterThanOrEqual(1);
  });

  it("a log whose last line was torn (no newline) does not swallow the next entry", () => {
    const project = findProject(dir);
    submitAiChange(project, { kind: "add", key: "FIRST_KEY", description: "x", sensitive: true });
    fs.appendFileSync(p(".giraffe/changes.jsonl"), '{"id":"torn');
    submitAiChange(project, { kind: "add", key: "SECOND_KEY", description: "x", sensitive: true });
    expect(readChangeLog(project).map((e) => (e.change as { key: string }).key)).toEqual(["FIRST_KEY", "SECOND_KEY"]);
  });

  it("the test seams have no prototype (an inherited property can never act as a hook)", () => {
    for (const o of [secureReadHooks, projectHooks, stateHooks]) expect(Object.getPrototypeOf(o)).toBeNull();
  });
});

describe("round 4: lock-free readers and an ordinary concurrent rename of a state file", () => {
  /** Replace `file` by rename with `text` (what writePending and appendLog do under the lock in another process). */
  const renameOver = (file: string, text: string) => {
    fs.writeFileSync(p("tmp_c"), text);
    fs.renameSync(p("tmp_c"), file);
  };

  it("readChangeLog: the log replaced by an append between the read and the post-check is read again, not STATE_UNSAFE", () => {
    const project = findProject(dir);
    submitAiChange(project, { kind: "add", key: "FIRST_KEY", description: "x", sensitive: true });
    const log = p(".giraffe/changes.jsonl");
    const text = fs.readFileSync(log, "utf8");
    const extra = text.replace(/"FIRST_KEY"/, '"OTHER_KEY"');
    let fired = 0;
    secureReadHooks.afterRead = (f) => {
      if (f === log && fired++ === 0) renameOver(log, text + extra);
    };
    expect(readChangeLog(project).map((e) => (e.change as { key: string }).key)).toEqual(["FIRST_KEY", "OTHER_KEY"]);
    expect(fired).toBe(2);
  });

  it("listPendingChanges: pending.json replaced by rename between the read and the post-check is read again", () => {
    const project = findProject(dir);
    expect(submitAiChange(project, { kind: "set-sensitive", key: "STRIPE_KEY", sensitive: false }).status).toBe("pending");
    const pending = p(".giraffe/pending.json");
    const text = fs.readFileSync(pending, "utf8");
    let fired = 0;
    secureReadHooks.afterRead = (f) => {
      if (f === pending && fired++ === 0) renameOver(pending, text);
    };
    expect(listPendingChanges(project)).toHaveLength(1);
    expect(fired).toBe(2);
  });

  it("a name that keeps changing under every read is refused after a bounded number of attempts", () => {
    const project = findProject(dir);
    submitAiChange(project, { kind: "add", key: "FIRST_KEY", description: "x", sensitive: true });
    const log = p(".giraffe/changes.jsonl");
    const text = fs.readFileSync(log, "utf8");
    let fired = 0;
    secureReadHooks.afterRead = (f) => {
      if (f !== log) return;
      fired++;
      renameOver(log, text);
    };
    expect(codeOf(() => readChangeLog(project))).toBe("STATE_UNSAFE");
    expect(fired).toBe(3);
  });
});
