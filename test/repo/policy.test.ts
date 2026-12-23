// Task 17: repository policy. These tests read the repository itself (package.json, workflows, community files, docs)
// and pin the project's standing promises: three runtime dependencies, no outbound network calls, SHA-pinned actions with
// read-only default permissions, no `docker pull` in CI, honest docs that carry the limits text, and CLI error text that
// never contains a seeded secret value.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS_DETAILS, LIMITS_STATEMENT } from "../../src/agent/limits.js";
import { runCheckCommand } from "../../src/cli/check.js";
import { runExampleCommand } from "../../src/cli/example.js";
import { type Io, registerCommand, run } from "../../src/cli/index.js";
import { runInitCommand } from "../../src/cli/init.js";
import { runSetCommand } from "../../src/cli/set.js";
import { callsAfterProbe, Shim } from "../core/docker-shim.js";
import { RUNTIME_DEPENDENCIES } from "../support/runtime-deps.js";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel: string) => fs.existsSync(path.join(ROOT, rel));
const pkg = JSON.parse(read("package.json")) as Record<string, any>;

/** Every file under `rel` (recursive), as repo-relative paths with `/`. */
function walk(rel: string): string[] {
  const out: string[] = [];
  for (const d of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
    const r = `${rel}/${d.name}`;
    if (d.isDirectory()) out.push(...walk(r));
    else out.push(r);
  }
  return out.sort();
}

const WORKFLOW_DIR = ".github/workflows";
const workflows = (): string[] => (exists(WORKFLOW_DIR) ? walk(WORKFLOW_DIR).filter((f) => /\.ya?ml$/.test(f)) : []);

/** The lines of a workflow's top-level `key:` block (indented lines after it, comments and blanks dropped). */
function topLevelBlock(text: string, key: string): string[] | null {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => l === `${key}:` || l.startsWith(`${key}: `));
  if (at < 0) return null;
  const out: string[] = [];
  if (lines[at] !== `${key}:`) out.push(lines[at]!.slice(key.length + 1).trim());
  for (const l of lines.slice(at + 1)) {
    if (/^\S/.test(l)) break;
    const t = l.replace(/#.*$/, "").trim();
    if (t) out.push(t);
  }
  return out;
}

/** For each line index, the job (`  name:` under `jobs:`) it belongs to, or null outside jobs. */
function jobOfLine(text: string): (string | null)[] {
  const lines = text.split(/\r?\n/);
  let inJobs = false;
  let job: string | null = null;
  return lines.map((l) => {
    if (/^\S/.test(l)) {
      inJobs = l.startsWith("jobs:");
      job = null;
    } else if (inJobs) {
      const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(l);
      if (m) job = m[1]!;
    }
    return job;
  });
}

describe("dependencies and package metadata", () => {
  it("runtime dependencies are exactly @env-spec/parser, @modelcontextprotocol/sdk, zod", () => {
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...RUNTIME_DEPENDENCIES].sort());
    expect(RUNTIME_DEPENDENCIES).toEqual(["@env-spec/parser", "@modelcontextprotocol/sdk", "zod"]);
    expect(pkg.optionalDependencies ?? {}).toEqual({});
    expect(pkg.peerDependencies ?? {}).toEqual({});
    expect(pkg.bundleDependencies ?? pkg.bundledDependencies ?? []).toEqual([]);
  });

  it("package.json has a repository field and a files whitelist", () => {
    expect(pkg.repository?.type).toBe("git");
    expect(pkg.repository?.url).toMatch(/^git\+https:\/\/github\.com\/[^/]+\/giraffe\.git$/);
    expect(pkg.files).toEqual(["dist", "NOTICE"]);
    expect(pkg.license).toBe("Apache-2.0");
  });

  it("no install-time scripts run (CI installs with --ignore-scripts; none are needed)", () => {
    for (const s of ["preinstall", "install", "postinstall", "prepare"]) expect(pkg.scripts?.[s], s).toBeUndefined();
    expect(pkg.scripts?.lint).toBe("biome lint");
  });
});

