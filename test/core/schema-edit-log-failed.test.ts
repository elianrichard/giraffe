// Final review B1: a change that WAS made is never reported as "nothing was changed".
//  - an unreadable change log is found before anything is written (STATE_UNSAFE, and the schema really is untouched);
//  - once the effect landed, any failure to record it is LOG_FAILED ("the change itself may have been made");
//  - an approved change that landed never stays in the pending list, and a failure to remove it there is LOG_FAILED;
//  - a log failure never hides INCONSISTENT.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProject, type Project } from "../../src/core/project.js";
import {
  SchemaChangeError,
  approvePending,
  listPendingChanges,
  listUndoable,
  readChangeLog,
  rejectPending,
  stateHooks,
  submitAiChange,
  undoChange,
  withStateLock,
} from "../../src/core/schema-edit.js";
import { secureReadHooks } from "../../src/core/secure-read.js";

// Failure injection for atomicWriteFile (same pattern as schema-edit.test.ts; every argument is passed on).
const hook = vi.hoisted(() => ({ next: [] as Array<(() => void) | null> }));
vi.mock("../../src/core/atomic-write.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/atomic-write.js")>();
  return {
    ...actual,
    atomicWriteFile: (...a: Parameters<typeof actual.atomicWriteFile>) => {
      const h = hook.next.shift();
      if (h) return h();
      return actual.atomicWriteFile(...a);
    },
  };
});
const failBefore = () => {
  throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
};

