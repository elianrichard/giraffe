// Docker parity (Task 16): how varlock, docker compose (`--env-file` + `${KEY}` interpolation) and `docker run --env-file`
// each read ONE value file, judged against giraffe's own parse of that file (@env-spec/parser, varlock's parser).
//
// VALUE-BLIND. Every consumer's parsed value is value-derived, so a result carries a per-consumer STATUS only
// (`same | differs | missing | error | unavailable`): the values are compared in memory and dropped (no last-4, no
// length, no hash, no diff). A consumer's stdout and stderr never leave this module: `docker run --env-file` and
// `docker compose config` echo the offending `KEY=value` line in their errors, and Node's own error for a failed child
// quotes its stderr, so every failure maps to a FIXED category note and the error object is never kept, wrapped,
// rethrown or printed. JSON.parse errors quote their input, so they are dropped the same way.
//
// CLI ONLY: nothing under src/mcp or src/ui reaches this module (test/core/docker-parity-graph.test.ts); the
// `giraffe check --docker` command loads it with import().
//
// Safety of each consumer run:
//  - every child gets `execFile` argument arrays (never a shell), a timeout, a bounded maxBuffer, stdin ignored and
//    stdout/stderr PIPED (never inherited: an inherited stderr would print docker's error, value included, to the
//    terminal), and a minimal environment (PATH, HOME, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG). The minimal
//    environment also matters for the result: compose's `${KEY}` interpolation prefers the process environment over
//    `--env-file`.
//  - LOCAL DAEMON ONLY (fix round 1, I1): `docker run --env-file` reads the file client-side and sends every value as
//    `Env` in the container-create request to whatever endpoint the CLI uses (DOCKER_HOST, DOCKER_CONTEXT, or the
//    `currentContext` of ~/.docker/config.json). Before any compose or docker call that could reach a daemon, the
//    active endpoint is probed under the same minimal environment (`docker context inspect`, which reflects
//    DOCKER_HOST and DOCKER_CONTEXT); anything but `unix://` or a pipe on this machine (`npipe:////./pipe/<name>`), or a
//    failed probe, skips compose and docker run with a fixed note (the endpoint text is never echoed).
//  - PINNED (final review B3): every docker call after the probe gets `-H <probed host>` first, so a context switched
//    between the probe and `docker run` cannot send the values elsewhere. `-H` overrides DOCKER_CONTEXT, DOCKER_HOST and
//    the config file's currentContext, for the compose plugin too (checked with the docker 29.8.2 CLI on macOS).
//  - `docker compose config` runs only on the temp Compose file giraffe writes (it holds only `${KEY}` references
//    under generated names), in a fresh 0700 directory removed in `finally`. A user's compose file is never read.
//  - `docker run` uses `--rm --pull never --network none --log-driver none` (plus a read-only, capability-free container) and only an
//    image the user names, which must already be local (checked first with `docker image inspect`). Never a default
//    image, never a pull.
//  - the value file is read only through readRegularNoFollow, and its path is passed to docker unchanged (never
//    copied). Odd value-file names, links and refused entries are refused before anything runs, as Task 13 does.
//  - varlock is OPT-IN (fix round 1, I3: `varlock load` executes the project's schema functions, exec() and plugins,
//    and may contact secret backends): it runs as `varlock load --format json` only with `varlock: true` and only when
//    a `varlock` binary is on PATH (never npx: no network).

import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvSpecDotEnvFile } from "@env-spec/parser";
import { staticText } from "./parse-compare.js";
import { refusedValueFileNames, resolveAllowedPath, symlinkedValueFiles, type Project } from "./project.js";
import { stripBom } from "./schema.js";
import { readRegularNoFollow } from "./secure-read.js";
import { caseVariantValueFiles, valueLayerReport } from "./status.js";

export type ParityStatus = "same" | "differs" | "missing" | "error" | "unavailable";

export interface ParityResult {
  key: string;
  varlock: ParityStatus;
  compose: ParityStatus;
  dockerRun: ParityStatus;
  /** True only when all three consumers read the key exactly as giraffe does. `unavailable` never counts as agreement. */
  agree: boolean;
}

