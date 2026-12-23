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
import { decoratorShape, guardedWrite, parsedMapValidator, UnverifiableFileError, WriteGuardError, type FileIdentity, type IntendedChange } from "./guarded-write.js";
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
import { assertSameFile, LinkedFileError, readRegularNoFollow } from "./secure-read.js";
import { projectAtRoot, readSchemaFile, refusedValueFileNames, resolveAllowedPath, type Project } from "./project.js";
import { BUILTIN_TYPES, NO_SENSITIVE_TYPES, parseSchema, readSchemaDefaults, schemaHeaderIsModelled, stripBom, typeNameOf, type SchemaItem } from "./schema.js";
import { isWithheldName, listEnvWithNotes, readValues, valueLayerReport } from "./status.js";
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
  | "LOCKED"
  | "CHANGED"
  | "RESTORE_FAILED"
  | "LOG_FAILED";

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
  CHANGED: "This change is not the one you reviewed, so it was not applied. Review it again.",
  RESTORE_FAILED: "A write failed and the original could not be restored; the schema or value files may be inconsistent. Check them.",
  LOG_FAILED: "The change log could not be written; the change itself may have been made. Check the schema and .giraffe.",
};

/** A refused or failed schema change. Message: fixed text for the code, never input or file content. */
export class SchemaChangeError extends Error {
  /** INCONSISTENT only: how many value files could not be renamed back. */
  failedRollbacks?: number;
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
  try {
    return parseChangeUnsafe(input);
  } catch (e) {
    if (e instanceof SchemaChangeError) throw e;
    return fail("INVALID_INPUT"); // a throwing getter / proxy trap: never surface its error
  }
}

/**
 * A NEW name (add key, rename target) that listEnv would withhold (it may be a pasted secret) is refused as INVALID_KEY
 * BEFORE any lookup, whether or not it exists anywhere: the answer must not reveal a hidden name.
 */
function checkNewKey(v: unknown): string {
  const k = checkKey(v);
  if (isWithheldName(k)) fail("INVALID_KEY");
  return k;
}