const SCHEMA = "# @defaultSensitive=false\n\n# Port\n# @sensitive=false\nPORT=3000\n\n# API key\n# @sensitive\nAPI_KEY=\n\n# DB\n# @sensitive\nDB_PASS=\n";
const PERMS = process.platform === "win32" || process.getuid?.() === 0; // file modes do not stop reads here
let dir: string;
let project: Project;
const p = (n: string) => path.join(dir, n);
const log = () => p(".giraffe/changes.jsonl");
const schema = () => fs.readFileSync(p(".env.schema"), "utf8");
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return e instanceof SchemaChangeError ? e.code : `other:${(e as Error).name}`;
  }
  return "no error";
};
const pendingHashOf = (id: string) => listPendingChanges(project).find((e) => e.id === id)!.hash;
const undoHashOf = (id: string) => listUndoable(project).find((e) => e.id === id)!.hash;
/** From now on, reading the log fails whenever `when()` holds. Returns how often it did. */
const failLogReads = (when: () => boolean) => {
  const n = { fired: 0 };
  secureReadHooks.beforeOpen = (f) => {
    if (f !== log() || !when()) return;
    n.fired++;
    throw Object.assign(new Error("EACCES: injected"), { code: "EACCES" });
  };
  return n;
};
const seed = () => expect(submitAiChange(project, { kind: "add", key: "SEEDED", description: "x", sensitive: true }).status).toBe("applied");
const holdOne = () => {
  const r = submitAiChange(project, { kind: "set-sensitive", key: "DB_PASS", sensitive: false });
  expect(r.status).toBe("pending");
  return r.id;
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-logfail-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
  project = findProject(dir);
});
afterEach(() => {
  for (const o of [secureReadHooks, stateHooks]) for (const k of Object.keys(o)) delete (o as Record<string, unknown>)[k];
  hook.next = [];
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("an unreadable change log is found before anything is written", () => {
  it.skipIf(PERMS)("mode 000: STATE_UNSAFE, the schema and the pending list are untouched, no snapshot, the lock is released", () => {
    seed();
    const id = holdOne();
    const hash = pendingHashOf(id);
    const before = schema();
    const snaps = fs.readdirSync(p(".giraffe/snapshots")).sort();
    const pending = fs.readFileSync(p(".giraffe/pending.json"), "utf8");
    fs.chmodSync(log(), 0o000);
    try {
      expect(codeOf(() => submitAiChange(project, { kind: "add", key: "NEW_KEY", description: "x", sensitive: true }))).toBe("STATE_UNSAFE");
      expect(codeOf(() => approvePending(project, id, hash))).toBe("STATE_UNSAFE");
      expect(codeOf(() => rejectPending(project, id, hash))).toBe("STATE_UNSAFE");
    } finally {
      fs.chmodSync(log(), 0o600);
    }
    expect(schema()).toBe(before);
    expect(fs.readFileSync(p(".giraffe/pending.json"), "utf8")).toBe(pending);
    expect(fs.readdirSync(p(".giraffe/snapshots")).sort()).toEqual(snaps);
    expect(fs.existsSync(p(".giraffe/lock"))).toBe(false);
  });

  it("the check runs under the lock and before the caller's work (any platform)", () => {
    seed();
    let lockHeld = false;
    const n = failLogReads(() => {
      lockHeld = fs.existsSync(p(".giraffe/lock"));
      return true;
    });
    let ran = false;
    const work = () => {
      ran = true;
    };
    expect(codeOf(() => withStateLock(project, work))).toBe("STATE_UNSAFE");
    expect({ ran, lockHeld, fired: n.fired }).toEqual({ ran: false, lockHeld: true, fired: 1 });
    expect(fs.existsSync(p(".giraffe/lock"))).toBe(false);
  });
});

describe("once the change landed, a failure to record it is LOG_FAILED", () => {
  it("an AI change: the log cannot be read after the schema write", () => {
    seed();
    const before = schema();
    const n = failLogReads(() => schema() !== before);
    expect(codeOf(() => submitAiChange(project, { kind: "add", key: "NEW_KEY", description: "x", sensitive: true }))).toBe("LOG_FAILED");
    expect(n.fired).toBe(1);
    expect(schema()).toContain("NEW_KEY=");
  });

  it("the log name becomes a folder after the schema write", () => {
    seed();
    const before = schema();
    let fired = 0;
    secureReadHooks.beforeOpen = (f) => {
      if (f === log() && schema() !== before && fired++ === 0) {
        fs.rmSync(log());
        fs.mkdirSync(log());
      }
    };
    expect(codeOf(() => submitAiChange(project, { kind: "add", key: "NEW_KEY", description: "x", sensitive: true }))).toBe("LOG_FAILED");
    expect(fired).toBe(1);
  });

  it("approve: the schema changed, so the entry is dropped and LOG_FAILED is reported", () => {
    const id = holdOne();
    const hash = pendingHashOf(id);
    const n = failLogReads(() => schema() !== SCHEMA);
    expect(codeOf(() => approvePending(project, id, hash))).toBe("LOG_FAILED");
    expect(n.fired).toBe(1);
    expect(schema()).not.toBe(SCHEMA);
    delete secureReadHooks.beforeOpen;
    expect(listPendingChanges(project)).toEqual([]);
  });

  const breakPending = () => {
    fs.rmSync(p(".giraffe/pending.json"));
    fs.mkdirSync(p(".giraffe/pending.json"));
  };

  it("approve: applied and logged, but the entry cannot be removed from the pending list: LOG_FAILED, never STATE_UNSAFE", () => {
    const id = holdOne();
    const hash = pendingHashOf(id);
    stateHooks.beforeLogCommit = breakPending;
    expect(codeOf(() => approvePending(project, id, hash))).toBe("LOG_FAILED");
    expect(schema()).not.toBe(SCHEMA);
    expect(readChangeLog(project).at(-1)).toMatchObject({ id, status: "applied" });
  });

  it("approve: neither the log nor the pending list can be written: LOG_FAILED", () => {
    const id = holdOne();
    const hash = pendingHashOf(id);
    const n = failLogReads(() => {
      if (schema() === SCHEMA) return false;
      breakPending();
      return true;
    });
    expect(codeOf(() => approvePending(project, id, hash))).toBe("LOG_FAILED");
    expect(n.fired).toBe(1);
  });

  it("approve: a failure BEFORE the write still keeps the entry pending", () => {
    const id = holdOne();
    hook.next = [failBefore];
    expect(codeOf(() => approvePending(project, id, pendingHashOf(id)))).toBe("GUARD");
    expect(schema()).toBe(SCHEMA);
    expect(listPendingChanges(project).map((e) => e.id)).toEqual([id]);
  });

  it("undo: the schema was restored but the log cannot be read", () => {
    const { id } = submitAiChange(project, { kind: "add", key: "NEW_KEY", description: "x", sensitive: true });
    const hash = undoHashOf(id);
    const n = failLogReads(() => schema() === SCHEMA);
    expect(codeOf(() => undoChange(project, id, hash))).toBe("LOG_FAILED");
    expect(n.fired).toBe(1);
    expect(schema()).toBe(SCHEMA);
  });
});

describe("a log failure never hides INCONSISTENT", () => {
  it("undo of a rename whose rollback fails, with an unreadable log", () => {
    fs.writeFileSync(p(".env"), "API_KEY=fake-value-one\n", { mode: 0o600 });
    fs.writeFileSync(p(".env.local"), "API_KEY=fake-value-two\n", { mode: 0o600 });
    project = findProject(dir);
    const { id, status } = submitAiChange(project, { kind: "rename", from: "API_KEY", to: "TOKEN" });
    expect(status).toBe("pending");
    approvePending(project, id, pendingHashOf(id));
    const hash = undoHashOf(id);
    hook.next = [null, failBefore, failBefore]; // .env lands, .env.local fails, rolling .env back fails
    const n = failLogReads(() => hook.next.length === 0);
    expect(codeOf(() => undoChange(project, id, hash))).toBe("INCONSISTENT");
    expect(n.fired).toBe(1);
  });
});
