// The ONE value-write path, shared by the browser (POST /api/value) and `giraffe set`. Values are written only here,
// only through guardedWrite with the exact intent (`set` an existing line, `added` for an append or a new file), and
// only into a file the SERVER chooses: never a path or file name from the caller.
//
// Target file (decided here, never by the client):
//   1. the highest-precedence APPLIED value file that already has a line for the key (a bare `KEY=` counts: it is set
//      in place, never duplicated). Two lines for the key there: refused, naming both line numbers;
//   2. otherwise `.env.local` if it is applied, else `.env` if it is applied (append);
//   3. otherwise `.env` is created (resolveCreatablePath: only `.env`/`.env.local`, never a link or directory) with mode
//      0600. The result says so (`created`, `createdName`); NO git work happens here (it could stall under the lock):
//      the caller checks .gitignore coverage after the lock is released (the server asynchronously).
//
// Fail closed: a schema or value layer that cannot be read or parsed, a `.env*` entry that is a link (SYMLINK_TARGET) or
// not an allowed regular file (UNREADABLE), or a case-variant value-file name such as `.ENV.LOCAL` (ODD_VALUE_FILE: on a
// case-insensitive volume varlock may load it as `.env.local`) refuses the write. The key is never assumed unset and no older
// layer is ever used instead. The read-classify-write runs under `.giraffe/lock` (the schema-edit lock), so a value
// cannot appear between an AI schema edit's classification and its write.
//
// Results carry codes, key-free file LABELS and line numbers only: never a value, never a path, never err.message.

import { readFileSync } from "node:fs";
import { guardedWrite, parsedMapValidator, UnverifiableFileError, WriteGuardError, type IntendedChange } from "./guarded-write.js";
import {
  AmbiguousKeyError,
  InvalidKeyError,
  InvalidValueError,
  KeyExistsError,
  KeyNotFoundError,
  UnsupportedValueFormError,
  UnterminatedQuoteError,
  appendKey,
  findKeyLines,
  setLiteralValue,
} from "./line-editor.js";
import {
  NoSchemaError,
  PathNotAllowedError,
  projectAtRoot,
  refusedValueFileNames,
  resolveCreatablePath,
  symlinkedValueFiles,
  writableValueFilePath,
  type Project,
} from "./project.js";
import { encodeValue, type Consumer, type EncodedValue } from "./quoting.js";
import { SchemaChangeError, withStateLock } from "./schema-edit.js";
import { ODD_FILE_LABEL, caseVariantValueFiles, label, listEnvWithNotes, readValues, valueLayerReport, ValueFileError } from "./status.js";

export const MAX_VALUE_BYTES = 64 * 1024;
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_KEY_LENGTH = 128;

export type ValueWriteRefusal =
  | "INVALID_KEY"
  | "INVALID_VALUE"
  | "UNKNOWN_KEY"
  | "MANAGED"
  | "NOT_REPRESENTABLE"
  | "DUPLICATE"
  | "NO_SCHEMA"
  | "NO_SCHEMA_REFUSED"
  | "UNREADABLE"
  | "SCHEMA_UNREADABLE"
  | "BUSY"
  | "STATE_UNSAFE"
  | "NOT_ALLOWED"
  | "CANT_SAFELY_EDIT"
  | "SPAN_DISHONEST"
  | "VALIDATION_FAILED"
  | "CONCURRENT_MODIFICATION"
  | "WRITE_RESTORED"
  | "RESTORE_FAILED"
  | "SYMLINK_TARGET"
  | "ODD_VALUE_FILE"
  | "ORIGINAL_UNPARSEABLE"
  | "READ_FAILED"
  | "WRITE_FAILED"
  | "FAILED";

export type ValueWriteResult =
  | {
      status: "saved";
      /** false: the bytes landed but the final directory sync failed ("saved, but not confirmed on disk"). */
      durable: boolean;
      misreadBy: Consumer[];
      /** label() of the file written: `.env`, `.env.local`, or "an environment-specific value file". */
      file: string;
      created: boolean;
      /** The created file's name (always `.env` today) when `created`: the caller checks its .gitignore coverage. */
      createdName?: string;
      /**
       * Re-read after the write (fail closed): the effective value now equals what was saved. false: another layer still
       * overrides it (or it could not be confirmed): callers must not report the key as set.
       */
      effective: boolean;
    }
  /** `reason`: "empty" for the empty value (written as `""`), "quoting" for a value some consumer misreads. */
  | { status: "needs-ack"; misreadBy: Consumer[]; reason: "empty" | "quoting" }
  | {
      status: "refused";
      code: ValueWriteRefusal;
      representable: boolean;
      misreadBy: Consumer[];
      /** DUPLICATE: the first two line numbers (1-based) and the file label. ODD_VALUE_FILE: the file label. */
      lines?: [number, number];
      file?: string;
    };

