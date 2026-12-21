// Drift report: how the code, the schema, the value files and .env.example disagree.
//
// SECRET-BLIND BY CONSTRUCTION. Every value-derived fact (set or unset, undeclared, valid) comes from
// listEnvWithNotes, which already masks values and withholds token-shaped undeclared names; this module
// never walks the keys of readValues and never re-runs type validation (entry.valid is null for sensitive
// keys). The one use of a raw value, for SENSITIVE keys, is the docker-run misread test, and it yields a
// COUNT only: naming the key would reveal that the secret holds a space, `#`, a quote or `$`.
// FAIL CLOSED: anything that makes a value-derived fact untrustworthy goes to `cannotVerify`, the value
// lists are left empty, and the formatted report never says that all is well.

import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnvSpecDotEnvFile } from "@env-spec/parser";
import { PathNotAllowedError, gitignoreWarnings, resolveAllowedPath, type Project } from "./project.js";
import { encodeValue } from "./quoting.js";
import { scanCodeForKeys } from "./scan.js";
import { ITEM_DECORATORS, loadSchema, stripBom } from "./schema.js";
import { ValueFileError, listEnvWithNotes, readValues } from "./status.js";

export interface CheckReport {
  /** Required schema keys with no value. */
  missingValue: string[];
  /** Non-sensitive keys whose value fails its @type. Never a sensitive key (their `valid` is null). */
  invalidValue: string[];
  undeclaredInCode: string[];
  /** Keys in a value file but not in the schema, as listEnvWithNotes lists them (token-shaped names are withheld). */
  undeclaredInValues: string[];
  unusedInSchema: string[];
  exampleOutOfDate: boolean;
  /** NON-sensitive keys, by name only, whose value docker run reads differently from varlock. */
  parserSensitive: string[];
  /** How many SENSITIVE values docker run may misread. A count only: which one would disclose its content. */
  secretParserWarnings: number;
  /** Value files with `export` lines (file labels only). */
  exportLines: string[];
  gitignoreWarnings: string[];
  /** `KEY @decorator` for every decorator varlock does not know (a misspelled marker leaves the key sensitive). */
  unknownDecorators: string[];
  /** Sensitive keys whose value falls in a short length bucket. The KEY only, never a length. */
  shortSecrets: string[];
  /** Count-only notes from the value listing (for example hidden entries with unusual names). */
  valueFileNotes: string[];
  /** Checks that could not be completed. Non-empty means no value-derived list can be trusted. */
  cannotVerify: string[];
}

const SHORT_BUCKETS: ReadonlySet<string> = new Set(["<8", "8-15"]);
const HIDDEN_NOTE = /^\d+ undeclared entries with unusual names were hidden\.$/;
const BASE_NAMES: ReadonlySet<string> = new Set([".env", ".env.local"]);
/** An environment-specific file name is derived from a value (the current environment): never printed. */
const label = (name: string) => (BASE_NAMES.has(name) ? name : "an environment-specific value file");
const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();
const printable = (s: string) => s.replace(/[^\x20-\x7e]/g, "?").slice(0, 64);

function misreadByDockerRun(value: string): boolean {
  return encodeValue(value).misreadBy.includes("docker-run");
}

