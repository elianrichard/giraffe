import { join } from "node:path";
import { NoSchemaError, readSchemaFile, type Project } from "./project.js";
import {
  ParsedEnvSpecArrayLiteral,
  ParsedEnvSpecFunctionArgs,
  ParsedEnvSpecFunctionCall,
  ParsedEnvSpecKeyValuePair,
  ParsedEnvSpecObjectLiteral,
  ParsedEnvSpecStaticValue,
  parseEnvSpecDotEnvFile,
  type ParsedEnvSpecConfigItem,
  type ParsedEnvSpecFile,
  type ParsedEnvSpecDecorator,
} from "@env-spec/parser";

/** The varlock versions this tool is written against. */
export const SUPPORTED_VARLOCK = ">=1.26.0 <2";

export interface SchemaItem {
  key: string;
  /** Comment lines directly above the item (decorator lines excluded), joined with "\n". "" if none. */
  description: string;
  /**
   * FAIL-SAFE: true unless the item says `@sensitive=false` explicitly, or says nothing about
   * sensitivity and the schema header has a literal `@defaultSensitive=false`.
   * Managed items are additionally sensitive when any source is sensitive or unknown.
   */
  sensitive: boolean;
  required: boolean;
  /** Name of the `@type` (e.g. `string` for `@type=string(minLength=3)`). */
  type?: string;
  /** The `@example` value, unquoted. */
  example?: string;
  /** True when the value is computed by a function call or reference rather than written literally. */
  managed: boolean;
  /** Decorator names this loader does not recognise (names only, never values). */
  unknownDecorators: string[];
  /** Present (true) when some `@type` is not a varlock built-in type in any form (a plugin type, or a value that is not a name or call). */
  customType?: true;
  /**
   * Present when giraffe CANNOT MODEL how varlock decides this item's sensitivity, so `sensitive` is only a display
   * fallback: `header` = EVERY item when the header is not modelled (a non-literal default such as inferFromPrefix(...), or a
   * root decorator outside defaultSensitive/defaultRequired/generateTypes/currentEnv);
   * `item` = @public together with @sensitive (first wins in varlock), a non-literal @sensitive/@public value
   * (`$FLAG`), a plugin type, an unrecognised decorator, @proxy, `@sensitive=false` on an opaque function value, or a
   * reference to an unmodelled item. A widening check must treat any change touching such an item as widening.
   */
  unmodelled?: "header" | "item";
  /** Present when the root header, or any item's decorator or value, references this key (`@currentEnv=$K`, `@sensitive=$K`, `${K}`). */
  referenced?: true;
  /** Key names this item's value or decorators reference (names only). */
  refs?: string[];
  /**
   * POSITIVE ALLOWLIST form of the item's sensitivity (schema-edit.ts):
   * `plain` = exactly one `@sensitive` that is bare or literal `true`, and every other decorator is one of
   * required/optional/type(built-in)/example/docs/docsUrl/deprecated/icon/tag; `fixable` = the same except the single
   * @sensitive is absent or a literal boolean (so `set-sensitive true` makes it plain). Absent: anything else.
   */
  sensitivityForm?: "plain" | "fixable";
  /**
   * Present when varlock would REFUSE to load this item if it were sensitive (checkSensitiveIsPlausible: a number or
   * boolean coerced type), judged from the SCHEMA only: some `@type` is in NO_SENSITIVE_TYPES (or is not a name), or there
   * is no `@type` and the schema value is neither absent nor a static string (a literal `3000` / `true`, or a function
   * call whose inferred type giraffe does not model). Value-file values are never consulted.
   */
  sensitiveRefused?: true;
}

const BOM = [0xef, 0xbb, 0xbf] as const;

/** Decode UTF-8 bytes, dropping one leading BOM. */
export function stripBom(buf: Uint8Array): { text: string; hadBom: boolean } {
  const hadBom = buf.length >= 3 && BOM.every((b, i) => buf[i] === b);
  // ignoreBOM: true so the decoder keeps what we hand it; we strip the BOM ourselves.
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(hadBom ? buf.subarray(3) : buf);
  return { text, hadBom };
}