export interface ParityOptions {
  /** A LOCAL image with an `env` command, supplied by the user. Without it docker run is not checked. Never pulled. */
  image?: string;
  /** Run `varlock load` (it executes the project's schema functions). Off unless the user passes --varlock. */
  varlock?: boolean;
}

export interface ParityReport {
  results: ParityResult[];
  /** Fixed-category notes (what was skipped or failed, counts only). Never consumer output, a value or a key name. */
  notes: string[];
}

/** Every note text. Fixed strings, or a count and fixed text. */
export const PARITY_NOTES = {
  noDocker: "docker is not installed (or not on PATH): compose and docker run were not checked",
  noCompose: "docker compose is not available: compose was not checked",
  noImage: "no --image was given: docker run was not checked (giraffe never picks or pulls an image)",
  imageNotLocal: "the image is not available locally, or docker is not running: docker run was not checked (giraffe never pulls an image)",
  noVarlock: "varlock is not installed: varlock was not checked",
  varlockNotRequested: "varlock check not run (pass --varlock; it executes the project's schema functions)",
  endpointNotLocal: "the docker endpoint is not a local socket, or could not be confirmed as one (a remote context or DOCKER_HOST): compose and docker run were not checked, because docker run would send the file's values to that host",
  runDisclosure: "docker run handed the file's values to the LOCAL docker daemon (a daemon in debug mode may log them)",
  composeFailed: "docker compose could not read the value file (or failed or timed out); its output is not shown because it can contain values",
  runFailed: "docker run could not read the value file (an export line, a malformed line, an image without env, or a failure or timeout); its output is not shown because it can contain values",
  varlockFailed: "varlock load failed (or timed out, or printed something giraffe does not understand); its output is not shown because it can contain values",
  varlockLayers: "varlock loads the whole project; a key another value file overrides, or a file varlock does not load, is not compared for varlock",
  computed: (n: number) => `${n} keys hold computed values (functions or references) and were not compared`,
  shadowed: (n: number) => `${n} keys share a name with a variable docker itself needs (PATH, HOME, DOCKER_*): compose could not check them`,
  uninterpolatable: (n: number) => `${n} keys have names compose cannot interpolate: compose did not check them`,
} as const;

/** A refusal before anything ran. Fixed text: never a file name, a path or file content. */
export class ParityRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParityRefusedError";
    this.stack = `${this.name}: ${this.message}`;
  }
}

const REFUSE = {
  unsafeEntries: "a value file in this project is a link, unreadable, or has an unusual name, so giraffe will not run parity checks",
  notAllowed: "that is not one of this project's value files",
  unreadable: "the value file is a link, has more than one hard link, or cannot be read",
  unparsable: "the value file could not be parsed",
  image: "the image must be a local image reference (letters, digits and . _ - / : @, not starting with -)",
} as const;

const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A docker image reference: name[:tag][@digest]. Never starts with `-` (it would be read as an option).
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/;
// No DOCKER_CERT_PATH / DOCKER_TLS_VERIFY: those exist only for a TLS (remote) daemon, which is never used.
const ENV_ALLOWLIST = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"] as const;
// A unix socket, or a named pipe on THIS machine: `npipe:////server/pipe/x` is a UNC path to another host. The pipe name
// is one segment: Windows resolves `..` in `\\.\pipe\..\UNC\server\...`, which would leave this machine again.
const LOCAL_ENDPOINT = /^(?:unix:\/\/[^\s]+|npipe:\/\/\/\/\.\/pipe\/[^\s/\\]+)$/;
const MAX_BUFFER = 4 * 1024 * 1024;
const TIMEOUT = { probe: 15_000, compose: 60_000, run: 120_000, varlock: 60_000 } as const;

function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ENV_ALLOWLIST) {
    const v = process.env[name];
    if (v !== undefined) env[name] = v;
  }
  return env;
}

type Outcome = { ok: true; stdout: string } | { ok: false; absent: boolean };

