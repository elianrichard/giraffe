// Task 13 fix round 2 over HTTP: first save never runs git under the lock or on the loop (I2'), the empty value's own
// copy, dangling/escaping links give the SYMLINK copy (c), case-variant value files fail closed for write AND reveal (d).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { findProject } from "../../src/core/project.js";
import * as copy from "../../src/ui/copy.js";
import { boot, closeAll, type Fixture, type Resp } from "./harness.js";

const SECRET = "sk_live_USER_SECRET_1234";
const SCHEMA = "# @defaultSensitive=false\n\n# @sensitive\nAPI_KEY=\n\n# @sensitive\nDB_PASS=\n";
let dir: string;
const p = (n: string) => path.join(dir, n);

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-apif2-")));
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

describe("I2': first save with a stalling .gitignore", () => {
  it("a FIFO .gitignore never blocks the loop or holds the lock; the warning still arrives", async () => {
    execFileSync("mkfifo", [p(".gitignore")]);
    const f = await start();
    // the client runs in this process too, so a stalled loop would also delay its own timers: measure from the POST
    const tStart = Date.now();
    const save = f.api("/api/value", { key: "API_KEY", value: SECRET });
    await new Promise((r) => setTimeout(r, 150)); // the write is done; the git check is stalled on the FIFO
    const ping = await f.api("/api/ping");
    expect(ping.status).toBe(200);
    expect(Date.now() - tStart).toBeLessThan(1000);
    // the lock is released: another save goes through at once (not BUSY)
    const t1 = Date.now();
    const second = await f.api("/api/value", { key: "DB_PASS", value: "db-secret-value" });
    expect(json(second).saved).toBe(true);
    expect(Date.now() - t1).toBeLessThan(500);
    const r = json(await save);
    expect(r.saved).toBe(true);
    expect(Array.isArray(r.warnings) && (r.warnings as string[]).length).toBe(1);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  }, 20_000);

  it("a normal first save reports the not-ignored .env (async check after the lock)", async () => {
    const f = await start();
    const r = json(await f.api("/api/value", { key: "API_KEY", value: SECRET }));
    expect(r.warnings).toEqual([".env is not ignored by git: it may hold secrets and could be committed."]);
  });

  it("source: no sync child_process call is reachable from any src/ui module (transitive import closure)", () => {
    const seen = new Set<string>();
    const queue = fs.readdirSync(path.resolve("src/ui"), { recursive: true, encoding: "utf8" })
      .filter((n) => n.endsWith(".ts"))
      .map((n) => path.resolve("src/ui", n));
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)\.js["']/g)) queue.push(path.resolve(path.dirname(file), `${m[1]}.ts`));
    }
    expect(seen.has(path.resolve("src/core/value-write.ts"))).toBe(true);
    expect(seen.has(path.resolve("src/core/project.ts"))).toBe(true);
    const CLI_ONLY = new Set<string>(); // nothing reachable from the server may run git synchronously
    for (const file of seen) {
      if (CLI_ONLY.has(file)) continue;
      expect(fs.readFileSync(file, "utf8"), path.relative(process.cwd(), file)).not.toMatch(/execFileSync|execSync|spawnSync/);
    }
  });
});

describe("empty value copy", () => {
  it("needs-ack for \"\" carries the empty-value copy, not the quoting warning", async () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
    const f = await start();
    const r = json(await f.api("/api/value", { key: "API_KEY", value: "" }));
    expect(r).toMatchObject({ saved: false, message: copy.EMPTY_VALUE_WARNING });
    const q = json(await f.api("/api/value", { key: "API_KEY", value: "a b" }));
    expect(q).toMatchObject({ saved: false, message: copy.QUOTING_WARNING });
  });
});

describe("(c) and (d) over HTTP", () => {
  it("a dangling .env.local link: SYMLINK copy on write; reveal refused", async () => {
    fs.writeFileSync(p(".env"), "API_KEY=base\n", { mode: 0o600 });
    fs.symlinkSync(p("nowhere"), p(".env.local"));
    const f = await start();
    const r = await f.api("/api/value", { key: "API_KEY", value: SECRET });
    expect(r.status).toBe(409);
    expect(json(r).error).toBe(copy.SYMLINK_TARGET);
    expect((await f.api("/api/reveal", { key: "API_KEY" })).status).toBe(409);
  });

  it("a case-variant .ENV.LOCAL: write and reveal refused with the odd-file copy; nothing written or revealed", async () => {
    fs.writeFileSync(p(".env"), "API_KEY=base\n", { mode: 0o600 });
    fs.writeFileSync(p(".ENV.LOCAL"), "API_KEY=upper\n", { mode: 0o600 });
    const f = await start();
    const text = copy.oddValueFile("an unusually named value file");
    expect(text).toBe("giraffe found a value file it can't safely edit (an unusually named value file). Rename or remove it, then try again.");
    const r = await f.api("/api/value", { key: "API_KEY", value: SECRET });
    expect(r.status).toBe(409);
    expect(json(r).error).toBe(text);
    const rv = await f.api("/api/reveal", { key: "API_KEY" });
    expect(rv.status).toBe(409);
    expect(rv.body).toBe(JSON.stringify({ error: text }));
    expect(rv.body).not.toMatch(/base|upper/);
    expect(fs.readFileSync(p(".env"), "utf8")).toBe("API_KEY=base\n");
  });
});

describe("(d') Unicode-folding names over HTTP (fix round 3)", () => {
  for (const [env, planted] of [
    ["staging", ".env.\u017ftaging"],
    ["test", ".env.te\ufb06"],
  ] as const) {
    it(`env ${env} with ${JSON.stringify(planted)}: write and reveal refused, nothing written or revealed`, async () => {
      fs.writeFileSync(p(".env.schema"), `# @currentEnv=$APP_ENV @defaultSensitive=false\n\nAPP_ENV=${env}\n\n# @sensitive\nAPI_KEY=\n`);
      fs.writeFileSync(p(".env"), "API_KEY=base\n", { mode: 0o600 });
      fs.writeFileSync(p(planted), "API_KEY=planted\n", { mode: 0o600 });
      const f = await start();
      const text = copy.oddValueFile("an unusually named value file");
      const r = await f.api("/api/value", { key: "API_KEY", value: SECRET });
      expect(r.status).toBe(409);
      expect(json(r).error).toBe(text);
      const rv = await f.api("/api/reveal", { key: "API_KEY" });
      expect(rv.status).toBe(409);
      expect(rv.body).toBe(JSON.stringify({ error: text }));
      expect(fs.readFileSync(p(".env"), "utf8")).toBe("API_KEY=base\n");
    });
  }
});

