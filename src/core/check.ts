// Drift report: how the code, the schema, the value files and .env.example disagree.
//
// SECRET-BLIND BY CONSTRUCTION. Every value-derived fact (set or unset, undeclared, valid) comes from
// listEnvWithNotes, which already masks values and withholds token-shaped undeclared names; this module
// never walks the keys of readValues and never re-runs type validation (entry.valid is null for sensitive
// keys). The one use of a raw value, for SENSITIVE keys, is the docker-run misread test, and it yields a
// COUNT only: naming the key would reveal that the secret holds a space, `#`, a quote or `$`.
// FAIL CLOSED: anything that makes a value-derived fact untrustworthy goes to `cannotVerify`, the value
// lists are left empty, and the formatted report never says that all is well.
// DOCKER PARITY (Task 16, `giraffe check --docker` only): observed per-consumer statuses arrive through
// RunCheckOptions.parity (this module never imports docker-parity: the MCP server imports this module). A key is named
// only when it is NON-sensitive and listed; a sensitive, undeclared or withheld key is a count, like secretParserWarnings.

import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnvSpecDotEnvFile } from "@env-spec/parser";
import { gitignoreWarnings } from "./gitignore-sync.js";
import { PathNotAllowedError, readSchemaFile, refusedValueFileNames, resolveAllowedPath, type Project } from "./project.js";
import { encodeValue } from "./quoting.js";
import { scanCodeForKeys } from "./scan.js";
import { ITEM_DECORATORS, isPrintableValueFileDecorator, parseSchema, schemaHeaderIssues, stripBom } from "./schema.js";
import { ValueFileError, caseVariantValueFiles, label, listEnvWithNotes, readValues, secretKeyNames, valueLayerUnknownDecorators } from "./status.js";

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
  /** The schema part of unknownDecorators, structured and RAW (schema text: the MCP shows it verbatim). */
  schemaUnknownDecorators: Array<{ key: string; decorator: string }>;
  /** The value-file part that is shown (short near-misses of a built-in on a listed key), structured and raw. */
  valueFileUnknownDecorators: Array<{ key: string; decorator: string }>;
  /** Schema header problems (decorator names only) that leave defaults at sensitive: misspelled, item-only or detached decorators. */
  headerDecoratorIssues: string[];
  /** Unknown decorators in value files that are not shown (not a short near-miss of a built-in, or on a withheld key): a count, never a name. */
  hiddenUnknownDecorators: number;
  /** Sensitive keys whose value falls in a short length bucket. The KEY only, never a length. */
  shortSecrets: string[];
  /** Count-only notes from the value listing (for example hidden entries with unusual names). */
  valueFileNotes: string[];
  /**
   * How many value files have an unusual name (a letter-case variant such as `.ENV.LOCAL`, or any non-ASCII character):
   * varlock may load one in place of an expected file, so giraffe refuses value writes and reveals while one exists. A
   * count only; the names appear in `cannotVerify` through label(), never raw (a planted name can hold bidi controls).
   */
  oddValueFiles: number;
  /** Checks that could not be completed. Non-empty means no value-derived list can be trusted. */
  cannotVerify: string[];
  /** Only with `giraffe check --docker` (RunCheckOptions.parity): the observed docker parity, value-blind. */
  parity?: ParitySummary;
}

/**
 * Observed docker parity of one value file, as `giraffe check --docker` gets it from src/core/docker-parity.ts.
 * Structural on purpose: this module never imports docker-parity (the MCP server imports this module).
 */
export interface ParityFeed {
  results: ReadonlyArray<{ key: string; varlock: string; compose: string; dockerRun: string; agree: boolean }>;
  /** Fixed-category notes from docker-parity (never consumer output, a value or a key name). */
  notes: readonly string[];
}

export interface ParitySummary {
  /** `KEY: consumer status, ...` for NON-sensitive keys check lists, naming only the consumers that misread it. */
  mismatches: string[];
  /** Sensitive, undeclared or withheld keys some consumer was OBSERVED to misread (`differs`/`missing`): a count only. */
  secretMismatches: number;
  /** Such keys no consumer misread but at least one could not check (`error`: a whole-file failure): a count only. */
  secretUnchecked: number;
  /** Printed, but not problems: what was skipped, or that every consumer agrees. */
  notes: string[];
}