const KNOWN_DECORATORS = new Set(["sensitive", "required", "type", "example", "docs"]);
/** Function calls that only combine their inputs. Everything else (exec, plugins...) is opaque. */
const PURE_FUNCTIONS = new Set(["ref", "concat"]);

type Node = unknown;

interface Sources {
  refs: string[];
  /** An opaque function call (exec(), plugin functions): its inputs cannot be determined. */
  opaque: boolean;
}

function collectSources(node: Node, out: Sources): void {
  if (node instanceof ParsedEnvSpecFunctionCall) {
    if (!PURE_FUNCTIONS.has(node.name)) out.opaque = true;
    if (node.name === "ref") {
      const first = node.data.args.values[0];
      if (first instanceof ParsedEnvSpecStaticValue && typeof first.value === "string") {
        out.refs.push(first.value);
      } else {
        out.opaque = true; // ref() of something we cannot name
      }
      return;
    }
    collectSources(node.data.args, out);
  } else if (
    node instanceof ParsedEnvSpecFunctionArgs ||
    node instanceof ParsedEnvSpecArrayLiteral ||
    node instanceof ParsedEnvSpecObjectLiteral
  ) {
    for (const v of node.values) collectSources(v, out);
  } else if (node instanceof ParsedEnvSpecKeyValuePair) {
    collectSources(node.value, out);
  }
}

/** A value is managed when anything in it is a function call (the parser turns `${X}` and `$(cmd)` into calls). */
function isManaged(node: Node): boolean {
  if (node instanceof ParsedEnvSpecFunctionCall) return true;
  if (node instanceof ParsedEnvSpecArrayLiteral || node instanceof ParsedEnvSpecObjectLiteral) {
    return node.values.some(isManaged);
  }
  if (node instanceof ParsedEnvSpecKeyValuePair) return isManaged(node.value);
  return false;
}

function staticString(d: ParsedEnvSpecDecorator | undefined): string | undefined {
  const v = d?.value;
  if (v instanceof ParsedEnvSpecStaticValue && v.value !== undefined && v.value !== null) return String(v.value);
  return undefined;
}

interface Parsed {
  item: SchemaItem;
  /** The item itself carries an explicit literal `@sensitive=false` (and no contradicting marker). */
  explicitNonSensitive: boolean;
  sources: Sources;
}

/**
 * varlock 1.26.0's built-in item decorators (builtInItemDecorators), exact case. An item carrying any other
 * decorator (a typo such as `@Sensitive`, an invented one, a plugin's) never gets the header default.
 * In a header they invalidate the file (all are item-only except `proxy`, kept here fail-safe).
 */
export const ITEM_DECORATORS: ReadonlySet<string> = new Set([
  "required", "optional", "sensitive", "public", "internal", "dynamic", "static", "type", "example",
  "docsUrl", "docs", "tag", "icon", "deprecated", "auditIgnore", "placeholder", "proxy",
]);
const ITEM_ONLY_LOWER = new Set([...ITEM_DECORATORS].map((n) => n.toLowerCase()));

/** varlock's built-in data types (frozen-boot-keys BaseDataTypes + the deprecated `simple-object` alias). Only these defer to the header default. */
export const BUILTIN_TYPES: ReadonlySet<string> = new Set([
  "string", "number", "boolean", "simpleObject", "simple-object", "enum", "email", "url", "domain",
  "ip", "port", "semver", "isoDate", "timeZone", "uuid", "md5", "duration", "array", "record",
]);

/**
 * Built-in types whose coerced type is a number or boolean (varlock 1.26.0 frozen-boot-keys: number -> number/int,
 * boolean -> boolean, port -> int, duration -> number). varlock refuses to load such an item when it is sensitive.
 */
export const NO_SENSITIVE_TYPES: ReadonlySet<string> = new Set(["number", "boolean", "port", "duration"]);

/** The type NAME of a `@type` value (`number` for `number(min=1)`), or undefined when it is neither a name nor a call. */
export function typeNameOf(v: unknown): string | undefined {
  if (v instanceof ParsedEnvSpecFunctionCall) return v.name;
  return v instanceof ParsedEnvSpecStaticValue && typeof v.value === "string" ? v.value : undefined;
}

