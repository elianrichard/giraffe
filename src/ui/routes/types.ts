// The route table's shape. Handlers live in this directory; src/ui/server.ts owns transport, gates and sessions.
// A handler receives the already-parsed JSON body (POST only; always a plain object) and path parameters taken from
// the route's strict regex. It returns a reply the server serialises; handlers never touch the response directly,
// so they cannot set headers (no cookies, no CORS) or reflect request text.

import type { RequestStore } from "../requests.js";

export interface RouteContext {
  /** The project root fixed at startUi. Handlers re-read the project from disk on every request (projectAtRoot). */
  readonly root: string;
  readonly requests: RequestStore;
  /** POST: the parsed body, a plain object (the JSON gate refuses anything else). GET: an empty object. */
  readonly body: Readonly<Record<string, unknown>>;
  /** Capture groups of the route's path regex, in order. */
  readonly params: readonly string[];
  /**
   * Called after the USER approved a held schema change in this server (UiDeps.onApproved), with the change exactly as
   * the user saw it. Only a human's approval reaches it: no MCP tool can approve.
   */
  readonly onApproved?: (change: unknown) => void;
}

export type Reply =
  | { readonly status: number; readonly json: unknown }
  | { readonly status: 200; readonly type: string; readonly raw: Buffer };

export interface Route {
  readonly method: "GET" | "POST";
  /** An exact path, or an anchored regex whose groups become `params`. */
  readonly path: string | RegExp;
  /** true: the X-Giraffe-Token session header is required (checked before the method and before the handler). */
  readonly auth: boolean;
  readonly handler: (ctx: RouteContext) => Reply | Promise<Reply>;
}

/** Reads a field of a parsed JSON body without walking the prototype chain (`__proto__`, `constructor` are data). */
export function field(body: Readonly<Record<string, unknown>>, name: string): unknown {
  return Object.hasOwn(body, name) ? body[name] : undefined;
}