export interface ValueWriteOptions {
  /** The user saw the misread warning and chose to save anyway. */
  acknowledged?: boolean;
  /** false (servers): a held lock is BUSY at once. Default true (CLI): wait up to 1.5 s. */
  wait?: boolean;
}

/** Text that is not well-formed UTF-16 (it cannot be written as UTF-8 faithfully). */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * encodeValue, except for the empty string: a bare `KEY=` sets NO value in varlock (it does not override a lower
 * layer), so an explicit empty value is written as `KEY=""`, which docker run --env-file reads literally (the usual
 * quoting warning applies).
 */
function encodeFor(value: string): EncodedValue {
  return value === "" ? { text: '""', misreadBy: ["docker-run"], representable: true } : encodeValue(value);
}

class Refusal extends Error {
  constructor(
    readonly code: ValueWriteRefusal,
    readonly extra: { lines?: [number, number]; file?: string } = {},
  ) {
    super(code);
  }
}
const refuse = (code: ValueWriteRefusal, extra?: { lines?: [number, number]; file?: string }): never => {
  throw new Refusal(code, extra);
};

const GUARD_CODES: ReadonlySet<string> = new Set([
  "SPAN_DISHONEST",
  "VALIDATION_FAILED",
  "CONCURRENT_MODIFICATION",
  "WRITE_RESTORED",
  "RESTORE_FAILED",
  "SYMLINK_TARGET",
  "READ_FAILED",
]);

/** Any error to a refusal code. Never inspects or keeps the message. */
function codeOf(e: unknown): Refusal {
  if (e instanceof Refusal) return e;
  if (e instanceof NoSchemaError) return new Refusal(e.refused ? "NO_SCHEMA_REFUSED" : "NO_SCHEMA");
  if (e instanceof SchemaChangeError) return new Refusal(e.code === "LOCKED" ? "BUSY" : "STATE_UNSAFE");
  if (e instanceof UnverifiableFileError) return new Refusal("ORIGINAL_UNPARSEABLE");
  if (e instanceof WriteGuardError && GUARD_CODES.has(e.code)) return new Refusal(e.code as ValueWriteRefusal);
  if (e instanceof PathNotAllowedError) return new Refusal("NOT_ALLOWED");
  if (e instanceof ValueFileError) return new Refusal(e.what === "read" ? "UNREADABLE" : "CANT_SAFELY_EDIT");
  // the line editor refusing the file as it is now (the file changed under us, or a form it will not rewrite)
  if (e instanceof AmbiguousKeyError || e instanceof KeyExistsError || e instanceof KeyNotFoundError) return new Refusal("CONCURRENT_MODIFICATION");
  if (e instanceof UnsupportedValueFormError || e instanceof UnterminatedQuoteError || e instanceof InvalidValueError || e instanceof InvalidKeyError) {
    return new Refusal("CANT_SAFELY_EDIT");
  }
  // a raw error rethrown by guardedWrite when nothing landed (the original is untouched)
  if (e instanceof Error && typeof (e as NodeJS.ErrnoException).code === "string" && !(e instanceof WriteGuardError)) return new Refusal("WRITE_FAILED");
  return new Refusal("FAILED");
}

interface Target {
  path: string;
  name: string;
  exists: boolean;
  /** The key already has exactly one line in this file. */
  hasLine: boolean;
}

/** The file to write, per the rules at the top of this file. Throws Refusal. */
function chooseTarget(project: Project, key: string): Target {
  const applied = valueLayerReport(project).applied;
  for (const name of [...applied].reverse()) {
    let path: string;
    let bytes: Buffer;
    try {
      path = writableValueFilePath(project, name); // unresolved; a link is refused (and checked again by guardedWrite)
      bytes = readFileSync(path);
    } catch {
      return refuse("UNREADABLE");
    }
    let lines: number[];
    try {
      lines = findKeyLines(bytes, key);
    } catch {
      return refuse("CANT_SAFELY_EDIT");
    }
    if (lines.length > 1) return refuse("DUPLICATE", { lines: [lines[0]!, lines[1]!], file: label(name) });
    if (lines.length === 1) return { path, name, exists: true, hasLine: true };
  }
  for (const name of [".env.local", ".env"]) {
    if (!applied.includes(name)) continue;
    try {
      return { path: writableValueFilePath(project, name), name, exists: true, hasLine: false };
    } catch {
      return refuse("UNREADABLE");
    }
  }
  return { path: resolveCreatablePath(project, ".env"), name: ".env", exists: false, hasLine: false };
}

