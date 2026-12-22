// Guarded writes: the last line of defence before an .env / .env.schema file is replaced.
//
// guardedWrite computes the edit in memory, proves the edit touched only the lines it reports,
// runs the caller's validator on the result, then writes atomically and reads the target back
// when the write throws (atomicWriteFile can throw AFTER its rename landed).
//
// Error hygiene: every error thrown from here carries the path and fixed text only. Never file
// contents, never values, never the message or cause of a lower-level error.

import { lstatSync, readFileSync } from "node:fs";
import {
  ParsedEnvSpecComment,
  ParsedEnvSpecDecoratorComment,
  parseEnvSpecDotEnvFile,
  type ParsedEnvSpecConfigItem,
  type ParsedEnvSpecDecorator,
} from "@env-spec/parser";
import { atomicCreateFile, atomicWriteFile } from "./atomic-write.js";
import { assertSameFile, readRegularNoFollow } from "./secure-read.js";
import type { EditResult } from "./line-editor.js";
import { staticText, valueShape, type Shape } from "./parse-compare.js";

export type WriteGuardCode =
  | "SPAN_DISHONEST"
  | "VALIDATION_FAILED"
  | "READ_FAILED"
  | "CONCURRENT_MODIFICATION"
  | "WRITE_RESTORED"
  | "RESTORE_FAILED"
  | "SYMLINK_TARGET";

/** The edit or its result was refused, or a failed write could not be cleanly undone. Message: path + fixed text. */
export class WriteGuardError extends Error {
  constructor(
    path: string,
    public readonly reason: string,
    public readonly code: WriteGuardCode = "VALIDATION_FAILED",
  ) {
    super(`refusing to write ${path}: ${reason}`);
    this.name = "WriteGuardError";
  }
}

/**
 * The existing file does not parse, so "nothing else changed" cannot be verified. Deliberately not a
 * WriteGuardError: callers show distinct copy ("giraffe can't safely edit this file").
 */
export class UnverifiableFileError extends Error {
  readonly code = "ORIGINAL_UNPARSEABLE" as const;
  constructor(path: string) {
    super(`giraffe can't safely edit this file: ${path} (it does not parse, so changes cannot be verified; nothing was changed)`);
    this.name = "UnverifiableFileError";
  }
}

/** A file's identity as read through readRegularNoFollow (Task 14 fix round 2: the schema). */
export interface FileIdentity {
  dev: number;
  ino: number;
}

export interface GuardedWriteResult {
  /** False when the data is in place but the final directory sync failed (it may not survive a crash). */
  durable: boolean;
}

const UNKNOWN_PATH = "(file)";
const BOM = [0xef, 0xbb, 0xbf] as const;

function splitBom(b: Buffer): { bom: boolean; body: Buffer } {
  const bom = b.length >= 3 && BOM.every((x, i) => b[i] === x);
  return { bom, body: bom ? b.subarray(3) : b };
}

/** Lines with their terminators; a last line without one is still a line. */
function splitLines(b: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let from = 0;
  for (let i = b.indexOf(0x0a); i >= 0; i = b.indexOf(0x0a, from)) {
    out.push(b.subarray(from, i + 1));
    from = i + 1;
  }
  if (from < b.length) out.push(b.subarray(from));
  return out;
}

const sameLines = (a: Buffer[], b: Buffer[]) => a.length === b.length && a.every((l, i) => l.equals(b[i]!));

/** True when the result differs from the original only inside the reported span. */
function spanIsHonest(original: Buffer, result: Buffer, span: EditResult["span"]): boolean {
  const { start, oldLines, newLines } = span;
  if (![start, oldLines, newLines].every((n) => Number.isSafeInteger(n) && n >= 0)) return false;
  const o = splitBom(original);
  const r = splitBom(result);
  if (o.bom !== r.bom) return false;
  const before = splitLines(o.body);
  const after = splitLines(r.body);
  if (start + oldLines > before.length) return false;
  if (after.length !== before.length - oldLines + newLines) return false;
  return (
    sameLines(before.slice(0, start), after.slice(0, start)) &&
    sameLines(before.slice(start + oldLines), after.slice(start + newLines))
  );
}

/**
 * Edit a file in place, safely. `edit` receives the current bytes and returns the new bytes plus the
 * span of lines it replaced; callers never count lines. Throws WriteGuardError (nothing changed, or the
 * original was restored) or UnverifiableFileError; the typed errors of `edit` propagate unchanged.
 * A failed write is read back: intended bytes in place -> `{durable:false}`; original untouched -> the
 * original error; anything else -> the original is restored and WriteGuardError is thrown.
 */
