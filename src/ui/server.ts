// Hardened local UI server (node:http only). Defends against malicious web pages (DNS rebinding, CSRF, cross-site
// reads) and accidental leakage; it does NOT defend against a hostile local shell. Motivating incidents:
// CVE-2025-49596 (MCP Inspector), CVE-2025-30208 (Vite file read), CVE-2026-40110 (Jupyter Origin suffix match).
//
// Invariants (each is tested):
//  - binds 127.0.0.1 only; Host must exactly equal `127.0.0.1:PORT` or `localhost:PORT` (else 421);
//  - Origin (exact string match) is required on every state-changing method; Sec-Fetch-Site, when sent, must be
//    same-origin or none, with ONE exception: `GET /` (the static shell, which never reflects or consumes the code) is
//    accepted for a top-level navigation (`Sec-Fetch-Mode: navigate` AND `Sec-Fetch-Dest: document`) from anywhere,
//    because the launch page is a file:// page and its navigation is cross-site; no CORS headers ever, OPTIONS is 405;
//  - the only way in is a single-use launch code (60 s) exchanged at POST /api/session for a session token that
//    travels only in the X-Giraffe-Token header (never a cookie, query or body);
//  - the launch code is never in a process argument: it is written to a 0600 redirect page in a 0700 temp directory
//    outside the project (src/ui/launch-file.ts) and only that page's file:// URL reaches the opener;
//  - static files come from a fixed in-memory map; no request value is ever used as a file path, and this file
//    imports no fs (value and schema files are touched only by src/core, through the route handlers);
//  - ONE JSON-body gate runs for every POST before routing: application/json only (415), 64 KiB max (413 + socket
//    destroyed), parse errors and non-object bodies are a fixed 400; no response ever echoes input or an error message;
//  - routing is a fixed table (method + exact path or anchored regex); /api/... paths other than /api/session needs the
//    session token BEFORE the route or method is revealed (uniform 401), then 404 / 405 with Allow;
//  - secrets (launch code, session token) are compared only through secretEquals (timingSafeEqual on SHA-256
//    digests, so lengths are not leaked).
//
// Timers: idle shutdown, launch-page expiry and session expiry are decided from deps.now(). The idle check runs from
// a scheduler (deps.schedule, default an unref'd setInterval every 5 s); tests inject a scheduler that captures the
// tick and a fake clock. Session expiry and launch-page expiry are also checked lazily on every request.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Project } from "../core/project.js";
import { writeLaunchFile, type LaunchFile } from "./launch-file.js";
import { RequestStore } from "./requests.js";
import { API_ROUTES } from "./routes/index.js";
import { field, type Reply, type Route } from "./routes/types.js";

export interface UiHandle {
  /**
   * Opens the browser via the opener with a FRESH launch code (the previous one stops working). Returns false when
   * nothing was handed to the opener: the launch page could not be made safely (e.g. the per-user parent directory is
   * not ours), or the server is closed. true does not mean a browser actually opened.
   */
  open(requestId?: string): boolean;
  /** The tokenized URL, only when stdout is a TTY at call time; otherwise null. Mints a code if none is live. */
  printableUrl(): string | null;
  /** Closes the server and every connection, clears timers and removes the launch page. Idempotent. */
  close(): Promise<void>;
  /**
   * False once the server has closed for any reason, including idle shutdown. After that open() is a
   * documented no-op, printableUrl() is null, and the caller must startUi() again.
   */
  isOpen(): boolean;
}

export interface UiDeps {
  /** Receives ONLY the file:// URL of the redirect page (never the tokenized URL). Default: the OS opener via spawn. */
  opener?: (fileUrl: string) => void;
  /** Used by the default opener: runs `cmd args` detached. Injectable so tests can inspect argv. */
  spawn?: (cmd: string, args: string[]) => void;
  /** Where the redirect page's private directory is created. Default: os.tmpdir(). Must lie outside the project. */
  launchDir?: string;
  now?: () => number;
  requests?: RequestStore;
  /** Runs fn every ms until the returned cancel function is called. Default: unref'd setInterval. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Read at call time. Default: process.stdout.isTTY. */
  isTTY?: () => boolean;
  /** Called exactly once when the server closes for ANY reason (idle shutdown or close()). Errors and rejections are swallowed. */
  onClose?: () => void;
  /** Connection limits; tests shrink them so slow-client behaviour can be observed quickly. Positive integers only. */
  limits?: Partial<UiLimits>;
}

