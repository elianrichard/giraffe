// Env status: what is set, what kind of value, what an AI agent may be told about it.
//
// Values are read ONLY through the project's allowlist (resolveAllowedPath → real path) and parsed with
// @env-spec/parser (read-only: never its serializer or toString). Resolved text comes from the same shared
// helper the write guard uses. Errors here carry a file NAME and fixed text, never content.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ParsedEnvSpecArrayLiteral,
  ParsedEnvSpecFunctionArgs,
  ParsedEnvSpecFunctionCall,
  ParsedEnvSpecKeyValuePair,
  ParsedEnvSpecObjectLiteral,
  ParsedEnvSpecStaticValue,
  parseEnvSpecDotEnvFile,
} from "@env-spec/parser";
import { maskValue, type MaskedValue } from "./mask.js";
import { staticText } from "./parse-compare.js";
import { NoSchemaError, PathNotAllowedError, readSchemaFile, resolveAllowedPath, type Project } from "./project.js";
import { ITEM_DECORATORS, isBuiltinTypeValue, parseSchema, stripBom } from "./schema.js";

const SCHEMA_NAME = ".env.schema";
const ENV_NAME = /^[A-Za-z0-9_-]+$/;

export interface EnvEntry {
  key: string;
  description: string;
  type?: string;
  sensitive: boolean;
  required: boolean;
  managed: boolean;
  masked: MaskedValue;
  /** Whether the value satisfies its @type (enum, port, url, number, boolean, startsWith only); null when unknown or unset. */
  valid: boolean | null;
  /** The key is in a value file but not in the schema. Always sensitive. */
  undeclared: boolean;
}

/** A read or parse failure. Message: the file name and fixed text only, never content. */
export class ValueFileError extends Error {
  constructor(name: string, readonly what: "read" | "parse") {
    super(`Could not ${what} value file: ${name}`);
    this.name = "ValueFileError";
  }
}

/** A value as the parser reads it. `managed`: a function call, reference or literal collection (not a plain value). */
type Cell = { kind: "static"; text: string } | { kind: "managed" } | { kind: "unknown" };
interface TypeInfo {
  name: string;
  /** Static positional argument texts; undefined for an argument that is not a plain value. */
  args: Array<string | undefined>;
  /** Named options (`startsWith=sk_`); undefined for a value that is not plain. */
  named: Map<string, string | undefined>;
}
interface Layer {
  name: string;
  cells: Map<string, Cell>;
  /** Every written form of every plain value under each key: resolved text, raw text with quotes, raw text without. */
  forms: Map<string, string[]>;
  types: Map<string, TypeInfo>;
  /** Keys carrying `@sensitive` (not literally false), `@proxy`, or `@public` (not bare/true): sensitive whatever other layers say. A value-file layer can only tighten. */
  marked: Set<string>;
  /** `@currentEnv=$VAR` in the file's header: the variable name, or null when declared in some other shape. */
  currentEnv?: string | null;
  /** Unrecognised decorators on items of a value file (key, decorator name; never a value). Empty for the schema layer. */
  unknown: Array<{ key: string; name: string }>;
}

function leaves(node: unknown, out: Set<string>): void {
  if (node instanceof ParsedEnvSpecStaticValue) {
    const resolved = staticText(node);
    if (resolved) out.add(resolved);
    const raw = String(node.data.rawValue ?? "");
    if (raw) out.add(raw);
    const q = node.data.quote;
    if (q && raw.startsWith(q) && raw.endsWith(q) && raw.length >= 2 * q.length) out.add(raw.slice(q.length, raw.length - q.length));
  } else if (node instanceof ParsedEnvSpecFunctionCall) {
    // ref() arguments are KEY NAMES, not secrets: registering them would mangle legitimate text.
    if (node.name !== "ref") leaves(node.data.args, out);
  } else if (
    node instanceof ParsedEnvSpecFunctionArgs ||
    node instanceof ParsedEnvSpecArrayLiteral ||
    node instanceof ParsedEnvSpecObjectLiteral
  ) {
    for (const v of node.values) leaves(v, out);
  } else if (node instanceof ParsedEnvSpecKeyValuePair) {
    leaves(node.value, out);
  }
}

