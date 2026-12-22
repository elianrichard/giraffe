import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import * as http from "node:http";
import * as os from "node:os";
import * as net from "node:net";
import * as path from "node:path";
import type { Project } from "../../src/core/project.js";
import { CSP, LAUNCH_CODE_TTL_MS, MAX_BODY_BYTES, SERVER_IDLE_MS, SESSION_IDLE_MS, startUi } from "../../src/ui/server.js";
import type { UiHandle, UiLimits } from "../../src/ui/server.js";
import { RequestStore } from "../../src/ui/requests.js";

const project = { root: "/nonexistent-giraffe-test", schemaPath: "/nonexistent-giraffe-test/.env.schema", valueFiles: [] } as Project;
const MIN = 60_000;

interface Resp {
  status: number;
  headers: http.IncomingHttpHeaders;
  rawHeaders: string[];
  body: string;
  socket: net.Socket;
}
interface CallOpts {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  host?: string | null;
}

interface Fixture {
  handle: UiHandle;
  port: number;
  clock: { t: number };
  urls: string[];
  tick: () => void;
  tty: { value: boolean };
  requests: RequestStore;
  origin: string;
  call: (o?: CallOpts) => Promise<Resp>;
  post: (p: string, body: unknown, headers?: Record<string, string>) => Promise<Resp>;
  login: () => Promise<string>;
  codeFromLastUrl: () => string;
}

const open: UiHandle[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});

async function boot(extra: { onClose?: () => void; limits?: Partial<UiLimits> } = {}): Promise<Fixture> {
  const clock = { t: 1_000_000 };
  const urls: string[] = [];
  const ticks: Array<() => void> = [];
  const tty = { value: false };
  const requests = new RequestStore({ now: () => clock.t });
  const handle = await startUi(project, {
    opener: (u) => void urls.push(u),
    now: () => clock.t,
    requests,
    schedule: (fn) => {
      ticks.push(fn);
      return () => ticks.splice(0);
    },
    isTTY: () => tty.value,
    ...extra,
  });
  open.push(handle);
  // The port is only learnt through the opener URL, which is exactly what a real caller sees.
  handle.open();
  const port = Number(new URL(urls[0]!).port);
  const origin = `http://127.0.0.1:${port}`;
  const call = (o: CallOpts = {}) =>
    new Promise<Resp>((resolve, reject) => {
      const headers: Record<string, string> = { ...(o.host === null ? {} : { Host: o.host ?? `127.0.0.1:${port}` }), ...o.headers };
      const req = http.request({ host: "127.0.0.1", port, method: o.method ?? "GET", path: o.path ?? "/", headers, agent: false, setHost: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks).toString("utf8"), socket: res.socket }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(o.body);
    });
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    call({ method: "POST", path: p, body: typeof body === "string" ? body : JSON.stringify(body), headers: { Origin: origin, "Content-Type": "application/json", ...headers } });
  const codeFromLastUrl = () => new URL(urls[urls.length - 1]!).searchParams.get("code")!;
  const login = async () => {
    const r = await post("/api/session", { code: codeFromLastUrl() });
    expect(r.status).toBe(200);
    return (JSON.parse(r.body) as { token: string }).token;
  };
  return { handle, port, clock, urls, tick: () => ticks.forEach((f) => f()), tty, requests, origin, call, post, login, codeFromLastUrl };
}