/**
 * Run one consumer. Only `stdout` of a SUCCESSFUL run is returned, for in-memory parsing. A failure yields only
 * "absent" (the binary is not on PATH) or "failed": the error object (whose message quotes stderr) is dropped here.
 */
function runTool(cmd: string, args: string[], cwd: string, timeout: number): Outcome {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      env: minimalEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout.toString("utf8") };
  } catch (e) {
    return { ok: false, absent: (e as { code?: unknown }).code === "ENOENT" };
  }
}

/** A docker call pinned to the endpoint the probe approved. Every docker call after the probe goes through here. */
const runDocker = (host: string, args: string[], cwd: string, timeout: number): Outcome => runTool("docker", ["-H", host, ...args], cwd, timeout);

/** Parse JSON without letting the error (which quotes the input) escape. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** Refuse, before anything runs, exactly where Task 13 refuses value writes (links, refused entries, odd names). */
function assertSafeEntries(project: Project): void {
  let odd: string[];
  try {
    odd = caseVariantValueFiles(project);
  } catch {
    throw new ParityRefusedError(REFUSE.unsafeEntries);
  }
  const refused = refusedValueFileNames(project);
  if (symlinkedValueFiles(project).length > 0 || refused === null || refused.length > 0 || odd.length > 0) {
    throw new ParityRefusedError(REFUSE.unsafeEntries);
  }
}

/** giraffe's own reading: key -> static text, or null for a computed value. Later lines win, as in every consumer. */
function baselineOf(bytes: Buffer): Map<string, string | null> {
  let items: ReturnType<typeof parseEnvSpecDotEnvFile>["configItems"];
  try {
    items = parseEnvSpecDotEnvFile(stripBom(bytes).text).configItems;
  } catch {
    throw new ParityRefusedError(REFUSE.unparsable);
  }
  const out = new Map<string, string | null>();
  for (const it of items) {
    out.delete(it.key); // keep file order of the LAST definition
    out.set(it.key, staticText(it.value));
  }
  return out;
}

const compare = (seen: string | undefined, want: string): ParityStatus => (seen === undefined ? "missing" : seen === want ? "same" : "differs");