const PURE_CALLS = new Set(["ref", "concat"]);
function hasOpaqueCall(node: unknown): boolean {
  if (node instanceof ParsedEnvSpecFunctionCall) return !PURE_CALLS.has(node.name) || hasOpaqueCall(node.data.args);
  if (node instanceof ParsedEnvSpecFunctionArgs || node instanceof ParsedEnvSpecArrayLiteral || node instanceof ParsedEnvSpecObjectLiteral) {
    return node.values.some(hasOpaqueCall);
  }
  return node instanceof ParsedEnvSpecKeyValuePair ? hasOpaqueCall(node.value) : false;
}

function classify(node: unknown): Cell {
  if (node instanceof ParsedEnvSpecStaticValue) return { kind: "static", text: staticText(node) ?? "" };
  return { kind: "managed" };
}

const plain = (a: unknown): string | undefined =>
  a instanceof ParsedEnvSpecStaticValue && a.value !== undefined ? String(a.unescapedValue) : undefined;

function typeInfo(node: unknown): TypeInfo | undefined {
  if (node instanceof ParsedEnvSpecFunctionCall) {
    const info: TypeInfo = { name: node.name, args: [], named: new Map() };
    for (const a of node.data.args.values as unknown[]) {
      if (a instanceof ParsedEnvSpecKeyValuePair) info.named.set(a.key, plain(a.value));
      else info.args.push(plain(a));
    }
    return info;
  }
  if (node instanceof ParsedEnvSpecStaticValue && typeof node.value === "string") return { name: node.value, args: [], named: new Map() };
  return undefined;
}