/** Raw TCP, for requests node's http client will not build (HTTP/1.0, duplicate Host, CONNECT...). Resolves with whatever came back. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(text));
    let out = "";
    s.on("data", (d) => (out += d.toString("latin1")));
    s.on("close", () => resolve(out));
    s.on("error", () => resolve(out));
    setTimeout(() => s.destroy(), 1500).unref();
  });
}
const statusOf = (rawResponse: string) => Number(/^HTTP\/1\.[01] (\d{3})/.exec(rawResponse)?.[1] ?? 0);

describe("network binding and Host", () => {
  it("listens on 127.0.0.1 only", async () => {
    const f = await boot();
    const srvSource = fs.readFileSync(path.resolve("src/ui/server.ts"), "utf8");
    expect(srvSource).toMatch(/listen\(0, "127\.0\.0\.1"/);
    // the opener URL names 127.0.0.1, and the port really answers there
    expect(new URL(f.urls[0]!).hostname).toBe("127.0.0.1");
    expect((await f.call()).status).toBe(200);
    // not reachable through the IPv6 loopback (a 127.0.0.1-only bind refuses ::1)
    const v6 = await new Promise<string>((resolve) => {
      const s = net.connect(f.port, "::1");
      s.on("connect", () => {
        s.destroy();
        resolve("connected");
      });
      s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
    });
    expect(v6).not.toBe("connected");
  });

  it("is bound to loopback only: the listening socket is 127.0.0.1 and the LAN address refuses", async () => {
    const f = await boot();
    const lan = Object.values(os.networkInterfaces())
      .flat()
      .find((i) => i && i.family === "IPv4" && !i.internal);
    if (lan) {
      const code = await new Promise<string>((resolve) => {
        const s = net.connect({ host: lan.address, port: f.port });
        s.on("connect", () => {
          s.destroy();
          resolve("connected");
        });
        s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
        setTimeout(() => {
          s.destroy();
          resolve("timeout");
        }, 2000).unref();
      });
      expect(code).not.toBe("connected");
    }
    let listing = "";
    try {
      listing = execFileSync("lsof", ["-nP", `-iTCP:${f.port}`, "-sTCP:LISTEN"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      // lsof missing or no permission: the LAN-refusal check above still ran
    }
    if (listing) {
      expect(listing).toContain(`127.0.0.1:${f.port}`);
      expect(listing).not.toMatch(new RegExp(`(\\*|0\\.0\\.0\\.0|\\[::\\]):${f.port}\\b`));
    }
  });

  it("rejects Host: evil.example:PORT with 421", async () => {
    const f = await boot();
    expect((await f.call({ host: `evil.example:${f.port}` })).status).toBe(421);
    expect((await f.call({ host: "evil.example" })).status).toBe(421);
  });

  it("rejects Host 127.0.0.1 with the wrong port", async () => {
    const f = await boot();
    expect((await f.call({ host: `127.0.0.1:${f.port + 1}` })).status).toBe(421);
    expect((await f.call({ host: "127.0.0.1" })).status).toBe(421);
    expect((await f.call({ host: `localhost:${f.port + 1}` })).status).toBe(421);
  });

  it("accepts exactly 127.0.0.1:PORT and localhost:PORT", async () => {
    const f = await boot();
    expect((await f.call({ host: `127.0.0.1:${f.port}` })).status).toBe(200);
    expect((await f.call({ host: `localhost:${f.port}` })).status).toBe(200);
  });

  it.each([
    ["suffix", (p: number) => `127.0.0.1:${p}.evil.com`],
    ["trailing dot", (p: number) => `localhost.:${p}`],
    ["uppercase", (p: number) => `LOCALHOST:${p}`],
    ["IPv6 loopback", (p: number) => `[::1]:${p}`],
    ["userinfo", (p: number) => `evil.com@127.0.0.1:${p}`],
    ["trailing space-ish", (p: number) => `127.0.0.1:${p}/`],
    ["empty", () => ""],
  ])("rejects odd Host form: %s", async (_name, mk) => {
    const f = await boot();
    expect((await f.call({ host: mk(f.port) })).status).toBe(421);
  });

  it("rejects a missing Host and a duplicate Host header", async () => {
    const f = await boot();
    expect(statusOf(await raw(f.port, "GET / HTTP/1.0\r\n\r\n"))).toBe(421);
    expect(statusOf(await raw(f.port, "GET / HTTP/1.1\r\nConnection: close\r\n\r\n"))).toBe(421);
    // good Host first, evil second (and the reverse): node keeps only the first, so the server counts raw headers
    const good = `127.0.0.1:${f.port}`;
    expect(statusOf(await raw(f.port, `GET / HTTP/1.1\r\nHost: ${good}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`))).toBe(421);
    expect(statusOf(await raw(f.port, `GET / HTTP/1.1\r\nHost: evil.example\r\nHost: ${good}\r\nConnection: close\r\n\r\n`))).toBe(421);
  });

  it("rejects an absolute-form request target as an unknown path (404)", async () => {
    const f = await boot();
    const r = await raw(f.port, `GET http://127.0.0.1:${f.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nConnection: close\r\n\r\n`);
    expect(statusOf(r)).toBe(404);
  });
});

describe("Origin, Sec-Fetch-Site and CORS", () => {
  it("rejects a POST with a foreign or missing Origin with 403", async () => {
    const f = await boot();
    const body = JSON.stringify({ code: "x" });
    const json = { "Content-Type": "application/json" };
    expect((await f.call({ method: "POST", path: "/api/session", body, headers: json })).status).toBe(403); // missing
    for (const bad of [
      "http://evil.example",
      `http://evil.example:${f.port}`,
      "null",
      `${f.origin}.evil.com`,
      `http://evil.com/${f.origin}`,
      `http://127.0.0.1:${f.port + 1}`,
      `https://127.0.0.1:${f.port}`,
      f.origin.toUpperCase(),
      `${f.origin}/`,
      `http://sub.localhost:${f.port}`,
      `http://notlocalhost:${f.port}`,
    ]) {
      const r = await f.call({ method: "POST", path: "/api/session", body, headers: { ...json, Origin: bad } });
      expect(r.status, `Origin ${bad}`).toBe(403);
    }
    // both allowed origins pass the origin gate (a wrong code is then 401, not 403)
    expect((await f.post("/api/session", { code: "x" }, { Origin: `http://localhost:${f.port}` })).status).toBe(401);
    expect((await f.post("/api/session", { code: "x" })).status).toBe(401);
  });

  it("requires Origin on every state-changing method (PUT, PATCH, DELETE too)", async () => {
    const f = await boot();
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect((await f.call({ method, path: "/api/session" })).status, method).toBe(403);
      expect((await f.call({ method, path: "/api/session", headers: { Origin: "http://evil.example" } })).status, method).toBe(403);
    }
    // with a good Origin they are merely "not allowed" (no route), never accepted
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      expect((await f.call({ method, path: "/api/session", headers: { Origin: f.origin } })).status, method).toBe(405);
    }
  });

  it("sends no Access-Control-* headers, and answers a preflight OPTIONS with 405", async () => {
    const f = await boot();
    const all = [
      await f.call(),
      await f.call({ path: "/app.js" }),
      await f.call({ path: "/nope" }),
      await f.call({ path: "/api/ping" }),
      await f.post("/api/session", { code: "bad" }),
      await f.call({ method: "OPTIONS", path: "/api/session", headers: { Origin: "http://evil.example", "Access-Control-Request-Method": "POST" } }),
      await f.call({ method: "OPTIONS", path: "/api/session", headers: { Origin: f.origin, "Access-Control-Request-Method": "POST" } }),
    ];
    for (const r of all) expect(r.rawHeaders.filter((h) => /^access-control-/i.test(h))).toEqual([]);
    const pre = all[5]!;
    expect([405, 403]).toContain(pre.status); // foreign origin may be refused earlier; the same-origin one is 405
    expect(all[6]!.status).toBe(405);
  });

  it("a request with Sec-Fetch-Site cross-site is rejected", async () => {
    const f = await boot();
    for (const v of ["cross-site", "same-site", "bogus", ""]) {
      expect((await f.call({ headers: { "Sec-Fetch-Site": v } })).status, `GET / ${v}`).toBe(403);
      expect((await f.call({ path: "/app.js", headers: { "Sec-Fetch-Site": v } })).status, `GET /app.js ${v}`).toBe(403);
      expect((await f.post("/api/session", { code: "x" }, { "Sec-Fetch-Site": v })).status, `POST ${v}`).toBe(403);
    }
    expect((await f.call({ headers: { "Sec-Fetch-Site": "same-origin" } })).status).toBe(200);
    expect((await f.call({ headers: { "Sec-Fetch-Site": "none" } })).status).toBe(200);
  });
});

describe("methods", () => {
  it("rejects HEAD, TRACE, OPTIONS and unknown methods with 405", async () => {
    const f = await boot();
    for (const method of ["HEAD", "TRACE", "OPTIONS", "PROPFIND"]) {
      const r = await f.call({ method });
      expect(r.status, method).toBe(405);
      expect(r.body.includes("Host")).toBe(false); // a TRACE must not reflect the request
    }
  });

  it("answers OPTIONS and every other non-GET/POST method with 405 on unknown paths too, including OPTIONS *", async () => {
    const f = await boot();
    for (const path of ["/nope", "/api/unknown", "/", "/app.js", "/api/ping"]) {
      for (const method of ["OPTIONS", "HEAD", "TRACE", "PUT", "PATCH", "DELETE"]) {
        const r = await f.call({ method, path, headers: { Origin: f.origin } });
        expect(r.status, `${method} ${path}`).toBe(405);
        expect(r.rawHeaders.filter((h) => /^access-control-/i.test(h))).toEqual([]);
      }
    }
    const star = await raw(f.port, `OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nConnection: close\r\n\r\n`);
    expect(statusOf(star)).toBe(405);
    expect(star.toLowerCase()).not.toContain("access-control-");
    expect(statusOf(await raw(f.port, `OPTIONS * HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n`))).toBe(421);
  });

  it("rejects CONNECT and Upgrade", async () => {
    const f = await boot();
    const c = await raw(f.port, `CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n`);
    expect(statusOf(c)).toBe(405);
    const u = await raw(f.port, `GET / HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    expect(statusOf(u)).toBe(0); // socket destroyed, no response
  });

  it("returns 405 for the wrong method on a known route, 404 for unknown routes", async () => {
    const f = await boot();
    expect((await f.post("/app.js", {})).status).toBe(405);
    expect((await f.call({ path: "/api/session" })).status).toBe(405); // GET on session
    expect((await f.call({ path: "/nope" })).status).toBe(404);
    const token = await f.login();
    expect((await f.call({ path: "/api/other", headers: { "X-Giraffe-Token": token } })).status).toBe(404);
    expect((await f.post("/api/ping", {}, { "X-Giraffe-Token": token })).status).toBe(405);
  });

  it("handles Content-Length + Transfer-Encoding smuggling-ish input without serving a second request", async () => {
    const f = await boot();
    const host = `127.0.0.1:${f.port}`;
    const r = await raw(
      f.port,
      `POST /api/session HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${f.origin}\r\nContent-Type: application/json\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /api/ping HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
    );
    const statuses = [...r.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((m) => Number(m[1]));
    expect(statuses.every((s) => s >= 400)).toBe(true); // node refuses the ambiguous framing; nothing succeeds
  });
});

describe("response headers and CSP", () => {
  it("sends a strict Content-Security-Policy", async () => {
    const f = await boot();
    expect(CSP).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    for (const r of [await f.call(), await f.call({ path: "/app.js" }), await f.call({ path: "/nope" }), await f.call({ host: "evil.example" })]) {
      expect(r.headers["content-security-policy"]).toBe(CSP);
    }
  });

  it("sets the hardening headers on every response and never Set-Cookie or X-Powered-By", async () => {
    const f = await boot();
    const token = await f.login();
    const responses = [
      await f.call(),
      await f.call({ path: "/app.css" }),
      await f.call({ path: "/missing" }),
      await f.call({ host: "evil.example" }),
      await f.call({ path: "/api/ping" }),
      await f.call({ path: "/api/ping", headers: { "X-Giraffe-Token": token } }),
      await f.post("/api/session", { code: "bad" }),
      await f.post("/api/session", "not json"),
      await f.call({ method: "POST", path: "/api/session", headers: { Origin: f.origin, "Content-Type": "text/plain" }, body: "{}" }),
    ];
    for (const r of responses) {
      expect(r.headers["referrer-policy"]).toBe("no-referrer");
      expect(r.headers["cache-control"]).toBe("no-store");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["cross-origin-opener-policy"]).toBe("same-origin");
      expect(r.headers["cross-origin-resource-policy"]).toBe("same-origin");
      expect(r.headers["set-cookie"]).toBeUndefined();
      expect(r.headers["x-powered-by"]).toBeUndefined();
    }
  });

  it("serves the fixed static map with the right types, and the shell never echoes the launch code", async () => {
    const f = await boot();
    const code = f.codeFromLastUrl();
    const shell = await f.call({ path: `/?code=${code}` });
    expect(shell.status).toBe(200);
    expect(shell.headers["content-type"]).toMatch(/^text\/html/);
    expect(shell.body).not.toContain(code);
    expect(shell.body).not.toMatch(/https?:\/\//); // no external references
    expect(shell.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>|\son\w+=|style=/i); // no inline script or style
    expect((await f.call({ path: "/app.js" })).headers["content-type"]).toMatch(/^text\/javascript/);
    expect((await f.call({ path: "/app.css" })).headers["content-type"]).toMatch(/^text\/css/);
    // the code in the query string is inert: it does not consume the code
    expect((await f.post("/api/session", { code })).status).toBe(200);
  });
});

describe("no path or filename from a request is used", () => {
  it("no endpoint accepts a path or filename in a request", async () => {
    const f = await boot();
    const token = await f.login();
    const fixed404 = (await f.call({ path: "/definitely-missing" })).body;
    for (const p of [
      "/..%2f..%2fetc/passwd",
      "/%2e%2e/",
      "/%2e%2e/%2e%2e/etc/passwd",
      "/app.js/../../x",
      "/../../etc/passwd",
      "/app.js/",
      "/app.js%00.txt",
      "/APP.JS",
      "/./app.js",
      "//app.js",
      "/package.json",
      "/.env",
      "/src/ui/server.ts",
      "/%2e%2e%2fpackage.json",
      "/app%2ejs",
      "/\\app.js",
    ]) {
      const r = await f.call({ path: p });
      expect(r.status, p).toBe(404);
      expect(r.body, p).toBe(fixed404); // fixed body, no path reflected
    }
    // ?file= and ?path= are ignored: same bytes as the plain page
    const plain = (await f.call({ path: "/" })).body;
    for (const q of ["/?file=/etc/passwd", "/?path=../../etc/passwd", "/?file=package.json&path=.env"]) {
      const r = await f.call({ path: q });
      expect(r.status).toBe(200);
      expect(r.body).toBe(plain);
    }
    for (const q of ["/api/ping?file=/etc/passwd", "/api/ping?path=.env"]) {
      const r = await f.call({ path: q, headers: { "X-Giraffe-Token": token } });
      expect(r.body).toBe(JSON.stringify({ ok: true }));
    }
    // a file/path property in a POST body is ignored too
    expect((await f.post("/api/session", { code: "bad", file: "/etc/passwd", path: "../x" })).status).toBe(401);
  });

  it("imports no fs, writes nothing to disk, and imports nothing from src/mcp", () => {
    for (const file of ["src/ui/server.ts", "src/ui/requests.ts"]) {
      const src = stripComments(fs.readFileSync(path.resolve(file), "utf8"));
      expect(src, file).not.toMatch(/node:fs|from "fs"|require\(["']fs/);
      expect(src, file).not.toMatch(/writeFile|appendFile|createWriteStream|mkdir|rename\(|unlink/);
      expect(src, file).not.toMatch(/mcp\//);
      const imports = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]!);
      expect(imports.filter((i) => i.startsWith(".") && !/^\.\/requests\.js$|^\.\.\/core\/project\.js$/.test(i)), file).toEqual([]);
    }
    expect(fs.readFileSync(path.resolve("src/ui/server.ts"), "utf8")).toMatch(/import type \{ Project \} from "\.\.\/core\/project\.js"/);
  });

  it("has no top-level side effects: importing listens on nothing (startUi is the only entry)", () => {
    const src = stripComments(fs.readFileSync(path.resolve("src/ui/server.ts"), "utf8"));
    expect(src.match(/\.listen\(/g)?.length).toBe(1);
    expect(src.indexOf(".listen(")).toBeGreaterThan(src.indexOf("export async function startUi"));
  });
});

describe("launch code and session", () => {
  it("launch code works once, then 401; and expires after 60 seconds", async () => {
    const f = await boot();
    const code = f.codeFromLastUrl();
    expect(code.length).toBeGreaterThanOrEqual(22); // >= 128 bits as base64url
    const first = await f.post("/api/session", { code });
    expect(first.status).toBe(200);
    const second = await f.post("/api/session", { code });
    expect(second.status).toBe(401);

    // expiry: a fresh code, used at 60 s, fails; at 59.999 s it works
    f.handle.open();
    const c2 = f.codeFromLastUrl();
    f.clock.t += LAUNCH_CODE_TTL_MS - 1;
    expect((await f.post("/api/session", { code: c2 })).status).toBe(200);
    f.handle.open();
    const c3 = f.codeFromLastUrl();
    f.clock.t += LAUNCH_CODE_TTL_MS;
    expect((await f.post("/api/session", { code: c3 })).status).toBe(401);
  });

  it("open() again after expiry issues a fresh launch code; a new open() invalidates the previous one", async () => {
    const f = await boot();
    const c1 = f.codeFromLastUrl();
    f.clock.t += LAUNCH_CODE_TTL_MS + 1;
    f.handle.open();
    const c2 = f.codeFromLastUrl();
    expect(c2).not.toBe(c1);
    expect((await f.post("/api/session", { code: c1 })).status).toBe(401);
    expect((await f.post("/api/session", { code: c2 })).status).toBe(200);
    f.handle.open();
    const c3 = f.codeFromLastUrl();
    f.handle.open();
    const c4 = f.codeFromLastUrl();
    expect((await f.post("/api/session", { code: c3 })).status).toBe(401);
    expect((await f.post("/api/session", { code: c4 })).status).toBe(200); // only the latest code is live
  });

  it("failed code attempts all look identical (uniform 401), and 5 failures burn the live code", async () => {
    const f = await boot();
    const code = f.codeFromLastUrl();
    const bodies = new Set<string>();
    const headerSets = new Set<string>();
    const collect = (r: Resp) => {
      bodies.add(r.body);
      headerSets.add(JSON.stringify(Object.keys(r.headers).filter((h) => !["date", "connection", "keep-alive"].includes(h)).sort()));
      expect(r.status).toBe(401);
    };
    collect(await f.post("/api/session", { code: "wrong" }));
    collect(await f.post("/api/session", { code: "" }));
    collect(await f.post("/api/session", { code: "x".repeat(10_000) }));
    collect(await f.post("/api/session", { code: code.slice(0, -1) }));
    collect(await f.post("/api/session", { code: code + "A" }));
    // five failures so far: the right code no longer works either, and looks the same
    collect(await f.post("/api/session", { code }));
    // expired and already-used causes look the same
    f.handle.open();
    const c2 = f.codeFromLastUrl();
    expect((await f.post("/api/session", { code: c2 })).status).toBe(200);
    collect(await f.post("/api/session", { code: c2 })); // used
    f.handle.open();
    const c3 = f.codeFromLastUrl();
    f.clock.t += LAUNCH_CODE_TTL_MS + 1;
    collect(await f.post("/api/session", { code: c3 })); // expired
    expect(bodies.size).toBe(1);
    expect(headerSets.size).toBe(1);
    // open() mints a fresh budget
    f.handle.open();
    expect((await f.post("/api/session", { code: f.codeFromLastUrl() })).status).toBe(200);
  });

  it("session token is >=256-bit, accepted from the header and never set as a cookie or taken from query/body", async () => {
    const f = await boot();
    const r = await f.post("/api/session", { code: f.codeFromLastUrl() });
    expect(r.headers["set-cookie"]).toBeUndefined();
    const token = (JSON.parse(r.body) as { token: string }).token;
    expect(Buffer.from(token, "base64url").length).toBeGreaterThanOrEqual(32);
    const ok = await f.call({ path: "/api/ping", headers: { "X-Giraffe-Token": token } });
    expect(ok.status).toBe(200);
    expect(ok.headers["set-cookie"]).toBeUndefined();
    // not from a cookie, query string, other headers, or a body
    expect((await f.call({ path: "/api/ping", headers: { Cookie: `token=${token}; giraffe=${token}` } })).status).toBe(401);
    expect((await f.call({ path: `/api/ping?token=${token}&x-giraffe-token=${token}` })).status).toBe(401);
    expect((await f.call({ path: "/api/ping", headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await f.post("/api/ping", { token })).status).toBe(401);
    expect((await f.call({ path: "/api/ping", headers: { "X-Giraffe-Token": token + "x" } })).status).toBe(401);
    expect((await f.call({ path: "/api/ping", headers: { "X-Giraffe-Token": "" } })).status).toBe(401);
  });

  it("GET /api/ping without the session token returns 401, and {ok:true} with it", async () => {
    const f = await boot();
    const no = await f.call({ path: "/api/ping" });
    expect(no.status).toBe(401);
    const bad = await f.call({ path: "/api/ping", headers: { "X-Giraffe-Token": "nope" } });
    expect(bad.status).toBe(401);
    expect(bad.body).toBe(no.body);
    const token = await f.login();
    const yes = await f.call({ path: "/api/ping", headers: { "X-Giraffe-Token": token } });
    expect(yes.status).toBe(200);
    expect(JSON.parse(yes.body)).toEqual({ ok: true });
    // every /api path except POST /api/session needs the token, even unknown ones
    expect((await f.call({ path: "/api/anything" })).status).toBe(401);
  });

  it("session token expires after 30 idle minutes (sliding)", async () => {
    const f = await boot();
    const token = await f.login();
    const ping = () => f.call({ path: "/api/ping", headers: { "X-Giraffe-Token": token } });
    f.clock.t += SESSION_IDLE_MS - 1;
    expect((await ping()).status).toBe(200); // use resets the idle clock
    f.clock.t += SESSION_IDLE_MS - 1;
    expect((await ping()).status).toBe(200);
    f.clock.t += SESSION_IDLE_MS;
    expect((await ping()).status).toBe(401);
    f.clock.t += 1;
    expect((await ping()).status).toBe(401); // gone for good
  });
});

describe("request bodies", () => {
  it("POST with a non-JSON Content-Type returns 415", async () => {
    const f = await boot();
    const base = { method: "POST", path: "/api/session", body: JSON.stringify({ code: "x" }) };
    for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx", "application/json; charset=latin1", "text/json", "application/json, text/plain"]) {
      expect((await f.call({ ...base, headers: { Origin: f.origin, "Content-Type": ct } })).status, ct).toBe(415);
    }
    expect((await f.call({ ...base, headers: { Origin: f.origin } })).status).toBe(415); // none
    expect((await f.call({ ...base, headers: { Origin: f.origin, "Content-Type": "application/json; charset=utf-8" } })).status).toBe(401);
    expect((await f.call({ ...base, headers: { Origin: f.origin, "Content-Type": "application/json" } })).status).toBe(401);
  });

  it("answers invalid JSON with a fixed 400 that echoes nothing", async () => {
    const f = await boot();
    const secret = "S3CRET-MARKER-VALUE";
    for (const body of [`{"code": "${secret}`, `not json ${secret}`, "", "[]", "null", "42", `{"code": 5}`, "{}"]) {
      const r = await f.post("/api/session", body);
      expect(r.status, body).toBe(400);
      expect(r.body).toBe(JSON.stringify({ error: "bad request" }));
    }
  });

  it("rejects an oversize body with 413 and destroys the socket", async () => {
    const f = await boot();
    const big = JSON.stringify({ code: "a".repeat(MAX_BODY_BYTES + 10) });
    const r = await f.post("/api/session", big);
    expect(r.status).toBe(413);
    await new Promise<void>((resolve) => (r.socket.destroyed ? resolve() : r.socket.once("close", () => resolve())));
    expect(r.socket.destroyed).toBe(true);
    // a body exactly at the limit is read (and is simply a bad code)
    const pad = MAX_BODY_BYTES - JSON.stringify({ code: "" }).length;
    expect((await f.post("/api/session", { code: "a".repeat(pad) })).status).toBe(401);
    // declared length alone is enough, without sending the body
    const rawResp = await raw(
      f.port,
      `POST /api/session HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nOrigin: ${f.origin}\r\nContent-Type: application/json\r\nContent-Length: 1000000\r\n\r\n`,
    );
    expect(statusOf(rawResp)).toBe(413);
    // an undeclared (chunked) oversize body too
    const chunk = "a".repeat(MAX_BODY_BYTES + 1);
    const chunked = await raw(
      f.port,
      `POST /api/session HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nOrigin: ${f.origin}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`,
    );
    expect(statusOf(chunked)).toBe(413);
  });

  it("never includes an error message in a response", async () => {
    const f = await boot();
    const r = await f.post("/api/session", `{"code":`);
    expect(r.body).not.toMatch(/Unexpected|JSON|position|at /);
  });

  it("closes silent and slow-header sockets within the configured bound, and serves a legit request afterwards", async () => {
    const f = await boot({ limits: { headersTimeoutMs: 300, requestTimeoutMs: 600, keepAliveTimeoutMs: 300, checkIntervalMs: 50, maxConnections: 4 } });
    const stalled: Promise<number>[] = [];
    const t0 = Date.now();
    const stall = (write: string | null) => {
      const s = net.connect(f.port, "127.0.0.1");
      s.on("error", () => {});
      s.resume(); // read the 408 so the close handshake completes
      s.on("connect", () => write && s.write(write));
      stalled.push(new Promise((resolve) => s.on("close", () => resolve(Date.now() - t0))));
      return s;
    };
    stall(null);
    stall(null);
    stall(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nX-Slow: `);
    stall(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nX-Slow: `);
    await new Promise((r) => setTimeout(r, 100)); // the cap (4) is now saturated
    const closedAfter = await Promise.race([Promise.all(stalled), new Promise<null>((r) => setTimeout(() => r(null), 5000))]);
    expect(closedAfter, "stalled sockets were not closed").not.toBeNull();
    for (const ms of closedAfter!) expect(ms).toBeLessThan(2500); // bound = timeout + sweep interval, with slack
    expect((await f.call()).status).toBe(200);
  });

  it("defaults close stalled sockets within about 10 s (sweep interval 1 s, timeouts 5/10 s)", async () => {
    const { DEFAULT_LIMITS } = await import("../../src/ui/server.js");
    expect(DEFAULT_LIMITS.checkIntervalMs).toBeLessThanOrEqual(1000);
    expect(DEFAULT_LIMITS.headersTimeoutMs + DEFAULT_LIMITS.checkIntervalMs).toBeLessThanOrEqual(10_000);
    expect(DEFAULT_LIMITS.requestTimeoutMs + DEFAULT_LIMITS.checkIntervalMs).toBeLessThanOrEqual(11_000);
    expect(DEFAULT_LIMITS.maxConnections).toBeLessThanOrEqual(64);
    expect(fs.readFileSync(path.resolve("src/ui/server.ts"), "utf8")).toMatch(/connectionsCheckingInterval: limits\.checkIntervalMs/);
  });

  it("handles Expect itself behind the Host/Origin gate and with security headers", async () => {
    const f = await boot();
    const post = (host: string, expect_: string, origin = f.origin) =>
      raw(f.port, `POST /api/session HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nExpect: ${expect_}\r\nConnection: close\r\n\r\n`);
    const good = `127.0.0.1:${f.port}`;
    const hasHeaders = (r: string) => /content-security-policy: default-src 'none'/i.test(r) && /referrer-policy: no-referrer/i.test(r);
    const weirdBadHost = await post("evil.example", "weird");
    expect(statusOf(weirdBadHost)).toBe(421);
    expect(hasHeaders(weirdBadHost)).toBe(true);
    const contBadHost = await post("evil.example", "100-continue");
    expect(contBadHost).not.toMatch(/100 Continue/);
    expect(statusOf(contBadHost)).toBe(421);
    expect(hasHeaders(contBadHost)).toBe(true);
    const contBadOrigin = await post(good, "100-continue", "http://evil.example");
    expect(contBadOrigin).not.toMatch(/100 Continue/);
    expect(statusOf(contBadOrigin)).toBe(403);
    const weird = await post(good, "weird");
    expect(statusOf(weird)).toBe(417);
    expect(hasHeaders(weird)).toBe(true);
    expect(weird).toContain('{"error":"expectation failed"}');
    // the legitimate case: 100 Continue is sent after the gate passes, then the request proceeds
    const ok = await new Promise<string>((resolve) => {
      const s = net.connect(f.port, "127.0.0.1", () =>
        s.write(`POST /api/session HTTP/1.1\r\nHost: ${good}\r\nOrigin: ${f.origin}\r\nContent-Type: application/json\r\nContent-Length: 15\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n`),
      );
      let out = "";
      let sent = false;
      s.on("data", (d) => {
        out += d.toString();
        if (!sent && out.includes("100 Continue")) {
          sent = true;
          s.write('{"code":"nope"}');
        }
      });
      s.on("close", () => resolve(out));
      setTimeout(() => s.destroy(), 1500).unref();
    });
    expect(ok).toMatch(/^HTTP\/1\.1 100 Continue/);
    expect(ok).toMatch(/HTTP\/1\.1 401 /);
  });

  it("answers malformed requests with a fixed 400 that carries the security headers", async () => {
    const f = await boot();
    const r = await raw(f.port, "GARBAGE\r\n\r\n");
    expect(statusOf(r)).toBe(400);
    expect(r).toMatch(/content-security-policy: default-src 'none'/i);
    expect(r).toMatch(/cache-control: no-store/i);
    expect(r.endsWith('{"error":"bad request"}')).toBe(true);
  });
});

describe("handle: open, printableUrl, close", () => {
  it("open() calls the opener and returns nothing", async () => {
    const f = await boot();
    expect(f.urls).toHaveLength(1);
    const u = new URL(f.urls[0]!);
    expect(u.origin).toBe(f.origin);
    expect(u.pathname).toBe("/");
    expect([...u.searchParams.keys()]).toEqual(["code"]);
    const ret = f.handle.open("abc_DEF-123");
    expect(ret).toBeUndefined();
    expect(f.urls).toHaveLength(2);
    const u2 = new URL(f.urls[1]!);
    expect([...u2.searchParams.keys()].sort()).toEqual(["code", "request"]);
    expect(u2.searchParams.get("request")).toBe("abc_DEF-123");
    // a malformed request id is dropped, never put in the URL
    f.handle.open("a b&code=evil#x");
    expect(new URL(f.urls[2]!).searchParams.get("request")).toBeNull();
    expect([...new URL(f.urls[2]!).searchParams.keys()]).toEqual(["code"]);
  });

  it("swallows opener failures without leaking the URL", async () => {
    const urls: string[] = [];
    const h = await startUi(project, {
      opener: (u) => {
        urls.push(u);
        throw new Error(`boom ${u}`);
      },
      schedule: () => () => {},
    });
    open.push(h);
    expect(() => h.open()).not.toThrow();
    expect(urls).toHaveLength(1);
  });

  it("the handle exposes only open, printableUrl, close and isOpen", async () => {
    const f = await boot();
    // isOpen was added deliberately (Task 14 needs to learn about idle shutdown); it returns a boolean, never a URL or token
    expect(Object.keys(f.handle).sort()).toEqual(["close", "isOpen", "open", "printableUrl"]);
    expect(f.handle.isOpen()).toBe(true);
  });

  it("printableUrl returns null when stdout is not a TTY", async () => {
    const f = await boot();
    f.tty.value = false;
    expect(f.handle.printableUrl()).toBeNull();
    f.tty.value = true;
    const url = f.handle.printableUrl();
    expect(url).not.toBeNull();
    expect(new URL(url!).origin).toBe(f.origin);
    const code = new URL(url!).searchParams.get("code")!;
    expect((await f.post("/api/session", { code })).status).toBe(200); // the printed URL is the live one
    f.tty.value = false;
    expect(f.handle.printableUrl()).toBeNull(); // read at call time
  });

  it("printableUrl reads process.stdout.isTTY by default", async () => {
    const original = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const h = await startUi(project, { opener: () => {}, schedule: () => () => {} });
    open.push(h);
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      expect(h.printableUrl()).toBeNull();
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      expect(h.printableUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?code=[\w-]+$/);
    } finally {
      if (original) Object.defineProperty(process.stdout, "isTTY", original);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  });

  it("the launch code is never in any response body or header", async () => {
    const f = await boot();
    const code = f.codeFromLastUrl();
    const seen = [await f.call({ path: `/?code=${code}` }), await f.call({ path: `/app.js?code=${code}` }), await f.post("/api/session", { code: "wrong" })];
    for (const r of seen) expect(r.body + r.rawHeaders.join("\n")).not.toContain(code);
  });

  it("close() frees the port, closes live connections, and is idempotent", async () => {
    const f = await boot();
    const sock = net.connect(f.port, "127.0.0.1");
    sock.on("error", () => {});
    await new Promise((r) => sock.once("connect", r));
    const closed = new Promise<void>((r) => sock.once("close", () => r()));
    await Promise.all([f.handle.close(), f.handle.close()]);
    await closed;
    await f.handle.close();
    // the port no longer accepts connections
    const err = await new Promise<string>((resolve) => {
      const s = net.connect(f.port, "127.0.0.1");
      s.on("connect", () => {
        s.destroy();
        resolve("connected");
      });
      s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
    });
    expect(err).toBe("ECONNREFUSED");
    // and can be bound again
    await new Promise<void>((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(f.port, "127.0.0.1", () => s.close(() => resolve()));
    });
    f.handle.open(); // no-op after close, no throw
    expect(f.handle.printableUrl()).toBeNull();
  });
});

describe("idle shutdown", () => {
  const isUp = async (f: Fixture) => {
    try {
      return (await f.call()).status === 200;
    } catch {
      return false;
    }
  };
  /** Waits (bounded) until the port stops answering, WITHOUT calling close() or isOpen(): observes the tick's own shutdown. */
  const refusesWithin = async (port: number, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const refused = await new Promise<boolean>((resolve) => {
        const s = net.connect(port, "127.0.0.1");
        s.on("connect", () => {
          s.destroy();
          resolve(false);
        });
        s.on("error", () => resolve(true));
      });
      if (refused) return true;
      await new Promise((r) => setTimeout(r, 10));
    }
    return false;
  };

  it("the server closes itself after 15 idle minutes with no pending request (observed before any close())", async () => {
    const f = await boot();
    f.tty.value = true;
    f.clock.t += SERVER_IDLE_MS - 1;
    f.tick();
    expect(await isUp(f)).toBe(true);
    f.clock.t += 1; // exactly 15 minutes
    f.tick();
    expect(await refusesWithin(f.port)).toBe(true); // the TICK closed it: nobody called close()
    expect(f.handle.printableUrl()).toBeNull();
    expect(f.handle.isOpen()).toBe(false);
  });

  it("closes at exactly 15 minutes and not a millisecond earlier (no other activity)", async () => {
    const f = await boot();
    f.clock.t += SERVER_IDLE_MS - 1;
    f.tick();
    expect(await isUp(f)).toBe(true);
    f.clock.t += 1;
    f.tick();
    expect(await refusesWithin(f.port)).toBe(true);
  });

  it("stays up while a request is pending, and the idle clock starts only after it completes", async () => {
    const b = await boot();
    const id = b.requests.create(["API_KEY"]);
    b.clock.t += SERVER_IDLE_MS * 3;
    b.tick();
    expect(await isUp(b)).toBe(true);
    b.requests.markSet(id, "API_KEY");
    b.tick();
    expect(await isUp(b)).toBe(true);
    b.clock.t += SERVER_IDLE_MS - 1;
    b.tick();
    expect(await isUp(b)).toBe(true);
    b.clock.t += 1;
    b.tick();
    expect(await refusesWithin(b.port)).toBe(true);
  });

  it("authenticated activity postpones the idle shutdown", async () => {
    const f = await boot();
    const token = await f.login();
    f.clock.t += SERVER_IDLE_MS - 1;
    expect((await f.call({ path: "/api/ping", headers: { "X-Giraffe-Token": token } })).status).toBe(200);
    f.clock.t += SERVER_IDLE_MS - 1;
    f.tick();
    expect(await isUp(f)).toBe(true);
    f.clock.t += 1;
    f.tick();
    expect(await refusesWithin(f.port)).toBe(true);
  });

  it("an unauthenticated request does not postpone the idle shutdown", async () => {
    const f = await boot();
    f.clock.t += SERVER_IDLE_MS - 1;
    expect((await f.call({ path: "/api/ping" })).status).toBe(401);
    expect((await f.call()).status).toBe(200);
    expect((await f.call({ host: "evil.example" })).status).toBe(421);
    f.clock.t += 1;
    f.tick();
    expect(await refusesWithin(f.port)).toBe(true);
  });

  it("uses a real unref'd interval by default and clears it on close", async () => {
    const created: Array<ReturnType<typeof setInterval>> = [];
    const realSet = globalThis.setInterval;
    const setSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((...a: Parameters<typeof setInterval>) => {
      const t = realSet(...a);
      created.push(t);
      return t;
    }) as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      const h = await startUi(project, { opener: () => {} });
      expect(created).toHaveLength(1);
      expect(created[0]!.hasRef()).toBe(false); // does not keep the process alive
      await h.close();
      expect(clearSpy).toHaveBeenCalledWith(created[0]);
      await h.close();
      expect(clearSpy.mock.calls.filter((c) => c[0] === created[0])).toHaveLength(1);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});