export interface UiLimits {
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  keepAliveTimeoutMs: number;
  /** How often node sweeps for connections that exceeded headers/request timeouts (node's default is 30 s). */
  checkIntervalMs: number;
  maxConnections: number;
}
export const DEFAULT_LIMITS: Readonly<UiLimits> = Object.freeze({
  headersTimeoutMs: 5_000,
  requestTimeoutMs: 10_000,
  keepAliveTimeoutMs: 5_000,
  checkIntervalMs: 1_000,
  maxConnections: 32,
});

export const LAUNCH_CODE_TTL_MS = 60_000;
export const SESSION_IDLE_MS = 30 * 60_000;
export const SERVER_IDLE_MS = 15 * 60_000;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_LAUNCH_FAILURES = 5;
const MAX_SESSIONS = 8;
const IDLE_POLL_MS = 5_000;
const TOKEN_HEADER = "x-giraffe-token";
const JSON_TYPE = "application/json; charset=utf-8";

export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": CSP,
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

// Placeholder page (Task 13b replaces it). app.js only exchanges the launch code, drops it from the address bar
// and shows "ok", so the launch path can be checked end to end in a real browser.
const PLACEHOLDER_JS = `const p = new URLSearchParams(location.search);
const code = p.get("code");
const out = document.getElementById("app");
history.replaceState(null, "", "/");
if (code) {
  fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) })
    .then((r) => { out.textContent = r.ok ? "ok" : "not signed in"; })
    .catch(() => { out.textContent = "not signed in"; });
}
`;

// Fixed in-memory static files; the keys are the only static paths served.
const STATIC_FILES: ReadonlyMap<string, { type: string; body: Buffer }> = new Map([
  [
    "/",
    {
      type: "text/html; charset=utf-8",
      body: Buffer.from(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>giraffe</title>' +
          '<link rel="stylesheet" href="/app.css"></head><body><div id="app"></div>' +
          '<script type="module" src="/app.js"></script></body></html>',
      ),
    },
  ],
  ["/app.js", { type: "text/javascript; charset=utf-8", body: Buffer.from(PLACEHOLDER_JS) }],
  ["/app.css", { type: "text/css; charset=utf-8", body: Buffer.from("/* placeholder: replaced by the form (Task 13b) */\n") }],
]);

const ERR = {
  badRequest: [400, "bad request"],
  unauthorized: [401, "unauthorized"],
  forbidden: [403, "forbidden"],
  notFound: [404, "not found"],
  methodNotAllowed: [405, "method not allowed"],
  tooLarge: [413, "payload too large"],
  unsupportedMedia: [415, "unsupported media type"],
  expectationFailed: [417, "expectation failed"],
  misdirected: [421, "misdirected request"],
  internal: [500, "internal error"],
} as const satisfies Record<string, readonly [number, string]>;

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();
const DUMMY_DIGEST = sha256("giraffe-no-secret-live");

/** The ONLY way secrets are compared: equal-length SHA-256 digests through timingSafeEqual. */
function secretEquals(presented: string, storedDigest: Buffer): boolean {
  return timingSafeEqual(sha256(presented), storedDigest);
}

function defaultSpawn(cmd: string, args: string[]): void {
  const child = spawn(cmd, args, { stdio: "ignore", detached: true }); // args array, never a shell string
  child.on("error", () => {});
  child.unref();
}

/** Opens the redirect page with the OS handler. Its only argument is the page's file:// URL. */
function makeDefaultOpener(run: (cmd: string, args: string[]) => void): (fileUrl: string) => void {
  return (fileUrl) => {
    try {
      const [cmd, args]: [string, string[]] =
        process.platform === "darwin"
          ? ["open", [fileUrl]]
          : process.platform === "win32"
            ? ["rundll32", ["url.dll,FileProtocolHandler", fileUrl]] // no cmd.exe: no shell metacharacters
            : ["xdg-open", [fileUrl]];
      run(cmd, args);
    } catch {
      // the browser failing to open is not an error the caller can act on
    }
  };
}

export const defaultSchedule = (fn: () => void, ms: number) => {
  const t = setInterval(fn, ms);
  t.unref();
  return () => clearInterval(t);
};

function checkedLimits(given: Partial<UiLimits> | undefined): Readonly<UiLimits> {
  const limits: UiLimits = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(DEFAULT_LIMITS) as Array<keyof UiLimits>) {
    const v = given !== undefined && Object.hasOwn(given, k) ? given[k] : DEFAULT_LIMITS[k];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new RangeError(`UI limit ${k} must be a positive integer`);
    limits[k] = v;
  }
  return Object.freeze(limits);
}