/** Read and parse one allowlisted file. Throws ValueFileError (name only) on any failure. */
function readLayer(project: Project, name: string, schemaBytes?: Uint8Array): Layer {
  let text: string;
  if (name === SCHEMA_NAME) {
    // bytes already read once (a candidate schema from schema-edit.ts, or the one secure read of this listing);
    // otherwise the ONE secure read (O_NOFOLLOW, one hard link): never the path through resolveAllowedPath
    try {
      text = stripBom(schemaBytes ?? readSchemaFile(project).bytes).text;
    } catch {
      throw new ValueFileError(name, "read");
    }
  } else {
    const real = resolveAllowedPath(project, name); // PathNotAllowedError (fixed text) for anything off the allowlist
    try {
      text = stripBom(readFileSync(real)).text;
    } catch {
      throw new ValueFileError(name, "read");
    }
  }
  try {
    const file = parseEnvSpecDotEnvFile(text);
    const layer: Layer = { name, cells: new Map(), forms: new Map(), types: new Map(), marked: new Set(), unknown: [] };
    const header = file.decoratorsArray.find((d) => d.name === "currentEnv");
    if (header) {
      const v = header.value;
      const ref = v instanceof ParsedEnvSpecFunctionCall && v.name === "ref" ? v.data.args.values[0] : undefined;
      layer.currentEnv = ref instanceof ParsedEnvSpecStaticValue && typeof ref.value === "string" ? ref.value : null;
    }
    // A value file can only tighten: its own @defaultSensitive that is not exactly one literal `false` marks
    // every key it defines (varlock lets the highest-precedence file with a root @defaultSensitive decide).
    const rootDefaults = file.decoratorsArray.filter((d) => d.name === "defaultSensitive");
    const tightenAll =
      name !== SCHEMA_NAME &&
      rootDefaults.length > 0 &&
      !(rootDefaults.length === 1 && rootDefaults[0]!.value instanceof ParsedEnvSpecStaticValue && rootDefaults[0]!.value.value === false);
    for (const it of file.configItems) {
      if (tightenAll) layer.marked.add(it.key);
      // A custom (non built-in) @type decides sensitivity itself, and the highest layer's type wins in varlock.
      // (The schema layer is handled item by item in loadSchema, where an explicit @sensitive=false still wins.)
      if (name !== SCHEMA_NAME && it.decoratorsArray.some((d) => d.name === "type" && !isBuiltinTypeValue(d.value))) layer.marked.add(it.key);
      // An unrecognised decorator (typo, wrong case, plugin) may have been meant as a marker: stay sensitive.
      if (name !== SCHEMA_NAME && it.decoratorsArray.some((d) => !ITEM_DECORATORS.has(d.name))) layer.marked.add(it.key);
      if (name !== SCHEMA_NAME) for (const d of it.decoratorsArray) if (!ITEM_DECORATORS.has(d.name)) layer.unknown.push({ key: it.key, name: d.name });
      // Resolvers such as keychain() and varlock() imply sensitivity in varlock; so do other opaque calls here.
      if (hasOpaqueCall(it.value)) layer.marked.add(it.key);
      // A bare `KEY=` sets no value (varlock 1.26.0): it must not override a lower layer. `KEY=""` does.
      if (it.value !== undefined) layer.cells.set(it.key, classify(it.value));
      const sens = it.decoratorsArray.filter((d) => d.name === "sensitive");
      const literalFalse = sens.length > 0 && sens.every((d) => d.value instanceof ParsedEnvSpecStaticValue && d.value.value === false);
      // varlock takes the first `sensitive` or `public` decorator; `@public` is sensitive unless it is bare or literal true.
      const pub = it.decoratorsArray.filter((d) => d.name === "public");
      const publicTightens = pub.some((d) => !(d.value === undefined || (d.value instanceof ParsedEnvSpecStaticValue && d.value.value === true)));
      if ((sens.length > 0 && !literalFalse) || publicTightens || it.decoratorsArray.some((d) => d.name === "proxy")) layer.marked.add(it.key);
      const forms = new Set<string>();
      leaves(it.value, forms);
      layer.forms.set(it.key, [...(layer.forms.get(it.key) ?? []), ...forms]);
      const t = typeInfo(it.decoratorsArray.filter((d) => d.name === "type").at(-1)?.value);
      if (t) layer.types.set(it.key, t);
    }
    return layer;
  } catch {
    throw new ValueFileError(name, "parse"); // no cause: the parser's message can quote file content
  }
}

/** A layer that could not be used. `keys`: the key names recovered by a raw scan, or null when the file could not be read at all. */
interface Failed {
  name: string;
  what: "read" | "parse";
  keys: Set<string> | null;
}
interface Effective {
  /** The schema layer, then the applied value files, lowest precedence first. */
  layers: Layer[];
  failed: Failed[];
  notes: string[];
  schema: Layer | undefined;
  /** The current environment, when the schema names one and it could be determined. */
  env?: string;
}

const BASE_NAMES: ReadonlySet<string> = new Set([SCHEMA_NAME, ".env", ".env.local"]);
/**
 * How a file may be named in a note or error. An environment-specific file's name is derived from a VALUE
 * (the current environment), so it is never printed: it would disclose that value.
 */
export const label = (name: string) =>
  BASE_NAMES.has(name) ? name : /^\.env\.[\x21-\x7e]+$/.test(name) ? "an environment-specific value file" : ODD_FILE_LABEL;
/** How a value file with an unusual name (`.ENV`, `.Env.Local`, non-ASCII, a case variant) is named in copy. */
export const ODD_FILE_LABEL = "an unusually named value file";

