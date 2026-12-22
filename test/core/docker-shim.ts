// Fake `docker` and `varlock` executables for the Task 16 parity tests: a temp directory of scripts this test controls,
// put on PATH so the security properties are tested on machines without docker. Every call is logged (argv, the NAMES
// of its environment variables, cwd, and for compose the temp Compose file's content and its directory's mode) to a
// log file OUTSIDE the temp directory giraffe creates.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** What one fake subcommand does. `values`/`env`/`json` switch on a small emulation of the real tool. */
export interface Step {
  exit?: number;
  stdout?: string;
  stderr?: string;
}
export interface ShimConfig {
  dockerVersion?: Step;
  composeVersion?: Step;
  /** `values`: emulate compose config for the `${KEY}` / `${KEY+1}` entries of giraffe's temp file ($ printed as $$). */
  composeConfig?: Step & { values?: Record<string, string | null> };
  inspect?: Step;
  /** `docker context inspect --format {{.Endpoints.docker.Host}}`; default: a local unix socket. */
  contextInspect?: Step;
  /** `env`: print these as KEY=value lines (plus an image PATH), like `env` in a container. */
  run?: Step & { env?: Record<string, string> };
  /** `json`: print this object as JSON. */
  varlock?: Step & { json?: unknown };
}
export interface LogEntry {
  name: string;
  argv: string[];
  env: string[];
  cwd: string;
  composeFile?: string;
  composeDir?: string;
  composeDirMode?: number;
}

const SCRIPT = (cfgPath: string, logPath: string) => `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgPath)}, "utf8"));
const argv = process.argv.slice(2);
const name = path.basename(process.argv[1]);
const entry = { name, argv, env: Object.keys(process.env).sort(), cwd: process.cwd() };
const fi = argv.indexOf("-f");
let compose = "";
if (fi >= 0) {
  const f = argv[fi + 1];
  try {
    compose = fs.readFileSync(f, "utf8");
    entry.composeFile = compose;
    entry.composeDir = path.dirname(f);
    entry.composeDirMode = fs.statSync(path.dirname(f)).mode & 0o777;
  } catch {}
}
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + "\\n");
let kind;
if (name === "varlock") kind = "varlock";
else if (argv[0] === "--version") kind = "dockerVersion";
else if (argv[0] === "compose" && argv.includes("version")) kind = "composeVersion";
else if (argv[0] === "compose" && argv.includes("config")) kind = "composeConfig";
else if (argv[0] === "image" && argv[1] === "inspect") kind = "inspect";
else if (argv[0] === "context" && argv[1] === "inspect") kind = "contextInspect";
else if (argv[0] === "run") kind = "run";
else { process.stderr.write("shim: unexpected call\\n"); process.exit(99); }
const step = cfg[kind] || {};
let stdout = step.stdout;
if (stdout === undefined && kind === "composeConfig" && step.values) {
  const environment = {};
  for (const line of compose.split("\\n")) {
    const m = /^\\s*"(\\w+)": "\\$\\{([A-Za-z_][A-Za-z0-9_]*)(\\+1)?\\}"$/.exec(line);
    if (!m) continue;
    const v = Object.prototype.hasOwnProperty.call(step.values, m[2]) ? step.values[m[2]] : null;
    environment[m[1]] = m[3] ? (v === null ? "" : "1") : (v === null ? "" : v.replace(/\\$/g, "$$$$"));
  }
  stdout = JSON.stringify({ name: "giraffe-parity", services: { p: { environment, image: "x" } } });
}
if (stdout === undefined && kind === "run" && step.env) {
  stdout = "PATH=/usr/bin\\nHOSTNAME=abc\\n" + Object.entries(step.env).map(([k, v]) => k + "=" + v + "\\n").join("");
}
if (stdout === undefined && kind === "varlock" && step.json !== undefined) stdout = JSON.stringify(step.json);
if (stdout === undefined && kind === "dockerVersion") stdout = "Docker version 0.0.0-shim\\n";
if (stdout === undefined && kind === "inspect") stdout = "sha256:shim\\n";
if (stdout === undefined && kind === "contextInspect") stdout = "unix:///var/run/docker.sock\\n";
if (stdout) process.stdout.write(stdout);
if (step.stderr) process.stderr.write(step.stderr);
process.exit(step.exit || 0);
`;

export class Shim {
  readonly dir: string;
  readonly logPath: string;
  private readonly cfgPath: string;

  constructor(opts: { docker?: boolean; varlock?: boolean } = {}) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-shim-"));
    const side = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-shimlog-"));
    this.logPath = path.join(side, "log.jsonl");
    this.cfgPath = path.join(side, "cfg.json");
    fs.writeFileSync(this.logPath, "");
    this.configure({});
    for (const name of ["docker", "varlock"] as const) {
      if (opts[name] === false) continue;
      const p = path.join(this.dir, name);
      fs.writeFileSync(p, SCRIPT(this.cfgPath, this.logPath), { mode: 0o755 });
    }
  }

  configure(cfg: ShimConfig): void {
    fs.writeFileSync(this.cfgPath, JSON.stringify(cfg));
  }

  log(): LogEntry[] {
    return fs
      .readFileSync(this.logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LogEntry);
  }

  cleanup(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.rmSync(path.dirname(this.logPath), { recursive: true, force: true });
  }
}