describe("onClose and isOpen", () => {
  it("calls onClose once on idle close, once on explicit close, and not twice when both happen", async () => {
    const idle = vi.fn();
    const a = await boot({ onClose: idle });
    a.clock.t += SERVER_IDLE_MS;
    a.tick();
    expect(idle).toHaveBeenCalledTimes(1); // synchronously with the tick
    expect(a.handle.isOpen()).toBe(false);
    await a.handle.close();
    a.tick();
    await a.handle.close();
    expect(idle).toHaveBeenCalledTimes(1);

    const explicit = vi.fn();
    const b = await boot({ onClose: explicit });
    expect(b.handle.isOpen()).toBe(true);
    expect(explicit).not.toHaveBeenCalled();
    await Promise.all([b.handle.close(), b.handle.close()]);
    expect(explicit).toHaveBeenCalledTimes(1);
    expect(b.handle.isOpen()).toBe(false);
    b.clock.t += SERVER_IDLE_MS * 2;
    b.tick();
    expect(explicit).toHaveBeenCalledTimes(1);
  });

  it("open() after idle closure is a documented no-op (opener not called) and a throwing onClose does not break shutdown", async () => {
    const f = await boot({
      onClose: () => {
        throw new Error("boom");
      },
    });
    f.clock.t += SERVER_IDLE_MS;
    f.tick();
    expect(f.handle.isOpen()).toBe(false);
    const before = f.urls.length;
    expect(f.handle.open("abc")).toBeUndefined();
    expect(f.urls).toHaveLength(before);
    await f.handle.close();
  });

  it("a re-entrant close() inside onClose does not recurse", async () => {
    let h: UiHandle | undefined;
    let calls = 0;
    h = await startUi(project, {
      opener: () => {},
      schedule: () => () => {},
      onClose: () => {
        calls++;
        void h!.close();
      },
    });
    await h.close();
    expect(calls).toBe(1);
  });
});