/** True when a `@type` decorator value names a built-in type (`string` or `string(...)`). Any other form is not. */
export function isBuiltinTypeValue(v: unknown): boolean {
  if (v instanceof ParsedEnvSpecFunctionCall) return BUILTIN_TYPES.has(v.name);
  return v instanceof ParsedEnvSpecStaticValue && typeof v.value === "string" && BUILTIN_TYPES.has(v.value);
}

/**
 * The schema file's ROOT HEADER default (comment blocks before the first item, separated from it by a
 * blank line; a comment directly above an item belongs to that item). Only a single static boolean
 * `@defaultSensitive=false` loosens the default. Everything else (true, bare, strings, function calls,
 * `inferFromPrefix(...)`, duplicates) keeps the fail-safe default of sensitive.
 */
function headerDefaults(file: ParsedEnvSpecFile): { defaultSensitive: boolean } {
  // varlock rejects a file whose header holds an item-only decorator, or that has a decorator in a detached
  // comment block. The author's intent (probably a marker like @sensitive) is lost, so stay sensitive.
  if (file.orphanCommentBlocks.some((b) => b.decoratorsArray.length > 0)) return { defaultSensitive: true };
  if (file.decoratorsArray.some((d) => ITEM_ONLY_LOWER.has(d.name.toLowerCase()))) return { defaultSensitive: true };
  const decs = file.decoratorsArray.filter((d) => d.name === "defaultSensitive");
  const only = decs.length === 1 ? decs[0] : undefined;
  const literalFalse = only?.value instanceof ParsedEnvSpecStaticValue && only.value.value === false;
  return { defaultSensitive: !literalFalse };
}

/** Root (header) decorators varlock documents, used only to recognise a TYPO of one (plugins add others). */
const ROOT_DECORATORS = [
  "defaultSensitive", "defaultRequired", "currentEnv", "envFlag", "generateTypes", "generateTsTypes",
  "redactLogs", "preventLeaks", "plugin", "import", "disable", "setValuesBulk", "init",
];

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** True when `name` is within the typo distance of a known name, ignoring case (1 edit, 2 for names of 8+ characters). */
function nearMissOf(name: string, known: Iterable<string>): boolean {
  const lower = name.toLowerCase();
  const limit = name.length >= 8 ? 2 : 1;
  for (const k of known) if (editDistance(k.toLowerCase(), lower) <= limit) return true;
  return false;
}

const MAX_ITEM_DECORATOR_LEN = Math.max(...[...ITEM_DECORATORS].map((n) => n.length));

/**
 * True when a decorator name may be SHOWN although it came from a value file (which holds secrets, so any
 * identifier after `@` could be a pasted token): only a short near-miss of a built-in item decorator
 * (`@sensitve`, `@Sensitive`), never longer than the longest built-in name + 2. Anything else is counted, not named.
 */
export function isPrintableValueFileDecorator(name: string): boolean {
  return name.length <= MAX_ITEM_DECORATOR_LEN + 2 && /^[A-Za-z][A-Za-z0-9_-]*$/.test(name) && nearMissOf(name, ITEM_DECORATORS);
}

/**
 * Header problems that silently leave the schema's defaults at "sensitive" (decorator NAMES only, never values):
 * an item-only decorator in the root header or any decorator in a detached comment block (varlock rejects the
 * file, see headerDefaults), and a header decorator that is a near-miss of a root decorator (`@defaultSensitve`).
 * Unrecognised names far from any known root decorator are not reported: plugins add their own.
 */
export function schemaHeaderIssues(bytes: Uint8Array): string[] {
  const file = parseFile(stripBom(bytes).text);
  if (!file) throw new Error("Failed to parse schema file");
  const out: string[] = [];
  for (const b of file.orphanCommentBlocks) for (const d of b.decoratorsArray) out.push(`@${d.name} (in a comment block detached from any item)`);
  for (const d of file.decoratorsArray) {
    if (d.name === "proxy") continue; // varlock allows it at the root as well as on an item; headerDefaults still stays sensitive
    if (ITEM_ONLY_LOWER.has(d.name.toLowerCase())) out.push(`@${d.name} (an item decorator in the schema header)`);
    else if (!ROOT_DECORATORS.includes(d.name) && nearMissOf(d.name, ROOT_DECORATORS)) {
      out.push(`@${d.name} (not a recognised header decorator)`);
    }
  }
  return [...new Set(out)];
}

