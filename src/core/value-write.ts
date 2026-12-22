// The ONE value-write path, shared by the browser (POST /api/value) and `giraffe set`. Values are written only here,
// only through guardedWrite with the exact intent (`set` an existing line, `added` for an append or a new file), and
// only into a file the SERVER chooses: never a path or file name from the caller.
//
// Target file (decided here, never by the client):
//   1. the highest-precedence APPLIED value file that already has a line for the key (a bare `KEY=` counts: it is set
//      in place, never duplicated). Two lines for the key there: refused, naming both line numbers;
//   2. otherwise `.env.local` if it is applied, else `.env` if it is applied (append);
//   3. otherwise `.env` is created (resolveCreatablePath: only `.env`/`.env.local`, never a link or directory) with mode
//      0600, and the result carries a warning when git does not ignore it.
//
// Fail closed: a schema or value layer that cannot be read or parsed, or a `.env*` entry that is not an allowed regular
// file (a link leaving the project, a directory), refuses the write. The key is never assumed unset and no older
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
import { NoSchemaError, PathNotAllowedError, gitignoreWarnings, projectAtRoot, refusedValueFileNames, resolveAllowedPath, resolveCreatablePath, type Project } from "./project.js";
import { encodeValue, type Consumer } from "./quoting.js";
import { SchemaChangeError, withStateLock } from "./schema-edit.js";
import { label, listEnvWithNotes, readValues, valueLayerReport, ValueFileError } from "./status.js";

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
      /** gitignore warnings (labelled) for a newly created file. */
      warnings: string[];
    }
  | { status: "needs-ack"; misreadBy: Consumer[] }
  | {
      status: "refused";
      code: ValueWriteRefusal;
      representable: boolean;
      misreadBy: Consumer[];
      /** DUPLICATE only: the first two line numbers (1-based) and the file label. */
      lines?: [number, number];
      file?: string;
    };

export interface ValueWriteOptions {
  /** The user saw the misread warning and chose to save anyway. */
  acknowledged?: boolean;
  /** false (servers): a held lock is BUSY at once. Default true (CLI): wait up to 1.5 s. */
  wait?: boolean;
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
      path = resolveAllowedPath(project, name);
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
      return { path: resolveAllowedPath(project, name), name, exists: true, hasLine: false };
    } catch {
      return refuse("UNREADABLE");
    }
  }
  return { path: resolveCreatablePath(project, ".env"), name: ".env", exists: false, hasLine: false };
}

function locked(root: string, key: string, value: string, opts: ValueWriteOptions): ValueWriteResult {
  const project = projectAtRoot(root); // fresh: never a snapshot from startup
  const refused = refusedValueFileNames(project);
  if (refused === null || refused.length > 0) refuse("UNREADABLE");

  let entries: ReturnType<typeof listEnvWithNotes>["entries"];
  try {
    entries = listEnvWithNotes(project).entries;
  } catch {
    return refuse("SCHEMA_UNREADABLE");
  }
  const entry = entries.find((e) => e.key === key); // withheld names are never listed: same answer as unknown
  if (!entry) return refuse("UNKNOWN_KEY");
  if (entry.managed) return refuse("MANAGED");

  const encoded = encodeValue(value);
  if (!encoded.representable) return refuse("NOT_REPRESENTABLE"); // the fallback text is never written
  if (encoded.misreadBy.length > 0 && opts.acknowledged !== true) return { status: "needs-ack", misreadBy: [...encoded.misreadBy] };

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
  const warnings = target.exists ? [] : gitignoreWarnings({ ...project, valueFiles: [target.name] }, label);
  return { status: "saved", durable: result.durable, misreadBy: [...encoded.misreadBy], file: label(target.name), created: !target.exists, warnings };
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
    if (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) return refuse("INVALID_VALUE");
    const enc = encodeValue(value);
    representable = enc.representable;
    misreadBy = enc.representable ? [...enc.misreadBy] : [];
    const project = projectAtRoot(root);
    return withStateLock(project, () => locked(root, key, value, opts), { wait: opts.wait !== false });
  } catch (e) {
    const r = codeOf(e);
    return { status: "refused", code: r.code, representable, misreadBy, ...r.extra };
  }
}