/** Layers in varlock's load order. Files outside it (.env.bak, .env.sample, ...) are never read here. */
function effectiveLayers(project: Project, schemaBytes?: Uint8Array): Effective {
  const notes: string[] = [];
  const failed: Failed[] = [];
  const present = new Set(project.valueFiles);
  const tryRead = (name: string): Layer | undefined => {
    try {
      return readLayer(project, name, schemaBytes);
    } catch (e) {
      if (e instanceof ValueFileError || e instanceof PathNotAllowedError) {
        const scan = name === SCHEMA_NAME ? null : rawScan(project, name); // the schema is only ever read through readSchemaFile
        failed.push({ name, what: e instanceof ValueFileError ? e.what : "read", keys: scan ? scan.keys : null });
        const count = scan ? ` (${scan.keys.size} value-file entries could not be read)` : "";
        notes.push(`${label(name)} could not be read or parsed, so its values are not shown${count}; the values below may be incomplete.`);
        return undefined;
      }
      throw e;
    }
  };
  const layers: Layer[] = [];
  const schema = tryRead(SCHEMA_NAME);
  if (schema) layers.push(schema);
  for (const name of [".env", ".env.local"]) {
    if (!present.has(name)) continue;
    const l = tryRead(name);
    if (l) layers.push(l);
  }

  let envOf: string | undefined;
  if (schema?.currentEnv !== undefined) {
    let env: string | undefined;
    if (schema.currentEnv !== null) {
      const cell = layers.map((l) => l.cells.get(schema.currentEnv as string)).filter((c) => c !== undefined).at(-1);
      if (cell?.kind === "static" && ENV_NAME.test(cell.text)) env = cell.text;
    }
    if (env === undefined) {
      notes.push("The current environment could not be determined, so environment-specific files (.env.<env>, .env.<env>.local) were not applied.");
    } else {
      envOf = env;
      for (const name of [`.env.${env}`, `.env.${env}.local`]) {
        if (!present.has(name) || layers.some((l) => l.name === name)) continue;
        const l = tryRead(name);
        if (l) layers.push(l);
      }
    }
  }
  return { layers, failed, notes, schema, ...(envOf !== undefined ? { env: envOf } : {}) };
}

/**
 * The schema's bytes through the ONE secure read (Task 14 fix round 2). NoSchemaError for a link or a missing file;
 * any other failure is a path-only error (never content).
 */
function schemaBytesOf(project: Project): Uint8Array {
  try {
    return readSchemaFile(project).bytes;
  } catch (e) {
    if (e instanceof NoSchemaError) throw e;
    throw new Error(`Failed to read schema file: ${join(project.root, SCHEMA_NAME)}`); // path only, never content
  }
}
function parseSchemaBytes(project: Project, bytes: Uint8Array) {
  try {
    return parseSchema(bytes);
  } catch {
    throw new Error(`Failed to parse schema file: ${join(project.root, SCHEMA_NAME)}`); // no parser message: it can quote content
  }
}

/** The winning cell per key across the layers, later overriding earlier. */
function merge(layers: Layer[]): Map<string, Cell> {
  const out = new Map<string, Cell>();
  for (const l of layers) for (const [k, c] of l.cells) out.set(k, c);
  return out;
}

/**
 * INTERNAL: resolved plain values, never returned through MCP or any API.
 * - With `file` (an allowlisted name): that one file's own values. Throws PathNotAllowedError for a name off
 *   the allowlist, ValueFileError (name only) if that file cannot be read or parsed.
 * - Without: the effective values in load order. FAILS CLOSED: throws ValueFileError (fixed text, file label
 *   only) if any applied layer cannot be read or parsed, because a stale lower-layer value would be wrong.
 * Managed values (function calls, references) are not plain values and are absent.
 */