function parseChangeUnsafe(input: unknown): SchemaChange {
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
  const own = (k: string) => Object.hasOwn(o, k);
  const kind = own("kind") ? o.kind : undefined;
  if (typeof kind !== "string" || !Object.hasOwn(FIELDS, kind)) return fail("INVALID_INPUT");
  const spec = FIELDS[kind as SchemaChange["kind"]];
  const names = Object.keys(o);
  if (names.some((n) => n !== "kind" && !spec.required.includes(n) && !spec.optional.includes(n))) return fail("INVALID_INPUT");
  if (spec.required.some((n) => !own(n))) return fail("INVALID_INPUT");
  switch (kind as SchemaChange["kind"]) {
    case "add": {
      const key = checkNewKey(o.key);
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
      return { kind: "rename", from: checkKey(o.from), to: checkNewKey(o.to) };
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
 * PURE PRE-CHECK: the POSITIVE ALLOWLIST (round 3). An AI change is `safe` ONLY when every item it adds, removes, renames
 * or edits is, before AND after the change, positively and plainly sensitive:
 *  - its only sensitivity-related decorator is ONE bare `@sensitive` (or literal `@sensitive=true`), every other decorator
 *    is required/optional/type(built-in)/example/docs/docsUrl/deprecated/icon/tag (SchemaItem.sensitivityForm "plain"):
 *    no @public, no @sensitive=false or second @sensitive, no @proxy, no non-literal value, no unknown/plugin decorator;
 *  - the effective header is modelled: `@defaultSensitive` absent or one literal boolean and every root decorator in
 *    defaultSensitive/defaultRequired/generateTypes/currentEnv (seen here through `unmodelled: "header"`);
 *  - the key appears once and nothing references it (no decorator or value anywhere names it: `referenced`/`refs`).
 * prepare() ANDs the byte-level half of the allowlist (header modelled before and after, the after-state item plain, no
 * value file carrying any decorator or root header) and the effect checks (classifyCandidate, layered sensitivity,
 * fail-closed keys-with-value). Everything outside the allowlist is widening and held for the user.
 * Allowed shapes:
 *  - add: always written with an explicit bare `# @sensitive` (+ description). sensitive:false or a type is widening;
 *    so is ANY add while some reference names a key the schema does not declare (uniform bit, see below).
 *  - remove: a plain item with no value in any layer.
 *  - rename: a plain source with no value, onto a target with no value; widening while any undeclared reference exists.
 *  - set-description: on a plain item (it stays plain).
 *  - set-sensitive: true on an item whose only sensitivity decorator is absent or one literal boolean, with no @public
 *    ("fixable": it becomes plain), unless varlock would then refuse to load it (SchemaItem.sensitiveRefused: a
 *    number/boolean type or a non-string schema value); false is always widening.
 *  - set-constraint: @required / @type (built-in, not number/boolean/port/duration: varlock refuses those on a
 *    sensitive item) on a plain item with no value. Any other decorator is widening.
 * `items` passed by submitAiChange carry the EFFECTIVE sensitivity; when the layers cannot all be verified every key
 * counts as having a value.
 */
export function classifyChange(items: SchemaItem[], keysWithValue: Set<string>, c: SchemaChange): "safe" | "widening" {
  if (items.some((i) => i.unmodelled === "header")) return "widening";
  const referencedNames = new Set(items.flatMap((i) => i.refs ?? []));
  // UNIFORM BIT (round 4): an item references a name the schema does not declare. varlock resolves nothing for it
  // today ("invalid dependency"); declaring it (add / rename) would make the referencing item draw the runtime value
  // under ITS sensitivity. Holding only that NAME would be an oracle on the referencing value (an unquoted secret such as
  // `p4$$tw0rd` parses into `ref(tw0rd)`), so EVERY add and rename is held, whatever the name. Root-header and
  // value-file references are covered in prepare() (undeclaredReferencesExist).
  const declared = new Set(items.map((i) => i.key));
  const undeclaredRef = [...referencedNames].some((r) => !declared.has(r));
  const only = (k: string) => {
    const hits = items.filter((i) => i.key === k);
    return hits.length === 1 && !hits[0]!.referenced && !hits[0]!.unmodelled && !referencedNames.has(k) ? hits[0]! : undefined;
  };
  const plain = (k: string) => only(k)?.sensitivityForm === "plain" && only(k)!.sensitive;
  const W = (safe: boolean) => (safe ? "safe" : "widening");
  switch (c.kind) {
    case "add":
      return W(c.sensitive !== false && c.type === undefined && !undeclaredRef);
    case "remove":
      return W(plain(c.key) && !keysWithValue.has(c.key));
    case "rename":
      return W(plain(c.from) && !keysWithValue.has(c.from) && !keysWithValue.has(c.to) && !undeclaredRef);
    case "set-description":
      return W(plain(c.key));
    case "set-sensitive":
      return W(c.sensitive && only(c.key)?.sensitivityForm !== undefined && !only(c.key)!.sensitiveRefused);
    case "set-constraint": {
      const name = decoratorName(c.decorator);
      const typeOk = name !== "type" || constraintTypeAllowsSensitive(c.decorator);
      return W((name === "required" || name === "type") && typeOk && plain(c.key) && !keysWithValue.has(c.key));
    }
  }
}

/**
 * N-3: false when `@type=...` names a type varlock refuses on a sensitive item (NO_SENSITIVE_TYPES), or cannot be read.
 * A plain item is sensitive, so such a constraint would make varlock refuse to load: never auto-applied.
 */
function constraintTypeAllowsSensitive(decorator: string): boolean {
  try {
    const d = parseEnvSpecDotEnvFile(`# ${decorator}\nX=\n`).configItems[0]?.decoratorsArray[0];
    const name = typeNameOf(d?.value);
    return name !== undefined && !NO_SENSITIVE_TYPES.has(name);
  } catch {
    return false;
  }
}

/** The constraint shape of an item with no decorators (besides @sensitive) and no value. */
const UNCONSTRAINED = JSON.stringify([[[], valueShape(undefined)]]);

interface Exposure {
  header: string;
  keys: Map<string, { sensitive: boolean; shape: string; description: string }>;
  /** Keys referenced by the root header's or any item's decorators (`@currentEnv=$APP_ENV`, `@sensitive=$FLAG`). */
  headerRefs: Set<string>;
  /** Keys whose sensitivity giraffe cannot model (SchemaItem.unmodelled). */
  unmodelled: Set<string>;
  headerModelled: boolean;
}

function collectRefs(node: unknown, out: Set<string>): void {
  if (node instanceof ParsedEnvSpecFunctionCall) {
    const first = node.data.args.values[0];
    if (node.name === "ref" && first instanceof ParsedEnvSpecStaticValue && typeof first.value === "string") out.add(first.value);
    for (const v of node.data.args.values as unknown[]) collectRefs(v, out);
  } else if (node instanceof ParsedEnvSpecKeyValuePair) {
    collectRefs(node.value, out);
  } else if (node && typeof node === "object" && Array.isArray((node as { values?: unknown }).values)) {
    for (const v of (node as { values: unknown[] }).values) collectRefs(v, out);
  }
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
    const keys = new Map<string, { sensitive: boolean; shape: string; description: string }>();
    for (const it of items) {
      const prev = keys.get(it.key);
      keys.set(it.key, {
        sensitive: (prev?.sensitive ?? false) || it.sensitive,
        shape: JSON.stringify(shapes.get(it.key) ?? []),
        description: `${prev?.description ?? ""}\u0000${it.description}`,
      });
    }
    const headerRefs = new Set<string>();
    for (const d of file.decoratorsArray) collectRefs(d.value, headerRefs);
    for (const it of file.configItems) for (const d of it.decoratorsArray) collectRefs(d.value, headerRefs);
    const unmodelled = new Set(items.filter((i) => i.unmodelled).map((i) => i.key));
    return { header, keys, headerRefs, unmodelled, headerModelled: schemaHeaderIsModelled(bytes) };
  } catch {
    return null;
  }
}

/**
 * True when giraffe models varlock's sensitivity decision exactly: with `key`, for that item (absent keys: true);
 * without, for the header default. False (or unparseable bytes) means any change relying on it must be held.
 */
export function exposureIsModelled(bytes: Uint8Array, key?: string): boolean {
  try {
    if (key === undefined) return schemaHeaderIsModelled(bytes);
    return !parseSchema(bytes).some((i) => i.key === key && i.unmodelled);
  } catch {
    return false;
  }
}

/**
 * EFFECT CHECK: run the schema loader on the bytes before and after and compare per resolved key (never array order).
 * Widening when: either side does not parse; the root header or a detached comment block's decorators differ; any key is
 * sensitive before (an absent key counts as sensitive: undeclared keys are) and not after; a key that has a value and was
 * sensitive changes any constraint (decorators other than @sensitive, or its schema value); a key the root header references
 * (`@currentEnv=$APP_ENV`) changes in any way (it decides which value files apply). `renamed`: a rename whose source or
 * target has a value is widening; the target NEVER inherits the source's state (an absent key is sensitive and has no
 * constraints). `layered`: keys that count as sensitive before / after whatever the schema says (the layered listing on
 * the current and the candidate schema); both sides are OR-ed with the schema loader's view.
 */
export function classifyCandidate(
  before: Uint8Array,
  after: Uint8Array,
  keysWithValue: Set<string>,
  renamed?: [from: string, to: string],
  layered: { before: ReadonlySet<string>; after: ReadonlySet<string> } = { before: new Set(), after: new Set() },
): "safe" | "widening" {
  const b = exposure(before);
  const a = exposure(after);
  if (!b || !a) return "widening";
  if (b.header !== a.header) return "widening";
  if (renamed && (keysWithValue.has(renamed[0]) || keysWithValue.has(renamed[1]))) return "widening";
  // GENERAL RULE: a can't-model fallback on EITHER side means the comparison below proves nothing.
  if (!b.headerModelled || !a.headerModelled) {
    const same = b.keys.size === a.keys.size && [...b.keys.keys()].every((k) => a.keys.has(k));
    if (!same) return "widening";
  }
  for (const key of new Set([...b.unmodelled, ...a.unmodelled])) {
    const view = (e?: { sensitive: boolean; shape: string }) => (e ? JSON.stringify([e.sensitive, e.shape]) : "absent");
    if (view(b.keys.get(key)) !== view(a.keys.get(key))) return "widening";
  }
  for (const key of b.headerRefs) if (JSON.stringify(b.keys.get(key)) !== JSON.stringify(a.keys.get(key))) return "widening";
  for (const key of new Set([...b.keys.keys(), ...a.keys.keys()])) {
    const was = b.keys.get(key);
    const valued = keysWithValue.has(key);
    const now = a.keys.get(key);
    const sensitiveBefore = (was?.sensitive ?? true) || layered.before.has(key);
    if (sensitiveBefore && !((now?.sensitive ?? true) || layered.after.has(key))) return "widening";
    // An absent key constrains nothing: like a bare `KEY=` with no decorators.
    if (valued && sensitiveBefore && now && now.shape !== (was?.shape ?? UNCONSTRAINED)) return "widening";
  }
  return "safe";
}

/**
 * Keys that have a value anywhere: the effective listing (managed values and schema defaults count) plus every key defined
 * in ANY value file (a raw scan: a bare `KEY=` counts too). FAILS CLOSED (`unverifiable`: every key in `all` counts as
 * having a value, and as secret) when: an applied layer cannot be read or parsed; a `.env*` entry is refused by the
 * allowlist (a link leaving the project, a directory: check.ts refuses the same entries); or a value file is present but
 * NOT applied (another environment's file, `.env.bak`): its contents must not change any answer the AI sees (uniform
 * outcome, ruling I3), and they apply as soon as the environment changes.
 */
function keysWithValueOf(
  project: Project,
  all: Iterable<string>,
): { kv: Set<string>; unverifiable: boolean; listed: Set<string>; hidden: boolean } {
  const closed = () => ({ kv: new Set(all), unverifiable: true, listed: new Set<string>(), hidden: true });
  try {
    readValues(project); // throws ValueFileError when an applied layer is unusable
    const refused = refusedValueFileNames(project);
    if (refused === null || refused.length > 0) return closed();
    const report = valueLayerReport(project);
    if (report.failed.length > 0 || project.valueFiles.some((n) => !report.applied.includes(n))) return closed();
    const entries = listEnvWithNotes(project).entries;
    const listed = new Set(entries.map((e) => e.key));
    const out = new Set(entries.filter((e) => e.masked.state !== "unset").map((e) => e.key));
    let hidden = false;
    for (const name of project.valueFiles) {
      for (const k of definedKeys(fs.readFileSync(resolveAllowedPath(project, name)))) {
        out.add(k);
        if (!listed.has(k)) hidden = true; // withheld by listEnv, or a bare `KEY=` it does not list
      }
    }
    return { kv: out, unverifiable: false, listed, hidden };
  } catch {
    return closed();
  }
}

/** Effective (layered) sensitivity per listed key with `schemaBytes` as the schema: the same logic listEnv uses. Null on failure. */
function layeredSensitivity(project: Project, schemaBytes: Uint8Array): Map<string, boolean> | null {
  try {
    return new Map(listEnvWithNotes(project, schemaBytes).entries.map((e) => [e.key, e.sensitive]));
  } catch {
    return null;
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

function hasInlinePublic(bytes: Uint8Array, key: string): boolean {
  const it = parseEnvSpecDotEnvFile(stripBom(bytes).text).configItems.find((i) => i.key === key);
  return it?.decoratorsArray.some((d) => d.name === "public") ?? false;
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
  const block = lines.slice(blk.start, blk.defStart);
  const hits: number[] = [];
  let hasPublic = false;
  block.forEach((l, i) => {
    const names = lineDecorators(lineText(l));
    if (names?.includes("public")) hasPublic = true;
    if (names?.includes(name)) {
      if (names.length !== 1) fail("UNSUPPORTED"); // shares a line with another decorator: no in-line surgery
      hits.push(i);
    }
  });
  if (hits.length > 1) fail("UNSUPPORTED"); // which copy wins is order-dependent: never reorder
  // varlock takes the FIRST of @sensitive/@public; giraffe does not model that, so never edit @sensitive next to @public.
  if (name === "sensitive" && (hasPublic || hasInlinePublic(bytes, key))) fail("UNSUPPORTED");
  if (hits.length === 1) {
    // REPLACE IN PLACE: varlock takes the first of @sensitive/@public, so a decorator never moves.
    const out: Array<Buffer | string> = [...block];
    out[hits[0]!] = `# ${decorator}`;
    return rewrite(bytes, blk.start, block.length, out);
  }
  return rewrite(bytes, blk.start, block.length, [...block, `# ${decorator}`]);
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
    // The text itself was validated by parseChange; a mismatch here is the file's layout (dividers, odd blocks).
    fail("UNSUPPORTED");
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
    if (st.isFile() && st.nlink !== 1) return "other"; // a hard link: writing it would also write the other name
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

/**
 * TEST SEAM ONLY (Task 14 fix round 4): points inside the change-log append (after its verified read, and right before
 * the rename), so tests can replace `changes.jsonl` deterministically. Production code never sets them. No prototype.
 */
export interface StateHooks {
  beforeLogWrite?: (path: string) => void;
  beforeLogCommit?: (path: string) => void;
}
export const stateHooks: StateHooks = Object.create(null) as StateHooks;

/**
 * Read a state file through THE verified read (Task 14 fix round 4): readRegularNoFollow opens without following a
 * link, requires a regular single-link file at the fd, reads from that fd, then requires that the fd is still that file
 * and that the NAME is still that same inode with one link. Undefined when absent; STATE_UNSAFE for a link, a second
 * name, a replaced name or any other failure. So a value file's inode, linked over a state name at any point of the
 * read, is never returned.
 *
 * A name replaced by a regular single-link file between the read and the post-check (an ordinary rename by a locked
 * writer) is read again, up to STATE_READ_ATTEMPTS verified reads in all; bytes are only ever returned from a read that
 * passed every check. `lock: true` (the lock file only): if the lock is still being replaced, or was removed, after the
 * last attempt, that is an ordinary unlock or takeover by another process, so it reads as "not known" (undefined)
 * instead of STATE_UNSAFE.
 */
function readState(path: string, opts: { lock?: boolean } = {}): Buffer | undefined {
  for (let attempt = 1; ; attempt++) {
    try {
      return readRegularNoFollow(path).bytes;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if (!(e instanceof LinkedFileError)) return fail("STATE_UNSAFE");
      const now = plainOrAbsent(path);
      // A state file replaced by rename (appendLog, writePending: locked writers) under a lock-free reader such as
      // listUndoable or listPendingChanges: read again, through every check again. Bounded.
      if (now === "plain" && attempt < STATE_READ_ATTEMPTS) continue;
      if (opts.lock && now !== "other") return undefined;
      return fail("STATE_UNSAFE");
    }
  }
}

/** Verified reads of one state file before STATE_UNSAFE when its name keeps being replaced (Task 14 fix round 4). */
const STATE_READ_ATTEMPTS = 3;

/** What is at `path` now: a regular single-link file (not a link), nothing, or anything else. */
function plainOrAbsent(path: string): "plain" | "absent" | "other" {
  try {
    const st = fs.lstatSync(path);
    return !st.isSymbolicLink() && st.isFile() && st.nlink === 1 ? "plain" : "other";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "other";
  }
}

/**
 * Append one line to `.giraffe/changes.jsonl` WITHOUT ever opening the log name for writing (Task 14 fix round 4).
 * The current log is read through the verified read (readState), the line is added in memory, and the result replaces
 * the log through atomicWriteFile: an exclusive temp file in `.giraffe`, fsync, rename(2) over the name. rename replaces
 * the directory ENTRY: whatever is at the name then (a link to a value file included) is replaced, never written
 * through, so no value file can receive a log line. Same file format as before (one JSON object per line).
 *
 * Every caller holds `.giraffe/lock` (read-modify-write: an append outside the lock could lose a concurrent one).
 *
 * ANY failure here is LOG_FAILED, never STATE_UNSAFE: most callers append after their effect landed, and STATE_UNSAFE
 * tells the user that nothing was changed (final review B1).
 */
function appendLog(project: Project, entry: ChangeLogEntry): void {
  try {
    const dir = stateDir(project, true)!;
    const path = stateFile(dir, "changes.jsonl");
    const old = readState(path) ?? Buffer.alloc(0); // refuses anything but a regular single-link file
    const sep = old.length > 0 && old[old.length - 1] !== 0x0a ? "\n" : ""; // a torn last line never swallows this entry
    const next = Buffer.concat([old, Buffer.from(`${sep}${JSON.stringify(entry)}\n`)]);
    stateHooks.beforeLogWrite?.(path);
    atomicWriteFile(path, next, 0o600, () => stateHooks.beforeLogCommit?.(path));
  } catch {
    fail("LOG_FAILED");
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

/** How a caller waits for `.giraffe/lock`. `wait: false` never sleeps: a held lock fails LOCKED at once (servers). */
export interface LockOptions {
  /** Default true: wait up to 1.5 s (blocking the thread; CLI and MCP tool calls). */
  wait?: boolean;
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const LOCK_FUTURE_SKEW_MS = 5_000;
const EMPTY_LOCK_GRACE_MS = 2_000;

/**
 * Whether a lock left by someone else may be taken over. `mtimeMs` is the lock file's modification time.
 *  - empty: a holder between create and write; stale only once older than ~2 s by mtime;
 *  - unparseable: stale once older than the stale limit by mtime (never removed at once);
 *  - empty or unparseable with an mtime more than a few seconds in the FUTURE: it would never age (permanent BUSY): stale;
 *  - a timestamp more than a few seconds in the FUTURE is corrupt (it would never age): stale;
 *  - otherwise stale when older than 30 s or when its process is gone.
 */
function lockIsStale(content: string, mtimeMs: number): boolean {
  const now = Date.now();
  const trimmed = content.trim();
  const futureMtime = mtimeMs > now + LOCK_FUTURE_SKEW_MS;
  if (trimmed === "") return futureMtime || now - mtimeMs > EMPTY_LOCK_GRACE_MS;
  const [pidText, atText] = trimmed.split(" ");
  const pid = Number(pidText);
  const at = Number(atText);
  if (!Number.isFinite(at) || !Number.isSafeInteger(pid) || pid <= 0) return futureMtime || now - mtimeMs > LOCK_STALE_MS;
  if (at > now + LOCK_FUTURE_SKEW_MS) return true;
  if (now - at > LOCK_STALE_MS) return true;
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
function withLock<T>(project: Project, fn: (dir: string) => T, opts: LockOptions = {}): T {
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
    const held = readState(stateFile(dir, "lock"), { lock: true })?.toString("utf8");
    let mtimeMs = Date.now();
    try {
      mtimeMs = fs.lstatSync(path).mtimeMs;
    } catch {
      // gone meanwhile: the next attempt creates it
    }
    if (held !== undefined && lockIsStale(held, mtimeMs)) {
      // Re-read right before removing so a lock taken over meanwhile is not removed.
      if (readState(path, { lock: true })?.toString("utf8") === held) fs.rmSync(path, { force: true });
      continue;
    }
    if (opts.wait === false || Date.now() > deadline) return fail("LOCKED");
    sleep(25);
  }
  try {
    // Final review B1: a log that is a plain file but cannot be READ (mode 000, another owner) passes the lstat checks
    // above, and the append after the write would then fail. Read it now, under the lock, before `fn` changes anything.
    readState(stateFile(dir, "changes.jsonl"));
    return fn(dir);
  } finally {
    try {
      if (readState(path, { lock: true })?.toString("utf8") === mine) fs.rmSync(path, { force: true });
    } catch {
      // best effort
    }
  }
}

/**
 * Run `fn` holding `.giraffe/lock`, the lock every schema read-modify-write takes. Value writes (src/core/value-write.ts)
 * take it too, so a value cannot appear between an AI edit's classification and its write. Creates `.giraffe/` (0700,
 * git-ignored) if needed. Throws SchemaChangeError LOCKED (held; immediately with `wait: false`) or STATE_UNSAFE.
 */
export function withStateLock<T>(project: Project, fn: () => T, opts: LockOptions = {}): T {
  return withLock(project, () => fn(), opts);
}

// ---------------------------------------------------------------------------------------------
// Approval binding: the hash of what the user saw

/** Deterministic JSON: object keys sorted (recursively), arrays in order, no whitespace. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * THE hash binding a user action to what the user was shown (the only place it is computed): SHA-256 hex of the
 * canonical JSON of the displayed subject. Two subjects use it:
 *  - a held change: `{for: "pending", id, change, schema}` where `schema` is the SHA-256 of the schema bytes at display
 *    time, so the diff the user reviewed cannot go stale (approve and reject recompute it under the lock);
 *  - an undoable change: `{for: "undo", id, at, change, before, after}` with the SHA-256 of both snapshot files, so a
 *    forged log entry or snapshot never turns the user's Undo click into arbitrary schema bytes.
 */
export function changeHash(subject: Readonly<Record<string, unknown>>): string {
  return crypto.createHash("sha256").update(canonicalJson(subject), "utf8").digest("hex");
}

const sha256Hex = (b: Uint8Array) => crypto.createHash("sha256").update(b).digest("hex");

/** SHA-256 of the schema bytes as they are now ("unreadable" when they cannot be read: such a hash never matches a later good read). */
function schemaDigest(project: Project): string {
  try {
    return sha256Hex(readSchemaFile(project).bytes); // the one secure read: never through a link
  } catch {
    return "unreadable";
  }
}

/** The stored change as it is shown and hashed: re-validated by parseChange, or null when it no longer parses. */
function shownChange(raw: unknown): SchemaChange | null {
  try {
    return parseChange(raw);
  } catch {
    return null;
  }
}
const pendingHash = (e: PendingEntry, schema: string) =>
  changeHash({ for: "pending", id: e.id, change: shownChange(e.change) ?? e.change, schema });

/**
 * The held changes, oldest first, each with its hash (changeHash over the change AND the current schema bytes).
 * `change` is null when the stored entry no longer parses (it can still be rejected). Read-only, takes no lock.
 * Throws SchemaChangeError STATE_UNSAFE.
 */
export function listPendingChanges(project: Project): Array<{ id: string; at: string; change: SchemaChange | null; hash: string }> {
  const dir = stateDir(project, false);
  if (!dir) return [];
  const schema = schemaDigest(project);
  return readPending(dir).map((e) => ({ id: e.id, at: typeof e.at === "string" ? e.at : "", change: shownChange(e.change), hash: pendingHash(e, schema) }));
}

/**
 * The undo hash of the latest log entry of a change WITH the snapshot bytes it was computed over, or undefined when it
 * is not undoable (not applied, or snapshots missing). Task 14 fix round 4: Undo writes exactly these buffers (read
 * once, verified, used); the snapshot files are never read a second time.
 */
function undoSnapshot(dir: string, last: ChangeLogEntry): { hash: string; before: Buffer; after: Buffer } | undefined {
  if (last.status !== "applied" || !ID.test(last.id)) return undefined;
  const snaps = join(dir, "snapshots");
  if (kindOf(snaps) !== "dir") return undefined;
  const before = readState(stateFile(snaps, `${last.id}.schema`));
  const after = readState(stateFile(snaps, `${last.id}.after`));
  if (!before || !after) return undefined;
  const hash = changeHash({ for: "undo", id: last.id, at: last.at, change: last.change, before: sha256Hex(before), after: sha256Hex(after) });
  return { hash, before, after };
}

/** Changes whose latest status is `applied` and that still have both snapshots, each with its undo hash. Read-only. */
export function listUndoable(project: Project): Array<{ id: string; hash: string }> {
  const dir = stateDir(project, false);
  if (!dir) return [];
  const latest = new Map<string, ChangeLogEntry>();
  for (const e of readChangeLog(project)) latest.set(e.id, e);
  const out: Array<{ id: string; hash: string }> = [];
  for (const e of latest.values()) {
    const snap = undoSnapshot(dir, e);
    if (snap !== undefined) out.push({ id: e.id, hash: snap.hash });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Applying

/**
 * The schema for an edit (Task 14 fix round 2): read through the ONE secure open (O_NOFOLLOW, fstat: regular, one hard
 * link) at `<root>/.env.schema` itself, never a realpath (a link swapped in would otherwise redirect the write into the
 * file it points at). `id` is the opened file's dev/ino: the write is refused unless the same file is still there.
 */
function readSchemaBytes(project: Project): { path: string; bytes: Uint8Array; id: FileIdentity } {
  let path: string;
  let bytes: Buffer;
  let id: FileIdentity;
  try {
    path = join(project.root, ".env.schema");
    const r = readSchemaFile(project);
    bytes = r.bytes;
    id = { dev: r.dev, ino: r.ino };
  } catch {
    return fail("GUARD");
  }
  try {
    parseSchema(bytes);
  } catch {
    fail("UNVERIFIABLE");
  }
  return { path, bytes: new Uint8Array(bytes), id };
}

/** Map any guard / I/O error to a typed error. Never the original message. */
function guardError(e: unknown): SchemaChangeError {
  if (e instanceof SchemaChangeError) return e;
  if (e instanceof UnverifiableFileError) return new SchemaChangeError("UNVERIFIABLE");
  if (e instanceof WriteGuardError && e.code === "CONCURRENT_MODIFICATION") return new SchemaChangeError("CONCURRENT");
  if (e instanceof WriteGuardError && e.code === "RESTORE_FAILED") return new SchemaChangeError("RESTORE_FAILED");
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
 * never names a key the value files do not have yet. Any failure rolls back the value files already renamed, in reverse,
 * EVERY one even after a rollback fails; if any rollback failed, INCONSISTENT is thrown with `failedRollbacks` (the
 * caller logs it). Returns false when any write was not durable.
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
    let failed = 0;
    for (const path of done.reverse()) {
      try {
        renameInFile(path, to, from);
      } catch {
        failed++; // keep going: every other file still gets its rollback
      }
    }
    if (failed > 0) {
      const err = new SchemaChangeError("INCONSISTENT");
      err.failedRollbacks = failed;
      throw err;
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
function writeSchema(path: string, id: FileIdentity, expected: Uint8Array, plan: Plan): boolean {
  return guardedWrite(
    path,
    (o) => {
      if (!Buffer.from(o).equals(Buffer.from(expected))) throw new SchemaChangeError("CONCURRENT");
      return plan.edit;
    },
    { validate: parsedMapValidator(expected, plan.intent), identity: id }, // the same file that was read, until the rename
  ).durable;
}

function removeQuietly(...paths: string[]): void {
  for (const p of paths) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // best effort: a leftover snapshot is harmless
    }
  }
}

/**
 * Apply a planned change (already classified or approved). Snapshots of the schema before/after are written first so the
 * change can be undone; the log entry is appended only after every write returned, with the real outcome.
 */
function apply(project: Project, dir: string, id: string, actor: "ai" | "user", c: SchemaChange, schema: { path: string; id: FileIdentity }, before: Uint8Array, plan: Plan): void {
  const schemaPath = schema.path;
  // Task 14 fix round 3: `before` came from the one secure read (name == fd, verified after the read). Re-verify that
  // the schema at the name is still that file BEFORE anything is created under .giraffe/snapshots, so bytes read from a
  // wrong file can never become a readable snapshot.
  try {
    assertSameFile(schemaPath, schema.id);
  } catch {
    fail("CONCURRENT"); // throws
    return;
  }
  const snaps = snapshotPaths(dir, id);
  try {
    atomicCreateFile(snaps.before, before, 0o600);
    atomicCreateFile(snaps.after, plan.edit.bytes, 0o600);
  } catch {
    removeQuietly(snaps.before, snaps.after);
    fail("STATE_UNSAFE");
  }
  let durable: boolean;
  try {
    if (c.kind === "rename") {
      const paths = planValueRenames(project, c.from, c.to);
      durable = renameTransaction(paths, c.from, c.to, () => writeSchema(schemaPath, schema.id, before, plan));
    } else {
      durable = writeSchema(schemaPath, schema.id, before, plan);
    }
  } catch (e) {
    removeQuietly(snaps.before, snaps.after);
    const err = guardError(e);
    if (err.code === "INCONSISTENT" || err.code === "RESTORE_FAILED") {
      try {
        appendLog(project, { id, at: new Date().toISOString(), actor, change: c, status: "rejected", reason: err.code });
      } catch {
        // the typed error below is what matters
      }
    }
    throw err;
  }
  appendLog(project, { id, at: new Date().toISOString(), actor, change: c, status: "applied", ...(durable ? {} : { durable: false }) });
}

/** At most this many rejected AI proposals are logged; then one REJECTED_LOG_CAP entry, then nothing (a flood cannot grow the log). */
const MAX_REJECTED_LOGGED = 100;

/** Primitive fields of the raw input, read ONCE (getters may throw or change). Only strings/booleans; nothing else. */
type InputSnapshot = Partial<Record<"kind" | "key" | "from" | "to" | "sensitive", string | boolean>>;
function snapshotInput(input: unknown): InputSnapshot {
  const out: InputSnapshot = {};
  try {
    if (typeof input !== "object" || input === null) return out;
    for (const k of ["kind", "key", "from", "to", "sensitive"] as const) {
      const d = Object.getOwnPropertyDescriptor(input, k);
      if (d && "value" in d && (typeof d.value === "string" || typeof d.value === "boolean")) out[k] = d.value;
    }
  } catch {
    // a hostile object: nothing describable
  }
  return out;
}

/** A rejected AI proposal, logged with a fixed reason code. Text fields are blanked and invalid keys dropped: unsafe text never enters the log. */
function logRejectedInput(project: Project, o: InputSnapshot, code: SchemaChangeCode | "REJECTED_LOG_CAP"): void {
  const kind = o.kind;
  if (typeof kind !== "string" || !Object.hasOwn(FIELDS, kind)) return; // nothing describable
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
        return { kind: "set-sensitive", key: key(o.key), sensitive: o.sensitive !== false };
      case "set-constraint":
        return { kind: "set-constraint", key: key(o.key), decorator: "" };
    }
  })();
  try {
    const rejected = readChangeLog(project).filter((e) => e.actor === "ai" && e.status === "rejected");
    if (rejected.length > MAX_REJECTED_LOGGED) return;
    const reason = rejected.length === MAX_REJECTED_LOGGED ? "REJECTED_LOG_CAP" : code;
    appendLog(project, { id: crypto.randomUUID(), at: new Date().toISOString(), actor: "ai", change, status: "rejected", reason });
  } catch {
    // logging a refusal must not mask the refusal itself
  }
}

/** Snapshot of a clean change (all fields are already primitives). */
const snapshotChange = (c: SchemaChange): InputSnapshot => snapshotInput(c);

/** The project as it is on disk NOW (re-listed value files), never the caller's snapshot. */
function rediscover(project: Project): Project {
  try {
    return projectAtRoot(project.root);
  } catch {
    return fail("UNVERIFIABLE");
  }
}

/**
 * True when `node` holds a `ref` (the only resolver varlock resolves dependencies through: `${X}`, `$X`, `ref(X)`, and
 * expansions inside double-quoted, backtick and triple-quoted strings all parse into it; single-quoted strings do not)
 * whose name is not in `declared`, or whose name is not a static string (fail closed). Nested calls (concat, fallback...),
 * arrays, objects and key=value arguments are walked.
 */
function holdsUndeclaredRef(node: unknown, declared: ReadonlySet<string>): boolean {
  if (node instanceof ParsedEnvSpecFunctionCall) {
    if (node.name === "ref") {
      const first = node.data.args.values[0];
      if (!(first instanceof ParsedEnvSpecStaticValue) || typeof first.value !== "string" || !declared.has(first.value)) return true;
    }
    return (node.data.args.values as unknown[]).some((v) => holdsUndeclaredRef(v, declared));
  }
  if (node instanceof ParsedEnvSpecKeyValuePair) return holdsUndeclaredRef(node.value, declared);
  if (node && typeof node === "object" && Array.isArray((node as { values?: unknown }).values)) {
    return (node as { values: unknown[] }).values.some((v) => holdsUndeclaredRef(v, declared));
  }
  return false;
}

function fileHoldsUndeclaredRef(file: ReturnType<typeof parseEnvSpecDotEnvFile>, declared: ReadonlySet<string>): boolean {
  const decorators = [
    ...file.decoratorsArray,
    ...file.orphanCommentBlocks.flatMap((b) => b.decoratorsArray),
    ...file.configItems.flatMap((i) => i.decoratorsArray),
  ];
  return decorators.some((d) => holdsUndeclaredRef(d.value, declared)) || file.configItems.some((i) => holdsUndeclaredRef(i.value, declared));
}

/**
 * UNIFORM BIT for add / rename (round 4): true when ANY reference anywhere (schema values and decorators, root header,
 * detached blocks, and every value file's values and decorators, applied or not) names a key the schema `schemaBytes`
 * does not declare (case-sensitive; refs to names defined only in value files and to VARLOCK_* builtins count too).
 * varlock refuses to load such a reference today; declaring the name (add, rename) would let the referencing item draw
 * the runtime value of that name under its OWN sensitivity, unapproved. The bit is deliberately independent of the
 * proposed name: holding only the referenced name would confirm guessed fragments of secret values (`p4$$tw0rd` parses
 * into `ref(tw0rd)`). Returns a boolean ONLY (never names or values; never logs). FAILS CLOSED (true) on any unreadable,
 * refused or unparseable file.
 */
export function undeclaredReferencesExist(project: Project, schemaBytes: Uint8Array): boolean {
  try {
    const schema = parseEnvSpecDotEnvFile(stripBom(schemaBytes).text);
    const declared = new Set(schema.configItems.map((i) => i.key));
    if (fileHoldsUndeclaredRef(schema, declared)) return true;
    const refused = refusedValueFileNames(project);
    if (refused === null || refused.length > 0) return true;
    for (const name of project.valueFiles) {
      const file = parseEnvSpecDotEnvFile(stripBom(fs.readFileSync(resolveAllowedPath(project, name))).text);
      if (fileHoldsUndeclaredRef(file, declared)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * The byte-level half of the POSITIVE ALLOWLIST (see classifyChange), ANDed with it: true only when the schema header
 * is modelled before and after, every item the change leaves behind under a touched name (add, set-*, rename target)
 * is exactly one plain, unreferenced item, and every value file (applied or not) is readable, parses and carries no
 * decorator at all (no root header such as `@defaultSensitive`, no item marker, no detached block). References made by
 * value-file decorators would freeze the names they reach; any decorator there already fails the check.
 */
function allowlistHolds(project: Project, before: Uint8Array, after: Uint8Array, c: SchemaChange, unverifiable: boolean): boolean {
  try {
    if (unverifiable || !schemaHeaderIsModelled(before) || !schemaHeaderIsModelled(after)) return false;
    const afterItems = parseSchema(after);
    const kept = c.kind === "remove" ? [] : c.kind === "rename" ? [c.to] : [c.key];
    for (const k of kept) {
      const hits = afterItems.filter((i) => i.key === k);
      if (hits.length !== 1 || hits[0]!.sensitivityForm !== "plain" || hits[0]!.referenced || hits[0]!.unmodelled) return false;
    }
    for (const name of project.valueFiles) {
      const file = parseEnvSpecDotEnvFile(stripBom(fs.readFileSync(resolveAllowedPath(project, name))).text);
      const decorated =
        file.decoratorsArray.length > 0 ||
        file.orphanCommentBlocks.some((b) => b.decoratorsArray.length > 0) ||
        file.configItems.some((i) => i.decoratorsArray.length > 0);
      if (decorated) return false;
    }
    return true;
  } catch {
    return false; // unreadable or unparseable: nothing is proven
  }
}

/**
 * Plan + classify against the CURRENT schema and the CURRENT value files (`project` must be freshly re-discovered).
 * Secret = the schema loader's sensitivity OR the layered listing's (value-file markers, headers, custom types), before
 * and after: any key the layered listing shows sensitive before and not after is widening. When the layers are not all
 * verifiable, every key counts as secret and as having a value.
 * For the AI, a rename whose target collides with a key in a value file is HELD (never KEY_EXISTS: the answer must not
 * reveal names the AI cannot see); for the user it is refused (KEY_EXISTS → STALE).
 */
function prepare(project: Project, c: SchemaChange, actor: "ai" | "user") {
  const { path, bytes, id } = readSchemaBytes(project);
  const items = parseSchema(bytes);
  const plan = planChange(bytes, c);
  let hold = false;
  if (c.kind === "rename") {
    try {
      // refuse early (ambiguity, unparseable value file, collision)
      const touched = planValueRenames(project, c.from, c.to);
      // Task 14: the MCP server never writes a value file. An AI rename that would rename a line in a value file is
      // HELD, so that write happens only when the user approves it in the browser.
      if (actor === "ai" && touched.length > 0) hold = true;
    } catch (e) {
      // R1: the AI path never acts on value files, so value-file content must never shape the AI's answer: every
      // planning failure (collision, ambiguity, unparseable, unreadable) is a HOLD. The user sees the real error on approval.
      if (actor !== "ai") throw e;
      hold = true;
    }
  }
  const allKeys = [...items.map((i) => i.key), ...keysOf(c)];
  const { kv, unverifiable, listed, hidden } = keysWithValueOf(project, allKeys);
  // I3b: when some value-file name is not listed by listEnv (withheld for its name or value, or a bare `KEY=`), an
  // add of a key listEnv does not list, or a rename onto such a name, is held whatever the name: the answer
  // must not depend on whether the hidden name exists (listEnv's note already says hidden entries exist).
  if (hidden && ((c.kind === "add" && !listed.has(c.key)) || (c.kind === "rename" && !listed.has(c.to)))) hold = true;
  // N-1 / N-2: any reference to an undeclared name anywhere holds EVERY add and rename (a bit, not a per-name rule).
  if ((c.kind === "add" || c.kind === "rename") && undeclaredReferencesExist(project, bytes)) hold = true;
  const layeredBefore = layeredSensitivity(project, bytes);
  const layeredAfter = layeredSensitivity(project, plan.edit.bytes);
  const secretOf = (m: Map<string, boolean> | null) => new Set<string>(unverifiable || !m ? allKeys : [...m].filter(([, v]) => v).map(([k]) => k));
  const secret = secretOf(layeredBefore);
  const effectiveItems = items.map((i) => (secret.has(i.key) ? { ...i, sensitive: true } : i));
  let layeredWidening = !layeredBefore || !layeredAfter;
  if (layeredBefore && layeredAfter) {
    for (const key of new Set([...layeredBefore.keys(), ...layeredAfter.keys()])) {
      if ((layeredBefore.get(key) ?? true) && !(layeredAfter.get(key) ?? true)) layeredWidening = true;
    }
  }
  const widening =
    hold ||
    layeredWidening ||
    !allowlistHolds(project, bytes, plan.edit.bytes, c, unverifiable) ||
    classifyChange(effectiveItems, kv, c) === "widening" ||
    classifyCandidate(bytes, plan.edit.bytes, kv, c.kind === "rename" ? [c.from, c.to] : undefined, {
      before: secret,
      after: secretOf(layeredAfter),
    }) === "widening";
  return { path, id, bytes, plan, widening };
}

/**
 * The AI's entry point. Validates hostile input, plans the edit, classifies it by effect and either applies it
 * (`applied`) or holds it for the user (`pending`). Throws SchemaChangeError (fixed text) for anything refused.
 */
export function submitAiChange(project: Project, c: SchemaChange): { status: "applied" | "pending"; id: string } {
  try {
    return submitUnsafe(project, c);
  } catch (e) {
    throw guardError(e); // nothing raw ever escapes: fixed text only
  }
}

function submitUnsafe(project: Project, c: SchemaChange): { status: "applied" | "pending"; id: string } {
  const snap = snapshotInput(c); // read once, primitives only, before anything else touches the input
  let change: SchemaChange;
  try {
    change = parseChange(c);
  } catch (e) {
    const err = guardError(e);
    try {
      // appendLog is a read-modify-write (round 4): it runs under the lock like every other append
      withLock(project, () => logRejectedInput(project, snap, err.code));
    } catch {
      // logging a refusal must not mask the refusal itself (LOCKED, STATE_UNSAFE)
    }
    throw err;
  }
  return withLock(project, (dir) => {
    const id = crypto.randomUUID();
    const live = rediscover(project);
    let prepared: ReturnType<typeof prepare>;
    try {
      prepared = prepare(live, change, "ai");
    } catch (e) {
      const err = guardError(e);
      logRejectedInput(live, snapshotChange(change), err.code);
      throw err;
    }
    if (prepared.widening) {
      const pending = readPending(dir);
      if (pending.length >= MAX_PENDING) fail("TOO_MANY_PENDING");
      writePending(dir, [...pending, { id, at: new Date().toISOString(), change }]);
      appendLog(project, { id, at: new Date().toISOString(), actor: "ai", change, status: "pending" });
      return { status: "pending" as const, id };
    }
    apply(live, dir, id, "ai", change, { path: prepared.path, id: prepared.id }, prepared.bytes, prepared.plan);
    return { status: "applied" as const, id };
  });
}

/** Codes meaning "this change does not fit the current schema": the pending entry is rejected rather than kept. */
const STALE_CODES = new Set<SchemaChangeCode>(["INVALID_INPUT", "INVALID_TEXT", "INVALID_KEY", "INVALID_DECORATOR", "KEY_EXISTS", "KEY_MISSING", "UNSUPPORTED"]);

/**
 * USER-ONLY (never expose through MCP). Apply a held change as the user. Nothing stored is trusted: the change is
 * re-validated and re-planned against the CURRENT schema. If it no longer fits (key gone, now exists, cannot be edited
 * safely, input invalid) the entry is REJECTED (removed, logged `rejected` reason STALE) and STALE is thrown. Transient
 * failures (I/O, concurrent modification, lock) leave it pending. A change that landed but could not be recorded, or could
 * not be removed from the pending list, throws LOG_FAILED (the entry is dropped when possible). `expectedHash` (REQUIRED) is the changeHash the user
 * was shown: if the stored entry no longer hashes to it, CHANGED is thrown and nothing is applied or removed.
 */
export function approvePending(project: Project, id: string, expectedHash: string, opts: LockOptions = {}): void {
  if (typeof id !== "string" || !ID.test(id)) fail("NOT_FOUND");
  withLock(project, (dir) => {
    const pending = readPending(dir);
    const entry = pending.find((e) => e.id === id);
    if (!entry) return fail("NOT_FOUND");
    // Bound to what the user saw (the change AND the schema it was shown against): checked before anything else, and a
    // mismatch keeps the entry pending (not STALE).
    if (typeof expectedHash !== "string" || pendingHash(entry, schemaDigest(project)) !== expectedHash) return fail("CHANGED");
    const drop = () => writePending(dir, pending.filter((e) => e.id !== id));
    let change: SchemaChange;
    let prepared: ReturnType<typeof prepare>;
    const live = rediscover(project);
    try {
      change = parseChange(entry.change);
      prepared = prepare(live, change, "user");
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
    let logFailed: SchemaChangeError | undefined;
    try {
      apply(live, dir, id, "user", change, { path: prepared.path, id: prepared.id }, prepared.bytes, prepared.plan);
    } catch (e) {
      // LOG_FAILED means the change LANDED: the entry must not stay approvable. Any other failure keeps it pending.
      if (!(e instanceof SchemaChangeError) || e.code !== "LOG_FAILED") throw e;
      logFailed = e;
    }
    try {
      drop();
    } catch {
      fail("LOG_FAILED"); // applied, but still listed as pending: never "nothing was changed"
    }
    if (logFailed) throw logFailed;
  }, opts);
}

/** USER-ONLY (never expose through MCP). Discard a held change and log the rejection. */
export function rejectPending(project: Project, id: string, expectedHash: string, opts: LockOptions = {}): void {
  if (typeof id !== "string" || !ID.test(id)) fail("NOT_FOUND");
  withLock(project, (dir) => {
    const pending = readPending(dir);
    const entry = pending.find((e) => e.id === id);
    if (!entry) return fail("NOT_FOUND");
    if (typeof expectedHash !== "string" || pendingHash(entry, schemaDigest(project)) !== expectedHash) return fail("CHANGED");
    writePending(dir, pending.filter((e) => e.id !== id));
    let change: SchemaChange;
    try {
      change = parseChange(entry.change);
    } catch {
      change = { kind: "remove", key: "" };
    }
    appendLog(project, { id, at: new Date().toISOString(), actor: "user", change, status: "rejected", reason: "USER_REJECTED" });
  }, opts);
}

/**
 * USER-ONLY (never expose through MCP). Restore the exact schema bytes from before change `id`, through the guard.
 * Refused (CONCURRENT) unless the schema is still exactly as that change left it; NOT_UNDOABLE unless the change's latest
 * status is `applied`. Undoing a rename also renames the key back in the value files (value files first, schema last,
 * with rollback).
 */
export function undoChange(project: Project, id: string, expectedHash: string, opts: LockOptions = {}): void {
  if (typeof id !== "string" || !ID.test(id)) fail("NOT_FOUND");
  withLock(project, (dir) => {
    const history = readChangeLog(project).filter((e) => e.id === id);
    if (history.length === 0) return fail("NOT_FOUND");
    const last = history.at(-1)!;
    if (last.status !== "applied") return fail("NOT_UNDOABLE");
    const shown = undoSnapshot(dir, last);
    if (shown === undefined) return fail("NOT_UNDOABLE");
    // Bound to the displayed log entry and the exact snapshot bytes: a forged entry or snapshot never gets written.
    // Task 14 fix round 4: `before` and `after` are THE buffers that were hashed (one read each); never re-read.
    if (typeof expectedHash !== "string" || shown.hash !== expectedHash) return fail("CHANGED");
    const { before, after } = shown;
    const live = rediscover(project);
    const { path, bytes, id: schemaId } = readSchemaBytes(live);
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
          identity: schemaId,
        },
      ).durable;
    let durable: boolean;
    const c = last.change;
    try {
      if (c.kind === "rename" && KEY.test(c.from) && KEY.test(c.to)) {
        const paths = planValueRenames(live, c.to, c.from);
        durable = renameTransaction(paths, c.to, c.from, restore);
      } else {
        durable = restore();
      }
    } catch (e) {
      const err = guardError(e);
      if (err.code === "INCONSISTENT") {
        try {
          appendLog(project, { id, at: new Date().toISOString(), actor: "user", change: c, status: "applied", reason: "UNDO_INCONSISTENT" });
        } catch {
          // the typed error below is what matters
        }
      }
      throw err;
    }
    appendLog(project, { id, at: new Date().toISOString(), actor: "user", change: c, status: "undone", ...(durable ? {} : { durable: false }) });
  }, opts);
}