/** Item decorators that never affect sensitivity (the rest of the positive allowlist; `@type` only with a built-in type). */
const PLAIN_ITEM_DECORATORS: ReadonlySet<string> = new Set([
  "sensitive", "required", "optional", "type", "example", "docs", "docsUrl", "deprecated", "icon", "tag",
]);

const isLiteralBool = (v: unknown) => v === undefined || (v instanceof ParsedEnvSpecStaticValue && typeof v.value === "boolean");

/**
 * Root decorators known NOT to change sensitivity (POSITIVE ALLOWLIST): `@defaultSensitive` itself (only as one literal
 * boolean), `@defaultRequired`, `@generateTypes`, `@currentEnv` (its key is frozen by the editor). Anything else
 * (`@import`, `@plugin`, `@redactLogs`, typos, plugin decorators) leaves the header unmodelled.
 */
const MODELLED_ROOT_DECORATORS: ReadonlySet<string> = new Set(["defaultSensitive", "defaultRequired", "generateTypes", "currentEnv"]);

/** True when the header's sensitivity default is something giraffe models exactly (see MODELLED_ROOT_DECORATORS). */
function headerIsModelled(file: ParsedEnvSpecFile): boolean {
  if (file.orphanCommentBlocks.some((b) => b.decoratorsArray.length > 0)) return false;
  if (file.decoratorsArray.some((d) => !MODELLED_ROOT_DECORATORS.has(d.name))) return false;
  const decs = file.decoratorsArray.filter((d) => d.name === "defaultSensitive");
  if (decs.length === 0) return true;
  return decs.length === 1 && decs[0]!.value instanceof ParsedEnvSpecStaticValue && typeof decs[0]!.value.value === "boolean";
}

/** Key names referenced (`ref(K)`, `$K`, `${K}`) anywhere inside a decorator value. */
function refsIn(node: unknown, out: Set<string>): void {
  if (node instanceof ParsedEnvSpecFunctionCall) {
    const first = node.data.args.values[0];
    if (node.name === "ref" && first instanceof ParsedEnvSpecStaticValue && typeof first.value === "string") out.add(first.value);
    for (const v of node.data.args.values as unknown[]) refsIn(v, out);
  } else if (node instanceof ParsedEnvSpecKeyValuePair) {
    refsIn(node.value, out);
  } else if (node instanceof ParsedEnvSpecFunctionArgs || node instanceof ParsedEnvSpecArrayLiteral || node instanceof ParsedEnvSpecObjectLiteral) {
    for (const v of node.values) refsIn(v, out);
  }
}

