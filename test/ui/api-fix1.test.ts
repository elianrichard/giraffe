// Task 13 fix round 1 over HTTP: symlinked value files (C1), non-blocking state (I2), hash-bound reject/undo and the
// schema digest in the approval hash (minors 5, 6), saved-but-not-effective (minor 1).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { findProject } from "../../src/core/project.js";
import { listPendingChanges, submitAiChange } from "../../src/core/schema-edit.js";
import * as copy from "../../src/ui/copy.js";
import { boot, closeAll, type Fixture, type Resp } from "./harness.js";

const SECRET = "sk_live_USER_SECRET_1234";
const SCHEMA = "# @defaultSensitive=false\n\n# API key\n# @sensitive\nAPI_KEY=\n\n# DB\n# @sensitive\nDB_PASS=\n";
let dir: string;
const p = (n: string) => path.join(dir, n);

function snapshotAll(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const n of fs.readdirSync(path.join(dir, rel))) {
      if (rel === "" && (n === ".git" || n === ".giraffe")) continue;
      const r = path.join(rel, n);
      const st = fs.lstatSync(p(r));
      if (st.isSymbolicLink()) out[r] = `link:${fs.readlinkSync(p(r))}`;
      else if (st.isDirectory()) (out[r] = "dir"), walk(r);
      else out[r] = fs.readFileSync(p(r)).toString("base64");
    }
  };
  walk("");
  return out;
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-apif1-")));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(p(".env.schema"), SCHEMA);
});
afterEach(async () => {
  await closeAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function start(): Promise<Fixture & { api: (r: string, body?: unknown) => Promise<Resp> }> {
  const f = await boot({ project: findProject(dir) });
  const token = await f.login();
  const api = (route: string, body?: unknown) =>
    body === undefined ? f.call({ path: route, headers: { "X-Giraffe-Token": token } }) : f.post(route, body, { "X-Giraffe-Token": token });
  return { ...f, api };
}
const json = (r: Resp) => JSON.parse(r.body) as Record<string, unknown>;

describe("C1 over HTTP", () => {
  for (const [link, target] of [
    [".env.local", "notes.txt"],
    [".env.local", ".env.schema"],
    [".env", ".env.example"],
  ] as const) {
    it(`POST /api/value with ${link} -> ${target}: fixed SYMLINK copy, nothing written, request not completed`, async () => {
      if (target !== ".env.schema") fs.writeFileSync(p(target), "unrelated content\n");
      if (link === ".env.local") fs.writeFileSync(p(".env"), "API_KEY=x\n", { mode: 0o600 });
      fs.symlinkSync(target, p(link));
      const f = await start();
      const id = f.requests.create(["API_KEY"]);
      const before = snapshotAll();
      const r = await f.api("/api/value", { key: "API_KEY", value: SECRET });
      expect(r.status).toBe(409);
      expect(json(r).error).toBe(copy.SYMLINK_TARGET);
      expect(json(r).saved).toBe(false);
      expect(snapshotAll()).toEqual(before);
      expect(await f.requests.await(id, 0)).toEqual({ API_KEY: "not set" });
      const rv = await f.api("/api/reveal", { key: "API_KEY" });
      expect(rv.status).toBe(409);
      expect(rv.body).toBe(JSON.stringify({ error: copy.UNREADABLE }));
    });
  }
});

describe("I2: GET /api/state never blocks the event loop", () => {
  it("with 301 value files a concurrent /api/ping answers fast, and file names are labelled", async () => {
    fs.writeFileSync(p(".env"), "API_KEY=x\n", { mode: 0o600 });
    for (let i = 0; i <= 300; i++) fs.writeFileSync(p(`.env.f${i}`), "");
    const f = await start();
    const state = f.api("/api/state");
    await new Promise((r) => setTimeout(r, 5));
    const t0 = Date.now();
    const ping = await f.api("/api/ping");
    const pingMs = Date.now() - t0;
    expect(ping.status).toBe(200);
    expect(pingMs).toBeLessThan(500);
    const s = json(await state) as { warnings: string[] };
    expect(s.warnings.join("\n")).not.toMatch(/\.env\.f\d/); // env-specific style names are never printed raw
    expect(s.warnings).toContain(copy.GITIGNORE_CAPPED);
    // only the first 32 files are checked: at most 32 per-file warnings (none of the 302 is ignored here)
    expect(s.warnings.filter((w) => /is not ignored by git/.test(w))).toHaveLength(32);
  });

  it("source: the routes never call the synchronous git check", () => {
    const src = fs.readdirSync(path.resolve("src/ui/routes")).map((n) => fs.readFileSync(path.resolve("src/ui/routes", n), "utf8")).join("\n");
    expect(src).not.toMatch(/gitignoreWarnings\(/);
    expect(src).toMatch(/gitignoreWarningsAsync\(/);
  });
});

describe("minors 5 and 6 over HTTP", () => {
  it("reject needs the displayed hash; approve after a schema edit is refused; undo needs its hash", async () => {
    fs.writeFileSync(p(".env"), "API_KEY=x\n", { mode: 0o600 });
    const project = findProject(dir);
    const a = submitAiChange(project, { kind: "set-sensitive", key: "DB_PASS", sensitive: false });
    const b = submitAiChange(project, { kind: "set-sensitive", key: "API_KEY", sensitive: false });
    const f = await start();
    const list = json(await f.api("/api/changes")) as { pending: Array<{ id: string; hash: string }>; undoable: Array<{ id: string; hash: string }> };
    const hashOf = (id: string) => list.pending.find((e) => e.id === id)!.hash;
    expect(json(await f.api(`/api/changes/${b.id}/reject`, {})).error).toBe(copy.CHANGE_COPY.CHANGED);
    expect((await f.api(`/api/changes/${b.id}/reject`, { hash: hashOf(b.id) })).status).toBe(200);
    // the schema changes after the page loaded: the approval is refused
    fs.appendFileSync(p(".env.schema"), "\nOTHER=\n");
    const before = fs.readFileSync(p(".env.schema"), "utf8");
    const stale = await f.api(`/api/changes/${a.id}/approve`, { hash: hashOf(a.id) });
    expect(stale.status).toBe(409);
    expect(json(stale).error).toBe(copy.CHANGE_COPY.CHANGED);
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe(before);
    const fresh = json(await f.api("/api/changes")) as { pending: Array<{ id: string; hash: string }> };
    expect((await f.api(`/api/changes/${a.id}/approve`, { hash: fresh.pending[0]!.hash })).status).toBe(200);
    const after = json(await f.api("/api/changes")) as { undoable: Array<{ id: string; hash: string }> };
    expect(after.undoable.map((u) => u.id)).toEqual([a.id]);
    expect((await f.api(`/api/changes/${a.id}/undo`, {})).status).toBe(409);
    expect((await f.api(`/api/changes/${a.id}/undo`, { hash: after.undoable[0]!.hash })).status).toBe(200);
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe(before);
    expect(listPendingChanges(project)).toEqual([]);
  });
});

describe("minor 1 over HTTP", () => {
  it('saving "" (acknowledged) overrides a lower layer and completes the request', async () => {
    fs.writeFileSync(p(".env"), "API_KEY=base_value\n", { mode: 0o600 });
    fs.writeFileSync(p(".env.local"), "API_KEY=local_value\n", { mode: 0o600 });
    const f = await start();
    const id = f.requests.create(["API_KEY"]);
    const ask = await f.api("/api/value", { key: "API_KEY", value: "" });
    expect(json(ask)).toMatchObject({ saved: false, misreadBy: ["docker-run"] });
    const r = await f.api("/api/value", { key: "API_KEY", value: "", acknowledged: true });
    expect(json(r)).toMatchObject({ saved: true, message: copy.SAVED });
    expect(await f.requests.await(id, 0)).toEqual({ API_KEY: "set" });
    expect(json(await f.api("/api/reveal", { key: "API_KEY" }))).toEqual({ value: "" });
  });

  it("the overridden copy exists and is distinct", () => {
    expect(copy.SAVED_NOT_EFFECTIVE).toBe("Saved, but another file overrides it. giraffe can't change which file wins.");
  });
});
