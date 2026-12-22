// Task 13 API routes, end to end over HTTP against a real scratch project.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { findProject } from "../../src/core/project.js";
import { listPendingChanges, readChangeLog, submitAiChange } from "../../src/core/schema-edit.js";
import * as copy from "../../src/ui/copy.js";
import { boot, closeAll, type Fixture, type Resp } from "./harness.js";

// Spies on the core read paths (to prove the gates run before any file access) and guard failure injection.
const spy = vi.hoisted(() => ({ reads: 0, guard: null as null | (() => never) }));
vi.mock("../../src/core/status.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/status.js")>();
  return {
    ...actual,
    readValues: (...a: Parameters<typeof actual.readValues>) => (spy.reads++, actual.readValues(...a)),
    listEnvWithNotes: (...a: Parameters<typeof actual.listEnvWithNotes>) => (spy.reads++, actual.listEnvWithNotes(...a)),
  };
});
vi.mock("../../src/core/guarded-write.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/guarded-write.js")>();
  return { ...actual, guardedWrite: (...a: Parameters<typeof actual.guardedWrite>) => (spy.guard ? spy.guard() : actual.guardedWrite(...a)) };
});

const SENTINEL = "SENTINEL_q7w_secretvalue";
const SECRET = "sk_live_0123456789abcdefWXYZ";
const SCHEMA = [
  "# @defaultSensitive=false",
  "",
  "# API key",
  "# @sensitive",
  "API_KEY=",
  "",
  "# Port",
  "PORT=3000",
  "",
  "# Computed",
  "COMPUTED=concat(a, b)",
  "",
  "# DB",
  "# @sensitive",
  "DB_PASS=",
  "",
].join("\n");

