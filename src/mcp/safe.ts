// The last gate before anything reaches the model.
//
// PROVENANCE CLASSES (Task 14 fix round 1). Every string in an MCP result is tagged, by the field or position it is
// built for, never by what the string says:
//  - Constant:    giraffe's own fixed text, enum values, labels, lines rebuilt from an allowlist of templates, and
//                 change-log ids that passed the UUID check. Never checked.
//  - AiWritable:  text the AI can write and read itself: `.env.schema` descriptions, types and decorator names, and
//                 code-scan paths. Shown verbatim, never checked (controller ruling on concern 1: redacting it protects
//                 nothing and would be a guessing oracle).
//  - KeyName:     a key name, in a key position. Never checked: a key named like a secret changes nothing anywhere else.
//  - ValueDerived: anything read from a value file or a lower layer that may carry value text (a non-sensitive value,
//                 a value-file decorator name). The builders check it with
//                 SecretGuard.leaks and withhold the WHOLE field on a hit; this gate rejects the whole result if one
//                 still leaks. Nothing is ever partly redacted.
//  - Anything untagged (a raw string) fails closed: the whole result is rejected.
// Property names must be identifiers (field names, or key names in a key position).
//
// The contains-secret check uses only secrets of 8 or more code points (shorter ones match ordinary words).
//
// DOCUMENTED LIMITS (not claimed as covered): only the registered forms of a secret are recognised (the resolved value
// and the text as written in the file). A JSON-escaped form, a single line of a multi-line secret (one PEM body line),
// a different Unicode normalisation (NFC vs NFD), a different letter case, or any encoding of a secret is NOT caught.

/** Secrets shorter than this many code points never count as a leak. */
export const CHECK_MIN_CODE_POINTS = 8;
const MAX_DEPTH = 16;
const PROPERTY = /^[A-Za-z_][A-Za-z0-9_]*$/;

abstract class Tagged {
  constructor(readonly text: string) {}
}
/** giraffe's own fixed text, enums, labels, template-rebuilt lines. */
export class Constant extends Tagged {
  readonly kind = "constant";
}
/** Schema text and code-scan paths: verbatim, never checked (see the header). */
export class AiWritable extends Tagged {
  readonly kind = "ai-writable";
}
/** The pre-fix-round name, kept for readers of the earlier tests. */
export { AiWritable as Verbatim };
/** A key name in a key position. */
export class KeyName extends Tagged {
  readonly kind = "key-name";
}
/** Text that may carry value content: checked against every registered secret. */
export class ValueDerived extends Tagged {
  readonly kind = "value-derived";
}

/** Thrown by toModelSafe. Carries no text from the rejected value. */
export class UnsafeOutputError extends Error {
  constructor() {
    super("output withheld");
    this.name = "UnsafeOutputError";
  }
}

export interface SecretGuard {
  /** True when `text` holds a registered secret of 8 or more code points. No exemption of any kind. */
  leaks(text: string): boolean;
}

export function makeSecretGuard(secrets: Iterable<string>): SecretGuard {
  const checked = [...new Set([...secrets].filter((s): s is string => typeof s === "string" && Array.from(s).length >= CHECK_MIN_CODE_POINTS))];
  return {
    leaks: (text) => {
      for (const s of checked) if (text.includes(s)) return true;
      return false;
    },
  };
}

/**
 * A fresh deep copy of `value` as plain JSON data, or UnsafeOutputError. Tagged strings become their text (a leaking
 * ValueDerived throws); a raw string, a property name that is not an identifier, a function, a bigint, NaN, a class
 * instance, a cycle or nesting deeper than 16 throws too.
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
    if (typeof v !== "object") throw new UnsafeOutputError(); // includes every untagged string
    if (v instanceof Tagged) {
      if (typeof v.text !== "string") throw new UnsafeOutputError();
      if (v instanceof ValueDerived && guard.leaks(v.text)) throw new UnsafeOutputError();
      if (v instanceof KeyName && !PROPERTY.test(v.text)) throw new UnsafeOutputError(); // key grammar, nothing else
      if (v instanceof Constant || v instanceof AiWritable || v instanceof KeyName || v instanceof ValueDerived) return v.text;
      throw new UnsafeOutputError();
    }
    if (seen.has(v)) throw new UnsafeOutputError();
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new UnsafeOutputError();
      const out: Array<[string, unknown]> = [];
      for (const k of Object.keys(v)) {
        if (!PROPERTY.test(k)) throw new UnsafeOutputError();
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