describe("secret comparison", () => {
  it("token and launch-code comparison uses timingSafeEqual (assert by source check)", () => {
    const raw = fs.readFileSync(path.resolve("src/ui/server.ts"), "utf8");
    const src = stripComments(raw);
    expect(src).toMatch(/import \{[^}]*\btimingSafeEqual\b[^}]*\} from "node:crypto"/);
    // every secret comparison goes through the one helper, which uses timingSafeEqual on digests
    const helper = /function secretEquals\([^)]*\)[^{]*\{([^}]*)\}/.exec(src);
    expect(helper?.[1]).toMatch(/timingSafeEqual\(sha256\(/);
    expect(src.match(/\btimingSafeEqual\(/g)?.length).toBe(1);
    expect(src.match(/\bsecretEquals\(/g)!.length).toBeGreaterThanOrEqual(3); // definition + code + token
    // no ordinary comparison involving a secret-looking identifier
    const offenders = src.split("\n").filter((line) => {
      if (!/[!=]==|[^=!<>]==[^=]|[^=!]!=[^=]/.test(line)) return false;
      if (/typeof /.test(line) || /[!=]==\s*(undefined|null|"[^"]*")/.test(line) || /(undefined|null)\s*[!=]==/.test(line)) return false;
      return /code|token|digest|secret|presented|\bplain\b/i.test(line);
    });
    expect(offenders).toEqual([]);
    expect(src).not.toMatch(/\.equals\(|Buffer\.compare|localeCompare/);
  });
});

function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");
}