export function readValues(project: Project, file?: string): Map<string, string> {
  let cells: Map<string, Cell>;
  if (file === undefined) {
    const eff = effectiveLayers(project);
    const bad = eff.failed[0];
    if (bad) {
      throw new ValueFileError(label(bad.name), bad.what);
    }
    cells = merge(eff.layers);
  } else {
    cells = readLayer(project, file).cells;
  }
  const out = new Map<string, string>();
  for (const [k, c] of cells) if (c.kind === "static") out.set(k, c.text);
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Validation

const BOOLEANS = new Set(["true", "false", "t", "f", "yes", "no", "on", "off", "1", "0"]);

/**
 * Validity of a PLAIN, NON-SENSITIVE value only (the caller never asks for a sensitive one: a boolean such as
 * "is exactly one of the enum options" or "starts with sk_live_" would disclose the value or a prefix of it).
 * varlock 1.26.0 has no `startsWith` type: its prefix check is the `startsWith` option of `string`, so that
 * is the supported form; the `startsWith(prefix)` type-name form is kept because it costs nothing.
 */
function validate(t: TypeInfo | undefined, value: string): boolean | null {
  if (!t) return null;
  const known = t.args.every((a) => a !== undefined);
  const noOptions = t.args.length === 0 && t.named.size === 0;
  switch (t.name) {
    case "string": {
      const prefix = t.named.get("startsWith");
      if (t.args.length > 0 || t.named.size !== 1 || prefix === undefined) return null;
      return value.startsWith(prefix);
    }
    case "enum":
      return known && t.named.size === 0 ? t.args.includes(value) : null;
    case "startsWith":
      return known && t.named.size === 0 && t.args.length === 1 ? value.startsWith(t.args[0]!) : null;
    case "boolean":
      return noOptions ? BOOLEANS.has(value.toLowerCase()) : null;
    case "number":
      return noOptions ? value.trim() !== "" && Number.isFinite(Number(value)) : null;
    case "port":
      return noOptions ? /^\d{1,5}$/.test(value) && Number(value) <= 65535 : null;
    case "url":
      if (!noOptions) return null;
      try {
        new URL(value);
        return true;
      } catch {
        return false;
      }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------
// Listing

/** `listEnv` plus the notes (environment-specific files not applied, unreadable files). Notes never contain values. */
export function listEnvWithNotes(
  project: Project,
  schemaBytes?: Uint8Array,
): {
  entries: EnvEntry[];
  notes: string[];
  /**
   * Keys whose shown value (a non-sensitive `masked.full`) is the SCHEMA's own default: the schema layer won. That text
   * is schema text, not value-file text (Task 14 fix round 2, I3: the MCP shows it verbatim and never checks it).
   */
  fromSchema: string[];
} {
  // ONE read of the schema for the whole listing (items and the schema layer); a path-only or fixed error if unusable
  const bytes = schemaBytes ?? schemaBytesOf(project);
  const items = schemaBytes !== undefined ? parseSchema(schemaBytes) : parseSchemaBytes(project, bytes);
  const { layers, failed, notes, schema } = effectiveLayers(project, bytes);
  const effective = merge(layers);
  const winner = new Map<string, string>();
  for (const l of layers) for (const k of l.cells.keys()) winner.set(k, l.name);
  // A layer we could not use may override anything: its keys (recovered by a raw scan) are reported as set with
  // no detail, even when a lower layer has them (only keys ALREADY listed are affected). An unreadable file with unknown keys hides every present value.
  const hidden = new Set<string>();
  let hideAllPresent = false;
  for (const f of failed) {
    if (f.keys === null) hideAllPresent = true;
    else for (const k of f.keys) hidden.add(k);
  }
  const marked = (key: string) => layers.some((l) => l.marked.has(key)) || hidden.has(key);
  const declared = new Set(items.map((i) => i.key));
  const entries: EnvEntry[] = [];
  const seen = new Set<string>();

  const build = (key: string, base: Omit<EnvEntry, "masked" | "valid" | "key">): EnvEntry => {
    const sensitive = base.sensitive || marked(key);
    const cell = effective.get(key);
    const managed = base.managed || cell?.kind === "managed";
    let masked: MaskedValue;
    let valid: boolean | null = null;
    if (hidden.has(key) || (hideAllPresent && cell !== undefined)) masked = { state: "set" };
    else if (cell === undefined) masked = { state: "unset" };
    else if (cell.kind !== "static") masked = { state: "set" }; // computed by a function: set, but no length or last4
    else {
      masked = maskValue(cell.text, sensitive);
      if (!sensitive && cell.text !== "") valid = validate(schema?.types.get(key), cell.text);
    }
    return { ...base, sensitive: sensitive || hidden.has(key) || (hideAllPresent && cell !== undefined), key, managed, masked, valid };
  };

  for (const item of items) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    const { key: _key, example: _example, unknownDecorators: _unknown, customType: _custom, unmodelled: _unmodelled, referenced: _refd, refs: _refs, sensitivityForm: _form, sensitiveRefused: _refused, ...rest } = item;
    entries.push(build(item.key, { ...rest, undeclared: false }));
  }
  // Only keys from successfully parsed layers create entries. Names from a raw scan never do.
  let withheld = 0;
  for (const key of effective.keys()) {
    if (declared.has(key) || seen.has(key)) continue;
    seen.add(key);
    if (unusualName(key, effective.get(key))) {
      withheld++;
      continue;
    }
    entries.push(build(key, { description: "", sensitive: true, required: false, managed: false, undeclared: true }));
  }
  if (withheld > 0) notes.push(`${withheld} undeclared entries with unusual names were hidden.`);
  const fromSchema = entries.filter((e) => e.masked.full !== undefined && winner.get(e.key) === SCHEMA_NAME).map((e) => e.key);
  return { entries, notes, fromSchema };
}

/**
 * Which value files the effective listing applies, and which applied ones could not be used. A value file present in
 * the project but in neither list (another environment's file, `.env.bak`, ...) is not applied.
 */
export function valueLayerReport(project: Project): { applied: string[]; failed: string[] } {
  const eff = effectiveLayers(project);
  return {
    applied: eff.layers.map((l) => l.name).filter((n) => n !== SCHEMA_NAME),
    failed: eff.failed.map((f) => f.name),
  };
}

/**
 * Value files whose NAME differs from a load-order name only by letter case, or does not start with exactly `.env`:
 * `.ENV.LOCAL`, `.env.LOCAL`, `.env.Development` (current env `development`), `.env.development.Local`, `.ENV.production`,
 * and ANY name with a non-ASCII character (Unicode case folding: `.env.ſtaging` is `.env.staging` on APFS).
 * On a case-insensitive volume varlock may load such a file in place of the canonical one, while giraffe (exact names)
 * neither applies nor writes it, so a value write or reveal would disagree with what the app gets: callers fail closed.
 * Ordinary files of another environment (`.env.production` while the current one is `development`), `.env.bak` and the
 * canonical names are NOT listed. May throw when the schema cannot be read (the caller refuses).
 */
export function caseVariantValueFiles(project: Project): string[] {
  const env = effectiveLayers(project).env;
  return project.valueFiles.filter((name) => {
    // Any non-ASCII name: APFS/NTFS fold names with full Unicode case folding (`.env.ſtaging` opens `.env.staging`,
    // `.env.teﬆ` opens `.env.test`), which toLowerCase does not model. Simplest fail-closed rule.
    if (!/^[\x20-\x7e]+$/.test(name)) return true;
    if (!name.startsWith(".env")) return true; // `.ENV`, `.Env.local`, ...
    const rest = name.slice(4); // "" or ".<something>"
    if (/\.local$/i.test(rest) && !rest.endsWith(".local")) return true; // `.env.LOCAL`, `.env.x.Local`
    if (env !== undefined) {
      const mid = rest.replace(/\.local$/, "").slice(1);
      if (mid !== env && mid.toLowerCase() === env.toLowerCase()) return true; // `.env.Development`
    }
    return false;
  });
}

/**
 * Unrecognised decorators (key and decorator NAME only) on items of the APPLIED value files. Each one silently
 * forces its key sensitive. The caller must name a key only if listEnvWithNotes lists it (withheld names stay hidden).
 */
export function valueLayerUnknownDecorators(project: Project): Array<{ key: string; name: string }> {
  return effectiveLayers(project).layers.flatMap((l) => l.unknown);
}

export function listEnv(project: Project): EnvEntry[] {
  return listEnvWithNotes(project).entries;
}

// ---------------------------------------------------------------------------------------------------
// Secrets for redaction

const QUOTES = ['"""', "```", '"', "'", "`"];
const stripTrailingComment = (v: string) => v.replace(/\s+#.*$/, "");

interface RawScan {
  /** Key names at the start of a line OUTSIDE any quote block. Used only to hide detail of keys already listed. */
  keys: Set<string>;
  /** Candidate secret texts: a superset, over-registered on purpose (fail-safe). */
  values: Set<string>;
}

/**
 * Fallback for a file the parser rejects or that holds something the parser read oddly. For EVERY line, whether
 * or not it is inside an open quote block: the text after the first `=` (quotes stripped, with and without a
 * trailing comment), a whole line that has no `=` (a pasted token), and for open quote blocks each
 * continuation line separately and the joined block. Over-registering is fail-safe; redact() still ignores
 * anything under 3 characters. Null when the file cannot be read.
 */
function rawScan(project: Project, name: string): RawScan | null {
  let text: string;
  try {
    text = stripBom(readFileSync(resolveAllowedPath(project, name))).text;
  } catch {
    return null;
  }
  const keys = new Set<string>();
  const values = new Set<string>();
  const add = (v: string) => {
    if (v !== "") values.add(v);
    if (v.trim() !== v && v.trim() !== "") values.add(v.trim());
  };
  const addValue = (v: string) => {
    add(v);
    const bare = stripTrailingComment(v);
    add(bare);
    for (const q of QUOTES) {
      if (bare.startsWith(q)) add(bare.endsWith(q) && bare.length >= 2 * q.length ? bare.slice(q.length, -q.length) : bare.slice(q.length));
    }
  };
  let open: { delim: string; parts: string[] } | undefined;
  for (const line of text.split(/\r?\n/)) {
    const wasOpen = open !== undefined;
    if (open) {
      const at = line.indexOf(open.delim);
      const part = at < 0 ? line : line.slice(0, at);
      open.parts.push(part);
      add(part);
      if (at >= 0) {
        add(open.parts.join("\n"));
        open = undefined;
      }
    }
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) {
      add(trimmed);
      continue;
    }
    const v = line.slice(eq + 1).trim();
    addValue(v);
    if (wasOpen) continue;
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line);
    // a bare `KEY=` sets no value (it overrides nothing), so it does not count as an assignment here either
    if (m && stripTrailingComment(v) !== "") keys.add(m[1]!);
    const delim = QUOTES.find((q) => v.startsWith(q));
    if (delim) {
      const rest = v.slice(delim.length);
      if (rest.indexOf(delim) < 0) {
        add(rest);
        open = { delim, parts: [rest] }; // continues on the following lines (an unterminated quote runs to the next one)
      }
    }
  }
  return { keys, values };
}

/**
 * HEURISTIC, BEST EFFORT: an undeclared name that is really a secret pasted on its own line (`tok==` parses as
 * key `tok` with value `=`). Pasting a raw token into a value file is user error; this only limits the damage.
 * A name is withheld (not listed, counted in a note, registered for redaction) when ANY of:
 *  - it is not a plain identifier (characters outside [A-Za-z0-9_], too long, starts with a digit);
 *  - its parsed value is exactly `=` (the base64 padding signature);
 *  - it has no `_`, mixes upper case, lower case and a digit, and is >= 16 characters;
 *  - it has no `_`, is letters/digits only and >= 32 characters (hex digests, long lower- or upper-only tokens);
 *  - it is >= 32 characters mixing upper case, lower case and a digit.
 * Ordinary names (STRIPE_SECRET_KEY, apiBaseUrl, node_env, A1) stay listed.
 */
const ORDINARY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** True for a name listEnv would WITHHOLD (it may be a pasted secret). Callers must treat such names uniformly, never look them up. */
export function isWithheldName(name: string): boolean {
  return unusualName(name);
}

function unusualName(name: string, cell?: Cell): boolean {
  if (!ORDINARY_NAME.test(name)) return true;
  if (cell?.kind === "static" && cell.text === "=") return true;
  const mixed = /[A-Z]/.test(name) && /[a-z]/.test(name) && /\d/.test(name);
  if (!name.includes("_")) {
    if (mixed && name.length >= 16) return true;
    if (name.length >= 32) return true;
  }
  return name.length >= 32 && mixed;
}

/**
 * Every form of every sensitive value in the project, for redaction: the resolved text and the text as
 * written (quoted, with escapes), from the schema and EVERY value file (stale ones included: they still
 * hold real secrets that can end up in a message). Sensitive = the schema says so, or any layer marks the
 * key `@sensitive`/`@proxy`/`@public` (not bare/true); undeclared keys count as sensitive. Key names and
 * references are never registered, except an undeclared name that looks like a pasted token (see unusualName).
 * Never throws.
 */
export function collectSecrets(project: Project): string[] {
  return scanSecrets(project).values;
}

/**
 * The NAMES of every key collectSecrets treats as secret, in the schema and EVERY value file (files not applied now
 * included), plus every key of a file that cannot be parsed (raw scan; null scan: nothing to name). Names only.
 * Task 14 fix round 2 (I2): giraffe mcp holds these keys, so selecting another environment later exposes nothing.
 */
export function secretKeyNames(project: Project): string[] {
  return scanSecrets(project).keys;
}

/**
 * Task 14 fix round 2 (I3): the SCHEMA layer's own values (defaults written in `.env.schema`) are never registered as
 * secrets: that text is AI-writable (a shell can plant guesses there), and registering it would make the secret check
 * an oracle on value files. Its sensitivity still comes from the schema; its values are masked as usual.
 */
function scanSecrets(project: Project): { values: string[]; keys: string[] } {
  const out = new Set<string>();
  const keys = new Set<string>();
  let sensitiveByKey = new Map<string, boolean>();
  let schemaBytes: Uint8Array | undefined;
  try {
    schemaBytes = readSchemaFile(project).bytes; // ONE read: the items and the schema layer come from the same bytes
    sensitiveByKey = new Map(parseSchema(schemaBytes).map((i) => [i.key, i.sensitive]));
  } catch {
    // unusable schema: every key counts as sensitive
  }
  const layers: Layer[] = [];
  for (const name of [SCHEMA_NAME, ...project.valueFiles]) {
    try {
      layers.push(readLayer(project, name, schemaBytes));
    } catch {
      if (name === SCHEMA_NAME) continue; // never a secret source (see above)
      const scan = rawScan(project, name);
      for (const v of scan?.values ?? []) out.add(v);
      for (const k of scan?.keys ?? []) keys.add(k);
    }
  }
  const declaredKeys = new Set(sensitiveByKey.keys());
  const marked = new Set(layers.flatMap((l) => [...l.marked]));
  for (const layer of layers) {
    for (const [key, forms] of layer.forms) {
      if (layer.name !== SCHEMA_NAME && !declaredKeys.has(key) && unusualName(key, layer.cells.get(key))) out.add(key); // a pasted token read as a key
      if ((sensitiveByKey.get(key) ?? true) || marked.has(key)) {
        keys.add(key);
        if (layer.name !== SCHEMA_NAME) for (const f of forms) out.add(f);
      }
    }
  }
  return { values: [...out], keys: [...keys] };
}