function parseItem(it: ParsedEnvSpecConfigItem, defaultSensitive: boolean, headerModelled = true): Parsed {
  const decorators = it.decoratorsArray;
  const named = (name: string) => decorators.filter((d) => d.name === name);

  // Only a literal boolean false counts. "false" (quoted), a function call, a second
  // bare @sensitive, or no decorator at all all leave the item sensitive.
  const sens = named("sensitive");
  const literalFalse =
    sens.length > 0 &&
    sens.every((d) => d.value instanceof ParsedEnvSpecStaticValue && d.value.value === false);
  // The header default only reaches an item that says nothing about sensitivity itself.
  // A data type outside varlock's built-ins (plugin types such as tokens) decides sensitivity itself.
  const builtinTypes = named("type").every((d) => isBuiltinTypeValue(d.value));
  const proxied = named("proxy").length > 0;
  const publicTightens = named("public").some(
    (d) => !(d.value === undefined || (d.value instanceof ParsedEnvSpecStaticValue && d.value.value === true)),
  );
  const allRecognised = decorators.every((d) => ITEM_DECORATORS.has(d.name));
  const noOwnMarker = allRecognised && sens.length === 0 && named("public").length === 0 && !proxied && builtinTypes;
  const explicitNonSensitive = !proxied && !publicTightens && (literalFalse || (noOwnMarker && !defaultSensitive));

  const req = named("required").at(-1);
  const required = req?.value instanceof ParsedEnvSpecStaticValue && req.value.value === true;

  const typeValue = named("type").at(-1)?.value;
  const type =
    typeValue instanceof ParsedEnvSpecFunctionCall ? typeValue.name : staticString(named("type").at(-1));

  const unknownDecorators = [...new Set(decorators.map((d) => d.name).filter((n) => !KNOWN_DECORATORS.has(n)))];

  const sources: Sources = { refs: [], opaque: false };
  collectSources(it.value, sources);

  const item: SchemaItem = {
    key: it.key,
    // The parser's own getter: joins plain comment lines with "\n", skips decorator lines and
    // commented-out items (`# KEY=value`, which often hold real values). Header blocks separated
    // by a blank line are separate nodes and never reach an item's preComments.
    description: it.description,
    sensitive: !explicitNonSensitive,
    required,
    managed: isManaged(it.value),
    unknownDecorators,
  };
  if (type !== undefined) item.type = type;
  if (!builtinTypes) item.customType = true;
  const ownGap =
    !allRecognised ||
    proxied ||
    !builtinTypes ||
    (sens.length > 0 && named("public").length > 0) ||
    !sens.every((d) => isLiteralBool(d.value)) ||
    !named("public").every((d) => isLiteralBool(d.value)) ||
    (explicitNonSensitive && sources.opaque);
  if (!headerModelled) item.unmodelled = "header"; // every item: nothing under such a header is proven
  else if (ownGap) item.unmodelled = "item";
  const allowedNames = decorators.every((d) => PLAIN_ITEM_DECORATORS.has(d.name)) && builtinTypes;
  if (allowedNames && sens.length === 1 && (sens[0]!.value === undefined || (sens[0]!.value instanceof ParsedEnvSpecStaticValue && sens[0]!.value.value === true))) {
    item.sensitivityForm = "plain";
  } else if (allowedNames && sens.length <= 1 && sens.every((d) => isLiteralBool(d.value))) {
    item.sensitivityForm = "fixable";
  }
  const typeNames = named("type").map((d) => typeNameOf(d.value));
  const v = it.value;
  const plainStringValue = v === undefined || (v instanceof ParsedEnvSpecStaticValue && (v.value === undefined || typeof v.value === "string"));
  if (typeNames.some((t) => t === undefined || NO_SENSITIVE_TYPES.has(t)) || (typeNames.length === 0 && !plainStringValue)) {
    item.sensitiveRefused = true;
  }
  const example = staticString(named("example").at(-1));
  if (example !== undefined) item.example = example;
  return { item, explicitNonSensitive, sources };
}

/**
 * Resolve sensitivity. FAIL-SAFE throughout: an item is non-sensitive only when it explicitly says
 * `@sensitive=false` AND, if managed, every source it draws from is itself resolved non-sensitive.
 * A reference to a key missing from the schema, a reference cycle, or an opaque function call
 * (exec() etc.) counts as sensitive. When a key appears more than once, one item is still returned
 * per copy (so callers can report duplicates), but all copies of a key share one flag: sensitive
 * if ANY copy is sensitive. References through the key use the same rule.
 */
function resolveSensitivity(parsed: Parsed[]): void {
  const byKey = new Map<string, Parsed[]>();
  for (const p of parsed) byKey.set(p.item.key, [...(byKey.get(p.item.key) ?? []), p]);

  const memo = new Map<Parsed, boolean>();
  const visiting = new Set<Parsed>();

  const resolve = (p: Parsed): boolean => {
    const known = memo.get(p);
    if (known !== undefined) return known;
    if (visiting.has(p)) return true; // cycle
    visiting.add(p);
    let sensitive = !p.explicitNonSensitive;
    if (!sensitive && p.item.managed) {
      sensitive =
        p.sources.opaque ||
        p.sources.refs.some((ref) => {
          const targets = byKey.get(ref);
          return !targets || targets.some(resolve); // unknown key → sensitive
        });
    }
    visiting.delete(p);
    memo.set(p, sensitive);
    return sensitive;
  };

  for (const p of parsed) p.item.sensitive = resolve(p);
  for (const group of byKey.values()) {
    const any = group.some((p) => p.item.sensitive);
    for (const p of group) p.item.sensitive = any;
  }
}

