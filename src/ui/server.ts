// Hardened local UI server skeleton (node:http only). Defends against malicious web pages (DNS
// rebinding, CSRF, cross-site reads) and accidental leakage; it does NOT defend against a hostile local
// shell. Motivating incidents: CVE-2025-49596 (MCP Inspector), CVE-2025-30208 (Vite file read),
// CVE-2026-40110 (Jupyter Origin suffix match).
//
// Invariants (each is tested):
//  - binds 127.0.0.1 only; Host must exactly equal `127.0.0.1:PORT` or `localhost:PORT` (else 421);
//  - Origin (exact string match) is required on every state-changing method; Sec-Fetch-Site, when sent,
//    must be same-origin or none; no CORS headers ever, OPTIONS is 405;
//  - the only way in is a single-use launch code (60 s) exchanged at POST /api/session for a session
//    token that travels only in the X-Giraffe-Token header (never a cookie, query or body);
//  - static files come from a fixed in-memory map; no request value is ever used as a file path, and the
//    server imports no fs at all;
//  - POST bodies: application/json only (415), 64 KiB max (413 + socket destroyed), parse errors are a
//    fixed 400; no response ever echoes input or an error message;
//  - secrets (launch code, session token) are compared only through secretEquals (timingSafeEqual on
//    SHA-256 digests, so lengths are not leaked);
//  - the launch code appears only in the opener URL and printableUrl() (TTY only), never in any response.
//
// Timers: idle shutdown and session expiry are decided from deps.now(). The idle check runs from a
// scheduler (deps.schedule, default an unref'd setInterval every 5 s); tests inject a scheduler that
// captures the tick and a fake clock. Session expiry is also checked lazily on every request.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Project } from "../core/project.js";
import { RequestStore } from "./requests.js";

export interface UiHandle {
  /** Opens the browser via the opener with a FRESH launch code (the previous one stops working). Returns nothing. */
  open(requestId?: string): void;
  /** The tokenized URL, only when stdout is a TTY at call time; otherwise null. Mints a code if none is live. */
  printableUrl(): string | null;
  /** Closes the server and every connection and clears timers. Idempotent. */
  close(): Promise<void>;
  /**
   * False once the server has closed for any reason, including idle shutdown. After that open() is a
   * documented no-op, printableUrl() is null, and the caller must startUi() again.
   */
  isOpen(): boolean;
}

export interface UiDeps {
  opener?: (url: string) => void;
  now?: () => number;
  requests?: RequestStore;
  /** Runs fn every ms until the returned cancel function is called. Default: unref'd setInterval. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Read at call time. Default: process.stdout.isTTY. */
  isTTY?: () => boolean;
  /** Called exactly once when the server closes for ANY reason (idle shutdown or close()). Errors are swallowed. */
  onClose?: () => void;
  /** Connection limits; tests shrink them so slow-client behaviour can be observed quickly. */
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
export const DEFAULT_LIMITS: UiLimits = {
  headersTimeoutMs: 5_000,
  requestTimeoutMs: 10_000,
  keepAliveTimeoutMs: 5_000,
  checkIntervalMs: 1_000,
  maxConnections: 32,
};

export const LAUNCH_CODE_TTL_MS = 60_000;
export const SESSION_IDLE_MS = 30 * 60_000;
export const SERVER_IDLE_MS = 15 * 60_000;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_LAUNCH_FAILURES = 5;
const MAX_SESSIONS = 8;
const IDLE_POLL_MS = 5_000;
const TOKEN_HEADER = "x-giraffe-token";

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

// Fixed in-memory static files. Task 13 replaces the placeholder contents; the keys are the only paths served.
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
  ["/app.js", { type: "text/javascript; charset=utf-8", body: Buffer.from("// placeholder: replaced by the form (Task 13)\n") }],
  ["/app.css", { type: "text/css; charset=utf-8", body: Buffer.from("/* placeholder: replaced by the form (Task 13) */\n") }],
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

function defaultOpener(url: string): void {
  try {
    const [cmd, args]: [string, string[]] =
      process.platform === "darwin"
        ? ["open", [url]]
        : process.platform === "win32"
          ? ["rundll32", ["url.dll,FileProtocolHandler", url]] // no cmd.exe: `&` in the URL must not be a shell metacharacter
          : ["xdg-open", [url]];
    const child = spawn(cmd, args, { stdio: "ignore", detached: true }); // args array, never a shell string
    child.on("error", () => {});
    child.unref();
  } catch {
    // the browser failing to open is not an error the caller can act on, and the message could carry the URL
  }
}

export const defaultSchedule = (fn: () => void, ms: number) => {
  const t = setInterval(fn, ms);
  t.unref();
  return () => clearInterval(t);
};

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

export async function startUi(_project: Project, deps: UiDeps = {}): Promise<UiHandle> {
  const now = deps.now ?? Date.now;
  const requests = deps.requests ?? new RequestStore({ now });
  const opener = deps.opener ?? defaultOpener;
  const schedule = deps.schedule ?? defaultSchedule;
  const isTTY = deps.isTTY ?? (() => Boolean(process.stdout.isTTY));

  let launch: LaunchCode | null = null;
  const sessions: Session[] = [];
  let lastActivity = now();
  let port = 0;
  let allowedHosts: ReadonlySet<string> = new Set();
  let allowedOrigins: ReadonlySet<string> = new Set();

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
    sendRaw(res, status, "application/json; charset=utf-8", Buffer.from(JSON.stringify({ error: message })), extra);

  const sendJson = (res: ServerResponse, value: unknown) =>
    sendRaw(res, 200, "application/json; charset=utf-8", Buffer.from(JSON.stringify(value)));

  function sendRaw(res: ServerResponse, status: number, type: string, body: Buffer, extra: Record<string, string> = {}) {
    if (res.headersSent) return;
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Content-Length": String(body.length), ...extra });
    res.end(body);
  }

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
    res.writeHead(ERR.tooLarge[0], {
      ...SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      Connection: "close",
    });
    res.end(JSON.stringify({ error: ERR.tooLarge[1] }), () => socket.destroy());
  };

