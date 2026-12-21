// Env status: what is set, what kind of value, what an AI agent may be told about it.
//
// Values are read ONLY through the project's allowlist (resolveAllowedPath → real path) and parsed with
// @env-spec/parser (read-only: never its serializer or toString). Resolved text comes from the same shared
// helper the write guard uses. Errors here carry a file NAME and fixed text, never content.

import { readFileSync } from "node:fs";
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
import { PathNotAllowedError, resolveAllowedPath, type Project } from "./project.js";
import { loadSchema, stripBom } from "./schema.js";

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
  constructor(name: string, what: "read" | "parse") {
    super(`Could not ${what} value file: ${name}`);
    this.name = "ValueFileError";
  }
}

/** A value as the parser reads it. `managed`: a function call, reference or literal collection (not a plain value). */
type Cell = { kind: "static"; text: string } | { kind: "managed" };
interface TypeInfo {
  name: string;
  /** Static argument texts; undefined for an argument that is not a plain value (e.g. `min=1`). */
  args: Array<string | undefined>;
}
interface Layer {
  name: string;
  cells: Map<string, Cell>;
  /** Every written form of every plain value under each key: resolved text, raw text with quotes, raw text without. */
  forms: Map<string, string[]>;
  types: Map<string, TypeInfo>;
  /** `@currentEnv=$VAR` in the file's header: the variable name, or null when declared in some other shape. */
  currentEnv?: string | null;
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
    leaves(node.data.args, out);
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

function classify(node: unknown): Cell {
  if (node === undefined) return { kind: "static", text: "" };
  if (node instanceof ParsedEnvSpecStaticValue) return { kind: "static", text: staticText(node) ?? "" };
  return { kind: "managed" };
}

function typeInfo(node: unknown): TypeInfo | undefined {
  if (node instanceof ParsedEnvSpecFunctionCall) {
    return {
      name: node.name,
      args: node.data.args.values.map((a: unknown) =>
        a instanceof ParsedEnvSpecStaticValue && a.value !== undefined ? String(a.unescapedValue) : undefined,
      ),
    };
  }
  if (node instanceof ParsedEnvSpecStaticValue && typeof node.value === "string") return { name: node.value, args: [] };
  return undefined;
}

/** Read and parse one allowlisted file. Throws ValueFileError (name only) on any failure. */
function readLayer(project: Project, name: string): Layer {
  const real = resolveAllowedPath(project, name); // PathNotAllowedError (fixed text) for anything off the allowlist
  let text: string;
  try {
    text = stripBom(readFileSync(real)).text;
  } catch {
    throw new ValueFileError(name, "read");
  }
  try {
    const file = parseEnvSpecDotEnvFile(text);
    const layer: Layer = { name, cells: new Map(), forms: new Map(), types: new Map() };
    const header = file.decoratorsArray.find((d) => d.name === "currentEnv");
    if (header) {
      const v = header.value;
      const ref = v instanceof ParsedEnvSpecFunctionCall && v.name === "ref" ? v.data.args.values[0] : undefined;
      layer.currentEnv = ref instanceof ParsedEnvSpecStaticValue && typeof ref.value === "string" ? ref.value : null;
    }
    for (const it of file.configItems) {
      layer.cells.set(it.key, classify(it.value));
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

interface Effective {
  /** The schema layer, then the applied value files, lowest precedence first. */
  layers: Layer[];
  notes: string[];
  schema: Layer | undefined;
}

/** Layers in varlock's load order. Files outside it (.env.bak, .env.sample, ...) are never read here. */
function effectiveLayers(project: Project): Effective {
  const notes: string[] = [];
  const present = new Set(project.valueFiles);
  const tryRead = (name: string): Layer | undefined => {
    try {
      return readLayer(project, name);
    } catch (e) {
      if (e instanceof ValueFileError || e instanceof PathNotAllowedError) {
        notes.push(`${name} could not be read or parsed, so its values are not shown; the values below may be incomplete.`);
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

  if (schema?.currentEnv !== undefined) {
    let env: string | undefined;
    if (schema.currentEnv !== null) {
      const cell = layers.map((l) => l.cells.get(schema.currentEnv as string)).filter((c) => c !== undefined).at(-1);
      if (cell?.kind === "static" && ENV_NAME.test(cell.text)) env = cell.text;
    }
    if (env === undefined) {
      notes.push("The current environment could not be determined, so environment-specific files (.env.<env>, .env.<env>.local) were not applied.");
    } else {
      for (const name of [`.env.${env}`, `.env.${env}.local`]) {
        if (!present.has(name) || layers.some((l) => l.name === name)) continue;
        const l = tryRead(name);
        if (l) layers.push(l);
      }
    }
  }
  return { layers, notes, schema };
}

/** The winning cell per key across the layers, later overriding earlier. */
function merge(layers: Layer[]): Map<string, Cell> {
  const out = new Map<string, Cell>();
  for (const l of layers) for (const [k, c] of l.cells) out.set(k, c);
  return out;
}

/**
 * INTERNAL: resolved plain values, never returned through MCP or any API. With `file` (an allowlisted name):
 * that one file's own values. Without: the effective values in load order. Managed values (function calls,
 * references) are not plain values and are absent. Throws ValueFileError (name only).
 */
export function readValues(project: Project, file?: string): Map<string, string> {
  const cells = file === undefined ? merge(effectiveLayers(project).layers) : readLayer(project, file).cells;
  const out = new Map<string, string>();
  for (const [k, c] of cells) if (c.kind === "static") out.set(k, c.text);
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Validation

const BOOLEANS = new Set(["true", "false", "t", "f", "yes", "no", "on", "off", "1", "0"]);

function validate(t: TypeInfo | undefined, value: string): boolean | null {
  if (!t) return null;
  const known = t.args.every((a) => a !== undefined);
  switch (t.name) {
    case "enum":
      return known ? t.args.includes(value) : null;
    case "startsWith":
      return known && t.args.length === 1 ? value.startsWith(t.args[0]!) : null;
    case "boolean":
      return t.args.length === 0 ? BOOLEANS.has(value.toLowerCase()) : null;
    case "number":
      return t.args.length === 0 ? value.trim() !== "" && Number.isFinite(Number(value)) : null;
    case "port":
      return t.args.length === 0 ? /^\d{1,5}$/.test(value) && Number(value) <= 65535 : null;
    case "url":
      if (t.args.length !== 0) return null;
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
export function listEnvWithNotes(project: Project): { entries: EnvEntry[]; notes: string[] } {
  const items = loadSchema(project.schemaPath); // throws a path-only error if the schema is unusable
  const { layers, notes, schema } = effectiveLayers(project);
  const effective = merge(layers);
  const declared = new Set(items.map((i) => i.key));
  const entries: EnvEntry[] = [];
  const seen = new Set<string>();

  const build = (key: string, base: Omit<EnvEntry, "masked" | "valid" | "managed" | "key"> & { managed: boolean }): EnvEntry => {
    const cell = effective.get(key);
    const managed = base.managed || cell?.kind === "managed";
    let masked: MaskedValue;
    let valid: boolean | null = null;
    if (cell === undefined) masked = { state: "unset" };
    else if (cell.kind === "managed") masked = { state: "set" }; // computed by a function: set, but no length or last4
    else {
      masked = maskValue(cell.text, base.sensitive);
      if (cell.text !== "") valid = validate(schema?.types.get(key), cell.text);
    }
    return { ...base, key, managed, masked, valid };
  };

  for (const item of items) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    const { key: _key, example: _example, unknownDecorators: _unknown, ...rest } = item;
    entries.push(build(item.key, { ...rest, undeclared: false }));
  }
  for (const key of effective.keys()) {
    if (declared.has(key) || seen.has(key)) continue;
    seen.add(key);
    entries.push(build(key, { description: "", sensitive: true, required: false, managed: false, undeclared: true }));
  }
  return { entries, notes };
}

export function listEnv(project: Project): EnvEntry[] {
  return listEnvWithNotes(project).entries;
}

// ---------------------------------------------------------------------------------------------------
// Secrets for redaction

/** Last-resort scan for a file the parser rejects: everything after the first `=` of each non-comment line. */
function scanRawValues(project: Project, name: string, out: Set<string>): void {
  let text: string;
  try {
    text = stripBom(readFileSync(resolveAllowedPath(project, name))).text;
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const v = line.slice(eq + 1).trim();
    if (v) out.add(v);
    const q = v[0];
    if (q === '"' || q === "'" || q === "`") {
      // an unterminated quote is the usual reason the parser rejects a file: take it with or without a closing quote
      out.add(v.length >= 2 && v.endsWith(q) ? v.slice(1, -1) : v.slice(1));
    }
  }
}

/**
 * Every form of every sensitive value in the project, for redaction: the resolved text and the text as
 * written (quoted, with escapes), from the schema and EVERY value file (stale ones included: they still
 * hold real secrets that can end up in a message). Undeclared keys count as sensitive. Never throws.
 */
export function collectSecrets(project: Project): string[] {
  const out = new Set<string>();
  let sensitiveByKey = new Map<string, boolean>();
  try {
    sensitiveByKey = new Map(loadSchema(project.schemaPath).map((i) => [i.key, i.sensitive]));
  } catch {
    // unusable schema: every key counts as sensitive
  }
  for (const name of [SCHEMA_NAME, ...project.valueFiles]) {
    try {
      const layer = readLayer(project, name);
      for (const [key, forms] of layer.forms) {
        if (sensitiveByKey.get(key) ?? true) for (const f of forms) out.add(f);
      }
    } catch {
      scanRawValues(project, name, out);
    }
  }
  return [...out];
}