function parseFile(text: string): ParsedEnvSpecFile | undefined {
  try {
    return parseEnvSpecDotEnvFile(text);
  } catch {
    return undefined;
  }
}

/** The defaults the schema header sets. Throws a content-free error when the bytes do not parse. */
export function readSchemaDefaults(bytes: Uint8Array): { defaultSensitive: boolean } {
  const file = parseFile(stripBom(bytes).text);
  if (!file) throw new Error("Failed to parse schema file");
  return headerDefaults(file);
}

/** True when the header's sensitivity default is modelled exactly (see SchemaItem.unmodelled). Throws a content-free error when unparseable. */
export function schemaHeaderIsModelled(bytes: Uint8Array): boolean {
  const file = parseFile(stripBom(bytes).text);
  if (!file) throw new Error("Failed to parse schema file");
  return headerIsModelled(file);
}

/** Parse schema bytes. Never serialises them; errors never carry content. */
export function parseSchema(bytes: Uint8Array): SchemaItem[] {
  const file = parseFile(stripBom(bytes).text);
  if (!file) throw new Error("Failed to parse schema file");
  const { defaultSensitive } = headerDefaults(file);
  const headerModelled = headerIsModelled(file);
  const parsed = file.configItems.map((it) => parseItem(it, defaultSensitive, headerModelled));
  resolveSensitivity(parsed);
  // An item drawing from an unmodelled one is unmodelled too (fixpoint over references).
  const byKey = new Map<string, Parsed[]>();
  for (const p of parsed) byKey.set(p.item.key, [...(byKey.get(p.item.key) ?? []), p]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const p of parsed) {
      if (p.item.unmodelled) continue;
      if (p.sources.refs.some((r) => byKey.get(r)?.some((t) => t.item.unmodelled))) {
        p.item.unmodelled = "item";
        changed = true;
      }
    }
  }
  const referenced = new Set<string>();
  for (const d of file.decoratorsArray) refsIn(d.value, referenced);
  file.configItems.forEach((it, i) => {
    const own = new Set<string>(parsed[i]!.sources.refs);
    for (const d of it.decoratorsArray) refsIn(d.value, own);
    if (own.size > 0) parsed[i]!.item.refs = [...own];
    for (const r of own) referenced.add(r);
  });
  for (const p of parsed) if (referenced.has(p.item.key)) p.item.referenced = true;
  return parsed.map((p) => p.item);
}

/**
 * Read the project's varlock `.env.schema` without ever serialising it. Uses only parse + read accessors of
 * `@env-spec/parser`; never its `toString`. Errors carry the path only, never file content.
 *
 * Task 14 fix round 4: takes the PROJECT, not a path. The bytes come from readSchemaFile(project), the one secure read
 * of `join(project.root, ".env.schema")`; `project.schemaPath` (or any realpath-derived path) is never opened here.
 * NoSchemaError (absent, or refused as a link) propagates as it is.
 */
export function loadSchema(project: Project): SchemaItem[] {
  const schemaPath = join(project.root, ".env.schema");
  let bytes: Uint8Array;
  try {
    bytes = readSchemaFile(project).bytes;
  } catch (e) {
    if (e instanceof NoSchemaError) throw e;
    // Node's message omits the path for some errors (EISDIR); state it, with the error code only.
    const code = (e as NodeJS.ErrnoException).code;
    throw new Error(`Failed to read schema file: ${schemaPath}${code ? ` (${code})` : ""}`);
  }
  try {
    return parseSchema(bytes);
  } catch {
    // Deliberately no `cause` and no parser message: they can quote file content.
    throw new Error(`Failed to parse schema file: ${schemaPath}`);
  }
}