let dir: string;
const p = (n: string) => path.join(dir, n);
const read = (n: string) => fs.readFileSync(p(n), "utf8");
const snapshot = () =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter((n) => n !== ".git" && n !== ".giraffe") // .giraffe/ is the lock's state dir (asserted separately)
      .map((n) => [n, fs.lstatSync(p(n)).isFile() ? fs.readFileSync(p(n)).toString("base64") : "dir"]),
  );

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-api-")));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(p(".gitignore"), ".env\n.env.local\n");
  fs.writeFileSync(p(".env.schema"), SCHEMA);
  fs.writeFileSync(p(".env"), `API_KEY=${SECRET}\nPORT=8080\n`, { mode: 0o600 });
  spy.reads = 0;
  spy.guard = null;
});
afterEach(async () => {
  await closeAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function start(): Promise<Fixture & { token: string; api: (p: string, body?: unknown) => Promise<Resp> }> {
  const f = await boot({ project: findProject(dir) });
  const token = await f.login();
  const api = (route: string, body?: unknown) =>
    body === undefined ? f.call({ path: route, headers: { "X-Giraffe-Token": token } }) : f.post(route, body, { "X-Giraffe-Token": token });
  return { ...f, token, api };
}
const json = (r: Resp) => JSON.parse(r.body) as Record<string, unknown>;

describe("brief: named behaviours", () => {
  it("POST /api/value writes only that line (file byte diff) and returns saved true", async () => {
    fs.writeFileSync(p(".env"), `# keep\r\nAPI_KEY=${SECRET}\r\nPORT=8080 # port\r\n`, { mode: 0o600 });
    const f = await start();
    const r = await f.api("/api/value", { key: "API_KEY", value: "newvalue" });
    expect(r.status).toBe(200);
    expect(json(r)).toMatchObject({ saved: true, misreadBy: [], representable: true, durable: true, message: copy.SAVED });
    expect(read(".env")).toBe("# keep\r\nAPI_KEY=newvalue\r\nPORT=8080 # port\r\n");
  });

  it("a value needing quotes returns misreadBy docker-run and is not saved until acknowledged", async () => {
    const f = await start();
    const r = await f.api("/api/value", { key: "API_KEY", value: "has space" });
    expect(r.status).toBe(200);
    expect(json(r)).toEqual({ saved: false, misreadBy: ["docker-run"], representable: true, message: copy.QUOTING_WARNING });
    expect(read(".env")).toBe(`API_KEY=${SECRET}\nPORT=8080\n`);
    const ok = await f.api("/api/value", { key: "API_KEY", value: "has space", acknowledged: true });
    expect(json(ok)).toMatchObject({ saved: true, misreadBy: ["docker-run"] });
    expect(read(".env")).toBe("API_KEY='has space'\nPORT=8080\n");
  });

  it("a value with a non-empty misreadBy shows the warning and is saved only when acknowledged", async () => {
    const f = await start();
    for (const acknowledged of [false, "true", 1, null]) {
      const r = await f.api("/api/value", { key: "API_KEY", value: "a#b", acknowledged });
      expect(json(r).saved, String(acknowledged)).toBe(false);
      expect(json(r).message).toBe(copy.QUOTING_WARNING);
    }
    expect(read(".env")).toBe(`API_KEY=${SECRET}\nPORT=8080\n`);
    expect(json(await f.api("/api/value", { key: "API_KEY", value: "a#b", acknowledged: true })).saved).toBe(true);
  });

  it("a key defined twice returns an error naming both line numbers and does not write", async () => {
    fs.writeFileSync(p(".env"), "API_KEY=a\nPORT=1\nAPI_KEY=b\n", { mode: 0o600 });
    const f = await start();
    const before = snapshot();
    const r = await f.api("/api/value", { key: "API_KEY", value: "x" });
    expect(r.status).toBe(409);
    expect(json(r).error).toBe(copy.duplicate("API_KEY", ".env", 1, 3));
    expect(snapshot()).toEqual(before);
  });

  it("a missing key in the value file is appended", async () => {
    const f = await start();
    expect(json(await f.api("/api/value", { key: "DB_PASS", value: "pw12" })).saved).toBe(true);
    expect(read(".env")).toBe(`API_KEY=${SECRET}\nPORT=8080\nDB_PASS=pw12\n`);
  });

  it('a managed (function or reference) item cannot be set and returns 409 with "managed by varlock"', async () => {
    const f = await start();
    const before = snapshot();
    const r = await f.api("/api/value", { key: "COMPUTED", value: "x" });
    expect(r.status).toBe(409);
    expect(json(r).error).toBe(copy.MANAGED);
    expect(String(json(r).error).toLowerCase()).toContain("managed by varlock");
    expect(snapshot()).toEqual(before);
    const rev = await f.api("/api/reveal", { key: "COMPUTED" });
    expect(rev.status).toBe(409);
    expect(json(rev)).toEqual({ error: copy.MANAGED });
  });

  it("approving a pending widening change applies it; rejecting leaves the schema unchanged", async () => {
    const project = findProject(dir);
    const a = submitAiChange(project, { kind: "set-sensitive", key: "DB_PASS", sensitive: false });
    const b = submitAiChange(project, { kind: "set-sensitive", key: "API_KEY", sensitive: false });
    expect([a.status, b.status]).toEqual(["pending", "pending"]);
    const f = await start();
    const list = json(await f.api("/api/changes")) as { pending: Array<{ id: string; hash: string; change: unknown }>; log: unknown[] };
    expect(list.pending.map((e) => e.id)).toEqual([a.id, b.id]);
    expect(list.pending[0]!.hash).toBe(listPendingChanges(project)[0]!.hash);
    expect(list.log.length).toBeGreaterThanOrEqual(2);
    const schemaBefore = read(".env.schema");
    const rej = await f.api(`/api/changes/${b.id}/reject`, { hash: list.pending[1]!.hash }); // fix round 1: hash-bound
    expect(rej.status).toBe(200);
    expect(read(".env.schema")).toBe(schemaBefore);
    const ok = await f.api(`/api/changes/${a.id}/approve`, { hash: list.pending[0]!.hash });
    expect(ok.status).toBe(200);
    expect(read(".env.schema")).toContain("# @sensitive=false\nDB_PASS=");
    expect(read(".env.schema")).toContain("# @sensitive\nAPI_KEY=");
    expect(json(await f.api("/api/changes")).pending).toEqual([]);
    // undo the approved change
    const undoable = (json(await f.api("/api/changes")) as { undoable: Array<{ id: string; hash: string }> }).undoable;
    expect((await f.api(`/api/changes/${a.id}/undo`, { hash: undoable.find((u) => u.id === a.id)!.hash })).status).toBe(200);
    expect(read(".env.schema")).toBe(schemaBefore);
    expect(readChangeLog(project).at(-1)).toMatchObject({ id: a.id, status: "undone", actor: "user" });
  });

  it("approval is bound to the hash the user saw; a swapped entry is never applied", async () => {
    const project = findProject(dir);
    const a = submitAiChange(project, { kind: "set-sensitive", key: "DB_PASS", sensitive: false });
    const f = await start();
    const seen = (json(await f.api("/api/changes")) as { pending: Array<{ hash: string }> }).pending[0]!.hash;
    const file = p(".giraffe/pending.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as { entries: Array<{ change: unknown }> };
    data.entries[0]!.change = { kind: "set-sensitive", key: "API_KEY", sensitive: false };
    fs.writeFileSync(file, JSON.stringify(data));
    const before = read(".env.schema");
    for (const body of [{ hash: seen }, {}, { hash: 5 }, { hash: "0".repeat(64) }]) {
      const r = await f.api(`/api/changes/${a.id}/approve`, body);
      expect(r.status).toBe(409);
      expect(json(r)).toEqual({ error: copy.CHANGE_COPY.CHANGED });
    }
    expect(read(".env.schema")).toBe(before);
    expect(listPendingChanges(project)).toHaveLength(1);
  });

  it("unknown id and wrong state give the same response; malformed ids never reach a lookup", async () => {
    const project = findProject(dir);
    const a = submitAiChange(project, { kind: "set-sensitive", key: "DB_PASS", sensitive: false });
    const f = await start();
    const unknown = "4b7a3c1e-0f2d-4e5a-9b6c-7d8e9f0a1b2c";
    const r1 = await f.api(`/api/changes/${unknown}/approve`, { hash: "0".repeat(64) });
    const r2 = await f.api(`/api/changes/${unknown}/reject`, {});
    const r3 = await f.api(`/api/changes/${a.id}/undo`, {}); // pending, not applied: wrong state
    for (const r of [r1, r2, r3]) {
      expect(r.status).toBe(404);
      expect(r.body).toBe(JSON.stringify({ error: copy.CHANGE_NOT_FOUND }));
    }
    for (const bad of ["../../etc", "4B7A3C1E-0F2D-4E5A-9B6C-7D8E9F0A1B2C", `${unknown}x`, "%2e%2e", unknown.replaceAll("-", "")]) {
      const r = await f.api(`/api/changes/${bad}/approve`, { hash: "0".repeat(64) });
      expect(r.status, bad).toBe(404);
    }
    expect((await f.call({ path: `/api/changes/${a.id}/approve`, headers: { "X-Giraffe-Token": f.token } })).status).toBe(405);
  });

  it("saving a value completes the pending request in RequestStore", async () => {
    const f = await start();
    const id = f.requests.create(["DB_PASS", "API_KEY"]);
    const other = f.requests.create(["DB_PASS"]);
    const state = json(await f.api("/api/state")) as { requests: Array<{ id: string; keys: string[] }> };
    expect(state.requests.map((r) => r.id).sort()).toEqual([id, other].sort());
    await f.api("/api/value", { key: "DB_PASS", value: "pw" });
    expect(await f.requests.await(other, 0)).toEqual({ DB_PASS: "set" });
    expect(await f.requests.await(id, 0)).toEqual({ DB_PASS: "set", API_KEY: "not set" });
    await f.api("/api/value", { key: "API_KEY", value: "k2" });
    expect(await f.requests.await(id, 0)).toEqual({ DB_PASS: "set", API_KEY: "set" });
    expect((json(await f.api("/api/state")) as { requests: unknown[] }).requests).toEqual([]);
  });

  it("a value whose encodeValue is representable:false is refused with 409, nothing is written, and the file is byte-identical (never write the fallback text)", async () => {
    const f = await start();
    const before = snapshot();
    for (const value of ["a\nb", `it's "both" $x`]) {
      for (const acknowledged of [false, true]) {
        const r = await f.api("/api/value", { key: "API_KEY", value, acknowledged });
        expect(r.status).toBe(409);
        expect(json(r)).toMatchObject({ saved: false, representable: false, error: copy.NOT_REPRESENTABLE });
      }
    }
    expect(snapshot()).toEqual(before);
  });

  it(`a file the guard cannot safely edit (original or result unparseable) shows "giraffe can't safely edit this file" and writes nothing`, async () => {
    const f = await start();
    const before = snapshot();
    const { UnverifiableFileError, WriteGuardError } = await vi.importActual<typeof import("../../src/core/guarded-write.js")>("../../src/core/guarded-write.js");
    for (const thrower of [
      () => {
        throw new UnverifiableFileError(p(".env"));
      },
      () => {
        throw new WriteGuardError(p(".env"), "the result does not parse", "VALIDATION_FAILED");
      },
    ]) {
      spy.guard = thrower as () => never;
      const r = await f.api("/api/value", { key: "API_KEY", value: "x" });
      expect(r.status).toBe(409);
      expect(json(r).error).toBe(copy.CANT_SAFELY_EDIT);
      expect(String(json(r).error)).toMatch(/^giraffe can't safely edit this file/);
    }
    expect(snapshot()).toEqual(before);
  });

  it("the first value saved with no value file present gets its path from resolveCreatablePath (Task 7; allows only .env and .env.local, refuses a symlink or directory) and creates the file with mode 0600 via guardedWrite createIfMissing, and warns when it is not git-ignored", async () => {
    fs.rmSync(p(".env"));
    fs.writeFileSync(p(".gitignore"), "");
    const f = await start();
    const r = await f.api("/api/value", { key: "API_KEY", value: "first" });
    expect(json(r)).toMatchObject({ saved: true, warnings: [".env is not ignored by git: it may hold secrets and could be committed."] });
    expect(read(".env")).toBe("API_KEY=first\n");
    expect(fs.statSync(p(".env")).mode & 0o777).toBe(0o600);
    // a directory (or a link) where .env would be created: refused, nothing written
    fs.rmSync(p(".env"));
    fs.mkdirSync(p(".env"));
    const before = snapshot();
    const r2 = await f.api("/api/value", { key: "API_KEY", value: "first" });
    expect(r2.status).toBe(409);
    expect(snapshot()).toEqual(before);
  });

  it('a schema that is present but refused (NoSchemaError refused variant) shows its own copy, not the "run varlock init" text', async () => {
    const f = await start();
    fs.rmSync(p(".env.schema"));
    fs.mkdirSync(p(".env.schema"));
    for (const r of [await f.api("/api/value", { key: "API_KEY", value: "x" }), await f.api("/api/state"), await f.api("/api/reveal", { key: "API_KEY" }), await f.api("/api/changes")]) {
      expect(r.status).toBe(409);
      expect(json(r).error).toBe(copy.NO_SCHEMA_REFUSED);
      expect(r.body).not.toContain("varlock init");
    }
    fs.rmdirSync(p(".env.schema"));
    expect(json(await f.api("/api/state")).error).toBe(copy.NO_SCHEMA);
  });

  it('a CONCURRENT_MODIFICATION guard error shows "The file changed while saving. Reload and try again." and a WRITE_RESTORED error never says "save failed" (the original file is intact)', async () => {
    const f = await start();
    const { WriteGuardError } = await vi.importActual<typeof import("../../src/core/guarded-write.js")>("../../src/core/guarded-write.js");
    spy.guard = () => {
      throw new WriteGuardError(p(".env"), "changed", "CONCURRENT_MODIFICATION");
    };
    expect(json(await f.api("/api/value", { key: "API_KEY", value: "x" })).error).toBe("The file changed while saving. Reload and try again.");
    spy.guard = () => {
      throw new WriteGuardError(p(".env"), "restored", "WRITE_RESTORED");
    };
    const r = await f.api("/api/value", { key: "API_KEY", value: "x" });
    expect(json(r).error).toBe(copy.WRITE_RESTORED);
    expect(r.body).not.toMatch(/save failed/i);
  });

  it("the UI and giraffe set never show err.message raw: only fixed copy per guard error code (SPAN_DISHONEST, VALIDATION_FAILED, CONCURRENT_MODIFICATION, WRITE_RESTORED, RESTORE_FAILED, SYMLINK_TARGET, ORIGINAL_UNPARSEABLE)", async () => {
    const f = await start();
    const { WriteGuardError, UnverifiableFileError } = await vi.importActual<typeof import("../../src/core/guarded-write.js")>("../../src/core/guarded-write.js");
    const expected: Record<string, string> = {
      SPAN_DISHONEST: copy.CANT_SAFELY_EDIT,
      VALIDATION_FAILED: copy.CANT_SAFELY_EDIT,
      CONCURRENT_MODIFICATION: copy.CONCURRENT,
      WRITE_RESTORED: copy.WRITE_RESTORED,
      RESTORE_FAILED: copy.RESTORE_FAILED,
      SYMLINK_TARGET: copy.SYMLINK_TARGET,
    };
    for (const [code, text] of Object.entries(expected)) {
      spy.guard = () => {
        throw new WriteGuardError(`/x/${SENTINEL}`, SENTINEL, code as never);
      };
      const r = await f.api("/api/value", { key: "API_KEY", value: SENTINEL });
      expect(json(r).error, code).toBe(text);
      expect(r.body + r.rawHeaders.join("\n")).not.toContain(SENTINEL);
    }
    spy.guard = () => {
      throw new UnverifiableFileError(`/x/${SENTINEL}`);
    };
    const r = await f.api("/api/value", { key: "API_KEY", value: SENTINEL });
    expect(json(r).error).toBe(copy.CANT_SAFELY_EDIT);
    expect(r.body).not.toContain(SENTINEL);
  });

  it("a throwing readValues (unreadable layer) is fail-closed: unreadable copy, never treated as unset, no older layer", async () => {
    fs.writeFileSync(p(".env.local"), "API_KEY=newer\n", { mode: 0o600 });
    const before = snapshot();
    fs.chmodSync(p(".env.local"), 0o000);
    const f = await start();
    const w = await f.api("/api/value", { key: "API_KEY", value: "x" });
    expect(w.status).toBe(409);
    expect(json(w).error).toBe(copy.UNREADABLE);
    const rv = await f.api("/api/reveal", { key: "API_KEY" });
    expect(rv.status).toBe(409);
    expect(json(rv)).toEqual({ error: copy.UNREADABLE });
    expect(rv.body).not.toContain(SECRET); // never the older .env value
    fs.chmodSync(p(".env.local"), 0o600);
    expect(snapshot()).toEqual(before);
  });
});

describe("state and reveal", () => {
  it("reveal fails closed when a .env* entry is not an allowed file (a link leaving the project): never the older layer", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-out-"));
    try {
      fs.writeFileSync(path.join(outside, "x"), "API_KEY=sk_live_outside_override_99\n");
      fs.symlinkSync(path.join(outside, "x"), p(".env.local"));
      const f = await start();
      const r = await f.api("/api/reveal", { key: "API_KEY" });
      expect(r.status).toBe(409);
      expect(r.body).toBe(JSON.stringify({ error: copy.UNREADABLE }));
      expect(r.body).not.toContain(SECRET);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("GET /api/state returns masked entries (never a full secret), notes, open requests and labelled warnings", async () => {
    const f = await start();
    const r = await f.api("/api/state");
    expect(r.status).toBe(200);
    expect(r.body).not.toContain(SECRET);
    const s = json(r) as { entries: Array<{ key: string; masked: { state: string; last4?: string; full?: string } }>; notes: string[]; requests: unknown[]; warnings: string[] };
    const api = s.entries.find((e) => e.key === "API_KEY")!;
    expect(api.masked).toMatchObject({ state: "set", last4: "WXYZ" });
    expect(api.masked.full).toBeUndefined();
    expect(s.entries.find((e) => e.key === "PORT")!.masked).toMatchObject({ state: "set", full: "8080" });
    expect(Array.isArray(s.notes)).toBe(true);
    expect(s.requests).toEqual([]);
    expect(s.warnings).toEqual([]);
  });

  it("POST /api/reveal returns {value} only, from the highest-precedence applied layer", async () => {
    fs.writeFileSync(p(".env.local"), "API_KEY=sk_live_local_override_1234\n", { mode: 0o600 });
    const f = await start();
    const r = await f.api("/api/reveal", { key: "API_KEY" });
    expect(r.status).toBe(200);
    expect(r.body).toBe(JSON.stringify({ value: "sk_live_local_override_1234" }));
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["set-cookie"]).toBeUndefined();
  });

  it("reveal: unknown, withheld and malformed keys give one answer; unset is its own", async () => {
    fs.writeFileSync(p(".env"), `API_KEY=${SECRET}\nc2VjcmV0dG9rZW5zZWNyZXR0b2tlbnNlY3JldA==\n`, { mode: 0o600 });
    const f = await start();
    const unknown = await f.api("/api/reveal", { key: "NOPE" });
    const withheld = await f.api("/api/reveal", { key: "c2VjcmV0dG9rZW5zZWNyZXR0b2tlbnNlY3JldA" });
    for (const r of [unknown, withheld]) {
      expect(r.status).toBe(404);
      expect(r.body).toBe(JSON.stringify({ error: copy.UNKNOWN_KEY }));
    }
    for (const key of ["", "1A", "a b", 5, null, "A".repeat(129)]) expect((await f.api("/api/reveal", { key })).status).toBe(400);
    const unset = await f.api("/api/reveal", { key: "DB_PASS" });
    expect(unset.status).toBe(404);
    expect(json(unset)).toEqual({ error: copy.NO_VALUE });
  });

  it("__proto__ and constructor keys work through state, value, reveal and await", async () => {
    fs.writeFileSync(p(".env.schema"), "# @defaultSensitive=false\n__proto__=\nconstructor=\n");
    fs.writeFileSync(p(".env"), "", { mode: 0o600 });
    const f = await start();
    const id = f.requests.create(["__proto__", "constructor"]);
    expect(json(await f.api("/api/value", { key: "__proto__", value: "pv" })).saved).toBe(true);
    expect(json(await f.api("/api/value", { key: "constructor", value: "cv" })).saved).toBe(true);
    expect(read(".env")).toBe("__proto__=pv\nconstructor=cv\n");
    expect(json(await f.api("/api/reveal", { key: "__proto__" }))).toEqual({ value: "pv" });
    expect(Object.getOwnPropertyDescriptor(json(await f.api("/api/reveal", { key: "constructor" })), "value")?.value).toBe("cv");
    const keys = (json(await f.api("/api/state")) as { entries: Array<{ key: string }> }).entries.map((e) => e.key);
    expect(keys).toEqual(["__proto__", "constructor"]);
    for (const k of ["toString", "hasOwnProperty", "valueOf"]) expect((await f.api("/api/reveal", { key: k })).status).toBe(404);
    const awaited = await f.requests.await(id, 0);
    expect(Object.hasOwn(awaited, "__proto__") && Object.hasOwn(awaited, "constructor")).toBe(true);
  });
});

describe("busy lock", () => {
  it("a held lock yields the fixed 503 text without stalling other requests", async () => {
    const f = await start();
    let value: Resp | undefined;
    let approve: Resp | undefined;
    const t0 = Date.now();
    // hold the lock as another process would (our own pid is alive, so it is not stale)
    fs.mkdirSync(p(".giraffe"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p(".giraffe/lock"), `${process.pid} ${Date.now()} other-process`, { mode: 0o600 });
    const before = snapshot();
    [value, approve] = await Promise.all([
      f.api("/api/value", { key: "API_KEY", value: "x" }),
      f.api("/api/changes/4b7a3c1e-0f2d-4e5a-9b6c-7d8e9f0a1b2c/approve", { hash: "0".repeat(64) }),
      f.api("/api/ping"),
    ]);
    expect(Date.now() - t0).toBeLessThan(500); // nothing waited for the 1.5 s blocking lock
    for (const r of [value, approve]) {
      expect(r!.status).toBe(503);
      expect(json(r!).error ?? json(r!)).toBe(copy.BUSY);
    }
    expect(snapshot()).toEqual(before);
    const ping = await f.api("/api/ping");
    expect(ping.status).toBe(200);
  });

  it("interleaving: a value write cannot land while an AI schema edit (another process) holds the lock; it lands after release", async () => {
    const f = await start();
    fs.mkdirSync(p(".giraffe"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p(".giraffe/lock"), `${process.pid} ${Date.now()} ai-edit`, { mode: 0o600 });
    const r = await f.api("/api/value", { key: "API_KEY", value: "x" });
    expect(r.status).toBe(503);
    expect(read(".env")).toBe(`API_KEY=${SECRET}\nPORT=8080\n`);
    fs.rmSync(p(".giraffe/lock"));
    expect((await f.api("/api/value", { key: "API_KEY", value: "x" })).status).toBe(200);
    expect(read(".env")).toBe("API_KEY=x\nPORT=8080\n");
  });
});

describe("defence: every new route is gated before any handler logic or file access", () => {
  const ROUTES: Array<{ method: "GET" | "POST"; path: string; body?: unknown }> = [
    { method: "GET", path: "/api/state" },
    { method: "POST", path: "/api/reveal", body: { key: "API_KEY" } },
    { method: "POST", path: "/api/value", body: { key: "API_KEY", value: SENTINEL } },
    { method: "GET", path: "/api/changes" },
    { method: "POST", path: "/api/changes/4b7a3c1e-0f2d-4e5a-9b6c-7d8e9f0a1b2c/approve", body: { hash: "0".repeat(64) } },
    { method: "POST", path: "/api/changes/4b7a3c1e-0f2d-4e5a-9b6c-7d8e9f0a1b2c/reject", body: {} },
    { method: "POST", path: "/api/changes/4b7a3c1e-0f2d-4e5a-9b6c-7d8e9f0a1b2c/undo", body: {} },
  ];

  it("missing or foreign Origin, missing token, wrong Content-Type, cross-site fetch: rejected; no file read or written", async () => {
    const f = await start();
    const before = snapshot();
    spy.reads = 0;
    for (const r of ROUTES) {
      const body = r.body === undefined ? undefined : JSON.stringify(r.body);
      const base = { method: r.method, path: r.path, body };
      const tok = { "X-Giraffe-Token": f.token };
      const ct: Record<string, string> = r.method === "POST" ? { "Content-Type": "application/json" } : {};
      const attempts: Array<[Record<string, string>, number]> = [
        [{ ...ct }, r.method === "POST" ? 403 : 401], // no Origin on POST is 403; GET without token is 401
        [{ ...ct, ...tok, Origin: "http://evil.example" }, 403],
        [{ ...ct, ...tok, Origin: `http://127.0.0.1:${f.port + 1}` }, 403],
        [{ ...ct, Origin: f.origin }, 401],
        [{ ...ct, Origin: f.origin, "X-Giraffe-Token": "wrong" }, 401],
        [{ ...ct, ...tok, Origin: f.origin, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }, 403],
        [{ ...tok, Origin: f.origin, "Sec-Fetch-Site": "same-site" }, 403],
      ];
      if (r.method === "POST") {
        attempts.push([{ ...tok, Origin: f.origin, "Content-Type": "text/plain" }, 415]);
        attempts.push([{ ...tok, Origin: f.origin, "Content-Type": "application/x-www-form-urlencoded" }, 415]);
        attempts.push([{ ...tok, Origin: f.origin }, 415]);
      }
      for (const [headers, status] of attempts) {
        const res = await f.call({ ...base, headers });
        expect(res.status, `${r.path} ${JSON.stringify(headers)}`).toBe(status);
        expect(res.body).not.toContain(SENTINEL);
        expect(res.body).not.toContain(SECRET);
      }
    }
    expect(spy.reads).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(p(".giraffe"))).toBe(false); // the lock (which creates .giraffe) was never taken
  });

  it("no route accepts a path or file name: such fields are ignored and the server picks the file", async () => {
    const f = await start();
    const r = await f.api("/api/value", { key: "DB_PASS", value: "pw", file: "../../evil.env", path: "/tmp/evil", target: ".env.production" });
    expect(json(r).saved).toBe(true);
    expect(read(".env")).toContain("DB_PASS=pw");
    expect(fs.readdirSync(dir).sort()).toEqual([".env", ".env.schema", ".giraffe", ".git", ".gitignore"].sort());
    const src = fs.readdirSync(path.resolve("src/ui/routes")).map((n) => fs.readFileSync(path.resolve("src/ui/routes", n), "utf8")).join("\n");
    const fields = [...src.matchAll(/field\(body, "([^"]+)"\)/g)].map((m) => m[1]).sort();
    expect([...new Set(fields)]).toEqual(["acknowledged", "hash", "key", "value"]);
  });

  it("a request body value never appears in any response, header or thrown error (sentinel)", async () => {
    fs.writeFileSync(p(".env"), "API_KEY=a\nAPI_KEY=b\n", { mode: 0o600 });
    const f = await start();
    const bodies = [
      { key: "API_KEY", value: SENTINEL }, // duplicate
      { key: "NOPE", value: SENTINEL },
      { key: "COMPUTED", value: SENTINEL },
      { key: "PORT", value: `${SENTINEL}\nx` },
      { key: "PORT", value: `${SENTINEL} x` },
      { key: SENTINEL, value: SENTINEL },
      { key: "PORT", value: `${SENTINEL}\0` },
    ];
    for (const b of bodies) {
      const r = await f.api("/api/value", b);
      expect(r.body + r.rawHeaders.join("\n")).not.toContain(SENTINEL);
    }
    for (const k of [SENTINEL, `${SENTINEL}_X`]) {
      const r = await f.api("/api/reveal", { key: k });
      expect(r.body + r.rawHeaders.join("\n")).not.toContain(SENTINEL);
    }
    const bad = await f.post("/api/value", `{"key":"PORT","value":"${SENTINEL}`, { "X-Giraffe-Token": f.token });
    expect(bad.body).not.toContain(SENTINEL);
  });

  it("state never includes a value-shaped field for a sensitive key, and no endpoint but reveal returns a full secret", async () => {
    const f = await start();
    for (const r of [await f.api("/api/state"), await f.api("/api/changes"), await f.api("/api/ping")]) expect(r.body).not.toContain(SECRET);
    expect((await f.api("/api/value", { key: "PORT", value: "9090" })).body).not.toContain("9090");
  });
});