export function guardedWrite(
  path: string,
  edit: (original: Uint8Array) => EditResult,
  opts: {
    validate?: (bytes: Uint8Array) => void;
    createIfMissing?: boolean;
    /**
     * The file must be exactly this one (dev/ino), a regular file with one hard link and never a symlink: every read
     * goes through readRegularNoFollow, and the identity is checked again immediately before the rename.
     */
    identity?: FileIdentity;
  } = {},
): GuardedWriteResult {
  const identity = opts.identity;
  /** Bytes at `path` now, or a refusal when the file there is not `identity`. */
  const readSame = (): Buffer => {
    let r: ReturnType<typeof readRegularNoFollow>;
    try {
      r = readRegularNoFollow(path);
    } catch {
      throw new WriteGuardError(path, "the file changed while it was being edited", "CONCURRENT_MODIFICATION");
    }
    if (r.dev !== identity!.dev || r.ino !== identity!.ino) {
      throw new WriteGuardError(path, "the file changed while it was being edited", "CONCURRENT_MODIFICATION");
    }
    return r.bytes;
  };
  // A symlink target would be REPLACED by the atomic rename, leaving the real file stale: refuse.
  let kind: "file" | "missing" | "symlink";
  try {
    kind = lstatSync(path).isSymbolicLink() ? "symlink" : "file";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new WriteGuardError(path, "the file cannot be read", "READ_FAILED");
    kind = "missing";
  }
  if (kind === "symlink") throw new WriteGuardError(path, "the target is a symbolic link", "SYMLINK_TARGET");
  if (kind === "missing" && !opts.createIfMissing) {
    throw new WriteGuardError(path, "the file cannot be read", "READ_FAILED");
  }
  const existed = kind === "file";

  let original: Buffer;
  if (existed && identity) {
    original = readSame();
  } else if (existed) {
    try {
      original = readFileSync(path);
    } catch {
      throw new WriteGuardError(path, "the file cannot be read", "READ_FAILED");
    }
  } else {
    original = Buffer.alloc(0); // a missing file reads as empty
  }

  const edited = edit(new Uint8Array(original)); // a copy: the edit cannot alter what we compare against
  const intended = Buffer.from(edited.bytes);

  if (!spanIsHonest(original, intended, edited.span)) {
    throw new WriteGuardError(path, "the edit changed lines outside the span it reported", "SPAN_DISHONEST");
  }

  if (opts.validate) {
    try {
      opts.validate(new Uint8Array(intended));
    } catch (e) {
      if (e instanceof UnverifiableFileError) throw new UnverifiableFileError(path);
      if (e instanceof WriteGuardError) throw new WriteGuardError(path, e.reason, e.code);
      throw new WriteGuardError(path, "the result failed validation", "VALIDATION_FAILED");
    }
  }

  // Nothing to change: do not touch the file (and never report a write error as "not durable").
  if (intended.equals(original)) return { durable: true };

  // Refuse to overwrite someone else's change made after our read (e.g. during `edit`). A residual
  // window remains between this re-read and the rename; closing it needs OS-level locking. Also not
  // covered: lstat checks only the LAST path component (a directory swapped for a link after the
  // caller's resolveAllowedPath is not noticed), and lstat -> read is not atomic.
  let current: Buffer | undefined;
  let unreadable = false; // present but not readable (e.g. a directory): never "absent"
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new WriteGuardError(path, "the target is a symbolic link", "SYMLINK_TARGET");
    }
    current = identity ? readSame() : readFileSync(path);
  } catch (e) {
    if (e instanceof WriteGuardError) throw e;
    unreadable = (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  // A file that was absent must still be absent; one that existed must be unchanged.
  if (unreadable || (existed ? !current?.equals(original) : current !== undefined)) {
    throw new WriteGuardError(path, "the file changed while it was being edited", "CONCURRENT_MODIFICATION");
  }

  if (!existed) return createExclusively(path, intended);

  // the same file, still regular and single-link, right before the rename (the rename itself replaces a link swapped
  // in after this check: it never writes through it; see atomicWriteFile)
  const beforeRename = identity
    ? () => {
        try {
          assertSameFile(path, identity);
        } catch {
          throw new WriteGuardError(path, "the file changed while it was being edited", "CONCURRENT_MODIFICATION");
        }
      }
    : undefined;
  try {
    atomicWriteFile(path, new Uint8Array(intended), 0o600, beforeRename);
    return { durable: true };
  } catch (writeError) {
    if (writeError instanceof WriteGuardError) throw writeError; // vetoed before the rename: nothing was written
    let now: Buffer | undefined;
    try {
      now = readFileSync(path);
    } catch {
      now = undefined; // unreadable: assume the worst and restore
    }
    if (now?.equals(intended)) return { durable: false };
    if (now?.equals(original)) throw writeError;
    try {
      atomicWriteFile(path, new Uint8Array(original));
    } catch {
      // The restore may itself have landed before throwing: read back before giving up.
      let after: Buffer | undefined;
      try {
        after = readFileSync(path);
      } catch {
        after = undefined;
      }
      if (!after?.equals(original)) {
        throw new WriteGuardError(path, "the write failed and the original could not be restored", "RESTORE_FAILED");
      }
    }
    throw new WriteGuardError(path, "the write failed; the original was restored", "WRITE_RESTORED");
  }
}

/** Create a file that did not exist. Never overwrites, never "restores": whatever is there now is not ours. */
function createExclusively(path: string, intended: Buffer): GuardedWriteResult {
  try {
    atomicCreateFile(path, new Uint8Array(intended));
    return { durable: true };
  } catch (writeError) {
    let now: Buffer | undefined;
    try {
      now = readFileSync(path);
    } catch {
      now = undefined;
    }
    if (now === undefined) throw writeError; // nothing landed
    if (now.equals(intended)) return { durable: false }; // landed; only the final sync failed
    throw new WriteGuardError(path, "the file changed while it was being edited", "CONCURRENT_MODIFICATION");
  }
}

// ---------------------------------------------------------------------------------------------
// parsedMapValidator

/** Schema metadata an intent declares (src/core/schema-edit.ts). Decorators are source texts such as `@sensitive=false`, one decorator each. */
export interface IntendedMeta {
  /** The item's description, exactly. Omitted: unchanged (`metaOf`) or none (`added`). */
  description?: string;
  /**
   * With `added`: the new item's exact decorators, in order (omitted: none). With `metaOf`: each replaces the single
   * existing decorator of the same NAME in place, or is appended after the item's decorators when there is none.
   */
  decorators?: string[];
}

export interface IntendedChange {
  /** Key of a new entry (must not exist yet); requires `value`. It carries exactly `meta` (default: no decorators, no description). */
  added?: string;
  /** Key of an existing entry whose value is replaced by `value` (required with `set`). */
  set?: string;
  /** Plaintext the target (`added` / `set`) must read as. */
  value?: string;
  removed?: string;
  renamed?: [from: string, to: string];
  /** Key of an existing entry whose metadata changes exactly as `meta` declares; its value and everything else stays. */
  metaOf?: string;
  meta?: IntendedMeta;
}

interface Entry {
  key: string;
  value: Shape;
  description: string;
  /** Every decorator (comment lines above, then an inline decorator comment). */
  decorators: Shape[];
  /** The trailing comment. */
  post: Shape;
  /** Text the entry must read as (set/added target); compared as text, since the parser coerces `007`, `true`. */
  text?: string;
  /** The parsed value's text, or null when not static/has none. */
  readText: string | null;
}

/** Shape of one decorator: name, bare-call marker, stray text, value. Shared with the schema classifier. */
export const decoratorShape = (d: ParsedEnvSpecDecorator): Shape => [
  d.name,
  d.isBareFnCall ? "bare" : "",
  d.strayText ?? "",
  valueShape(d.value),
];

function postShape(it: ParsedEnvSpecConfigItem): Shape {
  const p = it.data.postComment;
  if (p === undefined || p === null) return "";
  if (p instanceof ParsedEnvSpecComment) return ["c", p.contents];
  if (p instanceof ParsedEnvSpecDecoratorComment) return ["d", ...p.decorators.map(decoratorShape)];
  return "?";
}

/** The file as an ORDERED LIST of entries (never a Map: duplicates of other keys must stay visible). */
function parseEntries(buf: Uint8Array): { entries: Entry[]; fileDecorators: Shape } {
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(splitBom(Buffer.from(buf)).body);
  const file = parseEnvSpecDotEnvFile(text);
  return {
    entries: file.configItems.map((it) => ({
      key: it.key,
      value: valueShape(it.value),
      readText: staticText(it.value),
      description: it.description,
      decorators: it.decoratorsArray.map(decoratorShape),
      post: postShape(it),
    })),
    // The root header and detached comment blocks: decorators there change defaults for every item.
    fileDecorators: [file.decoratorsArray.map(decoratorShape), file.orphanCommentBlocks.map((b) => b.decoratorsArray.map(decoratorShape))],
  };
}

/** Parse declared decorator texts, one per line; null unless each is exactly one well-formed decorator. */
function declaredDecorators(texts: string[]): Array<{ name: string; shape: Shape }> | null {
  if (texts.some((t) => /[\r\n]/.test(t))) return null;
  try {
    const out: Array<{ name: string; shape: Shape }> = [];
    for (const t of texts) {
      const item = parseEnvSpecDotEnvFile(`# ${t}\nX=\n`).configItems;
      const decs = item.length === 1 ? item[0]!.decoratorsArray : [];
      if (decs.length !== 1 || item[0]!.description !== "" || decs[0]!.strayText) return null;
      out.push({ name: decs[0]!.name, shape: decoratorShape(decs[0]!) });
    }
    return out;
  } catch {
    return null;
  }
}

function indexOfOnly(entries: Entry[], key: string): number {
  const hits = entries.flatMap((e, i) => (e.key === key ? [i] : []));
  return hits.length === 1 ? hits[0]! : -1;
}

function applyIntent(original: Entry[], intended: IntendedChange): Entry[] | null {
  const out = original.map((e) => ({ ...e }));
  if (intended.set !== undefined) {
    const i = indexOfOnly(out, intended.set);
    if (i < 0 || intended.value === undefined) return null;
    out[i]!.text = intended.value;
  }
  if (intended.metaOf !== undefined) {
    const i = indexOfOnly(out, intended.metaOf);
    const decs = declaredDecorators(intended.meta?.decorators ?? []);
    if (i < 0 || !intended.meta || decs === null) return null;
    const e = out[i]!;
    if (intended.meta.description !== undefined) e.description = intended.meta.description;
    // ORDER-EXACT: a declared decorator replaces the single existing one of its name IN PLACE (varlock takes the first of
    // @sensitive/@public), or is appended when there is none. Several of the same name: refused.
    const next = [...e.decorators];
    for (const d of decs) {
      const at = next.flatMap((x, j) => ((x as Shape[])[0] === d.name ? [j] : []));
      if (at.length > 1) return null;
      if (at.length === 1) next[at[0]!] = d.shape;
      else next.push(d.shape);
    }
    e.decorators = next;
  }
  if (intended.renamed) {
    const [from, to] = intended.renamed;
    const i = indexOfOnly(out, from);
    if (i < 0 || out.some((e) => e.key === to)) return null;
    out[i]!.key = to;
  }
  if (intended.removed !== undefined) {
    const i = indexOfOnly(out, intended.removed);
    if (i < 0) return null;
    out.splice(i, 1);
  }
  if (intended.added !== undefined) {
    const key = intended.added;
    if (intended.value === undefined || out.some((e) => e.key === key)) return null;
    const decs = declaredDecorators(intended.meta?.decorators ?? []);
    if (decs === null) return null;
    // A new entry carries exactly what it declares: nothing inherited from comments above it.
    out.push({
      key,
      value: [],
      readText: null,
      text: intended.value,
      description: intended.meta?.description ?? "",
      decorators: decs.map((d) => d.shape),
      post: "",
    });
  }
  return out;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Build a validator for guardedWrite: the result must parse, and its parsed entries (key, value,
 * decorators, description, in order) must equal the original's plus or minus exactly `intended`.
 * Non-static values are compared structurally. If the ORIGINAL does not parse the check cannot run:
 * UnverifiableFileError, never a silent skip. Messages never contain values.
 */
export function parsedMapValidator(
  original: Uint8Array,
  intended: IntendedChange,
): (bytes: Uint8Array) => void {
  const snapshot = new Uint8Array(original);
  return (bytes) => {
    let before: ReturnType<typeof parseEntries>;
    try {
      before = parseEntries(snapshot);
    } catch {
      throw new UnverifiableFileError(UNKNOWN_PATH);
    }
    let after: ReturnType<typeof parseEntries>;
    try {
      after = parseEntries(bytes);
    } catch {
      throw new WriteGuardError(UNKNOWN_PATH, "the result does not parse", "VALIDATION_FAILED");
    }
    const expected = applyIntent(before.entries, intended);
    const mismatch = (): never => {
      throw new WriteGuardError(UNKNOWN_PATH, "the result does not match the intended change", "VALIDATION_FAILED");
    };
    if (expected === null) return mismatch();
    if (expected.length !== after.entries.length) return mismatch();
    if (!same(before.fileDecorators, after.fileDecorators)) return mismatch();
    // biome-ignore lint/suspicious/useIterableCallbackReturn: `return mismatch()` throws; nothing is ever returned.
    expected.forEach((e, i) => {
      const a = after.entries[i]!;
      if (e.key !== a.key) return mismatch();
      if (e.text !== undefined) {
        if (a.readText !== e.text) return mismatch();
      } else if (!same(e.value, a.value)) return mismatch();
      if (e.description !== a.description || !same(e.decorators, a.decorators) || !same(e.post, a.post)) return mismatch();
    });
  };
}