describe("no outbound network, no telemetry", () => {
  const sources = walk("src").filter((f) => /\.(ts|js|mjs|cjs)$/.test(f) && !f.endsWith(".d.ts"));
  const BROWSER = "src/ui/public/app.js"; // runs in the user's browser and talks only to the local UI server

  it("no source file outside src/ui/server.ts calls fetch, http.request or https.request", () => {
    expect(sources.length).toBeGreaterThan(10);
    for (const f of sources) {
      if (f === "src/ui/server.ts" || f === BROWSER) continue;
      const text = read(f);
      expect(text, f).not.toMatch(/\bfetch\s*\(/);
      expect(text, f).not.toMatch(/\bhttps?\.(request|get)\s*\(/);
      expect(text, f).not.toMatch(/^import\s+(?!type\b)[^;]*from\s+["'](node:)?(http|https|http2|net|tls|dgram|undici)["']/m);
      expect(text, f).not.toMatch(/require\(\s*["'](node:)?(http|https|http2|net|tls|dgram|undici)["']\s*\)/);
    }
  });

  it("src/ui/server.ts only serves (node:http createServer), never requests", () => {
    const text = read("src/ui/server.ts");
    expect(text).not.toMatch(/\bfetch\s*\(/);
    expect(text).not.toMatch(/\bhttps?\.(request|get)\s*\(|\brequest\s*\(/);
    expect(text).not.toMatch(/^import\s+(?!type\b)[^;]*from\s+["'](node:)?(https|http2|net|tls|dgram|undici)["']/m);
  });

  it("the browser page fetches only relative paths on its own server", () => {
    const text = read(BROWSER);
    expect(text).not.toMatch(/["'`]https?:\/\//);
    for (const m of text.matchAll(/\bfetch\(\s*(["'`])([^"'`]*)\1/g)) expect(m[2]!.startsWith("/api/"), m[0]).toBe(true);
  });
});

describe("community files", () => {
  it("LICENSE is Apache-2.0 and NOTICE exists", () => {
    const license = read("LICENSE");
    expect(license).toContain("Apache License");
    expect(license).toContain("Version 2.0, January 2004");
    expect(license).toContain("TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION");
    expect(read("NOTICE")).toMatch(/giraffe/);
  });

  it("SECURITY.md names a private reporting channel, a 14-day acknowledgement and a 60-day fix target", () => {
    const s = read("SECURITY.md");
    expect(s).toMatch(/private vulnerability reporting/i);
    expect(s).toMatch(/\/security\/advisories\/new/);
    expect(s).toMatch(/14 days/);
    expect(s).toMatch(/60 days/);
    expect(s).toMatch(/medium or higher/i);
    expect(s).toMatch(/supported versions/i);
    expect(s).toMatch(/0\.x/);
    expect(s).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}/i); // no email address
  });

  it("the other community files exist", () => {
    for (const f of ["CODE_OF_CONDUCT.md", "CONTRIBUTING.md", "SUPPORT.md", "CHANGELOG.md", ".changeset/config.json", "docs/threat-model.md"]) expect(exists(f), f).toBe(true);
    expect(read("CODE_OF_CONDUCT.md")).toMatch(/Contributor Covenant/);
    expect(read("CONTRIBUTING.md")).toMatch(/no secret values in tests, logs or fixtures/i);
  });

  it("issue forms and a pull request template with the checklist", () => {
    const bug = read(".github/ISSUE_TEMPLATE/bug_report.yml");
    for (const field of ["giraffe version", "Node", "OS", "agent"]) expect(bug).toMatch(new RegExp(`label: .*${field}`, "i"));
    expect(exists(".github/ISSUE_TEMPLATE/feature_request.yml")).toBe(true);
    const pr = read(".github/pull_request_template.md");
    for (const item of [/- \[ \] .*tests/i, /- \[ \] .*changeset/i, /- \[ \] .*docs/i, /- \[ \] .*no secret/i]) expect(pr).toMatch(item);
  });

  it("dependabot covers npm and GitHub Actions", () => {
    const d = read(".github/dependabot.yml");
    expect(d).toMatch(/package-ecosystem: "?npm"?/);
    expect(d).toMatch(/package-ecosystem: "?github-actions"?/);
  });
});

describe("workflows", () => {
  it("ci.yml and release.yml exist", () => {
    expect(workflows()).toEqual([`${WORKFLOW_DIR}/ci.yml`, `${WORKFLOW_DIR}/release.yml`]);
  });

  it("every uses: line in .github/workflows is pinned to a 40-character commit SHA", () => {
    let n = 0;
    for (const f of workflows()) {
      for (const line of read(f).split(/\r?\n/)) {
        if (!/^\s*(-\s+)?uses:/.test(line)) continue;
        n++;
        expect(line, f).toMatch(/^\s*(-\s+)?uses:\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}\s+#\s+v\d+(\.\d+)*\s*$/);
      }
    }
    expect(n).toBeGreaterThan(0);
  });

  it("every workflow sets top-level permissions to contents: read", () => {
    for (const f of workflows()) expect(topLevelBlock(read(f), "permissions"), f).toEqual(["contents: read"]);
  });

  it("id-token: write appears only in release.yml's publish job", () => {
    for (const f of workflows()) {
      const text = read(f);
      const jobs = jobOfLine(text);
      text.split(/\r?\n/).forEach((l, i) => {
        if (/id-token:\s*write/.test(l.replace(/#.*$/, ""))) expect(`${f}:${jobs[i]}`).toBe(`${WORKFLOW_DIR}/release.yml:publish`);
      });
    }
    expect(read(`${WORKFLOW_DIR}/release.yml`)).toMatch(/id-token:\s*write/);
  });

  it("CI never pulls a docker image", () => {
    for (const f of workflows()) {
      const text = read(f);
      expect(text, f).not.toMatch(/docker\s+(image\s+)?pull/);
      expect(text, f).not.toMatch(/--pull[= ](always|missing)/);
    }
  });

  it("ci.yml runs the matrix, lint, typecheck, tests, gitleaks, CodeQL, dependency review and npm audit", () => {
    const ci = read(`${WORKFLOW_DIR}/ci.yml`);
    for (const s of ["ubuntu-latest", "macos-latest", "npm ci --ignore-scripts", "npm run lint", "npm run typecheck", "npm test", "gitleaks", "github/codeql-action/init@", "github/codeql-action/analyze@", "actions/dependency-review-action@", "npm audit"]) {
      expect(ci, s).toContain(s);
    }
    expect(ci).toMatch(/node(-version)?:\s*\[\s*22\s*,\s*24\s*\]/);
    // Windows is not supported yet (docs/follow-ups.md, "Windows support"): the matrix and the docs change together
    expect(ci).toMatch(/^ {8}os: \[ubuntu-latest, macos-latest\]$/m);
    expect(read("README.md")).toContain("Windows is not supported yet.");
  });

  it("the bench job never blocks, never writes the history from a pull request, and downloads no binary", () => {
    const text = read(`${WORKFLOW_DIR}/ci.yml`);
    const jobs = jobOfLine(text);
    const bench = text.split(/\r?\n/).filter((_, i) => jobs[i] === "bench").join("\n");
    expect(bench).toMatch(/^ {4}continue-on-error: true$/m);
    expect(bench).toMatch(/uses: actions\/cache\/save@\S+ # \S+\n\s+if: github\.event_name == 'push'/);
    expect(bench).not.toMatch(/\bcurl\b|\bwget\b|secrets\./);
  });

  it("release.yml publishes with provenance through trusted publishing (no stored token)", () => {
    const rel = read(`${WORKFLOW_DIR}/release.yml`);
    expect(rel).toContain("npm publish --provenance --access public");
    expect(rel).toContain("changesets/action@");
    expect(rel).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
    expect(rel).toMatch(/branches:\s*\[\s*main\s*\]/);
  });

  it("release.yml's publish job only runs when the owner has set NPM_PUBLISH_ENABLED to true", () => {
    const rel = read(`${WORKFLOW_DIR}/release.yml`);
    const publishJob = rel.split(/^ {2}publish:\s*$/m)[1] ?? "";
    const cond = /^ {4}if: (.+)$/m.exec(publishJob)?.[1] ?? "";
    expect(cond).toContain("needs.version.outputs.has-changesets == 'false'");
    expect(cond).toContain("vars.NPM_PUBLISH_ENABLED == 'true'");
  });
});

describe("naming: an unofficial companion to varlock", () => {
  it('README, package description and CLI --help say "unofficial companion to varlock"; varlock is never a prefix of the package name', async () => {
    expect(read("README.md")).toMatch(/unofficial companion to varlock/i);
    expect(pkg.description).toMatch(/unofficial companion to varlock/i);
    const out: string[] = [];
    const err: string[] = [];
    registerCommand("check", async () => 0);
    const code = await run(["--help"], { out: (s) => out.push(s), err: (s) => err.push(s) });
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/unofficial companion to varlock/i);
    expect(out.join("\n")).toContain("check");
    expect(err).toEqual([]);
    expect(pkg.name).not.toMatch(/^(@[^/]+\/)?varlock/i);
    expect(pkg.name).not.toMatch(/^@varlock\//i);
  });
});

describe("docs carry the limits", () => {
  const readme = () => read("README.md");
  const tm = () => read("docs/threat-model.md");
  const norm = (s: string) => s.replace(/\s+/g, " ");

  it("the README contains the limits statement from Task 15 verbatim", () => {
    expect(norm(readme())).toContain(LIMITS_STATEMENT);
  });

  it("the threat model contains the limits statement and every LIMITS_DETAILS point verbatim", () => {
    expect(norm(tm())).toContain(LIMITS_STATEMENT);
    for (const d of LIMITS_DETAILS) expect(norm(tm())).toContain(norm(d));
  });

  it("the threat model carries every LIMITS_DETAILS point's subject, and both docs carry the binding limits", () => {
    const both = [norm(readme()), norm(tm())];
    const common: RegExp[] = [
      /password manager/i,
      /decline/i,
      /-webkit-text-security: disc/,
      /not verified|unverified|never tested/i,
      /\.env\.schema/,
      /restart/i,
      /shown in full/i,
      /main checkout/i,
      /2\.13/,
      /ssh/i,
      /debug mode/i,
      /exec\(\)/,
      /29\.8\.2/,
      /v5\.5\.0/,
      /not a security boundary/i,
    ];
    for (const doc of both) for (const re of common) expect(doc).toMatch(re);
    const t = norm(tm());
    for (const re of [
      /under 16 characters/,
      /16-31 characters/,
      /up to 64 characters/,
      /under 32 characters/,
      /pasted alone on a line/,
      /@defaultSensitive=false/,
      /only tighten/,
      /JSON-escaped/,
      /NFC\/NFD/,
      /withholds the whole field/i,
      /8 code points/,
      /readValues/,
      /fail(s)? closed/i,
      /autocomplete=off/,
      /<form>/,
      /Zen/,
      /settings\.local\.json/,
      /managed settings/i,
      /sandbox\.filesystem\.disabled/,
      /bare `KEY=`/,
      /missing/,
      /schema text and code paths/i,
    ]) {
      expect(t).toMatch(re);
    }
  });

  it("the README says how to verify a release and gives no install command for the unconfirmed npm name", () => {
    const r = readme();
    expect(r).toContain("npm audit signatures");
    expect(r).not.toMatch(/npm (i|install) (-g )?giraffe\b|npx giraffe\b/);
  });

  it("LIMITS_DETAILS carries the Task 14, 15 and 16 limits", () => {
    const all = norm(LIMITS_DETAILS.join("\n"));
    for (const re of [/\.env\.schema/, /restart/i, /shown in full/i, /main checkout/i, /\.mcp\.json/, /ssh/i, /debug mode/i, /exec\(\)/, /never ran/i]) expect(all).toMatch(re);
  });
});

describe("no error text produced by the CLI contains a seeded secret value", () => {
  const SENTINEL = "s3ntinel_policy_Hq7Rm2_DO_NOT_LEAK";
  let dir: string;
  let shim: Shim | undefined;
  const savedPath = process.env.PATH;
  const savedDocker = { DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT };
  let printed: string[];

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-policy-")));
    delete process.env.DOCKER_HOST;
    delete process.env.DOCKER_CONTEXT;
    printed = [];
    const keep = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
    for (const m of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation(keep);
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    for (const [k, v] of Object.entries(savedDocker)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    shim?.cleanup();
    shim = undefined;
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content, { mode: 0o600 });
  };
  const capture = () => {
    const lines: string[] = [];
    const io: Io = { out: (s) => lines.push(s), err: (s) => lines.push(s) };
    return { io, text: () => [...lines, ...printed].join("\n") };
  };
  const noTerm = { isTTY: false, ask: async () => null };

  it("check, example, init and set on broken projects holding the secret", async () => {
    // `ok`: the command may succeed (exit 0); the secret must still never be printed.
    const cases: Array<{ files: Record<string, string>; ok?: boolean; go: (io: Io) => Promise<number> }> = [
      // duplicate key in a value file
      { files: { ".env.schema": "# @sensitive\nAPI_KEY=\n", ".env": `API_KEY=${SENTINEL}\nAPI_KEY=${SENTINEL}x\n` }, go: (io) => runCheckCommand(dir, [], io) },
      // a value that fails its schema type
      { files: { ".env.schema": "# @defaultSensitive=false\n# ---\n# @type=number\nPORT=\n", ".env": `PORT=${SENTINEL}\n` }, go: (io) => runCheckCommand(dir, [], io) },
      // a secret that fails its schema type
      { files: { ".env.schema": "# @type=number\nAPI_KEY=\n", ".env": `API_KEY=${SENTINEL}\n` }, go: (io) => runCheckCommand(dir, [], io) },
      // an unparsable schema line and a value file with junk around the secret
      { files: { ".env.schema": `API_KEY=\n"unterminated ${SENTINEL}\n`, ".env": `API_KEY="${SENTINEL}\n` }, go: (io) => runCheckCommand(dir, [], io) },
      // bad arguments, with the secret in them
      { files: { ".env.schema": "API_KEY=\n", ".env": `API_KEY=${SENTINEL}\n` }, go: (io) => runCheckCommand(dir, [`--${SENTINEL}`], io) },
      // example refuses a hand-written .env.example
      { files: { ".env.schema": "API_KEY=\n", ".env": `API_KEY=${SENTINEL}\n`, ".env.example": `API_KEY=${SENTINEL}\n` }, go: (io) => runExampleCommand(dir, [], io) },
      // init without a terminal refuses
      { files: { ".env.schema": "API_KEY=\n", ".env": `API_KEY=${SENTINEL}\n` }, go: (io) => runInitCommand(dir, [], io, noTerm) },
      // set without a terminal refuses
      {
        files: { ".env.schema": "API_KEY=\n", ".env": `API_KEY=${SENTINEL}\n` },
        go: (io) => runSetCommand(dir, ["API_KEY"], io, { isTTY: false, readSecret: async () => ({ status: "cancelled" }), readLine: async () => null }),
      },
      // set with a value that fails validation, typed at a terminal
      {
        files: { ".env.schema": "# @type=number\nAPI_KEY=\n", ".env": "API_KEY=1\n" },
        ok: true,
        go: (io) => runSetCommand(dir, ["API_KEY"], io, { isTTY: true, readSecret: async () => ({ status: "value", value: SENTINEL }), readLine: async () => "n" }),
      },
      // set on a duplicate key
      {
        files: { ".env.schema": "API_KEY=\n", ".env": `API_KEY=${SENTINEL}\nAPI_KEY=${SENTINEL}\n` },
        go: (io) => runSetCommand(dir, ["API_KEY"], io, { isTTY: true, readSecret: async () => ({ status: "value", value: `${SENTINEL}2` }), readLine: async () => "y" }),
      },
    ];
    for (const [i, c] of cases.entries()) {
      for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
      write(c.files);
      const { io, text } = capture();
      const code = await c.go(io);
      if (!c.ok) expect(code, `case ${i}`).not.toBe(0);
      expect(text(), `case ${i}`).not.toContain(SENTINEL);
      expect(text(), `case ${i}`).not.toContain(SENTINEL.slice(0, 20));
    }
  });

  for (const varlock of [false, true]) {
    it(`check --docker${varlock ? " --varlock" : ""} with consumers that fail and print the secret`, async () => {
      write({ ".env.schema": "# @sensitive\nAPI_KEY=\n", ".env": `API_KEY=${SENTINEL}\n` });
      shim = new Shim();
      process.env.PATH = shim.dir;
      const noisy = { exit: 1, stdout: `API_KEY=${SENTINEL}\n`, stderr: `line 1: API_KEY=${SENTINEL}\n` };
      shim.configure({ composeConfig: noisy, run: noisy, varlock: noisy, inspect: { stderr: `${SENTINEL}\n` } });
      const { io, text } = capture();
      const code = await runCheckCommand(dir, ["--docker", "--image", "local/img:1", ...(varlock ? ["--varlock"] : [])], io);
      expect(code).not.toBe(0);
      expect(shim.log().some((e) => e.name === "varlock")).toBe(varlock);
      expect(shim.log().some((e) => e.argv[0] === "run")).toBe(true); // the consumers really ran
      for (const e of callsAfterProbe(shim.log())) expect(e.host, e.argv.join(" ")).toBe(shim.probedHost()); // on the probed endpoint
      expect(text()).not.toContain(SENTINEL);
    });

    it(`check --docker${varlock ? " --varlock" : ""} refusing a linked value file`, async () => {
      write({ ".env.schema": "# @sensitive\nAPI_KEY=\n", "real.txt": `API_KEY=${SENTINEL}\n` });
      fs.symlinkSync(path.join(dir, "real.txt"), path.join(dir, ".env"));
      shim = new Shim();
      process.env.PATH = shim.dir;
      const { io, text } = capture();
      const code = await runCheckCommand(dir, ["--docker", "--image", "local/img:1", ...(varlock ? ["--varlock"] : [])], io);
      expect(code).not.toBe(0);
      expect(shim.log().some((e) => e.name === "varlock" || e.argv[0] === "run")).toBe(false); // refused before any consumer
      expect(text()).not.toContain(SENTINEL);
    });

    it(`check --docker${varlock ? " --varlock" : ""} with consumers that succeed and read the secret differently`, async () => {
      write({ ".env.schema": "# @sensitive\nAPI_KEY=\n", ".env": `API_KEY=${SENTINEL}\n` });
      shim = new Shim();
      process.env.PATH = shim.dir;
      shim.configure({ composeConfig: { values: { API_KEY: `${SENTINEL}!` } }, run: { env: { API_KEY: `'${SENTINEL}'` } }, varlock: { json: { API_KEY: `${SENTINEL}?` } } });
      const { io, text } = capture();
      const code = await runCheckCommand(dir, ["--docker", "--image", "local/img:1", ...(varlock ? ["--varlock"] : [])], io);
      expect(code).not.toBe(0);
      expect(text()).toMatch(/docker/i);
      expect(text()).not.toContain(SENTINEL);
    });
  }
});