/**
 * Fail closed on the project's `.env*` entries (case-insensitive name filter):
 *  - any entry that is a link (pointing inside the project like `.env.local -> notes.txt`, dangling, to a directory, or
 *    leaving the project) would send the secret somewhere else: SYMLINK_TARGET;
 *  - an entry that is not a link but not an allowed regular file (a directory): UNREADABLE;
 *  - a case-variant or non-ASCII name (`.ENV.LOCAL`, `.env.ſtaging`) that varlock may load in place of a canonical
 *    file on a case-insensitive volume: ODD_VALUE_FILE.
 */
function unsafeEntries(project: Project): void {
  if (symlinkedValueFiles(project).length > 0) refuse("SYMLINK_TARGET");
  const refused = refusedValueFileNames(project);
  if (refused === null || refused.length > 0) refuse("UNREADABLE");
  let odd: string[];
  try {
    odd = caseVariantValueFiles(project);
  } catch {
    refuse("SCHEMA_UNREADABLE"); // throws
    return;
  }
  if (odd.length > 0) refuse("ODD_VALUE_FILE", { file: ODD_FILE_LABEL });
}

function locked(root: string, key: string, value: string, opts: ValueWriteOptions): ValueWriteResult {
  const project = projectAtRoot(root); // fresh: never a snapshot from startup
  unsafeEntries(project);

  let entries: ReturnType<typeof listEnvWithNotes>["entries"];
  try {
    entries = listEnvWithNotes(project).entries;
  } catch {
    return refuse("SCHEMA_UNREADABLE");
  }
  const entry = entries.find((e) => e.key === key); // withheld names are never listed: same answer as unknown
  if (!entry) return refuse("UNKNOWN_KEY");
  if (entry.managed) return refuse("MANAGED");

  const encoded = encodeFor(value);
  if (!encoded.representable) return refuse("NOT_REPRESENTABLE"); // the fallback text is never written
  if (encoded.misreadBy.length > 0 && opts.acknowledged !== true) {
    return { status: "needs-ack", misreadBy: [...encoded.misreadBy], reason: value === "" ? "empty" : "quoting" };
  }

  readValues(project); // fail closed: throws if any applied layer cannot be read or parsed
  const target = chooseTarget(project, key);
  const intent: IntendedChange = target.hasLine ? { set: key, value } : { added: key, value };
  let original: Uint8Array | undefined;
  const result = guardedWrite(
    target.path,
    (o) => {
      original = o;
      return target.hasLine ? setLiteralValue(o, key, encoded.text) : appendKey(o, key, encoded.text);
    },
    { validate: (b) => parsedMapValidator(original!, intent)(b), createIfMissing: !target.exists },
  );
  let effective: boolean;
  try {
    effective = readValues(projectAtRoot(root)).get(key) === value; // a Map lookup; fail closed on any error
  } catch {
    effective = false;
  }
  return {
    status: "saved",
    durable: result.durable,
    misreadBy: [...encoded.misreadBy],
    file: label(target.name),
    created: !target.exists,
    ...(target.exists ? {} : { createdName: target.name }),
    effective,
  };
}

/**
 * Save `value` for `key` in the project rooted at `root`. Never throws; never returns or embeds the value. Inputs are
 * `unknown` because they come from a request body: validated here (key grammar, string value up to 64 KiB, no NUL).
 */
export function writeValue(root: string, key: unknown, value: unknown, opts: ValueWriteOptions = {}): ValueWriteResult {
  let misreadBy: Consumer[] = [];
  let representable = true;
  try {
    if (typeof key !== "string" || key.length > MAX_KEY_LENGTH || !KEY.test(key)) return refuse("INVALID_KEY");
    if (typeof value !== "string" || value.includes("\0") || LONE_SURROGATE.test(value) || Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) {
      return refuse("INVALID_VALUE");
    }
    const enc = encodeFor(value);
    representable = enc.representable;
    misreadBy = enc.representable ? [...enc.misreadBy] : [];
    const project = projectAtRoot(root);
    unsafeEntries(project); // refuse before the lock too, so a refused write leaves no trace (not even .giraffe/)
    return withStateLock(project, () => locked(root, key, value, opts), { wait: opts.wait !== false });
  } catch (e) {
    const r = codeOf(e);
    return { status: "refused", code: r.code, representable, misreadBy, ...r.extra };
  }
}
