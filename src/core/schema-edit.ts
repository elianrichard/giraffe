// Schema edits proposed by an AI agent (MCP `propose_schema_change`, Task 14), with widening rules and a change log.
//
// THREAT MODEL: every SchemaChange that reaches submitAiChange is hostile. The AI must never be able to loosen secret
// protection silently. Defences, in order:
//   1. parseChange rebuilds a clean change from the input: exact fields and types, key grammar, text that holds no line
//      break / control / bidi character (text-safety.ts), descriptions that round-trip through the parser, and a
//      decorator allowlist (@type, @required, @example) whose parsed value must be static (never a reference, exec() or
//      plugin call; @type only a varlock built-in). Rejected, never cleaned. There is deliberately NO "contains a known
//      secret" check: its refusal would be an oracle confirming guesses.
//   2. The edit is byte-level (line-editor.ts) and goes through guardedWrite with an intent that states exactly which
//      metadata may change; every other item, the root header and detached comment blocks must compare equal.
//   3. Widening is decided BY EFFECT: the schema loader runs on the candidate bytes and every resolved key is compared
//      before/after (classifyCandidate), OR-ed with the pure pre-check classifyChange. Widening changes are held in
//      `.giraffe/pending.json` until the user approves them in the browser.
// Errors carry a code and FIXED text: never input text, never file content, never a lower-level message.
//
// USER-ONLY: approvePending, rejectPending and undoChange act for the human. Task 14's MCP server must NEVER expose them
// (or anything that calls them) as tools; only submitAiChange and readChangeLog may be reachable by the AI.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import {
  ParsedEnvSpecFunctionCall,
  ParsedEnvSpecKeyValuePair,
  ParsedEnvSpecStaticValue,
  parseEnvSpecDotEnvFile,
} from "@env-spec/parser";
import { atomicCreateFile, atomicWriteFile } from "./atomic-write.js";
import { decoratorShape, guardedWrite, parsedMapValidator, UnverifiableFileError, WriteGuardError, type IntendedChange } from "./guarded-write.js";
import {
  AmbiguousKeyError,
  KeyExistsError,
  KeyNotFoundError,
  appendBlock,
  definedKeys,
  itemBlock,
  renameKey,
  replaceLines,
  type EditResult,
} from "./line-editor.js";
import { valueShape } from "./parse-compare.js";
import { resolveAllowedPath, type Project } from "./project.js";
import { BUILTIN_TYPES, parseSchema, readSchemaDefaults, stripBom, type SchemaItem } from "./schema.js";
import { listEnvWithNotes, readValues } from "./status.js";
import { isUnsafeText } from "./text-safety.js";

export type SchemaChange =
  | { kind: "add"; key: string; description: string; sensitive?: boolean; type?: string }
  | { kind: "remove"; key: string }
  | { kind: "rename"; from: string; to: string }
  | { kind: "set-description"; key: string; description: string }
  | { kind: "set-sensitive"; key: string; sensitive: boolean }
  | { kind: "set-constraint"; key: string; decorator: string };

/**
 * One line of `.giraffe/changes.jsonl`. The log is append-only: one line per status transition of a change (same `id`),
 * so readChangeLog returns the full history in order. Structure only: never values.
 */
export interface ChangeLogEntry {
  id: string;
  at: string;
  actor: "ai" | "user";
  change: SchemaChange;
  status: "applied" | "pending" | "rejected" | "undone";
  /** false when the write landed but its final directory sync failed. Absent: durable. */
  durable?: boolean;
  /** A fixed reason code for `rejected` (and failed) transitions. */
  reason?: string;
}

export type SchemaChangeCode =
  | "INVALID_INPUT"
  | "INVALID_TEXT"
  | "INVALID_KEY"
  | "INVALID_DECORATOR"
  | "KEY_EXISTS"
  | "KEY_MISSING"
  | "UNSUPPORTED"
  | "TOO_MANY_PENDING"
  | "UNVERIFIABLE"
  | "GUARD"
  | "CONCURRENT"
  | "INCONSISTENT"
  | "NOT_FOUND"
  | "NOT_UNDOABLE"
  | "STALE"
  | "STATE_UNSAFE"
  | "LOCKED";

const MESSAGES: Record<SchemaChangeCode, string> = {
  INVALID_INPUT: "The schema change is malformed.",
  INVALID_TEXT: "The description is not allowed (line breaks, control characters, a leading @, or text the schema cannot hold).",
  INVALID_KEY: "The key name is not allowed (use letters, digits and _, not starting with a digit).",
  INVALID_DECORATOR: "The decorator is not allowed (only @type, @required and @example, with a plain value).",
  KEY_EXISTS: "That key already exists.",
  KEY_MISSING: "That key is not in the schema.",
  UNSUPPORTED: "giraffe cannot make this edit safely in the schema as it is written; edit the file by hand.",
  TOO_MANY_PENDING: "Too many changes are waiting for approval.",
  UNVERIFIABLE: "The schema or a value file does not parse, so the change cannot be verified; nothing was changed.",
  GUARD: "The change could not be written safely; nothing was changed.",
  CONCURRENT: "The schema changed since; nothing was changed.",
  INCONSISTENT: "The change failed part-way and could not be fully undone; check the value files and the schema.",
  NOT_FOUND: "No such change.",
  NOT_UNDOABLE: "That change cannot be undone.",
  STALE: "The change no longer applies to the current schema; it was rejected.",
  STATE_UNSAFE: "giraffe's state directory (.giraffe) is not a plain directory of plain files; nothing was changed.",
  LOCKED: "Another giraffe process is changing the schema; try again.",
};

/** A refused or failed schema change. Message: fixed text for the code, never input or file content. */
export class SchemaChangeError extends Error {
  constructor(readonly code: SchemaChangeCode) {
    super(MESSAGES[code]);
    this.name = "SchemaChangeError";
  }
}
const fail = (code: SchemaChangeCode): never => {
  throw new SchemaChangeError(code);
};

