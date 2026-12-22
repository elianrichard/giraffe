// The last gate before anything reaches the model.
//
// Every MCP tool result is built ONLY from safe fields (masked EnvEntry fields, counts, fixed text), free text is
// redacted while it is still a plain string (BEFORE serialising: a JSON-escaped secret would no longer match), and
// then the whole result goes through toModelSafe, which REJECTS it if any string still holds a registered secret.
//
// Rules (Task 8 rulings): the contains-secret check uses only secrets of 8 or more code points (shorter ones would match
// ordinary words), ignores text inside `[redacted]` spans, and never treats a key name as a secret (a value may equal a
// key name; key names are not secret and must not be mangled or rejected).
//
// DOCUMENTED LIMITS (not claimed as covered): only the registered forms of a secret are recognised (the resolved value
// and the text as written in the file). A JSON-escaped form, a single line of a multi-line secret (one PEM body line),
// a different Unicode normalisation (NFC vs NFD), a different letter case, or any encoding of a secret is NOT caught.
// The output builders never produce such forms from a value; this gate is a net for mistakes, not a guarantee.

import { REDACTED, redact } from "../core/mask.js";

/** Secrets shorter than this many code points are redacted but never cause a rejection. */
export const CHECK_MIN_CODE_POINTS = 8;
const MAX_DEPTH = 16;

/**
 * Text read VERBATIM from `.env.schema` (a description, a type, a header decorator name) or a code-scan path. Controller
 * ruling (Task 14, concern 1): such text is neither redacted nor checked. The AI can write it itself (propose_schema_change,
 * its shell) and can read `.env.schema` directly, so redacting it protects nothing and would be a guessing oracle: a
 * correct guess of a secret written into a description would come back "[redacted]". The marker is positional, never
 * by string equality, so value-derived text that happens to equal such text is still filtered. Never wrap anything that
 * mixes in value-file content (undeclared names, value-file decorator text, notes, masked fields, errors).
 */
export class Verbatim {
  constructor(readonly text: string) {}
}

/** Thrown by toModelSafe. Carries no text from the rejected value. */
export class UnsafeOutputError extends Error {
  constructor() {
    super("output withheld");
    this.name = "UnsafeOutputError";
  }
}

export interface SecretGuard {
  /** Replaces every registered secret (3 or more code points) with `[redacted]`. A string that IS a key name is returned unchanged. */
  redact(text: string): string;
  /** True when `text` (outside `[redacted]` spans) holds a registered secret of 8 or more code points. Key names: never. */
  leaks(text: string): boolean;
}

/** A guard over `secrets`, never matching a string equal to one of `keyNames`, nor a secret that equals a key name. */
export function makeSecretGuard(secrets: Iterable<string>, keyNames: Iterable<string>): SecretGuard {
  const names = new Set<string>();
  for (const n of keyNames) if (typeof n === "string") names.add(n);
  const list = [...new Set([...secrets].filter((s): s is string => typeof s === "string" && s !== "" && !names.has(s)))];
  const checked = list.filter((s) => Array.from(s).length >= CHECK_MIN_CODE_POINTS);
  return {
    redact: (text) => (names.has(text) ? text : redact(text, list)),
    leaks: (text) => {
      if (names.has(text)) return false;
      for (const part of text.split(REDACTED)) for (const s of checked) if (part.includes(s)) return true;
      return false;
    },
  };
}

/**
 * A fresh deep copy of `value` as plain JSON data (a Verbatim becomes its plain text, unchecked), or UnsafeOutputError when any string (value or property name) holds a
 * known secret (see SecretGuard.leaks). Only strings, finite numbers, booleans, null, arrays and plain objects are allowed;
 * anything else (a function, a bigint, NaN, a class instance, a cycle, nesting deeper than 16) is rejected too.
 */
export function toModelSafe(value: unknown, guard: SecretGuard): unknown {
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) throw new UnsafeOutputError();
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new UnsafeOutputError();
      return v;
    }
    if (typeof v === "string") {
      if (guard.leaks(v)) throw new UnsafeOutputError();
      return v;
    }
    if (typeof v !== "object") throw new UnsafeOutputError();
    if (v instanceof Verbatim) {
      if (typeof v.text !== "string") throw new UnsafeOutputError();
      return v.text; // schema or code-path text: see Verbatim
    }
    if (seen.has(v)) throw new UnsafeOutputError();
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new UnsafeOutputError();
      const out: Array<[string, unknown]> = [];
      for (const k of Object.keys(v)) {
        if (guard.leaks(k)) throw new UnsafeOutputError();
        const x = (v as Record<string, unknown>)[k];
        if (x === undefined) continue;
        out.push([k, walk(x, depth + 1)]);
      }
      return Object.fromEntries(out); // CreateDataProperty: a key named __proto__ stays a plain property
    } finally {
      seen.delete(v);
    }
  };
  return walk(value, 0);
}
