// Shared fixture for UI server tests. The opener receives only the file:// URL of the redirect page (the launch code
// is never in argv); the fixture reads that page to learn the tokenized URL, exactly as the browser would.
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import type { Project } from "../../src/core/project.js";
import { startUi } from "../../src/ui/server.js";
import type { UiDeps, UiHandle } from "../../src/ui/server.js";
import { RequestStore } from "../../src/ui/requests.js";

export interface Resp {
  status: number;
  headers: http.IncomingHttpHeaders;
  rawHeaders: string[];
  body: string;
  socket: net.Socket;
}
export interface CallOpts {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  host?: string | null;
}

export interface Fixture {
  handle: UiHandle;
  port: number;
  clock: { t: number };
  /** The tokenized http URLs, read from each redirect page as it was handed to the opener. */
  urls: string[];
  /** The file:// URLs the opener received. */
  fileUrls: string[];
  tick: () => void;
  tty: { value: boolean };
  requests: RequestStore;
  origin: string;
  call: (o?: CallOpts) => Promise<Resp>;
  post: (p: string, body: unknown, headers?: Record<string, string>) => Promise<Resp>;
  login: () => Promise<string>;
  codeFromLastUrl: () => string;
}

export const handles: UiHandle[] = [];
export async function closeAll(): Promise<void> {
  for (const h of handles.splice(0)) await h.close();
}

/** The tokenized URL inside a redirect page (meta refresh), HTML-unescaped. */
export function urlInLaunchPage(fileUrl: string): string {
  const html = fs.readFileSync(fileURLToPath(fileUrl), "utf8");
  const m = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(html);
  if (!m) throw new Error("no redirect in launch page");
  return m[1]!.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

export const DUMMY_PROJECT = { root: "/nonexistent-giraffe-test", schemaPath: "/nonexistent-giraffe-test/.env.schema", valueFiles: [] } as Project;

export async function boot(extra: Partial<UiDeps> & { project?: Project } = {}): Promise<Fixture> {
  const clock = { t: 1_000_000 };
  const urls: string[] = [];
  const fileUrls: string[] = [];
  const ticks: Array<() => void> = [];
  const tty = { value: false };
  const requests = extra.requests ?? new RequestStore({ now: () => clock.t });
  const { project = DUMMY_PROJECT, ...deps } = extra;
  const handle = await startUi(project, {
    opener: (u) => {
      fileUrls.push(u);
      urls.push(urlInLaunchPage(u));
    },
    now: () => clock.t,
    requests,
    schedule: (fn) => {
      ticks.push(fn);
      return () => ticks.splice(0);
    },
    isTTY: () => tty.value,
    ...deps,
  });
  handles.push(handle);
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
  return { handle, port, clock, urls, fileUrls, tick: () => {
      for (const f of ticks) f();
    }, tty, requests, origin, call, post, login, codeFromLastUrl };
}