  /** Host, Sec-Fetch-Site and Origin gate shared by every request path, including Expect handling. true = passed. */
  const gate = (req: IncomingMessage, res: ServerResponse): boolean => {
    const method = req.method ?? "";

    // 1. Host: exactly one Host header, exact match (DNS rebinding defence).
    const hostCount = req.rawHeaders.reduce((n, h, i) => (i % 2 === 0 && h.toLowerCase() === "host" ? n + 1 : n), 0);
    const host = req.headers.host;
    if (hostCount !== 1 || host === undefined || !allowedHosts.has(host)) return void send(res, ERR.misdirected), false;

    // 2. Cross-site fetch metadata (every method, including the HTML shell).
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return void send(res, ERR.forbidden), false;

    // 3. Origin: required on state-changing methods; if a browser sent one anyway it must match exactly.
    const origin = req.headers.origin;
    const stateChanging = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
    if (stateChanging && origin === undefined) return void send(res, ERR.forbidden), false;
    if (origin !== undefined && !allowedOrigins.has(origin)) return void send(res, ERR.forbidden), false;

    // 4. Only GET and POST exist (OPTIONS, HEAD, TRACE, PUT... are 405 on every path, with no CORS headers).
    if (method !== "GET" && method !== "POST") return void send(res, ERR.methodNotAllowed, { Allow: "GET, POST" }), false;
    return true;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, expectContinue = false): Promise<void> => {
    const method = req.method ?? "";
    if (!gate(req, res)) return;

    // 5. Routing on the exact raw path (never decoded, never touching a file system).
    const rawUrl = req.url ?? "";
    const path = rawUrl.split("?", 1)[0]!;
    const isApi = path.startsWith("/api/");

    if (path === "/api/session" && method !== "POST") return send(res, ERR.methodNotAllowed, { Allow: "POST" });

    if (isApi && path !== "/api/session") {
      const header = req.headers[TOKEN_HEADER];
      if (!authenticate(typeof header === "string" ? header : undefined)) return send(res, ERR.unauthorized);
      lastActivity = now();
      if (path === "/api/ping") {
        if (method !== "GET") return send(res, ERR.methodNotAllowed, { Allow: "GET" });
        return sendJson(res, { ok: true });
      }
      return send(res, ERR.notFound);
    }

    if (path === "/api/session") {
      // method is POST here: the Origin gate above has already passed
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) {
        return send(res, ERR.unsupportedMedia);
      }
      if (expectContinue) res.writeContinue(); // only after the gate and content-type checks passed
      const body = await readBody(req);
      if (body === "aborted") return;
      if (body === "too-large") return rejectTooLarge(req, res);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        return send(res, ERR.badRequest);
      }
      const code = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as { code?: unknown }).code : undefined;
      if (typeof code !== "string") return send(res, ERR.badRequest);
      if (!exchangeLaunchCode(code)) return send(res, ERR.unauthorized);
      lastActivity = now();
      return sendJson(res, { token: issueSession() });
    }

    const file = STATIC_FILES.get(path);
    if (file === undefined) return send(res, ERR.notFound);
    if (method !== "GET") return send(res, ERR.methodNotAllowed, { Allow: "GET" });
    return sendRaw(res, 200, file.type, file.body);
  };

  const limits: UiLimits = { ...DEFAULT_LIMITS, ...deps.limits };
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
    const headers = Object.entries({ ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Content-Length": String(body.length), Connection: "close" });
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
    closing = new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    try {
      deps.onClose?.(); // exactly once: every closing path goes through here, guarded by `closing`, set before the call
    } catch {
      // a failing callback must not stop the shutdown
    }
    return closing;
  };

  // Idle shutdown: 15 minutes without activity AND no pending request. While a request is pending the
  // clock is held at "now", so the 15 minutes start counting only once it is no longer pending.
  cancelTimer = schedule(() => {
    if (requests.hasPending()) lastActivity = now();
    else if (now() - lastActivity >= SERVER_IDLE_MS) void close();
  }, IDLE_POLL_MS);

  const urlFor = (code: string, requestId?: string): string => {
    const suffix = requestId !== undefined && /^[A-Za-z0-9_-]{1,64}$/.test(requestId) ? `&request=${requestId}` : "";
    return `http://127.0.0.1:${port}/?code=${code}${suffix}`;
  };

  return {
    open(requestId?: string): void {
      if (closing) return;
      lastActivity = now();
      const url = urlFor(mintLaunchCode(), requestId);
      try {
        opener(url);
      } catch {
        // swallow: an opener failure must not surface (its message could carry the URL)
      }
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
