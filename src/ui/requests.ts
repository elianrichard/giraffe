// RequestStore: the shared "someone asked the human for these keys" registry.
//
// The MCP server creates a request (keys only), hands the AI an opaque id, and awaits it; the UI server
// marks keys as set when the human saves them in the browser. The store holds key NAMES and set/not-set
// flags, never values. An unknown id and an expired id are indistinguishable (same error), so the id
// space is not an oracle.

import { randomBytes } from "node:crypto";

export const MAX_KEYS_PER_REQUEST = 100;
export const MAX_KEY_LENGTH = 128;
export const DEFAULT_MAX_LIVE_REQUESTS = 100;
/** A request lives this long; an await never waits past the request's own end of life. */
export const DEFAULT_REQUEST_TTL_MS = 60 * 60 * 1000;
/** A completed request stays readable (a later await still says "set") this long before it may be evicted. */
export const DEFAULT_COMPLETED_RETENTION_MS = 5 * 60 * 1000;
/** Environment-variable-name grammar. Keys are rendered by the browser form, so nothing else is accepted. */
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type KeyStatus = "set" | "not set";

export class InvalidRequestKeysError extends Error {
  constructor() {
    super(
      `keys must be a non-empty array of at most ${MAX_KEYS_PER_REQUEST} names matching [A-Za-z_][A-Za-z0-9_]* (1..${MAX_KEY_LENGTH} characters)`,
    );
    this.name = "InvalidRequestKeysError";
  }
}

/** Unknown id and expired id both produce this, with this fixed text. */
export class RequestNotFoundError extends Error {
  constructor() {
    super("Unknown or expired request.");
    this.name = "RequestNotFoundError";
  }
}

export class RequestStoreFullError extends Error {
  constructor() {
    super("Too many open requests.");
    this.name = "RequestStoreFullError";
  }
}

interface Entry {
  keys: string[];
  set: Set<string>;
  expiresAt: number;
  completedAt?: number;
  waiters: Set<() => void>;
}

export interface RequestStoreOptions {
  now?: () => number;
  maxLive?: number;
  ttlMs?: number;
  completedRetentionMs?: number;
}

export class RequestStore {
  readonly #entries = new Map<string, Entry>();
  readonly #now: () => number;
  readonly #maxLive: number;
  readonly #ttlMs: number;
  readonly #retentionMs: number;

  constructor(options: RequestStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxLive = options.maxLive ?? DEFAULT_MAX_LIVE_REQUESTS;
    this.#ttlMs = options.ttlMs ?? DEFAULT_REQUEST_TTL_MS;
    this.#retentionMs = options.completedRetentionMs ?? DEFAULT_COMPLETED_RETENTION_MS;
  }

  /** @returns a random (128-bit, url-safe) request id */
  create(keys: string[]): string {
    if (
      !Array.isArray(keys) ||
      keys.length === 0 ||
      keys.length > MAX_KEYS_PER_REQUEST ||
      keys.some((k) => typeof k !== "string" || k.length > MAX_KEY_LENGTH || !KEY_PATTERN.test(k))
    ) {
      throw new InvalidRequestKeysError();
    }
    this.#purge();
    if (this.#entries.size >= this.#maxLive) this.#evictCompleted();
    if (this.#entries.size >= this.#maxLive) throw new RequestStoreFullError();
    const id = randomBytes(16).toString("base64url");
    this.#entries.set(id, {
      keys: [...new Set(keys)],
      set: new Set(),
      expiresAt: this.#now() + this.#ttlMs,
      waiters: new Set(),
    });
    return id;
  }

  /** The requested key names, or undefined for an unknown or expired id. */
  keys(id: string): string[] | undefined {
    return this.#live(id)?.keys.slice();
  }

  /** Marks a key as set. Keys that are not part of this request, and unknown ids, are ignored. */
  markSet(id: string, key: string): void {
    const entry = this.#live(id);
    if (!entry || !entry.keys.includes(key)) return;
    entry.set.add(key);
    if (entry.set.size === entry.keys.length) entry.completedAt ??= this.#now();
    if (entry.set.size === entry.keys.length) for (const wake of [...entry.waiters]) wake();
  }

  /**
   * Resolves as soon as every key is set, or after timeoutMs (capped at the request's REMAINING life) with the
   * unset ones as 'not set'. Rejects with RequestNotFoundError for an unknown or expired id.
   */
  await(id: string, timeoutMs: number): Promise<Record<string, KeyStatus>> {
    const entry = this.#live(id);
    if (!entry) return Promise.reject(new RequestNotFoundError());
    const snapshot = (): Record<string, KeyStatus> =>
      Object.fromEntries(entry.keys.map((k) => [k, entry.set.has(k) ? "set" : "not set"] as const));
    if (entry.set.size === entry.keys.length) return Promise.resolve(snapshot());
    const remaining = Math.max(0, entry.expiresAt - this.#now());
    const wait = Number.isFinite(timeoutMs) ? Math.min(Math.max(0, timeoutMs), remaining) : 0;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        entry.waiters.delete(done);
        resolve(snapshot());
      };
      const timer = setTimeout(done, wait);
      entry.waiters.add(done);
    });
  }

  /** Live requests that still have an unset key, oldest first: ids and key names only (for the browser form). */
  openRequests(): Array<{ id: string; keys: string[]; set: string[] }> {
    this.#purge();
    const out: Array<{ id: string; keys: string[]; set: string[] }> = [];
    for (const [id, e] of this.#entries) {
      if (e.set.size < e.keys.length) out.push({ id, keys: e.keys.slice(), set: e.keys.filter((k) => e.set.has(k)) });
    }
    return out;
  }

  /** Marks `key` set in every live request that asks for it (a saved value completes them all). Returns how many. */
  markKeySet(key: string): number {
    this.#purge();
    let n = 0;
    for (const id of [...this.#entries.keys()]) {
      const e = this.#entries.get(id);
      if (!e || !e.keys.includes(key)) continue;
      this.markSet(id, key);
      n++;
    }
    return n;
  }

  /** True while any live request still has a key not set. The UI server stays up while this is true. */
  hasPending(): boolean {
    this.#purge();
    for (const e of this.#entries.values()) if (e.set.size < e.keys.length) return true;
    return false;
  }

  #live(id: string): Entry | undefined {
    if (typeof id !== "string") return undefined;
    const entry = this.#entries.get(id);
    if (!entry) return undefined;
    if (this.#now() >= entry.expiresAt) {
      this.#entries.delete(id);
      return undefined;
    }
    return entry;
  }

  #purge(): void {
    const now = this.#now();
    for (const [id, e] of this.#entries) if (now >= e.expiresAt) this.#entries.delete(id);
  }

  #evictCompleted(): void {
    for (const [id, e] of this.#entries) {
      const done = e.completedAt !== undefined && this.#now() - e.completedAt >= this.#retentionMs;
      if (done && e.waiters.size === 0) {
        this.#entries.delete(id);
        return;
      }
    }
  }
}
