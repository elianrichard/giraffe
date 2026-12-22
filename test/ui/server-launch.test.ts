// Task 13 server changes: launch code out of argv (redirect page), the Sec-Fetch navigation rule for GET /, the
// hoisted JSON-body gate, the route table's 404/405, limits validation and the async onClose fix.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_LIMITS, LAUNCH_CODE_TTL_MS, MAX_BODY_BYTES, startUi } from "../../src/ui/server.js";
import { DUMMY_PROJECT, boot, closeAll, handles, urlInLaunchPage } from "./harness.js";

afterEach(closeAll);

const exists = (p: string) => fs.existsSync(p);
const modeOf = (p: string) => fs.lstatSync(p).mode & 0o777;

describe("launch code out of argv", () => {
  it("the opener receives only a file:// URL of a 0600 page in a fresh 0700 temp dir outside the project", async () => {
    const f = await boot();
    const fileUrl = f.fileUrls[0]!;
    expect(fileUrl.startsWith("file://")).toBe(true);
    const code = f.codeFromLastUrl();
    expect(code.length).toBeGreaterThanOrEqual(22);
    expect(fileUrl).not.toContain(code);
    const file = fileURLToPath(fileUrl);
    const dir = path.dirname(file);
    expect(modeOf(file)).toBe(0o600);
    expect(modeOf(dir)).toBe(0o700);
    expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    // a FIXED per-user parent (one deny path for Task 15): <tmpdir>/giraffe-launch-<uid>, 0700, owned by us, not a link
    const parent = path.dirname(dir);
    expect(parent).toBe(path.join(fs.realpathSync(os.tmpdir()), `giraffe-launch-${process.getuid!()}`));
    expect(fs.lstatSync(parent).isDirectory()).toBe(true);
    expect(modeOf(parent)).toBe(0o700);
    expect(fs.lstatSync(parent).uid).toBe(process.getuid!());
    expect(path.basename(dir)).toMatch(/^[A-Za-z0-9_-]{12}-[A-Za-z0-9]{6}$/);
    expect(fs.readdirSync(dir)).toEqual(["open-giraffe.html"]);
    // the page holds the tokenized URL (and has no script)
    const html = fs.readFileSync(file, "utf8");
    expect(html).toContain(code);
    expect(html).not.toMatch(/<script/i);
    expect(html).toMatch(/<meta name="referrer" content="no-referrer">/);
  });

  it("the default opener's spawn argv never contains the code (injected spawn)", async () => {
    const calls: Array<{ cmd: string; args: string[]; url: string }> = [];
    const spawn = (cmd: string, args: string[]) => void calls.push({ cmd, args, url: urlInLaunchPage(args.at(-1)!) });
    const h = await startUi(DUMMY_PROJECT, { spawn, schedule: () => () => {} });
    handles.push(h);
    h.open("req_1");
    h.open();
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.args.at(-1)!.startsWith("file://")).toBe(true);
      const code = new URL(c.url).searchParams.get("code")!;
      expect(code.length).toBeGreaterThanOrEqual(22);
      for (const a of [c.cmd, ...c.args]) {
        expect(a).not.toContain(code);
        expect(a).not.toContain("http:");
        expect(a).not.toContain("127.0.0.1");
      }
    }
    expect(calls[0]!.url).toContain("request=req_1");
    expect(calls[1]!.url).not.toContain("request="); // second page: no request id
  });

  it("removes the page and its directory after the first successful code exchange", async () => {
    const f = await boot();
    const dir = path.dirname(fileURLToPath(f.fileUrls[0]!));
    expect(exists(dir)).toBe(true);
    expect((await f.post("/api/session", { code: "wrong" })).status).toBe(401);
    expect(exists(dir)).toBe(true); // a failed attempt does not consume it
    await f.login();
    expect(exists(dir)).toBe(false);
  });

  it("removes the page after the code's 60 s lifetime (idle tick)", async () => {
    const f = await boot();
    const dir = path.dirname(fileURLToPath(f.fileUrls[0]!));
    f.clock.t += LAUNCH_CODE_TTL_MS - 1;
    f.tick();
    expect(exists(dir)).toBe(true);
    f.clock.t += 1;
    f.tick();
    expect(exists(dir)).toBe(false);
  });

  it("removes the page on close(), and a second open() removes the first page", async () => {
    const f = await boot();
    const first = path.dirname(fileURLToPath(f.fileUrls[0]!));
    f.handle.open();
    const second = path.dirname(fileURLToPath(f.fileUrls[1]!));
    expect(exists(first)).toBe(false);
    expect(exists(second)).toBe(true);
    await f.handle.close();
    expect(exists(second)).toBe(false);
  });

  it("refuses to write the page inside the project (opener not called, nothing left behind)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-proj-"));
    try {
      const seen: string[] = [];
      const h = await startUi({ ...DUMMY_PROJECT, root }, { opener: (u) => void seen.push(u), launchDir: root, schedule: () => () => {} });
      handles.push(h);
      h.open();
      expect(seen).toEqual([]);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

const PARENT = `giraffe-launch-${process.getuid!()}`;

describe("fixed launch parent directory", () => {
  it("open() reports failure (false) when the parent cannot be made safe, true when the page was handed over", async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-base-")));
    try {
      fs.writeFileSync(path.join(base, PARENT), "not a directory");
      const seen: string[] = [];
      const h = await startUi(DUMMY_PROJECT, { opener: (u) => void seen.push(u), launchDir: base, schedule: () => () => {} });
      handles.push(h);
      expect(h.open()).toBe(false);
      expect(seen).toEqual([]);
      fs.rmSync(path.join(base, PARENT));
      expect(h.open()).toBe(true);
      expect(seen).toHaveLength(1);
      // another user's name is not ours: a different uid's parent is never touched
      expect(fs.readdirSync(base)).toEqual([PARENT]);
      await h.close();
      expect(h.open()).toBe(false); // closed: nothing opened
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses a parent that is a symlink or not 0700 (opener not called)", async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-base-")));
    try {
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-elsewhere-"));
      fs.symlinkSync(elsewhere, path.join(base, PARENT));
      const seen: string[] = [];
      const h = await startUi(DUMMY_PROJECT, { opener: (u) => void seen.push(u), launchDir: base, schedule: () => () => {} });
      handles.push(h);
      h.open();
      expect(seen).toEqual([]);
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      fs.rmSync(path.join(base, PARENT));
      fs.rmSync(elsewhere, { recursive: true });
      fs.mkdirSync(path.join(base, PARENT), { mode: 0o755 });
      fs.chmodSync(path.join(base, PARENT), 0o755);
      h.open();
      // ours, a plain directory: it is tightened to 0700 and used
      expect(seen).toHaveLength(1);
      expect(modeOf(path.join(base, PARENT))).toBe(0o700);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("Sec-Fetch navigation rule", () => {
  const nav = (site: string, mode: string, dest: string) => ({ "Sec-Fetch-Site": site, "Sec-Fetch-Mode": mode, "Sec-Fetch-Dest": dest });

  it("GET / is served for a cross-site top-level navigation (navigate + document), e.g. from the file:// page", async () => {
    const f = await boot();
    for (const site of ["cross-site", "same-site", "none", "same-origin"]) {
      const r = await f.call({ path: `/?code=${f.codeFromLastUrl()}`, headers: nav(site, "navigate", "document") });
      expect(r.status, site).toBe(200);
      expect(r.body).not.toContain(f.codeFromLastUrl()); // the shell never reflects the code
    }
  });

  it("GET / with a cross-site no-cors, cors, or non-document request is still rejected", async () => {
    const f = await boot();
    for (const [mode, dest] of [
      ["no-cors", "document"],
      ["cors", "document"],
      ["navigate", "iframe"],
      ["navigate", "empty"],
      ["no-cors", "script"],
      ["navigate, navigate", "document"],
    ]) {
      expect((await f.call({ path: "/", headers: nav("cross-site", mode!, dest!) })).status, `${mode} ${dest}`).toBe(403);
    }
    expect((await f.call({ path: "/", headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" } })).status).toBe(403);
    expect((await f.call({ path: "/", headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "document" } })).status).toBe(403);
  });

  it("every other path keeps the strict rule, including /api/* with a valid token", async () => {
    const f = await boot();
    const token = await f.login();
    for (const p of ["/app.js", "/app.css", "/nope", "/api/ping", "/api/state", "//", "/index.html"]) {
      const r = await f.call({ path: p, headers: { ...nav("cross-site", "navigate", "document"), "X-Giraffe-Token": token } });
      expect(r.status, p).toBe(403);
    }
    const post = await f.post("/api/session", { code: "x" }, nav("cross-site", "navigate", "document"));
    expect(post.status).toBe(403);
  });
});

describe("one JSON-body gate for every POST, before routing", () => {
  it("415 / 413 / 400 apply to every POST path, before the route or the token is looked at", async () => {
    const f = await boot();
    for (const p of ["/api/value", "/api/reveal", "/api/nope", "/nope", "/api/changes/x/approve"]) {
      expect((await f.call({ method: "POST", path: p, body: "{}", headers: { Origin: f.origin, "Content-Type": "text/plain" } })).status, p).toBe(415);
      expect((await f.post(p, "x".repeat(MAX_BODY_BYTES + 1))).status, p).toBe(413);
      expect((await f.post(p, "{not json")).status, p).toBe(400);
      for (const body of ["[]", "1", "null", '"s"', ""]) expect((await f.post(p, body)).status, `${p} ${body}`).toBe(400);
    }
  });

  it("parse errors are fixed text", async () => {
    const f = await boot();
    const r = await f.post("/api/value", '{"value":"SENTINEL_abc');
    expect(r.body).toBe('{"error":"bad request"}');
  });
});

describe("route table", () => {
  it("unknown routes are 404; a known path with the wrong method is 405 with Allow, after the token check", async () => {
    const f = await boot();
    const token = await f.login();
    const t = { "X-Giraffe-Token": token };
    expect((await f.call({ path: "/api/nope", headers: t })).status).toBe(404);
    const getPing = await f.post("/api/ping", {}, t);
    expect(getPing.status).toBe(405);
    expect(getPing.headers.allow).toBe("GET");
    // without a token the same probes are a uniform 401 (no route oracle)
    expect((await f.call({ path: "/api/nope" })).status).toBe(401);
    expect((await f.post("/api/ping", {})).status).toBe(401);
  });
});

describe("limits and onClose", () => {
  it("DEFAULT_LIMITS is frozen", () => {
    expect(Object.isFrozen(DEFAULT_LIMITS)).toBe(true);
  });

  it("rejects non-finite, zero, negative and fractional limit values", async () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      for (const k of Object.keys(DEFAULT_LIMITS)) {
        await expect(startUi(DUMMY_PROJECT, { limits: { [k]: bad }, schedule: () => () => {} }), `${k}=${bad}`).rejects.toThrow(RangeError);
      }
    }
  });

  it("an async onClose that rejects does not produce an unhandled rejection", async () => {
    const seen = vi.fn();
    process.on("unhandledRejection", seen);
    try {
      const h = await startUi(DUMMY_PROJECT, { onClose: () => Promise.reject(new Error("boom")), schedule: () => () => {} });
      await h.close();
      await new Promise((r) => setTimeout(r, 20));
      expect(seen).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", seen);
    }
  });
});