// ---------------------------------------------------------------------------------------------
// Input validation (rule B, C): rebuild, never pass the caller's object through.

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_KEY = 128;
const MAX_DESCRIPTION = 500;
/** Type value: a name, optionally one level of parentheses holding plain option text (no @, #, backslash, backtick, parens). */
const TYPE_VALUE = /^[A-Za-z][A-Za-z0-9_-]{0,63}(?:\([A-Za-z0-9_=,.:/ "'+*?^[\]|~%&;!<>-]{0,200}\))?$/;
/** Example value: a bare token, or a double-quoted string without `"`, `@`, `#`, backslash or backtick. */
const EXAMPLE_VALUE = /^(?:[A-Za-z0-9_.:/+%,-]{1,200}|"[A-Za-z0-9_.:/+%, =;!?&*[\]'|~^<>-]{0,200}")$/;
const ALLOWED_DECORATOR = /^@(type|required|example)(?:=([\s\S]*))?$/;

const FIELDS: Record<SchemaChange["kind"], { required: string[]; optional: string[] }> = {
  add: { required: ["key", "description"], optional: ["sensitive", "type"] },
  remove: { required: ["key"], optional: [] },
  rename: { required: ["from", "to"], optional: [] },
  "set-description": { required: ["key", "description"], optional: [] },
  "set-sensitive": { required: ["key", "sensitive"], optional: [] },
  "set-constraint": { required: ["key", "decorator"], optional: [] },
};

function checkKey(v: unknown): string {
  if (typeof v !== "string") return fail("INVALID_INPUT");
  if (v.length > MAX_KEY || !KEY.test(v)) return fail("INVALID_KEY");
  return v;
}

/** The description, exactly as the parser will read it back from `# <description>` (a plain comment line). */
function checkDescription(v: unknown): string {
  if (typeof v !== "string") return fail("INVALID_INPUT");
  if (v === "") return v;
  if (v.length > MAX_DESCRIPTION || isUnsafeText(v) || /^\s/.test(v) || /^@/.test(v)) return fail("INVALID_TEXT");
  try {
    const items = parseEnvSpecDotEnvFile(`# ${v}\nX=\n`).configItems;
    if (items.length !== 1 || items[0]!.description !== v || items[0]!.decoratorsArray.length > 0) fail("INVALID_TEXT");
  } catch (e) {
    if (e instanceof SchemaChangeError) throw e;
    fail("INVALID_TEXT");
  }
  return v;
}

function checkType(v: unknown): string {
  if (typeof v !== "string") return fail("INVALID_INPUT");
  if (isUnsafeText(v) || !TYPE_VALUE.test(v)) return fail("INVALID_DECORATOR");
  checkDecorator(`@type=${v}`);
  return v;
}

const isStatic = (n: unknown) => n instanceof ParsedEnvSpecStaticValue;
/** A plain argument: a static value, or `name=static`. Never a call, reference, array or object. */
const isPlainArg = (n: unknown) => isStatic(n) || (n instanceof ParsedEnvSpecKeyValuePair && isStatic(n.value));

/**
 * STRUCTURAL check on the parsed decorator value (the grammar is only a first filter): `${X}`, `$X`, `$(cmd)`, `exec()`
 * and plugin functions all parse as function calls and must never be planted into committed metadata. @example: a static
 * value. @required: bare or a static boolean. @type: a varlock BUILT-IN type, as a name or a call whose arguments are all
 * plain (a plugin type may declare itself non-sensitive inside varlock, where giraffe's loader cannot see it).
 */
function staticDecoratorValue(name: string, value: unknown): boolean {
  if (name === "example") return isStatic(value);
  if (name === "required") return value === undefined || (isStatic(value) && typeof (value as ParsedEnvSpecStaticValue).value === "boolean");
  if (value instanceof ParsedEnvSpecFunctionCall) {
    return BUILTIN_TYPES.has(value.name) && (value.data.args.values as unknown[]).every(isPlainArg);
  }
  return isStatic(value) && typeof (value as ParsedEnvSpecStaticValue).value === "string" && BUILTIN_TYPES.has((value as ParsedEnvSpecStaticValue).value as string);
}

function checkDecorator(v: unknown): string {
  if (typeof v !== "string") return fail("INVALID_INPUT");
  if (v.length > 300 || isUnsafeText(v)) return fail("INVALID_DECORATOR");
  const m = ALLOWED_DECORATOR.exec(v);
  if (!m) return fail("INVALID_DECORATOR");
  const [, name, value] = m;
  const ok =
    name === "required"
      ? value === undefined || value === "true" || value === "false"
      : name === "type"
        ? value !== undefined && TYPE_VALUE.test(value)
        : value !== undefined && EXAMPLE_VALUE.test(value);
  if (!ok) return fail("INVALID_DECORATOR");
  // The parser must read exactly this one decorator back.
  try {
    const items = parseEnvSpecDotEnvFile(`# ${v}\nX=\n`).configItems;
    const decs = items.length === 1 ? items[0]!.decoratorsArray : [];
    if (decs.length !== 1 || decs[0]!.name !== name || decs[0]!.strayText || items[0]!.description !== "") fail("INVALID_DECORATOR");
    if (!staticDecoratorValue(name!, decs[0]!.value)) fail("INVALID_DECORATOR");
  } catch (e) {
    if (e instanceof SchemaChangeError) throw e;
    fail("INVALID_DECORATOR");
  }
  return v;
}

/** Validate hostile input and return a fresh, clean SchemaChange. Throws SchemaChangeError. */
export function parseChange(input: unknown): SchemaChange {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return fail("INVALID_INPUT");
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return fail("INVALID_INPUT");
  if (Object.getOwnPropertySymbols(input).length > 0) return fail("INVALID_INPUT");
  // Copy DATA properties once: an accessor could pass a typeof check and return something else on the next read.
  const o: Record<string, unknown> = Object.create(null);
  for (const n of Object.getOwnPropertyNames(input)) {
    const d = Object.getOwnPropertyDescriptor(input, n);
    if (!d || !("value" in d)) return fail("INVALID_INPUT");
    o[n] = d.value;
  }
  const own = (k: string) => Object.prototype.hasOwnProperty.call(o, k);
  const kind = own("kind") ? o.kind : undefined;
  if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(FIELDS, kind)) return fail("INVALID_INPUT");
  const spec = FIELDS[kind as SchemaChange["kind"]];
  const names = Object.keys(o);
  if (names.some((n) => n !== "kind" && !spec.required.includes(n) && !spec.optional.includes(n))) return fail("INVALID_INPUT");
  if (spec.required.some((n) => !own(n))) return fail("INVALID_INPUT");
  switch (kind as SchemaChange["kind"]) {
    case "add": {
      const key = checkKey(o.key);
      const description = checkDescription(o.description);
      const out: SchemaChange = { kind: "add", key, description };
      if (own("sensitive")) {
        if (typeof o.sensitive !== "boolean") return fail("INVALID_INPUT");
        out.sensitive = o.sensitive;
      }
      if (own("type")) out.type = checkType(o.type);
      return out;
    }
    case "remove":
      return { kind: "remove", key: checkKey(o.key) };
    case "rename":
      return { kind: "rename", from: checkKey(o.from), to: checkKey(o.to) };
    case "set-description":
      return { kind: "set-description", key: checkKey(o.key), description: checkDescription(o.description) };
    case "set-sensitive":
      if (typeof o.sensitive !== "boolean") return fail("INVALID_INPUT");
      return { kind: "set-sensitive", key: checkKey(o.key), sensitive: o.sensitive };
    case "set-constraint":
      return { kind: "set-constraint", key: checkKey(o.key), decorator: checkDecorator(o.decorator) };
  }
}

// ---------------------------------------------------------------------------------------------
// Classification

const keysOf = (c: SchemaChange): string[] => (c.kind === "rename" ? [c.from, c.to] : [c.key]);
const decoratorName = (decorator: string) => /^@([A-Za-z]+)/.exec(decorator)?.[1] ?? "";

/**
 * PURE PRE-CHECK from the intent alone. It can only see items, so submitAiChange ALWAYS also runs classifyCandidate on the
 * candidate bytes and holds when EITHER says widening. Why this pre-check cannot say 'safe' where the effect check says
 * 'widening', for any change the guard lets through (the guard intent forbids any other item, the root header or detached
 * comment blocks from changing, so only the target item, references to it and key presence can differ):
 *  - add: emits an explicit `@sensitive` unless sensitive:false (widening here); a type on a key with a value is widening here.
 *  - remove: the key becomes undeclared (sensitive) and references to it unknown (sensitive): only tightens.
 *  - rename: a secret key with a value, a target with a value, or a non-sensitive key while any item is managed (a reference
 *    to the target name could now resolve to it) is widening here; otherwise references to the old name only tighten and to
 *    the new name resolve to a sensitive item.
 *  - set-description: descriptions cannot change sensitivity (decorator text is rejected by parseChange).
 *  - set-sensitive: false is always widening here; true only tightens.
 *  - set-constraint: widening here on a secret key with a value, on a key missing from `items`, and for @type on a secret key
 *    whose current `@type` is not a built-in in any form (`customType`: replacing it could let the header default reach the
 *    item). New types are built-ins only (parseChange), so a set-constraint can never introduce a plugin type.
 */
export function classifyChange(items: SchemaItem[], keysWithValue: Set<string>, c: SchemaChange): "safe" | "widening" {
  const item = (k: string) => items.find((i) => i.key === k);
  const sensitive = (k: string) => items.filter((i) => i.key === k).some((i) => i.sensitive) || item(k) === undefined;
  switch (c.kind) {
    case "add":
      if (c.sensitive === false) return "widening";
      if (c.type !== undefined && keysWithValue.has(c.key)) return "widening";
      return "safe";
    case "remove":
      return "safe";
    case "rename":
      if (keysWithValue.has(c.from) && sensitive(c.from)) return "widening";
      if (keysWithValue.has(c.to)) return "widening";
      if (!sensitive(c.from) && items.some((i) => i.managed)) return "widening";
      return "safe";
    case "set-description":
      return "safe";
    case "set-sensitive":
      return c.sensitive ? "safe" : "widening";
    case "set-constraint": {
      const it = item(c.key);
      if (!it) return "widening";
      if (keysWithValue.has(c.key) && sensitive(c.key)) return "widening";
      if (decoratorName(c.decorator) === "type" && sensitive(c.key) && items.some((i) => i.key === c.key && i.customType)) {
        return "widening";
      }
      return "safe";
    }
  }
}

/** The constraint shape of an item with no decorators (besides @sensitive) and no value. */
const UNCONSTRAINED = JSON.stringify([[[], valueShape(undefined)]]);

interface Exposure {
  header: string;
  keys: Map<string, { sensitive: boolean; shape: string }>;
}

/** The loader's view of schema bytes: header shape, and per resolved key its sensitivity and constraint shape. Null when unparseable. */
function exposure(bytes: Uint8Array): Exposure | null {
  try {
    const items = parseSchema(bytes);
    const file = parseEnvSpecDotEnvFile(stripBom(bytes).text);
    const defaults = readSchemaDefaults(bytes);
    const header = JSON.stringify([
      defaults,
      file.decoratorsArray.map(decoratorShape),
      file.orphanCommentBlocks.map((b) => b.decoratorsArray.map(decoratorShape)),
    ]);
    const shapes = new Map<string, unknown[]>();
    file.configItems.forEach((it) => {
      // Everything that constrains or describes the value except @sensitive itself (compared through the loader).
      const s = [it.decoratorsArray.filter((d) => d.name !== "sensitive").map(decoratorShape), valueShape(it.value)];
      shapes.set(it.key, [...(shapes.get(it.key) ?? []), s]);
    });
    const keys = new Map<string, { sensitive: boolean; shape: string }>();
    for (const it of items) {
      const prev = keys.get(it.key);
      keys.set(it.key, { sensitive: (prev?.sensitive ?? false) || it.sensitive, shape: JSON.stringify(shapes.get(it.key) ?? []) });
    }
    return { header, keys };
  } catch {
    return null;
  }
}

/**
 * EFFECT CHECK: run the schema loader on the bytes before and after and compare per resolved key (never array order).
 * Widening when: either side does not parse; the root header or a detached comment block's decorators differ; any key is
 * sensitive before (an absent key counts as sensitive: undeclared keys are) and not after; a key that has a value and was
 * sensitive changes any constraint (decorators other than @sensitive, or its schema value). `renamed`: the target key
 * inherits the source's before-state and value; renaming a secret key that has a value is widening.
 */
export function classifyCandidate(
  before: Uint8Array,
  after: Uint8Array,
  keysWithValue: Set<string>,
  renamed?: [from: string, to: string],
): "safe" | "widening" {
  const b = exposure(before);
  const a = exposure(after);
  if (!b || !a) return "widening";
  if (b.header !== a.header) return "widening";
  if (renamed && keysWithValue.has(renamed[0]) && (b.keys.get(renamed[0])?.sensitive ?? true)) return "widening";
  for (const key of new Set([...b.keys.keys(), ...a.keys.keys()])) {
    let was = b.keys.get(key);
    let valued = keysWithValue.has(key);
    if (renamed && key === renamed[1]) {
      was = was ?? b.keys.get(renamed[0]);
      valued = valued || keysWithValue.has(renamed[0]);
    }
    const now = a.keys.get(key);
    const sensitiveBefore = was?.sensitive ?? true;
    if (sensitiveBefore && !(now?.sensitive ?? true)) return "widening";
    // An absent key constrains nothing: like a bare `KEY=` with no decorators.
    if (valued && sensitiveBefore && now && now.shape !== (was?.shape ?? UNCONSTRAINED)) return "widening";
  }
  return "safe";
}

/**
 * Keys that have a value anywhere: the effective listing (managed values and schema defaults count) plus every key defined
 * in ANY value file, applied or not (a raw scan: a bare `KEY=` counts too). FAILS CLOSED: if any layer cannot be read or
 * parsed, every key in `all` counts as having a value.
 */
function keysWithValueOf(project: Project, all: Iterable<string>): Set<string> {
  try {
    readValues(project); // throws ValueFileError when an applied layer is unusable
    const out = new Set(
      listEnvWithNotes(project)
        .entries.filter((e) => e.masked.state !== "unset")
        .map((e) => e.key),
    );
    for (const name of project.valueFiles) for (const k of definedKeys(fs.readFileSync(resolveAllowedPath(project, name)))) out.add(k);
    return out;
  } catch {
    return new Set(all);
  }
}

// ---------------------------------------------------------------------------------------------
// Planning: candidate bytes + the guard intent, verified before anything is written.

interface Plan {
  edit: EditResult;
  intent: IntendedChange;
}

/** Lines of the file with terminators, after a BOM, as Buffers (bytes untouched). */
function rawLines(file: Uint8Array): { bom: number; lines: Buffer[] } {
  const buf = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  const lines: Buffer[] = [];
  let from = bom;
  for (let i = buf.indexOf(0x0a, from); i >= 0; i = buf.indexOf(0x0a, from)) {
    lines.push(buf.subarray(from, i + 1));
    from = i + 1;
  }
  if (from < buf.length) lines.push(buf.subarray(from));
  return { bom, lines };
}

const eolOf = (file: Uint8Array) => (/\r\n/.test(Buffer.from(file).toString("latin1")) ? "\r\n" : "\n");

/** Rewrite lines [start, start+count) as `out` (original Buffers kept byte-exact, strings ended with the file's terminator). */
function rewrite(file: Uint8Array, start: number, count: number, out: Array<Buffer | string>): EditResult {
  const { bom, lines } = rawLines(file);
  const eol = eolOf(file);
  const buf = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  const mid = out.map((l) => (typeof l === "string" ? Buffer.from(l + eol, "utf8") : l));
  const bytes = Buffer.concat([buf.subarray(0, bom), ...lines.slice(0, start), ...mid, ...lines.slice(start + count)]);
  return { bytes: new Uint8Array(bytes), span: { start, oldLines: count, newLines: mid.length } };
}

const lineText = (l: Buffer) => l.toString("utf8").replace(/\r?\n$/, "");

/** Decorator names on one comment line, or null when it holds none (or does not parse alone). */
function lineDecorators(line: string): string[] | null {
  try {
    const items = parseEnvSpecDotEnvFile(`${line}\nX=\n`).configItems;
    const names = items[0]?.decoratorsArray.map((d) => d.name) ?? [];
    return names.length > 0 ? names : null;
  } catch {
    return null;
  }
}
const COMMENTED_ITEM = /^[ \t]*#[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_.-]*[ \t]*=/;

function blockOf(bytes: Uint8Array, key: string) {
  try {
    return itemBlock(bytes, key);
  } catch (e) {
    if (e instanceof KeyNotFoundError) return fail("KEY_MISSING");
    return fail("UNSUPPORTED"); // ambiguous (duplicated) keys and anything else
  }
}

function hasInlineDecorators(bytes: Uint8Array, key: string): boolean {
  const it = parseEnvSpecDotEnvFile(stripBom(bytes).text).configItems.find((i) => i.key === key);
  const post = it?.data.postComment as { decorators?: unknown[] } | undefined;
  return Array.isArray(post?.decorators) && post.decorators.length > 0;
}

/** Replace every decorator NAMED like `decorator` on `key` (each must sit alone on its own line) and add `decorator` right above the key line. */
function setDecorator(bytes: Uint8Array, key: string, decorator: string): EditResult {
  const blk = blockOf(bytes, key);
  if (hasInlineDecorators(bytes, key)) fail("UNSUPPORTED");
  const name = decoratorName(decorator);
  const { lines } = rawLines(bytes);
  const kept: Buffer[] = [];
  for (const l of lines.slice(blk.start, blk.defStart)) {
    const names = lineDecorators(lineText(l));
    if (names?.includes(name)) {
      if (names.length !== 1) fail("UNSUPPORTED"); // shares a line with another decorator: no in-line surgery
      continue;
    }
    kept.push(l);
  }
  return rewrite(bytes, blk.start, blk.defStart - blk.start, [...kept, `# ${decorator}`]);
}

function setDescription(bytes: Uint8Array, key: string, description: string): EditResult {
  const blk = blockOf(bytes, key);
  const { lines } = rawLines(bytes);
  const kept = lines.slice(blk.start, blk.defStart).filter((l) => {
    const t = lineText(l);
    return lineDecorators(t) !== null || COMMENTED_ITEM.test(t);
  });
  return rewrite(bytes, blk.start, blk.defStart - blk.start, [...(description ? [`# ${description}`] : []), ...kept]);
}

function removeItem(bytes: Uint8Array, key: string): EditResult {
  const blk = blockOf(bytes, key);
  const { lines } = rawLines(bytes);
  const blank = (i: number) => i >= 0 && i < lines.length && /^[ \t]*\r?\n?$/.test(lines[i]!.toString("latin1"));
  // Drop one following blank line when the block is preceded by one, so removals do not pile up blank lines.
  const extra = blk.start > 0 && blank(blk.start - 1) && blank(blk.end + 1) ? 1 : 0;
  return replaceLines(bytes, blk.start, blk.end - blk.start + 1 + extra, []);
}

function withEditorErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof SchemaChangeError) throw e;
    if (e instanceof KeyNotFoundError) return fail("KEY_MISSING");
    if (e instanceof KeyExistsError) return fail("KEY_EXISTS");
    if (e instanceof AmbiguousKeyError) return fail("UNSUPPORTED");
    return fail("UNSUPPORTED");
  }
}

