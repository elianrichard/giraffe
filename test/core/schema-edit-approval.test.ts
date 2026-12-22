// Task 13: approval bound to what the user saw (changeHash, required expectedHash), the pending list the UI shows,
// and the non-blocking lock mode used by the UI server.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProject, type Project } from "../../src/core/project.js";
import {
  SchemaChangeError,
  approvePending,
  changeHash,
  listPendingChanges,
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
    return e instanceof SchemaChangeError ? e.code : `other:${(e as Error).name}`;
  }
  return undefined;
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-approve-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
  fs.writeFileSync(p(".env"), "API_KEY=sk_live_x\n", { mode: 0o600 });
  project = findProject(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const holdOne = () => {
  const r = submitAiChange(project, { kind: "set-sensitive", key: "DB_PASS", sensitive: false });
  expect(r.status).toBe("pending");
  return r.id;
};

describe("changeHash", () => {
  it("is SHA-256 hex of canonical JSON (sorted keys), independent of key order, sensitive to any field", () => {
    const a = changeHash({ id: "x", change: { kind: "set-sensitive", key: "K", sensitive: false } });
    const b = changeHash({ change: { sensitive: false, key: "K", kind: "set-sensitive" }, id: "x" } as never);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(changeHash({ id: "x", change: { kind: "set-sensitive", key: "K", sensitive: true } })).not.toBe(a);
    expect(changeHash({ id: "y", change: { kind: "set-sensitive", key: "K", sensitive: false } })).not.toBe(a);
    expect(changeHash({ id: "x", change: { kind: "set-sensitive", key: "L", sensitive: false } })).not.toBe(a);
  });
});

describe("listPendingChanges", () => {
  it("lists held changes with the hash computed by changeHash (one source)", () => {
    expect(listPendingChanges(project)).toEqual([]);
    const id = holdOne();
    const list = listPendingChanges(project);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, change: { kind: "set-sensitive", key: "DB_PASS", sensitive: false } });
    // fix round 1: the subject also carries the SHA-256 of the schema bytes the change is shown against
    const digest = createHash("sha256").update(fs.readFileSync(p(".env.schema"))).digest("hex");
    expect(list[0]!.hash).toBe(changeHash({ for: "pending", id, change: list[0]!.change!, schema: digest }));
  });
});

describe("approvePending requires the hash of what the user saw", () => {
  it("approves with the listed hash", () => {
    const id = holdOne();
    approvePending(project, id, listPendingChanges(project)[0]!.hash);
    expect(schema()).toContain("# @sensitive=false\nDB_PASS=");
    expect(listPendingChanges(project)).toEqual([]);
  });

  it("a wrong hash is refused with CHANGED; nothing applied; the entry stays pending; nothing logged", () => {
    const id = holdOne();
    const before = schema();
    const logBefore = readChangeLog(project).length;
    for (const bad of ["0".repeat(64), "", "nothex", undefined as unknown as string, 42 as unknown as string]) {
      expect(codeOf(() => approvePending(project, id, bad))).toBe("CHANGED");
    }
    expect(schema()).toBe(before);
    expect(listPendingChanges(project).map((e) => e.id)).toEqual([id]);
    expect(readChangeLog(project)).toHaveLength(logBefore);
  });

  it("a pending entry swapped between display and click is never applied", () => {
    const id = holdOne();
    const seen = listPendingChanges(project)[0]!.hash;
    // swap the stored change under the same id (another process, or a hostile local write)
    const file = p(".giraffe/pending.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as { entries: Array<{ change: unknown }> };
    data.entries[0]!.change = { kind: "set-sensitive", key: "API_KEY", sensitive: false };
    fs.writeFileSync(file, JSON.stringify(data));
    const before = schema();
    expect(codeOf(() => approvePending(project, id, seen))).toBe("CHANGED");
    expect(schema()).toBe(before);
    expect(listPendingChanges(project)).toHaveLength(1);
  });

  it("the signature requires expectedHash (never optional)", () => {
    const src = fs.readFileSync(path.resolve("src/core/schema-edit.ts"), "utf8");
    expect(src).toMatch(/export function approvePending\(project: Project, id: string, expectedHash: string,/);
    expect(approvePending.length).toBeGreaterThanOrEqual(3);
  });

  it("an unknown id is NOT_FOUND whatever the hash", () => {
    holdOne();
    expect(codeOf(() => approvePending(project, "4b7a3c1e-0f2d-4e5a-9b6c-7d8e9f0a1b2c", "0".repeat(64)))).toBe("NOT_FOUND");
  });
});

describe("non-blocking lock mode", () => {
  const holdLock = () => {
    fs.mkdirSync(p(".giraffe"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p(".giraffe/lock"), `${process.pid} ${Date.now()} held-by-test`, { mode: 0o600 });
  };

  it("withStateLock(wait:false) fails LOCKED immediately while another holder has the lock; the callback never runs", () => {
    holdLock();
    let ran = false;
    const t0 = Date.now();
    expect(codeOf(() => withStateLock(project, () => (ran = true), { wait: false }))).toBe("LOCKED");
    expect(Date.now() - t0).toBeLessThan(200);
    expect(ran).toBe(false);
  });

  it("approve / reject / undo with wait:false fail LOCKED immediately, leaving everything as it was", () => {
    const id = holdOne();
    const hash = listPendingChanges(project)[0]!.hash;
    holdLock();
    const before = schema();
    const t0 = Date.now();
    expect(codeOf(() => approvePending(project, id, hash, { wait: false }))).toBe("LOCKED");
    expect(codeOf(() => rejectPending(project, id, hash, { wait: false }))).toBe("LOCKED");
    expect(codeOf(() => undoChange(project, id, hash, { wait: false }))).toBe("LOCKED");
    expect(Date.now() - t0).toBeLessThan(300);
    expect(schema()).toBe(before);
    expect(listPendingChanges(project)).toHaveLength(1);
  });

  it("the default (blocking) mode still waits for the lock before failing", () => {
    holdLock();
    const t0 = Date.now();
    expect(codeOf(() => withStateLock(project, () => 1))).toBe("LOCKED");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_400);
  });

  it("withStateLock runs the callback holding the lock and releases it", () => {
    expect(withStateLock(project, () => fs.existsSync(p(".giraffe/lock")), { wait: false })).toBe(true);
    expect(fs.existsSync(p(".giraffe/lock"))).toBe(false);
  });
});
