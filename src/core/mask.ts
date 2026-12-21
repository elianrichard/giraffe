// Masking and redaction: decides what an AI agent may learn about a value, and scrubs what leaks anyway.
//
// RULES (the product's, verbatim): a sensitive value reveals its last 4 characters and its length ONLY when
// it has 20 or more characters. A shorter sensitive value reveals "set" and a length bucket. Never a prefix,
// never a hash or fingerprint or any other derived value. Length is counted in Unicode code points.

export interface MaskedValue {
  state: "unset" | "set";
  length?: number;
  lengthRange?: "<8" | "8-15" | "16-19";
  last4?: string;
  full?: string;
}

/** A sensitive value is revealed (length + last4) only from this many code points. */
export const REVEAL_MIN_LENGTH = 20;
/** Secrets shorter than this are not redacted (they would shred ordinary text). */
export const MIN_REDACT_LENGTH = 3;
export const REDACTED = "[redacted]";

export function maskValue(value: string | undefined, sensitive: boolean): MaskedValue {
  if (value === undefined || value === "") return { state: "unset" };
  const chars = Array.from(value); // code points: never UTF-16 units (lone surrogates), never graphemes
  if (!sensitive) return { state: "set", length: chars.length, full: value };
  if (chars.length >= REVEAL_MIN_LENGTH) {
    return { state: "set", length: chars.length, last4: chars.slice(-4).join("") };
  }
  const lengthRange = chars.length < 8 ? "<8" : chars.length < 16 ? "8-15" : "16-19";
  return { state: "set", lengthRange };
}

// ---------------------------------------------------------------------------------------------------
// Redaction

function usableSecrets(secrets: Iterable<string>): string[] {
  const set = new Set<string>();
  for (const s of secrets) if (typeof s === "string" && Array.from(s).length >= MIN_REDACT_LENGTH) set.add(s); // code points
  return [...set].sort((a, b) => b.length - a.length); // longest first
}

/** Every [start,end) occurrence of every secret in text (overlapping ones included), merged where they overlap. */
function matchIntervals(text: string, secrets: string[]): Array<[number, number]> {
  const all: Array<[number, number]> = [];
  for (const s of secrets) {
    for (let i = text.indexOf(s); i >= 0; i = text.indexOf(s, i + 1)) all.push([i, i + s.length]);
  }
  all.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const iv of all) {
    const last = merged.at(-1);
    if (last && iv[0] < last[1]) last[1] = Math.max(last[1], iv[1]);
    else merged.push([iv[0], iv[1]]);
  }
  return merged;
}

function replaceIntervals(text: string, intervals: Array<[number, number]>): string {
  let out = "";
  let from = 0;
  for (const [a, b] of intervals) {
    out += text.slice(from, a) + REDACTED;
    from = b;
  }
  return out + text.slice(from);
}

/**
 * Replace every occurrence of every secret with `[redacted]`. Overlapping occurrences collapse into one
 * marker, so a secret that overlaps another cannot leave a fragment behind. Secrets under 3 characters are ignored.
 */
export function redact(text: string, secrets: Iterable<string>): string {
  const list = usableSecrets(secrets);
  if (list.length === 0 || text === "") return text;
  return replaceIntervals(text, matchIntervals(text, list));
}

export interface Redactor {
  /** Feed a chunk; returns the text that is safe to emit now. A possible secret prefix at the end is held back. */
  push(chunk: string): string;
  /** End of stream: redacts and returns whatever is still held. The redactor is reusable afterwards. */
  flush(): string;
}