const SHORT_BUCKETS: ReadonlySet<string> = new Set(["<8", "8-15"]);
const HIDDEN_NOTE = /^\d+ undeclared entries with unusual names were hidden\.$/;
const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();
const byKeyThenDecorator = (a: { key: string; decorator: string }, b: { key: string; decorator: string }) =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : a.decorator < b.decorator ? -1 : a.decorator > b.decorator ? 1 : 0;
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

/**
 * True when an item's span (its own comment block, then the key line) starts with `export`. Linear: `\s*` and the
 * comment lines cannot match the same characters, so a failed match never backtracks exponentially.
 */
export function startsWithExport(span: string): boolean {
  return /^\s*(?:#[^\n]*\n\s*)*export\s/.test(span);
}

/** Value files with a genuine `export KEY=v` item. Uses the parser's item offsets, so a line inside a quoted value never counts. */
function filesWithExportLines(project: Project, cannotVerify: string[]): string[] {
  const out: string[] = [];
  for (const name of project.valueFiles) {
    try {
      const text = stripBom(readFileSync(resolveAllowedPath(project, name))).text;
      for (const it of parseEnvSpecDotEnvFile(text).configItems) {
        const loc = (it.data as { _location?: { start?: { offset?: number }; end?: { offset?: number } } })._location;
        const start = loc?.start?.offset;
        const end = loc?.end?.offset;
        if (typeof start !== "number" || typeof end !== "number") throw new Error("no location");
        // An item's span starts at its own comment block (any length), then whitespace, then the key: anchored, so value text never matches.
        if (startsWithExport(text.slice(start, end))) {
          out.push(label(name));
          break;
        }
      }
    } catch {
      cannotVerify.push(`${label(name)} could not be read to look for export lines`);
    }
  }
  return sorted(out);
}

/** `.env*` entries present in the root that listValueFiles refused (outside link, directory, dangling link): fixed text only. */
function refusedValueFiles(project: Project): string[] {
  const names = refusedValueFileNames(project); // shared with schema-edit.ts (fail closed on the same entries)
  if (names === null) return ["the project directory could not be listed, so value files cannot be verified"];
  return names.map((n) => `${label(n)} is not an allowed project file (a link leaving the project, a directory or a broken link), so its values cannot be verified`);
}

/** Options for runCheck. `gitignore: false` skips the synchronous git check (a server runs gitignoreWarningsAsync itself). */
export interface RunCheckOptions {
  gitignore?: boolean;
  /** Observed docker parity to fold into the report (CLI `--docker` only). */
  parity?: ParityFeed;
}

const PARITY_BAD: ReadonlySet<string> = new Set(["differs", "missing", "error"]);
/** What counts as docker run MISREADING a value (an error is a whole-file failure with its own note, not a misread). */
const PARITY_MISREAD: ReadonlySet<string> = new Set(["differs", "missing"]);
const PARITY_CONSUMERS = [
  ["compose", "compose"],
  ["dockerRun", "docker run"],
  ["varlock", "varlock"],
] as const;
export const PARITY_ALL_AGREE = "varlock, compose and docker run read every key the same";
export const PARITY_DROPPED = "docker parity results are not shown because the values cannot be verified";

/** One line per distinct label: the count and the label, never a raw file name. */
function oddValueFileLines(names: string[]): string[] {
  const byLabel = new Map<string, number>();
  for (const n of names) byLabel.set(label(n), (byLabel.get(label(n)) ?? 0) + 1);
  return [...byLabel].sort(([a], [b]) => (a < b ? -1 : 1)).map(
    ([l, n]) =>
      `${n} value file${n === 1 ? "" : "s"} named with unusual letter case or non-ASCII characters (${l}): varlock may load ${n === 1 ? "it" : "one"} in place of an expected file, so values cannot be verified; rename or remove ${n === 1 ? "it" : "them"}`,
  );
}

export function runCheck(project: Project, options: RunCheckOptions = {}): CheckReport {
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
    schemaUnknownDecorators: [],
    valueFileUnknownDecorators: [],
    headerDecoratorIssues: [],
    hiddenUnknownDecorators: 0,
    shortSecrets: [],
    valueFileNotes: [],
    oddValueFiles: 0,
    cannotVerify: [],
  };

  let items: ReturnType<typeof parseSchema>;
  let schemaBytes: Uint8Array;
  try {
    schemaBytes = readSchemaFile(project).bytes; // ONE secure read (Task 14 fix round 2): items and header from these bytes
    items = parseSchema(schemaBytes);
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
  r.schemaUnknownDecorators = items
    .flatMap((i) => i.unknownDecorators.filter((d) => !ITEM_DECORATORS.has(d)).map((d) => ({ key: i.key, decorator: d })))
    .sort(byKeyThenDecorator);
  r.unknownDecorators = sorted(r.schemaUnknownDecorators.map((u) => `${u.key} @${printable(u.decorator)}`));

  try {
    r.headerDecoratorIssues = sorted(schemaHeaderIssues(schemaBytes).map(printable));
  } catch {
    r.cannotVerify.push("the schema header could not be checked");
  }

  // .env.example: key names only, compared with the schema's.
  const example = exampleKeys(project);
  if (example === null) r.cannotVerify.push(".env.example could not be read or parsed");
  else if (example !== undefined) {
    r.exampleOutOfDate = example.size !== schemaKeys.size || [...schemaKeys].some((k) => !example.has(k));
  }

  if (options.gitignore !== false) r.gitignoreWarnings = gitignoreWarnings(project, label); // env-specific file names are never printed
  r.exportLines = filesWithExportLines(project, r.cannotVerify);

  // Everything below derives from values: all of it or none of it.
  let values: Map<string, string> | undefined;
  const untrusted: string[] = refusedValueFiles(project);
  // Odd value-file names (Task 13 blocks writes and reveals on them): counted and labelled, never named.
  try {
    const odd = caseVariantValueFiles(project);
    r.oddValueFiles = odd.length;
    untrusted.push(...oddValueFileLines(odd));
  } catch {
    untrusted.push("value file names could not be checked for unusual letter case");
  }
  try {
    values = readValues(project);
  } catch (e) {
    if (!(e instanceof ValueFileError) && !(e instanceof PathNotAllowedError)) throw e;
    untrusted.push(e.message); // a file label and fixed text only
  }
  const { entries, notes } = listEnvWithNotes(project, schemaBytes); // the same bytes: one schema read per check
  if (values !== undefined) {
    for (const note of notes) {
      if (HIDDEN_NOTE.test(note)) r.valueFileNotes.push(note);
      else untrusted.push(note); // an unreadable file, an undetermined environment: anything unrecognised fails closed
    }
  }
  if (values === undefined || untrusted.length > 0) {
    r.valueFileNotes = [];
    r.cannotVerify.push(...untrusted);
    if (options.parity) r.parity = { mismatches: [], secretMismatches: 0, secretUnchecked: 0, notes: [...options.parity.notes, PARITY_DROPPED] }; // fail closed
    return r;
  }

  // Unknown decorators in applied value files. A value file holds secrets and a decorator name is any identifier,
  // so a pasted token fits: name it only when it is a short near-miss of a built-in item decorator AND its key is
  // one listEnvWithNotes lists. Everything else is counted, never named (neither the decorator nor the key).
  const listed = new Set(entries.map((e) => e.key));
  const fromValues = valueLayerUnknownDecorators(project);
  const shown = (u: { key: string; name: string }) => listed.has(u.key) && isPrintableValueFileDecorator(u.name);
  r.valueFileUnknownDecorators = fromValues.filter(shown).map((u) => ({ key: u.key, decorator: u.name })).sort(byKeyThenDecorator);
  r.unknownDecorators = sorted([...r.unknownDecorators, ...r.valueFileUnknownDecorators.map((u) => `${u.key} @${printable(u.decorator)}`)]);
  r.hiddenUnknownDecorators = fromValues.filter((u) => !shown(u)).length;
  r.missingValue = sorted(entries.filter((e) => !e.undeclared && e.required && e.masked.state === "unset").map((e) => e.key));
  r.invalidValue = sorted(entries.filter((e) => !e.sensitive && e.valid === false).map((e) => e.key));
  r.undeclaredInValues = sorted(entries.filter((e) => e.undeclared).map((e) => e.key));
  r.shortSecrets = sorted(
    entries.filter((e) => e.sensitive && e.masked.lengthRange !== undefined && SHORT_BUCKETS.has(e.masked.lengthRange)).map((e) => e.key),
  );
  r.parserSensitive = sorted(
    entries.filter((e) => !e.sensitive && e.masked.full !== undefined && misreadByDockerRun(e.masked.full)).map((e) => e.key),
  );
  const secretMisread = new Set(
    entries
      .filter((e) => {
        if (!e.sensitive || e.masked.state !== "set" || e.managed) return false;
        const v = values.get(e.key); // the key came from listEnvWithNotes; the value never leaves this function
        return v !== undefined && v !== "" && misreadByDockerRun(v);
      })
      .map((e) => e.key),
  );
  if (options.parity) {
    // Observed parity (Task 16). Only a NON-sensitive key check lists is named; everything else is a count.
    const byKey = new Map(entries.map((e) => [e.key, e]));
    // Sensitive anywhere: the schema, or ANY value file's marker (also files not applied now, such as another
    // environment's file `--file` may name), or undeclared. Such a key is never named.
    const secretAnywhere = new Set(secretKeyNames(project));
    const summary: ParitySummary = { mismatches: [], secretMismatches: 0, secretUnchecked: 0, notes: [...options.parity.notes] };
    const plainDockerRun = new Set(r.parserSensitive);
    for (const p of options.parity.results) {
      const bad = PARITY_CONSUMERS.filter(([field]) => PARITY_BAD.has(p[field])).map(([field, name]) => `${name} ${p[field]}`);
      if (bad.length === 0) continue;
      const e = byKey.get(p.key);
      if (e === undefined || e.sensitive || e.undeclared || secretAnywhere.has(e.key)) {
        // Only an observed misread is a misread; an `error` means "could not be checked" (fix round 1, I2).
        if (PARITY_CONSUMERS.some(([field]) => PARITY_MISREAD.has(p[field]))) summary.secretMismatches++;
        else summary.secretUnchecked++;
        if (e !== undefined && PARITY_MISREAD.has(p.dockerRun)) secretMisread.add(e.key);
        continue;
      }
      summary.mismatches.push(`${e.key}: ${bad.join(", ")}`);
      if (PARITY_MISREAD.has(p.dockerRun)) plainDockerRun.add(e.key);
    }
    summary.mismatches.sort();
    if (options.parity.results.length > 0 && options.parity.results.every((p) => p.agree)) summary.notes.push(PARITY_ALL_AGREE);
    r.parserSensitive = sorted(plainDockerRun);
    r.parity = summary;
  }
  r.secretParserWarnings = secretMisread.size;
  return r;
}

/** The report's problem lines (everything that makes `giraffe check` exit 1). */
function problemLines(r: CheckReport): string[] {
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
  for (const h of r.headerDecoratorIssues) lines.push(`schema header: ${h}; the defaults stay sensitive`);
  if (r.hiddenUnknownDecorators > 0) lines.push(`${r.hiddenUnknownDecorators} unknown decorators in value files (names withheld; the keys are treated as sensitive)`);
  for (const k of r.shortSecrets) lines.push(`short secret: ${k}`);
  if (r.parserSensitive.length > 0) lines.push(...r.parserSensitive.map((k) => `docker run may misread the value of: ${k}`));
  if (r.secretParserWarnings > 0) {
    lines.push(`${r.secretParserWarnings} secret values may be misread by docker run; open giraffe ui to see which`);
  }
  for (const f of r.exportLines) lines.push(`export line in ${f}`);
  for (const n of r.valueFileNotes) lines.push(n.replace(/\.$/, ""));
  if (r.exampleOutOfDate) lines.push(".env.example keys differ from .env.schema");
  for (const w of r.gitignoreWarnings) lines.push(w);
  for (const m of r.parity?.mismatches ?? []) lines.push(`docker parity: ${m}`);
  if ((r.parity?.secretMismatches ?? 0) > 0) {
    lines.push(`${r.parity!.secretMismatches} secret values are misread by varlock, compose or docker run (names withheld)`);
  }
  if ((r.parity?.secretUnchecked ?? 0) > 0) {
    lines.push(`${r.parity!.secretUnchecked} secret values could not be checked by varlock, compose or docker run (names withheld)`);
  }
  return lines;
}

export function formatCheck(r: CheckReport): string {
  const lines = problemLines(r);
  const notes = (r.parity?.notes ?? []).map((n) => `docker parity note: ${n}`);
  let body: string;
  if (lines.length === 0) body = "giraffe check: no problems found";
  else {
    const count = `${lines.length} problem${lines.length === 1 ? "" : "s"} found`;
    const header = r.cannotVerify.length > 0 ? `giraffe check: could not complete; ${count}` : `giraffe check: ${count}`;
    body = [header, ...lines.map((l) => `- ${l}`), "Run giraffe ui to fix values."].join("\n");
  }
  return notes.length === 0 ? body : [body, ...notes].join("\n");
}

/** True when `giraffe check` should exit 1. Parity notes (what was skipped) are not problems. */
export function hasProblems(r: CheckReport): boolean {
  return problemLines(r).length > 0;
}