/**
 * Key collisions are checked CASE-INSENSITIVELY (add, rename target, value files): process environments are
 * case-insensitive on Windows, so `api_key` next to `API_KEY` would make one shadow the other. Renaming a key to a
 * different case of itself is allowed.
 */
const lower = (k: string) => k.toLowerCase();

/** Build the candidate for `c` from schema bytes, and verify it with the same validator guardedWrite will run. */
function planChange(bytes: Uint8Array, c: SchemaChange): Plan {
  const keys = withEditorErrors(() => definedKeys(bytes));
  const has = (k: string) => keys.includes(k);
  const plan = withEditorErrors((): Plan => {
    switch (c.kind) {
      case "add": {
        if (keys.some((k) => lower(k) === lower(c.key))) fail("KEY_EXISTS");
        const decorators = [c.sensitive === false ? "@sensitive=false" : "@sensitive", ...(c.type !== undefined ? [`@type=${c.type}`] : [])];
        const lines = [...(c.description ? [`# ${c.description}`] : []), ...decorators.map((d) => `# ${d}`), `${c.key}=`];
        return { edit: appendBlock(bytes, lines), intent: { added: c.key, value: "", meta: { description: c.description, decorators } } };
      }
      case "remove":
        return { edit: removeItem(bytes, c.key), intent: { removed: c.key } };
      case "rename":
        if (!has(c.from)) fail("KEY_MISSING");
        if (keys.some((k) => k !== c.from && lower(k) === lower(c.to))) fail("KEY_EXISTS");
        return { edit: renameKey(bytes, c.from, c.to), intent: { renamed: [c.from, c.to] } };
      case "set-description":
        return { edit: setDescription(bytes, c.key, c.description), intent: { metaOf: c.key, meta: { description: c.description } } };
      case "set-sensitive": {
        const d = c.sensitive ? "@sensitive" : "@sensitive=false";
        return { edit: setDecorator(bytes, c.key, d), intent: { metaOf: c.key, meta: { decorators: [d] } } };
      }
      case "set-constraint":
        return { edit: setDecorator(bytes, c.key, c.decorator), intent: { metaOf: c.key, meta: { decorators: [c.decorator] } } };
    }
  });
  // The master check: the result says exactly what was declared and nothing else moved.
  try {
    parsedMapValidator(bytes, plan.intent)(plan.edit.bytes);
    parseSchema(plan.edit.bytes);
  } catch (e) {
    if (e instanceof UnverifiableFileError) fail("UNVERIFIABLE");
    fail(c.kind === "add" || c.kind === "set-description" ? "INVALID_TEXT" : "UNSUPPORTED");
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------
// State: .giraffe/{changes.jsonl, pending.json, lock, snapshots/}

const STATE_DIR = ".giraffe";
const MAX_PENDING = 50;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 1_500;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface PendingEntry {
  id: string;
  at: string;
  change: SchemaChange;
}

/** lstat-based: a symlink or non-directory/non-file where state lives is refused. */
function kindOf(path: string): "missing" | "dir" | "file" | "other" {
  try {
    const st = fs.lstatSync(path);
    if (st.isSymbolicLink()) return "other";
    return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "other";
  }
}

function ensureDir(path: string): void {
  const k = kindOf(path);
  if (k === "missing") {
    try {
      fs.mkdirSync(path, { mode: 0o700 });
    } catch {
      fail("STATE_UNSAFE");
    }
    if (kindOf(path) !== "dir") fail("STATE_UNSAFE");
  } else if (k !== "dir") {
    fail("STATE_UNSAFE");
  }
}

/** The state directory, created (0700, with a `*` .gitignore) when `create`. Undefined when absent and not created. */
function stateDir(project: Project, create: boolean): string | undefined {
  const dir = join(project.root, STATE_DIR);
  const k = kindOf(dir);
  if (k === "missing" && !create) return undefined;
  ensureDir(dir);
  const ignore = join(dir, ".gitignore");
  const ik = kindOf(ignore);
  if (ik === "missing") {
    try {
      atomicCreateFile(ignore, Buffer.from("*\n"), 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") fail("STATE_UNSAFE");
    }
  } else if (ik !== "file") {
    fail("STATE_UNSAFE");
  }
  return dir;
}

function stateFile(dir: string, name: string): string {
  const path = join(dir, name);
  const k = kindOf(path);
  if (k !== "missing" && k !== "file") fail("STATE_UNSAFE");
  return path;
}

/** Read a state file without following a link; undefined when absent. */
function readState(path: string): Buffer | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return fail("STATE_UNSAFE");
  }
  try {
    if (!fs.fstatSync(fd).isFile()) fail("STATE_UNSAFE");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function appendLog(project: Project, entry: ChangeLogEntry): void {
  const dir = stateDir(project, true)!;
  const path = stateFile(dir, "changes.jsonl");
  let fd: number;
  try {
    fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  } catch {
    return fail("STATE_UNSAFE");
  }
  try {
    if (!fs.fstatSync(fd).isFile()) fail("STATE_UNSAFE");
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, `${JSON.stringify(entry)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const STATUSES = new Set(["applied", "pending", "rejected", "undone"]);

/** The change log, oldest first: one entry per status transition (see ChangeLogEntry). Malformed lines are skipped. */
export function readChangeLog(project: Project): ChangeLogEntry[] {
  const dir = stateDir(project, false);
  if (!dir) return [];
  const raw = readState(stateFile(dir, "changes.jsonl"));
  if (!raw) return [];
  const out: ChangeLogEntry[] = [];
  for (const line of raw.toString("utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const e = JSON.parse(line) as ChangeLogEntry;
      if (typeof e?.id === "string" && typeof e.at === "string" && STATUSES.has(e.status) && (e.actor === "ai" || e.actor === "user")) out.push(e);
    } catch {
      // skip
    }
  }
  return out;
}

function readPending(dir: string): PendingEntry[] {
  const raw = readState(stateFile(dir, "pending.json"));
  if (!raw) return [];
  try {
    const data = JSON.parse(raw.toString("utf8")) as { entries?: unknown };
    if (!Array.isArray(data.entries)) return fail("STATE_UNSAFE");
    return data.entries.filter(
      (e): e is PendingEntry => typeof e === "object" && e !== null && typeof (e as PendingEntry).id === "string" && ID.test((e as PendingEntry).id),
    );
  } catch (e) {
    if (e instanceof SchemaChangeError) throw e;
    return fail("STATE_UNSAFE");
  }
}

function writePending(dir: string, entries: PendingEntry[]): void {
  const path = stateFile(dir, "pending.json");
  try {
    atomicWriteFile(path, Buffer.from(`${JSON.stringify({ version: 1, entries }, null, 2)}\n`), 0o600);
  } catch {
    fail("STATE_UNSAFE");
  }
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function lockIsStale(content: string): boolean {
  const [pidText, atText] = content.trim().split(" ");
  const pid = Number(pidText);
  const at = Number(atText);
  if (!Number.isFinite(at) || Date.now() - at > LOCK_STALE_MS) return true;
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Run `fn` holding `.giraffe/lock` (O_EXCL; content `pid time`). The MCP server and the UI server may both act on the
 * schema, pending.json and the log: everything that reads-modifies-writes them runs under this lock. A lock older than
 * 30 s or whose process is gone is taken over. Residual race: two processes taking over the same stale lock at once.
 */
function withLock<T>(project: Project, fn: (dir: string) => T): T {
  const dir = stateDir(project, true)!;
  const path = stateFile(dir, "lock");
  // Every state file must be usable BEFORE anything is written: a log that cannot be appended after a write would hide it.
  stateFile(dir, "changes.jsonl");
  stateFile(dir, "pending.json");
  const snaps = kindOf(join(dir, "snapshots"));
  if (snaps !== "missing" && snaps !== "dir") fail("STATE_UNSAFE");
  const mine = `${process.pid} ${Date.now()} ${crypto.randomUUID()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      try {
        fs.writeSync(fd, mine);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return fail("STATE_UNSAFE");
    }
    const held = readState(stateFile(dir, "lock"))?.toString("utf8");
    if (held !== undefined && lockIsStale(held)) {
      // Re-read right before removing so a lock taken over meanwhile is not removed.
      if (readState(path)?.toString("utf8") === held) fs.rmSync(path, { force: true });
      continue;
    }
    if (Date.now() > deadline) return fail("LOCKED");
    sleep(25);
  }
  try {
    return fn(dir);
  } finally {
    try {
      if (readState(path)?.toString("utf8") === mine) fs.rmSync(path, { force: true });
    } catch {
      // best effort
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Applying

function readSchemaBytes(project: Project): { path: string; bytes: Uint8Array } {
  let path: string;
  let bytes: Buffer;
  try {
    path = resolveAllowedPath(project, ".env.schema");
    bytes = fs.readFileSync(path);
  } catch {
    return fail("GUARD");
  }
  try {
    parseSchema(bytes);
  } catch {
    fail("UNVERIFIABLE");
  }
  return { path, bytes: new Uint8Array(bytes) };
}

/** Map any guard / I/O error to a typed error. Never the original message. */
function guardError(e: unknown): SchemaChangeError {
  if (e instanceof SchemaChangeError) return e;
  if (e instanceof UnverifiableFileError) return new SchemaChangeError("UNVERIFIABLE");
  if (e instanceof WriteGuardError && e.code === "CONCURRENT_MODIFICATION") return new SchemaChangeError("CONCURRENT");
  return new SchemaChangeError("GUARD");
}

/** Rename the key token in one value file through the guard (`renamed` intent: the value bytes are untouched). */
function renameInFile(path: string, from: string, to: string): boolean {
  let original: Uint8Array | undefined;
  const r = guardedWrite(
    path,
    (o) => {
      original = o;
      return renameKey(o, from, to);
    },
    { validate: (b) => parsedMapValidator(original!, { renamed: [from, to] })(b) },
  );
  return r.durable;
}

/** Value files holding `from` (each exactly once, renamable, verifiable), checked in memory. `to` must be in none. */
function planValueRenames(project: Project, from: string, to: string): string[] {
  const paths: string[] = [];
  for (const name of project.valueFiles) {
    let path: string;
    let bytes: Buffer;
    try {
      path = resolveAllowedPath(project, name);
      bytes = fs.readFileSync(path);
    } catch {
      return fail("UNVERIFIABLE");
    }
    const keys = withEditorErrors(() => definedKeys(bytes));
    if (keys.some((k) => k !== from && lower(k) === lower(to))) fail("KEY_EXISTS");
    if (!keys.includes(from)) continue;
    const edit = withEditorErrors(() => renameKey(bytes, from, to));
    try {
      parsedMapValidator(bytes, { renamed: [from, to] })(edit.bytes);
    } catch (e) {
      if (e instanceof UnverifiableFileError) fail("UNVERIFIABLE");
      fail("UNSUPPORTED");
    }
    paths.push(path);
  }
  return paths;
}

/**
 * Rename across value files, then run `last` (the schema write). ORDER: value files first, the schema LAST, so the schema
 * never names a key the value files do not have yet. Any failure rolls back the value files already renamed, in reverse;
 * if a rollback fails too, INCONSISTENT is thrown (the caller logs it). Returns false when any write was not durable.
 */
function renameTransaction(paths: string[], from: string, to: string, last: () => boolean): boolean {
  const done: string[] = [];
  let durable = true;
  try {
    for (const path of paths) {
      durable = renameInFile(path, from, to) && durable;
      done.push(path);
    }
    durable = last() && durable;
    return durable;
  } catch (e) {
    for (const path of done.reverse()) {
      try {
        renameInFile(path, to, from);
      } catch {
        throw new SchemaChangeError("INCONSISTENT");
      }
    }
    throw guardError(e);
  }
}

function snapshotPaths(dir: string, id: string): { before: string; after: string } {
  const snaps = join(dir, "snapshots");
  ensureDir(snaps);
  return { before: stateFile(snaps, `${id}.schema`), after: stateFile(snaps, `${id}.after`) };
}

/** Write `next` over the schema through the guard, requiring that it still holds `expected`. */
function writeSchema(path: string, expected: Uint8Array, plan: Plan): boolean {
  return guardedWrite(
    path,
    (o) => {
      if (!Buffer.from(o).equals(Buffer.from(expected))) throw new SchemaChangeError("CONCURRENT");
      return plan.edit;
    },
    { validate: parsedMapValidator(expected, plan.intent) },
  ).durable;
}

/**
 * Apply a planned change (already classified or approved). Snapshots of the schema before/after are written first so the
 * change can be undone; the log entry is appended only after every write returned, with the real outcome.
 */
function apply(project: Project, dir: string, id: string, actor: "ai" | "user", c: SchemaChange, schemaPath: string, before: Uint8Array, plan: Plan): void {
  const snaps = snapshotPaths(dir, id);
  try {
    atomicCreateFile(snaps.before, before, 0o600);
    atomicCreateFile(snaps.after, plan.edit.bytes, 0o600);
  } catch {
    fs.rmSync(snaps.before, { force: true });
    fs.rmSync(snaps.after, { force: true });
    fail("STATE_UNSAFE");
  }
  let durable: boolean;
  try {
    if (c.kind === "rename") {
      const paths = planValueRenames(project, c.from, c.to);
      durable = renameTransaction(paths, c.from, c.to, () => writeSchema(schemaPath, before, plan));
    } else {
      durable = writeSchema(schemaPath, before, plan);
    }
  } catch (e) {
    fs.rmSync(snaps.before, { force: true });
    fs.rmSync(snaps.after, { force: true });
    const err = guardError(e);
    if (err.code === "INCONSISTENT") appendLog(project, { id, at: new Date().toISOString(), actor, change: c, status: "rejected", reason: "INCONSISTENT" });
    throw err;
  }
  appendLog(project, { id, at: new Date().toISOString(), actor, change: c, status: "applied", ...(durable ? {} : { durable: false }) });
}

/** A rejected AI proposal, logged with a fixed reason code. Text fields are blanked and invalid keys dropped: unsafe text never enters the log. */
function logRejectedInput(project: Project, input: unknown, code: SchemaChangeCode): void {
  if (typeof input !== "object" || input === null) return;
  const o = input as Record<string, unknown>;
  const kind = o.kind;
  if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(FIELDS, kind)) return; // nothing describable
  const key = (v: unknown) => (typeof v === "string" && v.length <= MAX_KEY && KEY.test(v) ? v : "");
  const change = ((): SchemaChange => {
    switch (kind as SchemaChange["kind"]) {
      case "add":
        return { kind: "add", key: key(o.key), description: "" };
      case "remove":
        return { kind: "remove", key: key(o.key) };
      case "rename":
        return { kind: "rename", from: key(o.from), to: key(o.to) };
      case "set-description":
        return { kind: "set-description", key: key(o.key), description: "" };
      case "set-sensitive":
        return { kind: "set-sensitive", key: key(o.key), sensitive: o.sensitive === false ? false : true };
      case "set-constraint":
        return { kind: "set-constraint", key: key(o.key), decorator: "" };
    }
  })();
  try {
    appendLog(project, { id: crypto.randomUUID(), at: new Date().toISOString(), actor: "ai", change, status: "rejected", reason: code });
  } catch {
    // logging a refusal must not mask the refusal itself
  }
}

/** Plan + classify against the CURRENT schema. */
function prepare(project: Project, c: SchemaChange) {
  const { path, bytes } = readSchemaBytes(project);
  const items = parseSchema(bytes);
  const plan = planChange(bytes, c);
  if (c.kind === "rename") planValueRenames(project, c.from, c.to); // refuse early (KEY_EXISTS in a value file, ambiguity)
  const kv = keysWithValueOf(project, [...items.map((i) => i.key), ...keysOf(c)]);
  const widening =
    classifyChange(items, kv, c) === "widening" ||
    classifyCandidate(bytes, plan.edit.bytes, kv, c.kind === "rename" ? [c.from, c.to] : undefined) === "widening";
  return { path, bytes, plan, widening };
}

/**
 * The AI's entry point. Validates hostile input, plans the edit, classifies it by effect and either applies it
 * (`applied`) or holds it for the user (`pending`). Throws SchemaChangeError (fixed text) for anything refused.
 */
export function submitAiChange(project: Project, c: SchemaChange): { status: "applied" | "pending"; id: string } {
  let change: SchemaChange;
  try {
    change = parseChange(c);
  } catch (e) {
    const err = guardError(e);
    logRejectedInput(project, c, err.code);
    throw err;
  }
  return withLock(project, (dir) => {
    const id = crypto.randomUUID();
    let prepared: ReturnType<typeof prepare>;
    try {
      prepared = prepare(project, change);
    } catch (e) {
      const err = guardError(e);
      if (err.code === "INVALID_TEXT" || err.code === "INVALID_DECORATOR" || err.code === "INVALID_KEY") {
        logRejectedInput(project, change, err.code);
      } else {
        appendLog(project, { id, at: new Date().toISOString(), actor: "ai", change, status: "rejected", reason: err.code });
      }
      throw err;
    }
    if (prepared.widening) {
      const pending = readPending(dir);
      if (pending.length >= MAX_PENDING) fail("TOO_MANY_PENDING");
      writePending(dir, [...pending, { id, at: new Date().toISOString(), change }]);
      appendLog(project, { id, at: new Date().toISOString(), actor: "ai", change, status: "pending" });
      return { status: "pending" as const, id };
    }
    apply(project, dir, id, "ai", change, prepared.path, prepared.bytes, prepared.plan);
    return { status: "applied" as const, id };
  });
}

/** Codes meaning "this change does not fit the current schema": the pending entry is rejected rather than kept. */
const STALE_CODES = new Set<SchemaChangeCode>(["INVALID_INPUT", "INVALID_TEXT", "INVALID_KEY", "INVALID_DECORATOR", "KEY_EXISTS", "KEY_MISSING", "UNSUPPORTED"]);

/**
 * USER-ONLY (never expose through MCP). Apply a held change as the user. Nothing stored is trusted: the change is
 * re-validated and re-planned against the CURRENT schema. If it no longer fits (key gone, now exists, cannot be edited
 * safely, input invalid) the entry is REJECTED (removed, logged `rejected` reason STALE) and STALE is thrown. Transient
 * failures (I/O, concurrent modification, lock) leave it pending.
 */
export function approvePending(project: Project, id: string): void {
  if (typeof id !== "string" || !ID.test(id)) fail("NOT_FOUND");
  withLock(project, (dir) => {
    const pending = readPending(dir);
    const entry = pending.find((e) => e.id === id);
    if (!entry) return fail("NOT_FOUND");
    const drop = () => writePending(dir, pending.filter((e) => e.id !== id));
    let change: SchemaChange;
    let prepared: ReturnType<typeof prepare>;
    try {
      change = parseChange(entry.change);
      prepared = prepare(project, change);
    } catch (e) {
      const err = guardError(e);
      if (!STALE_CODES.has(err.code)) throw err;
      drop();
      let logged: SchemaChange;
      try {
        logged = parseChange(entry.change);
      } catch {
        logged = { kind: "remove", key: "" };
      }
      appendLog(project, { id, at: new Date().toISOString(), actor: "user", change: logged, status: "rejected", reason: "STALE" });
      return fail("STALE");
    }
    apply(project, dir, id, "user", change, prepared.path, prepared.bytes, prepared.plan);
    drop();
  });
}

/** USER-ONLY (never expose through MCP). Discard a held change and log the rejection. */
export function rejectPending(project: Project, id: string): void {
  if (typeof id !== "string" || !ID.test(id)) fail("NOT_FOUND");
  withLock(project, (dir) => {
    const pending = readPending(dir);
    const entry = pending.find((e) => e.id === id);
    if (!entry) return fail("NOT_FOUND");
    writePending(dir, pending.filter((e) => e.id !== id));
    let change: SchemaChange;
    try {
      change = parseChange(entry.change);
    } catch {
      change = { kind: "remove", key: "" };
    }
    appendLog(project, { id, at: new Date().toISOString(), actor: "user", change, status: "rejected", reason: "USER_REJECTED" });
  });
}

/**
 * USER-ONLY (never expose through MCP). Restore the exact schema bytes from before change `id`, through the guard.
 * Refused (CONCURRENT) unless the schema is still exactly as that change left it; NOT_UNDOABLE unless the change's latest
 * status is `applied`. Undoing a rename also renames the key back in the value files (value files first, schema last,
 * with rollback).
 */
export function undoChange(project: Project, id: string): void {
  if (typeof id !== "string" || !ID.test(id)) fail("NOT_FOUND");
  withLock(project, (dir) => {
    const history = readChangeLog(project).filter((e) => e.id === id);
    if (history.length === 0) return fail("NOT_FOUND");
    const last = history.at(-1)!;
    if (last.status !== "applied") return fail("NOT_UNDOABLE");
    const snaps = snapshotPaths(dir, id);
    const before = readState(snaps.before);
    const after = readState(snaps.after);
    if (!before || !after) return fail("NOT_UNDOABLE");
    const { path, bytes } = readSchemaBytes(project);
    if (!Buffer.from(bytes).equals(after)) return fail("CONCURRENT");
    const lines = rawLines(bytes).lines.length;
    const restoreLines = rawLines(before).lines.length;
    const bomOf = (b: Uint8Array) => b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
    if (bomOf(bytes) !== bomOf(before)) return fail("UNSUPPORTED"); // guard spans are counted after the BOM
    const restore = (): boolean =>
      guardedWrite(
        path,
        (o) => {
          if (!Buffer.from(o).equals(after)) throw new SchemaChangeError("CONCURRENT");
          return { bytes: new Uint8Array(before), span: { start: 0, oldLines: lines, newLines: restoreLines } };
        },
        {
          validate: (b) => {
            if (!Buffer.from(b).equals(before)) throw new Error("not the snapshot");
            parseSchema(b);
          },
        },
      ).durable;
    let durable: boolean;
    const c = last.change;
    try {
      if (c.kind === "rename" && KEY.test(c.from) && KEY.test(c.to)) {
        const paths = planValueRenames(project, c.to, c.from);
        durable = renameTransaction(paths, c.to, c.from, restore);
      } else {
        durable = restore();
      }
    } catch (e) {
      const err = guardError(e);
      if (err.code === "INCONSISTENT") appendLog(project, { id, at: new Date().toISOString(), actor: "user", change: c, status: "applied", reason: "UNDO_INCONSISTENT" });
      throw err;
    }
    appendLog(project, { id, at: new Date().toISOString(), actor: "user", change: c, status: "undone", ...(durable ? {} : { durable: false }) });
  });
}