/** Key names of an existing .env.example (never its values). undefined: no such file. Null: cannot be read. */
function exampleKeys(project: Project): Set<string> | undefined | null {
  const p = join(project.root, ".env.example");
  try {
    if (!lstatSync(p).isFile()) return null; // a symlink or directory is not used
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
  try {
    return new Set(parseEnvSpecDotEnvFile(stripBom(readFileSync(p)).text).configItems.map((i) => i.key));
  } catch {
    return null;
  }
}

function filesWithExportLines(project: Project, cannotVerify: string[]): string[] {
  const out: string[] = [];
  for (const name of project.valueFiles) {
    try {
      const text = stripBom(readFileSync(resolveAllowedPath(project, name))).text;
      if (/^[ \t]*export[ \t]/m.test(text)) out.push(label(name));
    } catch (e) {
      if (!(e instanceof PathNotAllowedError) && (e as NodeJS.ErrnoException).code === undefined) throw e;
      cannotVerify.push(`${label(name)} could not be read to look for export lines`);
    }
  }
  return sorted(out);
}

export function runCheck(project: Project): CheckReport {
  const r: CheckReport = {
    missingValue: [],
    invalidValue: [],
    undeclaredInCode: [],
    undeclaredInValues: [],
    unusedInSchema: [],
    exampleOutOfDate: false,
    parserSensitive: [],
    secretParserWarnings: 0,
    exportLines: [],
    gitignoreWarnings: [],
    unknownDecorators: [],
    shortSecrets: [],
    valueFileNotes: [],
    cannotVerify: [],
  };

  let items;
  try {
    items = loadSchema(project.schemaPath);
  } catch {
    r.cannotVerify.push("the schema could not be read or parsed"); // fixed text: nothing from the file
    return r;
  }
  const schemaKeys = new Set(items.map((i) => i.key));

  // Code against schema.
  const used = scanCodeForKeys(project.root);
  r.undeclaredInCode = sorted([...used.keys()].filter((k) => !schemaKeys.has(k)));
  r.unusedInSchema = sorted([...schemaKeys].filter((k) => !used.has(k)));

  // A marker giraffe or varlock does not know: the key silently stays sensitive, so say so.
  r.unknownDecorators = sorted(
    items.flatMap((i) => i.unknownDecorators.filter((d) => !ITEM_DECORATORS.has(d)).map((d) => `${i.key} @${printable(d)}`)),
  );

  // .env.example: key names only, compared with the schema's.
  const example = exampleKeys(project);
  if (example === null) r.cannotVerify.push(".env.example could not be read or parsed");
  else if (example !== undefined) {
    r.exampleOutOfDate = example.size !== schemaKeys.size || [...schemaKeys].some((k) => !example.has(k));
  }

  r.gitignoreWarnings = gitignoreWarnings(project);
  r.exportLines = filesWithExportLines(project, r.cannotVerify);

  // Everything below derives from values: all of it or none of it.
  let values: Map<string, string> | undefined;
  const untrusted: string[] = [];
  try {
    values = readValues(project);
  } catch (e) {
    if (!(e instanceof ValueFileError) && !(e instanceof PathNotAllowedError)) throw e;
    untrusted.push(e.message); // a file label and fixed text only
  }
  const { entries, notes } = listEnvWithNotes(project);
  if (values !== undefined) {
    for (const note of notes) {
      if (HIDDEN_NOTE.test(note)) r.valueFileNotes.push(note);
      else untrusted.push(note); // an unreadable file, an undetermined environment: anything unrecognised fails closed
    }
  }
  if (values === undefined || untrusted.length > 0) {
    r.valueFileNotes = [];
    r.cannotVerify.push(...untrusted);
    return r;
  }

  r.missingValue = sorted(entries.filter((e) => !e.undeclared && e.required && e.masked.state === "unset").map((e) => e.key));
  r.invalidValue = sorted(entries.filter((e) => !e.sensitive && e.valid === false).map((e) => e.key));
  r.undeclaredInValues = sorted(entries.filter((e) => e.undeclared).map((e) => e.key));
  r.shortSecrets = sorted(
    entries.filter((e) => e.sensitive && e.masked.lengthRange !== undefined && SHORT_BUCKETS.has(e.masked.lengthRange)).map((e) => e.key),
  );
  r.parserSensitive = sorted(
    entries.filter((e) => !e.sensitive && e.masked.full !== undefined && misreadByDockerRun(e.masked.full)).map((e) => e.key),
  );
  r.secretParserWarnings = entries.filter((e) => {
    if (!e.sensitive || e.masked.state !== "set" || e.managed) return false;
    const v = values.get(e.key); // the key came from listEnvWithNotes; the value never leaves this function
    return v !== undefined && v !== "" && misreadByDockerRun(v);
  }).length;
  return r;
}

export function formatCheck(r: CheckReport): string {
  const lines: string[] = [];
  for (const c of r.cannotVerify) lines.push(`cannot verify: ${c}`);
  for (const k of r.missingValue) lines.push(`missing value: ${k} (required)`);
  for (const k of r.invalidValue) lines.push(`invalid value: ${k}`);
  for (const k of r.undeclaredInCode) lines.push(`used in code, not in .env.schema: ${k}`);
  for (const k of r.unusedInSchema) lines.push(`in .env.schema, never used in code: ${k}`);
  for (const k of r.undeclaredInValues) lines.push(`in a value file, not in .env.schema: ${k}`);
  for (const d of r.unknownDecorators) {
    lines.push(`unknown decorator: ${d} (a misspelled marker: the key is treated as sensitive)`);
  }
  for (const k of r.shortSecrets) lines.push(`short secret: ${k}`);
  if (r.parserSensitive.length > 0) lines.push(...r.parserSensitive.map((k) => `docker run may misread the value of: ${k}`));
  if (r.secretParserWarnings > 0) {
    lines.push(`${r.secretParserWarnings} secret values may be misread by docker run; open giraffe ui to see which`);
  }
  for (const f of r.exportLines) lines.push(`export line in ${f}`);
  for (const n of r.valueFileNotes) lines.push(n.replace(/\.$/, ""));
  if (r.exampleOutOfDate) lines.push(".env.example keys differ from .env.schema");
  for (const w of r.gitignoreWarnings) lines.push(w);

  if (lines.length === 0) return "giraffe check: no problems found";
  const count = `${lines.length} problem${lines.length === 1 ? "" : "s"} found`;
  const header = r.cannotVerify.length > 0 ? `giraffe check: could not complete; ${count}` : `giraffe check: ${count}`;
  return [header, ...lines.map((l) => `- ${l}`), "Run giraffe ui to fix values."].join("\n");
}

/** True when `giraffe check` should exit 1. */
export function hasProblems(r: CheckReport): boolean {
  return formatCheck(r) !== "giraffe check: no problems found";
}