interface LaunchCode {
  digest: Buffer;
  expiresAt: number;
  failures: number;
  /** Kept only so printableUrl can rebuild the URL for the same live code. */
  plain: string;
}
interface Session {
  digest: Buffer;
  lastUsed: number;
}
type MatchedRoute = { route: Route; params: string[] };

export async function startUi(project: Project, deps: UiDeps = {}): Promise<UiHandle> {
  const limits = checkedLimits(deps.limits); // before anything listens
  const now = deps.now ?? Date.now;
  const requests = deps.requests ?? new RequestStore({ now });
  const opener = deps.opener ?? makeDefaultOpener(deps.spawn ?? defaultSpawn);
  const schedule = deps.schedule ?? defaultSchedule;
  const isTTY = deps.isTTY ?? (() => Boolean(process.stdout.isTTY));
  const root = project.root;

  let launch: LaunchCode | null = null;
  let launchPage: { file: LaunchFile; expiresAt: number } | null = null;
  const sessions: Session[] = [];
  let lastActivity = now();
  let port = 0;
  let allowedHosts: ReadonlySet<string> = new Set();
  let allowedOrigins: ReadonlySet<string> = new Set();

  const dropLaunchPage = () => {
    launchPage?.file.remove();
    launchPage = null;
  };
  const expireLaunchPage = () => {
    if (launchPage && now() >= launchPage.expiresAt) dropLaunchPage();
  };

  const mintLaunchCode = (): string => {
    const plain = randomBytes(24).toString("base64url"); // 192 bits
    launch = { digest: sha256(plain), expiresAt: now() + LAUNCH_CODE_TTL_MS, failures: 0, plain };
    return plain;
  };
  const liveLaunchCode = (): string | null => (launch && now() < launch.expiresAt ? launch.plain : null);

  /** Evaluates every condition before deciding, so a failure's cause does not change the work done. */
  const exchangeLaunchCode = (presented: string): boolean => {
    const current = launch;
    const digestMatches = secretEquals(presented, current ? current.digest : DUMMY_DIGEST);
    const unexpired = current !== null && now() < current.expiresAt;
    if (current && digestMatches && unexpired) {
      launch = null; // single use
      dropLaunchPage(); // the page has done its job: remove it from disk
      return true;
    }
    if (current) {
      current.failures += 1;
      if (current.failures >= MAX_LAUNCH_FAILURES) launch = null;
    }
    return false;
  };

  const issueSession = (): string => {
    const token = randomBytes(32).toString("base64url"); // 256 bits
    sessions.push({ digest: sha256(token), lastUsed: now() });
    while (sessions.length > MAX_SESSIONS) sessions.shift();
    return token;
  };

  const authenticate = (presented: string | undefined): boolean => {
    const t = now();
    for (let i = sessions.length - 1; i >= 0; i--) if (t - sessions[i]!.lastUsed >= SESSION_IDLE_MS) sessions.splice(i, 1);
    const probe = presented ?? "";
    let match: Session | undefined;
    for (const s of sessions) if (secretEquals(probe, s.digest)) match = s; // no early exit
    if (presented === undefined || !match) return false;
    match.lastUsed = t;
    return true;
  };

  const send = (res: ServerResponse, [status, message]: readonly [number, string], extra: Record<string, string> = {}) =>
    sendRaw(res, status, JSON_TYPE, Buffer.from(JSON.stringify({ error: message })), extra);

  function sendRaw(res: ServerResponse, status: number, type: string, body: Buffer, extra: Record<string, string> = {}) {
    if (res.headersSent) return;
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Content-Length": String(body.length), ...extra });
    res.end(body);
  }

  const sendReply = (res: ServerResponse, reply: Reply) =>
    "raw" in reply
      ? sendRaw(res, reply.status, reply.type, reply.raw)
      : sendRaw(res, reply.status, JSON_TYPE, Buffer.from(JSON.stringify(reply.json)));

  const readBody = (req: IncomingMessage): Promise<Buffer | "too-large" | "aborted"> =>
    new Promise((resolve) => {
      const declared = req.headers["content-length"];
      if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) return resolve("too-large");
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (v: Buffer | "too-large" | "aborted") => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) return finish("too-large");
        if (!settled) chunks.push(c);
      });
      req.on("end", () => finish(Buffer.concat(chunks)));
      req.on("error", () => finish("aborted"));
      req.on("close", () => finish("aborted"));
    });

  const rejectTooLarge = (req: IncomingMessage, res: ServerResponse) => {
    const socket = req.socket;
    req.pause();
    if (res.headersSent) {
      socket.destroy();
      return;
    }
    res.writeHead(ERR.tooLarge[0], { ...SECURITY_HEADERS, "Content-Type": JSON_TYPE, Connection: "close" });
    res.end(JSON.stringify({ error: ERR.tooLarge[1] }), () => socket.destroy());
  };

  const pathOf = (req: IncomingMessage) => (req.url ?? "").split("?", 1)[0]!; // raw, never decoded

  /** Host, Sec-Fetch and Origin gate shared by every request path, including Expect handling. true = passed. */
  const gate = (req: IncomingMessage, res: ServerResponse): boolean => {
    const method = req.method ?? "";

    // 1. Host: exactly one Host header, exact match (DNS rebinding defence).
    const hostCount = req.rawHeaders.reduce((n, h, i) => (i % 2 === 0 && h.toLowerCase() === "host" ? n + 1 : n), 0);
    const host = req.headers.host;
    if (hostCount !== 1 || host === undefined || !allowedHosts.has(host)) return void send(res, ERR.misdirected), false;

    // 2. Cross-site fetch metadata (every method and path). The one exception is a top-level navigation to the
    //    static shell `/`, which the file:// launch page performs as a cross-site navigation.
    const site = req.headers["sec-fetch-site"];
    const shellNavigation =
      method === "GET" && pathOf(req) === "/" && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document";
    if (site !== undefined && site !== "same-origin" && site !== "none" && !shellNavigation) return void send(res, ERR.forbidden), false;

    // 3. Origin: required on state-changing methods; if a browser sent one anyway it must match exactly.
    const origin = req.headers.origin;
    const stateChanging = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
    if (stateChanging && origin === undefined) return void send(res, ERR.forbidden), false;
    if (origin !== undefined && !allowedOrigins.has(origin)) return void send(res, ERR.forbidden), false;

    // 4. Only GET and POST exist (OPTIONS, HEAD, TRACE, PUT... are 405 on every path, with no CORS headers).
    if (method !== "GET" && method !== "POST") return void send(res, ERR.methodNotAllowed, { Allow: "GET, POST" }), false;
    return true;
  };

  // The route table. Session and ping need this closure's state; the API handlers live in ./routes.
  const sessionRoute: Route = {
    method: "POST",
    path: "/api/session",
    auth: false,
    handler: ({ body }) => {
      const presented = field(body, "code");
      if (typeof presented !== "string") return { status: ERR.badRequest[0], json: { error: ERR.badRequest[1] } };
      if (!exchangeLaunchCode(presented)) return { status: ERR.unauthorized[0], json: { error: ERR.unauthorized[1] } };
      lastActivity = now();
      return { status: 200, json: { token: issueSession() } };
    },
  };
  const staticRoutes: Route[] = [...STATIC_FILES].map(([p, f]) => ({
    method: "GET",
    path: p,
    auth: false,
    handler: () => ({ status: 200, type: f.type, raw: f.body }),
  }));
  const table: readonly Route[] = [
    ...staticRoutes,
    sessionRoute,
    { method: "GET", path: "/api/ping", auth: true, handler: () => ({ status: 200, json: { ok: true } }) },
    ...API_ROUTES,
  ];

  const routesFor = (path: string): MatchedRoute[] =>
    table.flatMap((route): MatchedRoute[] => {
      if (typeof route.path === "string") return route.path === path ? [{ route, params: [] }] : [];
      const m = route.path.exec(path);
      return m ? [{ route, params: m.slice(1) }] : [];
    });

  const handle = async (req: IncomingMessage, res: ServerResponse, expectContinue = false): Promise<void> => {
    const method = req.method ?? "";
    if (!gate(req, res)) return;
    expireLaunchPage();
    const path = pathOf(req);

    // 5. The JSON-body gate: every POST, before routing.
    let body: Record<string, unknown> = {};
    if (method === "POST") {
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) return send(res, ERR.unsupportedMedia);
      if (expectContinue) res.writeContinue(); // only after the gate and content-type checks passed
      const raw = await readBody(req);
      if (raw === "aborted") return;
      if (raw === "too-large") return rejectTooLarge(req, res);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        return send(res, ERR.badRequest);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return send(res, ERR.badRequest);
      body = parsed as Record<string, unknown>;
    }

    // 6. Routing on the exact raw path (never decoded, never touching a file system). The token is checked before the
    //    route or method is revealed, for every /api/... path except the public session exchange.
    const matched = routesFor(path);
    const isPublic = matched.length > 0 && matched.every((m) => !m.route.auth);
    if (path.startsWith("/api/") && !isPublic) {
      const header = req.headers[TOKEN_HEADER];
      if (!authenticate(typeof header === "string" ? header : undefined)) return send(res, ERR.unauthorized);
      lastActivity = now();
    }
    if (matched.length === 0) return send(res, ERR.notFound);
    const hit = matched.find((m) => m.route.method === method);
    if (!hit) return send(res, ERR.methodNotAllowed, { Allow: [...new Set(matched.map((m) => m.route.method))].join(", ") });
    const reply = await hit.route.handler({ root, requests, body, params: hit.params });
    return sendReply(res, reply);
  };

  const run = (req: IncomingMessage, res: ServerResponse, expectContinue: boolean) => {
    handle(req, res, expectContinue).catch(() => {
      if (!res.headersSent) send(res, ERR.internal);
      else res.destroy();
    });
  };
  const server: Server = createServer(
    { requireHostHeader: false, connectionsCheckingInterval: limits.checkIntervalMs },
    (req, res) => run(req, res, false),
  );
  server.headersTimeout = limits.headersTimeoutMs;
  server.requestTimeout = limits.requestTimeoutMs;
  server.keepAliveTimeout = limits.keepAliveTimeoutMs;
  server.maxConnections = limits.maxConnections;
  // Node would answer Expect itself (100 Continue / 417) before our Host and Origin checks ran: take it over.
  server.on("checkContinue", (req: IncomingMessage, res: ServerResponse) => run(req, res, true));
  server.on("checkExpectation", (req: IncomingMessage, res: ServerResponse) => {
    if (gate(req, res)) send(res, ERR.expectationFailed);
  });
  server.on("connect", (_req: IncomingMessage, socket: Socket) => {
    socket.end("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.on("upgrade", (_req: IncomingMessage, socket: Socket) => {
    socket.destroy();
  });
  server.on("clientError", (_err: Error, socket: Socket) => {
    if (!socket.writable) return void socket.destroy();
    const body = JSON.stringify({ error: ERR.badRequest[1] });
    const headers = Object.entries({ ...SECURITY_HEADERS, "Content-Type": JSON_TYPE, "Content-Length": String(body.length), Connection: "close" });
    socket.end(`HTTP/1.1 400 Bad Request\r\n${headers.map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${body}`);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  let closing: Promise<void> | null = null;
  let cancelTimer: () => void = () => {};
  const close = (): Promise<void> => {
    if (closing) return closing;
    cancelTimer();
    dropLaunchPage();
    closing = new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    try {
      // exactly once: every closing path goes through here, guarded by `closing`, set before the call
      const r: unknown = deps.onClose?.();
      if (r instanceof Promise) r.catch(() => {}); // an async callback's rejection must not crash the process
    } catch {
      // a failing callback must not stop the shutdown
    }
    return closing;
  };

  // Idle shutdown: 15 minutes without activity AND no pending request. While a request is pending the
  // clock is held at "now", so the 15 minutes start counting only once it is no longer pending.
  cancelTimer = schedule(() => {
    expireLaunchPage();
    if (requests.hasPending()) lastActivity = now();
    else if (now() - lastActivity >= SERVER_IDLE_MS) void close();
  }, IDLE_POLL_MS);

  const urlFor = (secret: string, requestId?: string): string => {
    const suffix = requestId !== undefined && /^[A-Za-z0-9_-]{1,64}$/.test(requestId) ? `&request=${requestId}` : "";
    return `http://127.0.0.1:${port}/?code=${secret}${suffix}`;
  };

  return {
    open(requestId?: string): boolean {
      if (closing) return false;
      lastActivity = now();
      dropLaunchPage();
      const url = urlFor(mintLaunchCode(), requestId);
      let file: LaunchFile;
      try {
        file = writeLaunchFile(url, root, deps.launchDir);
      } catch {
        launch = null; // never delivered: nobody may use it
        return false;
      }
      launchPage = { file, expiresAt: now() + LAUNCH_CODE_TTL_MS };
      try {
        opener(file.fileUrl);
      } catch {
        // swallow: an opener failure must not surface
      }
      return true;
    },
    printableUrl(): string | null {
      if (closing || !isTTY()) return null;
      lastActivity = now();
      return urlFor(liveLaunchCode() ?? mintLaunchCode());
    },
    close,
    isOpen: () => closing === null,
  };
}