/** Streaming redaction: catches a secret split across any number of chunks. */
export function createRedactor(secrets: Iterable<string>): Redactor {
  const list = usableSecrets(secrets);
  const maxLen = list[0]?.length ?? 0;
  let held = "";

  /** Smallest index whose tail is a proper prefix of some secret (a secret that may continue in the next chunk). */
  const holdStart = (buf: string): number => {
    for (let i = Math.max(0, buf.length - (maxLen - 1)); i < buf.length; i++) {
      const tail = buf.slice(i);
      if (list.some((s) => s.length > tail.length && s.startsWith(tail))) return i;
    }
    return buf.length;
  };

  return {
    push(chunk) {
      if (list.length === 0) return chunk;
      const buf = held + chunk;
      const intervals = matchIntervals(buf, list);
      let cut = holdStart(buf);
      // A match reaching into the held region must stay whole: cut where it starts.
      for (const [a, b] of intervals) if (b > cut && a < cut) cut = a;
      held = buf.slice(cut);
      return replaceIntervals(buf.slice(0, cut), intervals.filter(([, b]) => b <= cut));
    },
    flush() {
      const rest = held;
      held = "";
      return redact(rest, list);
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Error scrubbing

const MAX_DEPTH = 8;
const UNSCRUBBABLE = "[unscrubbable error]";

/** A deep, cycle-safe copy of `value` in which every string (and key) has secrets replaced. */
function scrub(value: unknown, secrets: string[], seen: WeakMap<object, unknown>, depth: number): unknown {
  if (typeof value === "string") return redact(value, secrets);
  if (typeof value === "number" || typeof value === "bigint") {
    const s = String(value); // a numeric secret ("12345") must not slip through as a number
    const r = redact(s, secrets);
    return r === s ? value : r;
  }
  if (typeof value !== "object" || value === null) {
    return typeof value === "function" || typeof value === "symbol" ? undefined : value;
  }
  if (seen.has(value)) return seen.get(value);
  if (depth > MAX_DEPTH) return "[truncated]";
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "[binary data omitted]";

  if (value instanceof Error) {
    const out = new Error(redact(safeString(() => value.message), secrets));
    seen.set(value, out);
    out.name = redact(safeString(() => value.name), secrets);
    const stack = safeString(() => value.stack);
    Object.defineProperty(out, "stack", {
      value: stack === "" ? undefined : redact(stack, secrets),
      writable: true,
      configurable: true,
      enumerable: false,
    });
    const cause = safeGet(() => (value as { cause?: unknown }).cause);
    if (cause !== undefined) {
      Object.defineProperty(out, "cause", {
        value: scrub(cause, secrets, seen, depth + 1),
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
    const errors = safeGet(() => (value as { errors?: unknown }).errors);
    if (Array.isArray(errors)) {
      Object.defineProperty(out, "errors", {
        value: errors.map((e) => scrub(e, secrets, seen, depth + 1)),
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
    copyOwnEnumerable(value, out as unknown as Record<string, unknown>, secrets, seen, depth);
    return out;
  }

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(scrub(item, secrets, seen, depth + 1));
    return out;
  }

  const out: Record<string, unknown> = {};
  seen.set(value, out);
  copyOwnEnumerable(value, out, secrets, seen, depth);
  return out;
}

function copyOwnEnumerable(
  from: object,
  to: Record<string, unknown>,
  secrets: string[],
  seen: WeakMap<object, unknown>,
  depth: number,
): void {
  let keys: string[] = [];
  try {
    keys = Object.keys(from);
  } catch {
    return;
  }
  for (const key of keys) {
    if (key === "stack" || key === "message" || key === "cause") continue; // already handled for Errors
    try {
      to[redact(key, secrets)] = scrub((from as Record<string, unknown>)[key], secrets, seen, depth + 1);
    } catch {
      to[redact(key, secrets)] = UNSCRUBBABLE; // a throwing getter
    }
  }
}

function safeGet<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function safeString(fn: () => unknown): string {
  try {
    const v = fn();
    return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
  } catch {
    return "";
  }
}

/**
 * A NEW Error-like with secrets replaced in `message`, `stack`, `name`, the `cause` chain (recursively,
 * cycle-safe) and own enumerable fields (e.g. a parser error's `.found`, which carries raw file text).
 * Never mutates `err`, never throws: a non-Error throwable (string, object, anything) becomes an Error
 * whose message is its scrubbed text.
 */
export function redactError(err: unknown, secrets: Iterable<string>): Error {
  const list = usableSecrets(secrets);
  try {
    if (err instanceof Error) return scrub(err, list, new WeakMap(), 0) as Error;
    if (typeof err === "string") return new Error(redact(err, list));
    let text: string;
    try {
      text = JSON.stringify(scrub(err, list, new WeakMap(), 0)) ?? String(err);
    } catch {
      text = "non-Error value thrown";
    }
    return new Error(redact(text, list));
  } catch {
    return new Error(UNSCRUBBABLE);
  }
}
