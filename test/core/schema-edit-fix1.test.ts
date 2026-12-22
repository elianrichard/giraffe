// Task 13 fix round 1: lock staleness (minor 3), undo/reject bound to a hash (minor 5), approval hash covers the
// schema the user saw (minor 6).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  submitAiChange,
  undoChange,
  withStateLock,
} from "../../src/core/schema-edit.js";

const SCHEMA = "# @defaultSensitive=false\n\n# Port\n# @sensitive=false\nPORT=3000\n\n# API key\n# @sensitive\nAPI_KEY=\n\n# DB\n# @sensitive\nDB_PASS=\n";
let dir: string;
let project: Project;
const p = (n: string) => path.join(dir, n);
const schema = () => fs.readFileSync(p(".env.schema"), "utf8");
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof SchemaChangeError ? e.code : `other:${(e as Error).message}`;
  }
  return undefined;
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-sef1-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
  fs.writeFileSync(p(".env"), "API_KEY=sk_live_x\n", { mode: 0o600 });
  project = findProject(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const hold = () => {
  const r = submitAiChange(project, { kind: "set-sensitive", key: "DB_PASS", sensitive: false });
  expect(r.status).toBe("pending");
  return r.id;
};
const pendingHash = (id: string) => listPendingChanges(project).find((e) => e.id === id)!.hash;

describe("minor 6: the approval hash covers the schema the user saw", () => {
  it("a schema edited between display and approve is refused (CHANGED); nothing applied; still pending", () => {
    const id = hold();
    const seen = pendingHash(id);
    fs.appendFileSync(p(".env.schema"), "\n# Other\nOTHER=\n");
    const before = schema();
    expect(codeOf(() => approvePending(project, id, seen))).toBe("CHANGED");
    expect(schema()).toBe(before);
    expect(listPendingChanges(project).map((e) => e.id)).toEqual([id]);
    // a fresh look (new hash) approves
    approvePending(project, id, pendingHash(id));
    expect(schema()).toContain("# @sensitive=false\nDB_PASS=");
  });
});

describe("minor 5: reject and undo are bound to a hash", () => {
  it("rejectPending requires the displayed hash", () => {
    const id = hold();
    expect(codeOf(() => rejectPending(project, id, "0".repeat(64)))).toBe("CHANGED");
    expect(listPendingChanges(project)).toHaveLength(1);
    rejectPending(project, id, pendingHash(id));
    expect(listPendingChanges(project)).toEqual([]);
  });

  it("undo requires the hash of the displayed log entry and its snapshot digests; forged snapshots are refused", () => {
    const r = submitAiChange(project, { kind: "add", key: "NEW_SECRET", description: "x" });
    expect(r.status).toBe("applied");
    const undoable = listUndoable(project);
    expect(undoable.map((u) => u.id)).toEqual([r.id]);
    const h = undoable[0]!.hash;
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(codeOf(() => undoChange(project, r.id, "0".repeat(64)))).toBe("CHANGED");
    // forge the "before" snapshot: the displayed hash no longer matches
    const snaps = fs.readdirSync(p(".giraffe/snapshots")).filter((n) => n.startsWith(r.id));
    const beforeSnap = snaps.find((n) => !n.endsWith(".after"))!;
    const original = fs.readFileSync(p(`.giraffe/snapshots/${beforeSnap}`));
    fs.writeFileSync(p(`.giraffe/snapshots/${beforeSnap}`), "# @sensitive=false\nAPI_KEY=\n");
    const after = schema();
    expect(codeOf(() => undoChange(project, r.id, h))).toBe("CHANGED");
    expect(schema()).toBe(after);
    fs.writeFileSync(p(`.giraffe/snapshots/${beforeSnap}`), original);
    undoChange(project, r.id, listUndoable(project)[0]!.hash);
    expect(schema()).toBe(SCHEMA);
    expect(readChangeLog(project).at(-1)).toMatchObject({ id: r.id, status: "undone" });
    expect(listUndoable(project)).toEqual([]);
  });

  it("signatures require the hash (never optional)", () => {
    const src = fs.readFileSync(path.resolve("src/core/schema-edit.ts"), "utf8");
    expect(src).toMatch(/export function rejectPending\(project: Project, id: string, expectedHash: string,/);
    expect(src).toMatch(/export function undoChange\(project: Project, id: string, expectedHash: string,/);
  });
});

describe("minor 3: lock staleness", () => {
  const lock = () => p(".giraffe/lock");
  const plant = (content: string, ageMs = 0) => {
    fs.mkdirSync(p(".giraffe"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(lock(), content, { mode: 0o600 });
    if (ageMs) {
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(lock(), t, t);
    }
  };
  const tryRun = () => codeOf(() => withStateLock(project, () => "ran", { wait: false }));

  it("a timestamp far in the future (pid 1 answers EPERM) is taken over", () => {
    plant(`1 ${Date.now() + 365 * 24 * 3600_000} x`);
    expect(tryRun()).toBeUndefined();
  });

  it("a timestamp within the skew allowance still holds", () => {
    plant(`${process.pid} ${Date.now() + 2_000} x`);
    expect(tryRun()).toBe("LOCKED");
  });

  it("garbage content is stale only once the file is older than the stale limit (by mtime)", () => {
    plant("garbage no numbers");
    expect(tryRun()).toBe("LOCKED");
    plant("garbage no numbers", 31_000);
    expect(tryRun()).toBeUndefined();
  });

  it("an empty lock (a holder between create and write) holds; older than ~2 s it is stale", () => {
    plant("");
    expect(tryRun()).toBe("LOCKED");
    plant("", 2_500);
    expect(tryRun()).toBeUndefined();
  });

  // fix round 2 (a): an empty or garbage lock whose mtime is far in the FUTURE would never age: corrupt, taken over
  it("an empty lock with an mtime far in the future is taken over (not permanent BUSY)", () => {
    plant("", -3_600_000);
    expect(tryRun()).toBeUndefined();
  });

  it("a garbage lock with an mtime far in the future is taken over", () => {
    plant("garbage no numbers", -3_600_000);
    expect(tryRun()).toBeUndefined();
  });

  it("empty and garbage locks with an mtime within the skew allowance still hold", () => {
    plant("", -3_000);
    expect(tryRun()).toBe("LOCKED");
    plant("garbage no numbers", -3_000);
    expect(tryRun()).toBe("LOCKED");
  });
});
