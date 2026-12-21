// The ONE definition of "text that could break a line or hide what it says". Used by the schema editor
// (src/core/schema-edit.ts), which REJECTS such text from the AI, and by the .env.example renderer
// (src/core/example.ts), which neutralises it in generated output. Keeping one set means the two can never drift.

/** Characters some reader (dotenv parsers, JS `^`/`$` with the m flag, Python splitlines) treats as ending a line. */
const TERMINATORS = "\r\n\u0085\u2028\u2029\x1c\x1d\x1e";
/** Controls that are not split points here but some reader treats as a separator: replaced, never kept. */
const SEPARATORS = "\v\f\x1f";

const cls = (chars: string) => [...chars].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

/** Any line terminator or separator control, or NUL. */
export const LINE_BREAKS = new RegExp(`[${cls(TERMINATORS + SEPARATORS)}\\u0000]`);
const SPLIT = new RegExp(`\\r\\n|[${cls(TERMINATORS)}]`);
const SEPARATOR = new RegExp(`[${cls(SEPARATORS)}]`, "g");

/** Bidirectional embedding/override/isolate controls (U+202A-U+202E, U+2066-U+2069): text that displays as something else. */
export const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/;
/**
 * Every control (Cc: C0 except tab, DEL, C1), format character (Cf: bidi marks and overrides, zero-width characters,
 * a BOM mid-string, soft hyphen, tag characters), line/paragraph separator (Zl, Zp), private-use character (Co) and
 * unpaired surrogate (Cs, only reachable as a lone UTF-16 unit), unassigned code point (Cn), default-ignorable code
 * point (variation selectors, U+034F, U+3164 ...), noncharacter, and U+2800 (braille blank): text that displays as
 * something other than it is.
 */
const INVISIBLE =
  /(?!\t)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}\p{Noncharacter_Code_Point}\u2800]/u;

export function hasLineBreak(s: string): boolean {
  return LINE_BREAKS.test(s);
}

/** True when `s` holds a line break, a control character other than tab, or any invisible/format/private-use character. AI text like that is rejected, never cleaned. */
export function isUnsafeText(s: string): boolean {
  return LINE_BREAKS.test(s) || INVISIBLE.test(s) || BIDI_CONTROLS.test(s);
}

/** Split on every terminator any reader may honour (`\r\n` counts once). */
export function splitLines(s: string): string[] {
  return s.split(SPLIT);
}

/** One `# ` comment line for generated output: separator controls become spaces, NUL is dropped. Input must already be one line. */
export function toCommentLine(line: string): string {
  return `# ${line.replace(SEPARATOR, " ").replaceAll("\0", "")}`;
}