/** compose: `${KEY}` under a generated name, and `${KEY+1}` to tell set-but-empty from unset. */
function composeStatuses(host: string, valuePath: string, keys: string[], baseline: Map<string, string | null>, notes: string[]): Map<string, ParityStatus> {
  const out = new Map<string, ParityStatus>();
  const shadow = new Set(Object.keys(minimalEnv()));
  const checkable: string[] = [];
  let shadowed = 0;
  let badName = 0;
  for (const k of keys) {
    if (baseline.get(k) === null) continue;
    if (!KEY_NAME.test(k)) {
      badName++;
      out.set(k, "unavailable");
    } else if (shadow.has(k)) {
      shadowed++;
      out.set(k, "unavailable");
    } else checkable.push(k);
  }
  if (shadowed > 0) notes.push(PARITY_NOTES.shadowed(shadowed));
  if (badName > 0) notes.push(PARITY_NOTES.uninterpolatable(badName));
  if (checkable.length === 0) return out;

  const tmp = mkdtempSync(join(tmpdir(), "giraffe-parity-"));
  try {
    chmodSync(tmp, 0o700);
    const file = join(tmp, "compose.yaml");
    const lines = ["services:", "  p:", "    image: giraffe-parity-unused", "    environment:"];
    checkable.forEach((k, i) => {
      lines.push(`      "G${i}": "\${${k}}"`, `      "S${i}": "\${${k}+1}"`);
    });
    writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
    const r = runDocker(host, ["compose", "-p", "giraffe-parity", "-f", file, "--project-directory", tmp, "--env-file", valuePath, "config", "--format", "json"], tmp, TIMEOUT.compose);
    const doc = r.ok ? parseJson(r.stdout) : undefined;
    const services = isRecord(doc) ? doc.services : undefined;
    const svc = isRecord(services) ? services.p : undefined;
    const env = isRecord(svc) ? svc.environment : undefined;
    if (!isRecord(env)) {
      notes.push(PARITY_NOTES.composeFailed);
      for (const k of checkable) out.set(k, "error");
      return out;
    }
    // biome-ignore lint/suspicious/useIterableCallbackReturn: `return void ...` is an early exit; the callback returns undefined.
    checkable.forEach((k, i) => {
      const v = env[`G${i}`];
      const set = env[`S${i}`];
      if (set !== "1" && set !== "" && set !== null && set !== undefined) return void out.set(k, "error");
      if (set !== "1") return void out.set(k, "missing");
      if (typeof v !== "string") return void out.set(k, "error");
      out.set(k, compare(v.replaceAll("$$", "$"), baseline.get(k)!)); // compose prints a literal $ as $$
    });
    return out;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** docker run: `env` as the entrypoint of the user's local image, reading the file with --env-file. */
function dockerRunStatuses(host: string, valuePath: string, image: string, keys: string[], baseline: Map<string, string | null>, notes: string[], cwd: string): Map<string, ParityStatus> | null {
  const inspect = runDocker(host, ["image", "inspect", "--format", "{{.Id}}", "--", image], cwd, TIMEOUT.probe);
  if (!inspect.ok) {
    notes.push(PARITY_NOTES.imageNotLocal);
    return null;
  }
  const args = [
    "run", "--rm", "--pull", "never", "--network", "none",
    // `env` prints every value to the container's stdout: no log driver may keep or ship it (attach still works).
    "--log-driver", "none",
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--entrypoint", "env", "--env-file", valuePath, "--", image,
  ];
  notes.push(PARITY_NOTES.runDisclosure);
  const r = runDocker(host, args, cwd, TIMEOUT.run);
  const out = new Map<string, ParityStatus>();
  if (!r.ok) {
    notes.push(PARITY_NOTES.runFailed);
    for (const k of keys) if (baseline.get(k) !== null) out.set(k, "error");
    return out;
  }
  const seen = new Map<string, string>();
  for (const line of r.stdout.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0 && !seen.has(line.slice(0, eq))) seen.set(line.slice(0, eq), line.slice(eq + 1));
  }
  for (const k of keys) {
    const want = baseline.get(k);
    if (want !== null && want !== undefined) out.set(k, compare(seen.get(k), want));
  }
  return out;
}

/**
 * The endpoint the docker CLI would use under the minimal environment, or null unless it is a local socket. `docker
 * context inspect` with no name inspects the CURRENT context, which reflects DOCKER_HOST and DOCKER_CONTEXT. Fails closed.
 * The caller pins every later call to it (runDocker); it is never printed.
 */
function localEndpoint(cwd: string): string | null {
  const r = runTool("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], cwd, TIMEOUT.probe);
  if (!r.ok) return null;
  const host = r.stdout.trim();
  if (!LOCAL_ENDPOINT.test(host)) return null;
  const env = process.env.DOCKER_HOST; // belt and braces: the CLI would use this one
  return env === undefined || env === "" || LOCAL_ENDPOINT.test(env) ? host : null;
}

/** Whether the docker endpoint is a local socket. Exported so the real-docker tests gate on exactly this check. */
export const endpointIsLocal = (cwd: string): boolean => localEndpoint(cwd) !== null;

/** Keys of value files varlock applies AFTER this one (they override it), read the same secure way. Null: unknown. */
function overriddenKeys(project: Project, valueFile: string): Set<string> | null {
  try {
    const applied = valueLayerReport(project).applied;
    const at = applied.indexOf(valueFile);
    if (at < 0) return null; // varlock does not load this file in the current environment
    const out = new Set<string>();
    for (const later of applied.slice(at + 1)) {
      const bytes = readRegularNoFollow(resolveAllowedPath(project, later)).bytes;
      for (const it of parseEnvSpecDotEnvFile(stripBom(bytes).text).configItems) out.add(it.key);
    }
    return out;
  } catch {
    return null;
  }
}

function varlockStatuses(project: Project, valueFile: string, keys: string[], baseline: Map<string, string | null>, notes: string[]): Map<string, ParityStatus> {
  const out = new Map<string, ParityStatus>();
  const r = runTool("varlock", ["load", "--format", "json"], project.root, TIMEOUT.varlock);
  if (!r.ok) {
    notes.push(r.absent ? PARITY_NOTES.noVarlock : PARITY_NOTES.varlockFailed);
    if (!r.absent) for (const k of keys) if (baseline.get(k) !== null) out.set(k, "error");
    return out;
  }
  const doc = parseJson(r.stdout);
  if (!isRecord(doc)) {
    notes.push(PARITY_NOTES.varlockFailed);
    for (const k of keys) if (baseline.get(k) !== null) out.set(k, "error");
    return out;
  }
  const overridden = overriddenKeys(project, valueFile);
  let skipped = false;
  for (const k of keys) {
    const want = baseline.get(k);
    if (want === null || want === undefined) continue;
    if (overridden === null || overridden.has(k)) {
      skipped = true;
      continue; // stays unavailable: varlock's value for k does not come from this file
    }
    const v = Object.hasOwn(doc, k) ? doc[k] : undefined;
    if (v === undefined || v === null) out.set(k, "missing");
    else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out.set(k, String(v) === want ? "same" : "differs");
    else out.set(k, "error");
  }
  if (skipped) notes.push(PARITY_NOTES.varlockLayers);
  return out;
}

/**
 * Parity of one value file across varlock, compose and docker run, with the notes on what was skipped. Throws only
 * ParityRefusedError (fixed text), before any consumer runs.
 */
export function runParityReport(project: Project, valueFile: string, options: ParityOptions = {}): ParityReport {
  const { image } = options;
  if (image !== undefined && !IMAGE_REF.test(image)) throw new ParityRefusedError(REFUSE.image);
  assertSafeEntries(project);
  let valuePath: string;
  try {
    valuePath = resolveAllowedPath(project, valueFile);
  } catch {
    throw new ParityRefusedError(REFUSE.notAllowed);
  }
  if (valuePath === project.schemaPath) throw new ParityRefusedError(REFUSE.notAllowed);
  let bytes: Buffer;
  try {
    bytes = readRegularNoFollow(valuePath).bytes;
  } catch {
    throw new ParityRefusedError(REFUSE.unreadable);
  }
  const baseline = baselineOf(bytes);
  const keys = [...baseline.keys()];
  const notes: string[] = [];

  let compose = new Map<string, ParityStatus>();
  let run: Map<string, ParityStatus> | null = null;
  const docker = runTool("docker", ["--version"], project.root, TIMEOUT.probe);
  const host = !docker.ok && docker.absent ? undefined : localEndpoint(project.root);
  if (host === undefined) notes.push(PARITY_NOTES.noDocker);
  else if (host === null) notes.push(PARITY_NOTES.endpointNotLocal);
  else {
    if (runDocker(host, ["compose", "version"], project.root, TIMEOUT.probe).ok) compose = composeStatuses(host, valuePath, keys, baseline, notes);
    else notes.push(PARITY_NOTES.noCompose);
    if (image === undefined) notes.push(PARITY_NOTES.noImage);
    else run = dockerRunStatuses(host, valuePath, image, keys, baseline, notes, project.root);
  }
  let varlock = new Map<string, ParityStatus>();
  if (options.varlock === true) varlock = varlockStatuses(project, valueFile, keys, baseline, notes);
  else notes.push(PARITY_NOTES.varlockNotRequested);

  const computed = keys.filter((k) => baseline.get(k) === null).length;
  if (computed > 0) notes.push(PARITY_NOTES.computed(computed));

  const results = keys.map((key): ParityResult => {
    const r: ParityResult = {
      key,
      varlock: varlock.get(key) ?? "unavailable",
      compose: compose.get(key) ?? "unavailable",
      dockerRun: run?.get(key) ?? "unavailable",
      agree: false,
    };
    r.agree = r.varlock === "same" && r.compose === "same" && r.dockerRun === "same";
    return r;
  });
  return { results, notes: [...new Set(notes)] };
}

/** Per-key parity statuses of one value file (see runParityReport for the notes). */
export function runParity(project: Project, valueFile: string, options: ParityOptions = {}): ParityResult[] {
  return runParityReport(project, valueFile, options).results;
}
