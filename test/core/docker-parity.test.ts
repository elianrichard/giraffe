// Task 16: Docker parity, value-blind. Two layers:
//  1. A fake `docker` / `varlock` on PATH (test/core/docker-shim.ts) proves the security properties on any machine:
//     statuses only, fixed-category notes, no consumer output reaching the result / errors / console, the exact argv
//     (`--pull never --network none --rm`), a minimal environment, a 0700 temp dir removed afterwards, and refusals
//     that happen before any process is started.
//  2. The real docker (skipped, with the reason, when docker, compose or a local image is missing) pins the spike results.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PARITY_NOTES, ParityRefusedError, endpointIsLocal, runParity, runParityReport, type ParityResult } from "../../src/core/docker-parity.js";
import { findProject, type Project } from "../../src/core/project.js";
import { encodeValue } from "../../src/core/quoting.js";
import { callsAfterProbe, callsAfterProbeOfEachRun, Shim } from "./docker-shim.js";

const SENTINEL = "s3ntinel_Zq9vX2_DO_NOT_LEAK";

let dir: string;
let shim: Shim | undefined;
const savedPath = process.env.PATH;
// The shim tests are hermetic: a DOCKER_HOST / DOCKER_CONTEXT from the developer's shell (or CI) must not change them.
const savedDockerEnv = { DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT };

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-parity-proj-")));
  delete process.env.DOCKER_HOST;
  delete process.env.DOCKER_CONTEXT;
});
afterEach(() => {
  process.env.PATH = savedPath;
  for (const [k, v] of Object.entries(savedDockerEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.GIRAFFE_PARITY_CANARY;
  // B3: in EVERY shim test that probed an endpoint, every docker call after the probe carries the probed host
  const log = shim?.log() ?? [];
  const probed = shim?.probedHost();
  shim?.cleanup();
  shim = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  if (log.some((e) => e.argv[0] === "context")) for (const e of callsAfterProbeOfEachRun(log)) expect(e.host, `not pinned: ${e.argv.join(" ")}`).toBe(probed);
});

function project(files: Record<string, string>): Project {
  if (!(".env.schema" in files)) fs.writeFileSync(path.join(dir, ".env.schema"), "# @defaultSensitive=false\n# ---\n");
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return findProject(dir);
}

function useShim(opts: { docker?: boolean; varlock?: boolean } = {}): Shim {
  shim = new Shim(opts);
  process.env.PATH = shim.dir; // nothing else: a real docker must never be reached from these tests
  return shim;
}

/** Captures everything written to the console or to process.stdout/stderr while `fn` runs. */
function captureConsole<T>(fn: () => T): { value: T | undefined; error: unknown; printed: string } {
  const chunks: string[] = [];
  const keep = (...a: unknown[]) => void chunks.push(a.map(String).join(" "));
  for (const m of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation(keep);
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => (chunks.push(String(c)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => (chunks.push(String(c)), true));
  let value: T | undefined;
  let error: unknown;
  try {
    value = fn();
  } catch (e) {
    error = e;
  }
  vi.restoreAllMocks();
  return { value, error, printed: chunks.join("\n") };
}

const errorText = (e: unknown): string => {
  if (e === undefined) return "";
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur; i++) {
    const x = cur as { message?: unknown; stack?: unknown; cause?: unknown };
    parts.push(String(x.message), String(x.stack), JSON.stringify(cur, Object.getOwnPropertyNames(cur as object)));
    cur = x.cause;
  }
  return parts.join("\n");
};

const all = (r: ParityResult) => [r.varlock, r.compose, r.dockerRun];

// ---------------------------------------------------------------------------------------------------
describe("runParity with a fake docker on PATH", () => {
  it("plain value agrees across all three", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { A: "hello" } }, run: { env: { A: "hello" } }, varlock: { json: { A: "hello" } } });
    const p = project({ ".env": "A=hello\n" });
    expect(runParity(p, ".env", { image: "local/image:1", varlock: true })).toEqual([{ key: "A", varlock: "same", compose: "same", dockerRun: "same", agree: true }]);
  });

  it("each result has exactly key, the three statuses and agree, and no consumer's value", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { A: `x${SENTINEL}` } }, run: { env: { A: `y${SENTINEL}` } }, varlock: { json: { A: `z${SENTINEL}` } } });
    const p = project({ ".env": `A=${SENTINEL}\n` });
    const { results, notes } = runParityReport(p, ".env", { image: "local/image:1", varlock: true });
    expect(results).toEqual([{ key: "A", varlock: "differs", compose: "differs", dockerRun: "differs", agree: false }]);
    for (const r of results) expect(Object.keys(r).sort()).toEqual(["agree", "compose", "dockerRun", "key", "varlock"]);
    expect(JSON.stringify({ results, notes })).not.toContain(SENTINEL);
  });

  it("'pa ss # $HOME \"q\"' single-quoted: compose (which prints $ as $$) reads it, docker run keeps the quotes", () => {
    const v = 'pa ss # $HOME "q"';
    const s = useShim();
    s.configure({ composeConfig: { values: { A: v } }, run: { env: { A: `'${v}'` } }, varlock: { json: { A: v } } });
    const p = project({ ".env": `A='${v}'\n` });
    expect(runParity(p, ".env", { image: "img", varlock: true })).toEqual([{ key: "A", varlock: "same", compose: "same", dockerRun: "differs", agree: false }]);
  });

  it("a key a consumer does not see is missing", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } }, varlock: { json: { A: "1" } } });
    const p = project({ ".env": "A=1\nB=2\n" });
    const b = runParity(p, ".env", { image: "img", varlock: true }).find((r) => r.key === "B");
    expect(b).toEqual({ key: "B", varlock: "missing", compose: "missing", dockerRun: "missing", agree: false });
  });

  it("an empty value is set, not missing", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { A: "" } }, run: { env: { A: "" } }, varlock: { json: { A: "" } } });
    const p = project({ ".env": "A=\n" });
    expect(runParity(p, ".env", { image: "img", varlock: true })).toEqual([{ key: "A", varlock: "same", compose: "same", dockerRun: "same", agree: true }]);
  });

  it("docker run gets --rm --pull never --network none, the value file path unchanged, the image after --, and env as the entrypoint", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } } });
    const p = project({ ".env": "A=1\n" });
    runParity(p, ".env", { image: "local/image:1", varlock: true });
    const runs = s.log().filter((e) => e.name === "docker" && e.argv[0] === "run");
    expect(runs).toHaveLength(1);
    const argv = runs[0]!.argv;
    const pair = (flag: string, value: string) => argv.some((a, i) => a === flag && argv[i + 1] === value);
    expect(argv).toContain("--rm");
    expect(pair("--pull", "never")).toBe(true);
    expect(pair("--network", "none")).toBe(true);
    expect(pair("--log-driver", "none")).toBe(true); // env prints every value: no daemon log may keep or ship it
    expect(pair("--entrypoint", "env")).toBe(true);
    expect(pair("--env-file", path.join(dir, ".env"))).toBe(true);
    expect(argv.slice(-2)).toEqual(["--", "local/image:1"]);
    // never a pull, never an image other than the user's
    for (const e of s.log()) expect(e.argv).not.toContain("pull");
    for (const e of s.log().filter((x) => x.name === "docker" && x.argv[0] === "image")) expect(e.argv.slice(-2)).toEqual(["--", "local/image:1"]);
  });

  it("compose config runs only on giraffe's own temp Compose file, which holds only ${KEY} references, in a 0700 directory removed afterwards", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { A: SENTINEL, B_2: "x" } } });
    const p = project({ ".env": `A=${SENTINEL}\nB_2=x\n` });
    runParity(p, ".env", { image: "img", varlock: true });
    const calls = s.log().filter((e) => e.argv.includes("config"));
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    const pair = (flag: string, value: string) => c.argv.some((a, i) => a === flag && c.argv[i + 1] === value);
    expect(pair("--env-file", path.join(dir, ".env"))).toBe(true);
    expect(c.composeDirMode).toBe(0o700);
    expect(c.composeDir!.startsWith(dir)).toBe(false); // never inside the project, never a user's compose file
    expect(pair("-f", path.join(c.composeDir!, "compose.yaml"))).toBe(true);
    expect(pair("--project-directory", c.composeDir!)).toBe(true);
    expect(c.composeFile).not.toContain(SENTINEL);
    const refs = [...c.composeFile!.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]);
    expect(refs.sort()).toEqual(["A", "A+1", "B_2", "B_2+1"]);
    expect(c.composeFile!.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*(\+1)?\}/g, "")).not.toMatch(/\$/);
    expect(fs.existsSync(c.composeDir!)).toBe(false);
  });

  it("the temp directory is removed even when a consumer fails", () => {
    const s = useShim();
    s.configure({ composeConfig: { exit: 1, stderr: "boom" }, run: { exit: 125 } });
    const p = project({ ".env": "A=1\n" });
    runParity(p, ".env", { image: "img", varlock: true });
    const c = s.log().find((e) => e.argv.includes("config"))!;
    expect(fs.existsSync(c.composeDir!)).toBe(false);
  });

  it("children get a minimal environment (no canary from the parent)", () => {
    process.env.GIRAFFE_PARITY_CANARY = SENTINEL;
    process.env.DOCKER_CERT_PATH = "/x";
    process.env.DOCKER_TLS_VERIFY = "1";
    const s = useShim();
    s.configure({ composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } }, varlock: { json: { A: "1" } } });
    const p = project({ ".env": "A=1\n" });
    runParity(p, ".env", { image: "img", varlock: true });
    // __CF_USER_TEXT_ENCODING: macOS adds it to every process itself
    const allowed = new Set(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "__CF_USER_TEXT_ENCODING"]);
    expect(s.log().length).toBeGreaterThan(3);
    for (const e of s.log()) for (const n of e.env) expect(allowed.has(n), `${e.argv.join(" ")}: ${n}`).toBe(true);
  });

  it("a key named like a variable docker itself needs (HOME, PATH) cannot be judged by compose: unavailable, never same", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { HOME: "/h", A: "1" } }, run: { env: { HOME: "/h", A: "1" } }, varlock: { json: { HOME: "/h", A: "1" } } });
    const p = project({ ".env": "HOME=/h\nA=1\n" });
    const { results, notes } = runParityReport(p, ".env", { image: "img", varlock: true });
    expect(results.find((r) => r.key === "HOME")).toEqual({ key: "HOME", varlock: "same", compose: "unavailable", dockerRun: "same", agree: false });
    expect(notes).toContain(PARITY_NOTES.shadowed(1));
  });

  it("a computed value (a function call) has no plain value to compare: unavailable everywhere, and counted", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } }, varlock: { json: { A: "1" } } });
    const p = project({ ".env": 'A=1\nB=exec("echo hi")\n' });
    const { results, notes } = runParityReport(p, ".env", { image: "img", varlock: true });
    expect(results.find((r) => r.key === "B")).toEqual({ key: "B", varlock: "unavailable", compose: "unavailable", dockerRun: "unavailable", agree: false });
    expect(notes).toContain(PARITY_NOTES.computed(1));
  });

  it("a file with an export line makes docker run fail and is reported", () => {
    const s = useShim();
    s.configure({
      composeConfig: { values: { A: "1", B: "2" } },
      run: { exit: 125, stderr: "docker: --env-file: invalid env file: variable 'export A' contains whitespaces\n" },
      varlock: { json: { A: "1", B: "2" } },
    });
    const p = project({ ".env": "export A=1\nB=2\n" });
    const { results, notes } = runParityReport(p, ".env", { image: "img", varlock: true });
    expect(results.map((r) => r.dockerRun)).toEqual(["error", "error"]);
    expect(results.map((r) => r.compose)).toEqual(["same", "same"]);
    expect(notes).toContain(PARITY_NOTES.runFailed);
  });

  describe("skips with a clear message when docker is not installed or no local image is available (never pulls an image)", () => {
    it("docker absent: compose and docker run unavailable, with the note", () => {
      const s = useShim({ docker: false });
      s.configure({ varlock: { json: { A: "1" } } });
      const p = project({ ".env": "A=1\n" });
      const { results, notes } = runParityReport(p, ".env", { image: "img", varlock: true });
      expect(results).toEqual([{ key: "A", varlock: "same", compose: "unavailable", dockerRun: "unavailable", agree: false }]);
      expect(notes).toContain(PARITY_NOTES.noDocker);
    });

    it("no image given: docker run is never started", () => {
      const s = useShim();
      s.configure({ composeConfig: { values: { A: "1" } } });
      const p = project({ ".env": "A=1\n" });
      const { results, notes } = runParityReport(p, ".env", {});
      expect(results[0]!.dockerRun).toBe("unavailable");
      expect(notes).toContain(PARITY_NOTES.noImage);
      expect(s.log().some((e) => e.argv[0] === "run" || e.argv[0] === "image")).toBe(false);
    });

    it("image not available locally: docker run is never started and nothing is pulled", () => {
      const s = useShim();
      s.configure({ composeConfig: { values: { A: "1" } }, inspect: { exit: 1, stderr: "Error: No such image\n" } });
      const p = project({ ".env": "A=1\n" });
      const { results, notes } = runParityReport(p, ".env", { image: "not/here:1" });
      expect(results[0]!.dockerRun).toBe("unavailable");
      expect(notes).toContain(PARITY_NOTES.imageNotLocal);
      expect(s.log().some((e) => e.argv[0] === "run" || e.argv.includes("pull"))).toBe(false);
    });

    it("compose plugin absent: compose unavailable, with the note", () => {
      const s = useShim();
      s.configure({ composeVersion: { exit: 1 }, run: { env: { A: "1" } } });
      const p = project({ ".env": "A=1\n" });
      const { results, notes } = runParityReport(p, ".env", { image: "img", varlock: true });
      expect(results[0]!.compose).toBe("unavailable");
      expect(notes).toContain(PARITY_NOTES.noCompose);
      expect(s.log().some((e) => e.argv.includes("config"))).toBe(false);
    });

    it("varlock absent: varlock unavailable, with the note", () => {
      const s = useShim({ varlock: false });
      s.configure({ composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } } });
      const p = project({ ".env": "A=1\n" });
      const { results, notes } = runParityReport(p, ".env", { image: "img", varlock: true });
      expect(results[0]!.varlock).toBe("unavailable");
      expect(notes).toContain(PARITY_NOTES.noVarlock);
    });
  });

  it("an image reference that could be read as an option, or holds odd characters, is refused before anything runs", () => {
    const s = useShim();
    const p = project({ ".env": "A=1\n" });
    for (const image of ["--privileged", "-v", "a b", "img\n", "", "a;b", "x".repeat(300)]) {
      expect(() => runParity(p, ".env", { image }), JSON.stringify(image)).toThrow(ParityRefusedError);
    }
    expect(s.log()).toEqual([]);
  });

  it("varlock: a key a later value file overrides is not varlock's reading of this file (unavailable)", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { A: "1", B: "2" } }, run: { env: { A: "1", B: "2" } }, varlock: { json: { A: "1", B: "local" } } });
    const p = project({ ".env": "A=1\nB=2\n", ".env.local": "B=local\n" });
    const r = runParity(p, ".env", { image: "img", varlock: true });
    expect(r.find((x) => x.key === "A")!.varlock).toBe("same");
    expect(r.find((x) => x.key === "B")!.varlock).toBe("unavailable");
  });

  it("varlock is run as `varlock load --format json` in the project root", () => {
    const s = useShim();
    s.configure({ composeConfig: { values: { A: "1" } }, varlock: { json: { A: "1" } } });
    const p = project({ ".env": "A=1\n" });
    runParity(p, ".env", { varlock: true });
    const v = s.log().filter((e) => e.name === "varlock");
    expect(v.map((e) => e.argv)).toEqual([["load", "--format", "json"]]);
    expect(v[0]!.cwd).toBe(dir);
  });

  describe("refusals happen before any consumer runs", () => {
    it("a symlinked value file", () => {
      const s = useShim();
      fs.writeFileSync(path.join(dir, "real.txt"), "A=1\n");
      fs.symlinkSync(path.join(dir, "real.txt"), path.join(dir, ".env"));
      const p = project({});
      expect(() => runParity(p, ".env", { image: "img", varlock: true })).toThrow(ParityRefusedError);
      expect(s.log()).toEqual([]);
    });

    it("a hard-linked value file (readRegularNoFollow)", () => {
      const s = useShim();
      const p0 = project({ ".env": "A=1\n" });
      fs.linkSync(path.join(dir, ".env"), path.join(dir, "other.txt"));
      expect(() => runParity(p0, ".env", { image: "img", varlock: true })).toThrow(ParityRefusedError);
      expect(s.log()).toEqual([]);
    });

    it("a value file with an unusual name anywhere in the project (as Task 13 refuses)", () => {
      const s = useShim();
      const p = project({ ".env": "A=1\n", ".ENV.LOCAL": "A=2\n" });
      expect(() => runParity(p, ".env", { image: "img", varlock: true })).toThrow(ParityRefusedError);
      expect(s.log()).toEqual([]);
    });

    it("a file that is not one of the project's value files", () => {
      const s = useShim();
      const p = project({ ".env": "A=1\n", "notes.txt": "A=1\n" });
      for (const f of ["notes.txt", "../x", ".env.schema", path.join(os.tmpdir(), "x.env")]) {
        expect(() => runParity(p, f, { image: "img", varlock: true }), f).toThrow(ParityRefusedError);
      }
      expect(s.log()).toEqual([]);
    });

    it("refusal messages are fixed text", () => {
      useShim();
      const p = project({ ".env": `A=${SENTINEL}\n`, [`.env.${"x"}`]: "B=1\n" });
      fs.symlinkSync(path.join(dir, ".env.x"), path.join(dir, ".env.y"));
      try {
        runParity(findProject(dir), ".env", { image: "img", varlock: true });
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(ParityRefusedError);
        expect(errorText(e)).not.toContain(SENTINEL);
        expect(errorText(e)).not.toContain(".env.y");
      }
      void p;
    });
  });

  // -------------------------------------------------------------------------------------------------
  describe("a seeded sentinel never leaves runParity, whichever consumer fails", () => {
    const noisy = { exit: 1, stdout: `A=${SENTINEL}\n${SENTINEL}`, stderr: `error on line 1: A=${SENTINEL}\n` };
    const cases: Array<[string, Parameters<Shim["configure"]>[0]]> = [
      ["compose config fails", { composeConfig: noisy, run: { env: { A: SENTINEL } }, varlock: { json: { A: SENTINEL } } }],
      ["compose config prints malformed JSON", { composeConfig: { stdout: `${SENTINEL} {` }, run: { env: { A: SENTINEL } }, varlock: { json: { A: SENTINEL } } }],
      ["compose config prints the wrong shape", { composeConfig: { stdout: JSON.stringify({ services: SENTINEL }) } }],
      ["docker run fails", { composeConfig: { values: { A: SENTINEL } }, run: noisy, varlock: { json: { A: SENTINEL } } }],
      ["docker image inspect fails", { composeConfig: { values: { A: SENTINEL } }, inspect: noisy }],
      ["docker --version fails", { dockerVersion: noisy }],
      ["compose version fails", { composeVersion: noisy }],
      ["docker context inspect fails", { contextInspect: noisy }],
      ["docker context names a remote endpoint holding the sentinel", { contextInspect: { stdout: `tcp://${SENTINEL}:2376\n` } }],
      ["varlock fails", { composeConfig: { values: { A: SENTINEL } }, varlock: noisy }],
      ["varlock prints malformed JSON", { varlock: { stdout: `${SENTINEL}` } }],
      ["varlock prints a non-object", { varlock: { stdout: JSON.stringify([SENTINEL]) } }],
      ["every consumer reads a different value holding the sentinel", { composeConfig: { values: { A: `${SENTINEL}x` } }, run: { env: { A: `${SENTINEL}y` } }, varlock: { json: { A: `${SENTINEL}z` } } }],
    ];
    // V8's JSON.parse error quotes only the first few characters of its input: a SHORT whole-output sentinel is quoted in full.
    const SHORT = "Zq9vX2kP";
    it.each([
      ["compose config prints a short non-JSON output", { composeConfig: { stdout: SHORT } }],
      ["varlock prints a short non-JSON output", { varlock: { stdout: SHORT } }],
    ] as Array<[string, Parameters<Shim["configure"]>[0]]>)("%s (JSON.parse errors never escape)", (_name, cfg) => {
      const s = useShim();
      s.configure(cfg);
      const p = project({ ".env": "A=1\n" });
      const { value, error, printed } = captureConsole(() => runParityReport(p, ".env", { image: "img", varlock: true }));
      expect(error).toBeUndefined();
      expect(JSON.stringify(value)).not.toContain(SHORT);
      expect(printed).not.toContain(SHORT);
    });

    it.each(cases)("%s", (_name, cfg) => {
      const s = useShim();
      s.configure(cfg);
      const p = project({ ".env": `A=${SENTINEL}\n` });
      const { value, error, printed } = captureConsole(() => runParityReport(p, ".env", { image: "img", varlock: true }));
      expect(error).toBeUndefined();
      expect(JSON.stringify(value)).not.toContain(SENTINEL);
      expect(printed).not.toContain(SENTINEL);
      expect(value!.results).toHaveLength(1);
      for (const st of all(value!.results[0]!)) expect(["same", "differs", "missing", "error", "unavailable"]).toContain(st);
      expect(value!.results[0]!.agree).toBe(false);
    });

    it("a failing consumer is reported as error with a fixed note", () => {
      const s = useShim();
      s.configure({ composeConfig: noisy, run: noisy, varlock: noisy });
      const p = project({ ".env": `A=${SENTINEL}\n` });
      const { results, notes } = runParityReport(p, ".env", { image: "img", varlock: true });
      expect(results).toEqual([{ key: "A", varlock: "error", compose: "error", dockerRun: "error", agree: false }]);
      expect(notes).toEqual(expect.arrayContaining([PARITY_NOTES.composeFailed, PARITY_NOTES.runFailed, PARITY_NOTES.varlockFailed]));
      for (const n of notes) expect(Object.values(PARITY_NOTES).some((f) => (typeof f === "string" ? f === n : /^\d/.test(n)))).toBe(true);
    });
  });

  // -------------------------------------------------------------------------------------------------
  describe("fix round 1: the docker endpoint must be a local socket (I1)", () => {
    it.each(["ssh://user@build-host", "tcp://10.0.0.5:2376", "tcp://127.0.0.1:2375", "http://x", ""])("endpoint %j: no inspect, no run, no compose config, and a fixed note", (host) => {
      const s = useShim();
      s.configure({ contextInspect: { stdout: `${host}\n` }, composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } } });
      const p = project({ ".env": "A=1\n" });
      const { results, notes } = runParityReport(p, ".env", { image: "img" });
      expect(results[0]).toMatchObject({ compose: "unavailable", dockerRun: "unavailable" });
      expect(notes).toContain(PARITY_NOTES.endpointNotLocal);
      expect(s.log().some((e) => e.argv[0] === "run" || e.argv[0] === "image" || e.argv.includes("config"))).toBe(false);
      if (host) expect(JSON.stringify(notes)).not.toContain(host);
    });

    it("a failed endpoint probe is treated as not local (fail closed)", () => {
      const s = useShim();
      s.configure({ contextInspect: { exit: 1, stderr: "context not found\n" }, composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } } });
      const p = project({ ".env": "A=1\n" });
      const { notes } = runParityReport(p, ".env", { image: "img" });
      expect(notes).toContain(PARITY_NOTES.endpointNotLocal);
      expect(s.log().some((e) => e.argv[0] === "run" || e.argv[0] === "image" || e.argv.includes("config"))).toBe(false);
    });

    it.each(["unix:///var/run/docker.sock", "npipe:////./pipe/docker_engine"])("endpoint %s is local: compose and docker run run", (host) => {
      const s = useShim();
      s.configure({ contextInspect: { stdout: `${host}\n` }, composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } } });
      const p = project({ ".env": "A=1\n" });
      const { results, notes } = runParityReport(p, ".env", { image: "img" });
      expect(results[0]).toMatchObject({ compose: "same", dockerRun: "same" });
      expect(notes).not.toContain(PARITY_NOTES.endpointNotLocal);
      expect(notes).toContain(PARITY_NOTES.runDisclosure);
      const probe = s.log().find((e) => e.argv[0] === "context");
      expect(probe!.argv).toEqual(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
    });

    it("the endpoint probe runs under the same minimal environment (DOCKER_HOST is seen, DOCKER_CERT_PATH is not)", () => {
      process.env.DOCKER_HOST = "unix:///tmp/x.sock";
      process.env.DOCKER_CERT_PATH = "/x";
      try {
        const s = useShim();
        s.configure({ composeConfig: { values: { A: "1" } } });
        runParityReport(project({ ".env": "A=1\n" }), ".env", {});
        const probe = s.log().find((e) => e.argv[0] === "context")!;
        expect(probe.env).toContain("DOCKER_HOST");
        expect(probe.env).not.toContain("DOCKER_CERT_PATH");
      } finally {
        delete process.env.DOCKER_HOST;
        delete process.env.DOCKER_CERT_PATH;
      }
    });
  });

  describe("final review B3: every docker call after the probe is pinned to the probed endpoint", () => {
    const HOST = "unix:///tmp/giraffe-probed-endpoint.sock"; // not the shim's default, so a constant cannot pass
    const kinds = (es: ReturnType<typeof callsAfterProbe>) =>
      es.map((e) => (e.argv[0] === "compose" ? (e.argv.includes("config") ? "compose config" : "compose version") : e.argv[0] === "image" ? "image inspect" : e.argv[0]));

    it.each([HOST, "npipe:////./pipe/docker_engine"])("%s: compose version, compose config, image inspect and run all get -H first", (host) => {
      const s = useShim();
      s.configure({ contextInspect: { stdout: `${host}\n` }, composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } } });
      const { results } = runParityReport(project({ ".env": "A=1\n" }), ".env", { image: "img" });
      expect(results[0]).toMatchObject({ compose: "same", dockerRun: "same" });
      const after = callsAfterProbe(s.log());
      expect(kinds(after).sort()).toEqual(["compose config", "compose version", "image inspect", "run"]);
      for (const e of after) expect(e.host, e.argv.join(" ")).toBe(host);
    });

    it.each([
      ["compose config fails", { composeConfig: { exit: 1 }, run: { exit: 1 } }, 4],
      ["compose is absent", { composeVersion: { exit: 1 }, run: { env: { A: "1" } } }, 3],
      ["the image is not local", { composeConfig: { values: { A: "1" } }, inspect: { exit: 1 } }, 3],
    ] as Array<[string, Parameters<Shim["configure"]>[0], number]>)("also when %s", (_n, cfg, count) => {
      const s = useShim();
      s.configure({ ...cfg, contextInspect: { stdout: `${HOST}\n` } });
      runParityReport(project({ ".env": "A=1\n" }), ".env", { image: "img" });
      const after = callsAfterProbe(s.log());
      expect(after).toHaveLength(count);
      for (const e of after) expect(e.host, e.argv.join(" ")).toBe(HOST);
    });

    it.each([
      "npipe:////10.0.0.5/pipe/docker_engine", // UNC: another machine's pipe
      "npipe:////server/pipe/docker_engine",
      "npipe:////./pipe/../UNC/10.0.0.5/pipe/docker_engine",
      "npipe:////./pipe/..\\UNC\\server\\pipe\\docker_engine",
      "npipe:////./pipe/",
      "npipe://docker_engine",
      "unix://",
    ])("%s is not a local endpoint: nothing runs after the probe", (host) => {
      const s = useShim();
      s.configure({ contextInspect: { stdout: `${host}\n` }, composeConfig: { values: { A: "1" } }, run: { env: { A: "1" } } });
      const { results, notes } = runParityReport(project({ ".env": "A=1\n" }), ".env", { image: "img" });
      expect(results[0]).toMatchObject({ compose: "unavailable", dockerRun: "unavailable" });
      expect(notes).toContain(PARITY_NOTES.endpointNotLocal);
      expect(callsAfterProbe(s.log())).toEqual([]);
    });
  });

  describe("fix round 1: varlock is opt-in (I3)", () => {
    it("by default (and with the two-argument call) varlock is never spawned, and the note says how to opt in", () => {
      const s = useShim();
      s.configure({ composeConfig: { values: { A: "1" } }, varlock: { json: { A: "1" } } });
      const p = project({ ".env": "A=1\n" });
      const { results, notes } = runParityReport(p, ".env", { image: "img" });
      expect(results[0]!.varlock).toBe("unavailable");
      expect(notes).toContain(PARITY_NOTES.varlockNotRequested);
      expect(PARITY_NOTES.varlockNotRequested).toBe("varlock check not run (pass --varlock; it executes the project's schema functions)");
      runParity(p, ".env");
      expect(s.log().some((e) => e.name === "varlock")).toBe(false);
    });

    it("with varlock: true it runs", () => {
      const s = useShim();
      s.configure({ composeConfig: { values: { A: "1" } }, varlock: { json: { A: "1" } } });
      const p = project({ ".env": "A=1\n" });
      expect(runParity(p, ".env", { varlock: true })[0]!.varlock).toBe("same");
      expect(s.log().filter((e) => e.name === "varlock")).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------------------------------
// The real docker. Never pulls: the image must already be local (GIRAFFE_TEST_IMAGE, or the first local candidate).
// The endpoint is checked by production's own endpointIsLocal (the same minimal environment): on a remote or unknown
// endpoint these tests SKIP with the reason, as `giraffe check --docker` would skip compose and docker run there.
function realDocker(): { ok: true; image: string } | { ok: false; reason: string } {
  const env: NodeJS.ProcessEnv = { PATH: savedPath ?? "", HOME: os.homedir() };
  for (const name of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"]) if (process.env[name] !== undefined) env[name] = process.env[name];
  const ok = (args: string[]) => {
    try {
      execFileSync("docker", args, { stdio: "ignore", env, timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  };
  if (!ok(["--version"])) return { ok: false, reason: "docker is not installed" };
  if (!endpointIsLocal(os.tmpdir())) return { ok: false, reason: "the docker endpoint is not a local socket (giraffe skips compose and docker run there too)" };
  if (!ok(["compose", "version"])) return { ok: false, reason: "docker compose is not available" };
  const candidates = [process.env.GIRAFFE_TEST_IMAGE, "alpine:latest", "busybox:latest", "node:24-alpine", "node:22-alpine", "python:3.12-slim", "debian:stable-slim"].filter(
    (x): x is string => Boolean(x),
  );
  for (const image of candidates) if (ok(["image", "inspect", "--format", "{{.Id}}", "--", image])) return { ok: true, image };
  return { ok: false, reason: "no local image with an env command (set GIRAFFE_TEST_IMAGE to one; giraffe never pulls)" };
}
const REAL = realDocker();
if (!REAL.ok) console.warn(`[docker-parity] real docker tests skipped: ${REAL.reason}`);

describe.skipIf(!REAL.ok)("runParity against the real docker", () => {
  beforeEach(() => {
    // the real docker uses the same endpoint the preflight checked
    for (const [k, v] of Object.entries(savedDockerEnv)) if (v !== undefined) process.env[k] = v;
  });
  const image = REAL.ok ? REAL.image : "";
  const statuses = (file: string, values: string) => {
    const p = project({ [file]: values });
    return runParityReport(p, file, { image });
  };

  it("plain value agrees across compose and docker run", () => {
    const { results } = statuses(".env", "A=hello\n");
    expect(results[0]).toMatchObject({ key: "A", compose: "same", dockerRun: "same" });
  }, 60_000);

  it("'pa ss # $HOME \"q\"' is read correctly by compose but not by docker run (spike result)", () => {
    const v = 'pa ss # $HOME "q"';
    const enc = encodeValue(v);
    expect(enc.text).toBe(`'${v}'`);
    const { results } = statuses(".env", `A=${enc.text}\n`);
    expect(results[0]).toMatchObject({ compose: "same", dockerRun: "differs", agree: false });
  }, 60_000);

  it("a value with a single quote is reported with the real result from each consumer, and the quoting table in Task 4 matches", () => {
    // Each value is written in the form encodeValue picks (the display fallback for the unrepresentable ones).
    for (const v of [`it's a "test"`, "it's $5", "Bob's Shop", "p@ss'w0rd#1"]) {
      const enc = encodeValue(v);
      const { results } = statuses(".env", `A=${enc.text}\n`);
      const observed = { compose: results[0]!.compose, "docker-run": results[0]!.dockerRun };
      for (const c of ["compose", "docker-run"] as const) {
        expect(observed[c], `${v} ${c}`).toMatch(/^(same|differs)$/);
        expect(enc.misreadBy.includes(c), `${v}: table says ${c} ${enc.misreadBy.includes(c) ? "misreads" : "reads"} it`).toBe(observed[c] === "differs");
      }
      fs.rmSync(path.join(dir, ".env"));
    }
  }, 120_000);

  it("a file with an export line makes docker run fail and is reported", () => {
    const { results, notes } = statuses(".env", "export A=1\nB=2\n");
    expect(results.map((r) => r.dockerRun)).toEqual(["error", "error"]);
    expect(results.map((r) => r.compose)).toEqual(["same", "same"]);
    expect(notes).toContain(PARITY_NOTES.runFailed);
  }, 60_000);

  it("docker run error text that echoes the line (here as its bytes) never leaks (seeded sentinel)", () => {
    // Observed: docker run rejects invalid UTF-8 with `invalid utf8 bytes at line 1: [65 61 ...]`, the whole line.
    project({});
    fs.writeFileSync(path.join(dir, ".env"), Buffer.concat([Buffer.from(`A=${SENTINEL}`), Buffer.from([0xff]), Buffer.from("\n")]));
    const p = findProject(dir);
    const bytes = [...Buffer.from(SENTINEL)].join(" ");
    const { value, error, printed } = captureConsole(() => runParityReport(p, ".env", { image }));
    expect(error).toBeUndefined();
    expect(value!.results[0]!.dockerRun).toBe("error");
    expect(value!.notes).toContain(PARITY_NOTES.runFailed);
    for (const leak of [SENTINEL, bytes]) {
      expect(JSON.stringify(value)).not.toContain(leak);
      expect(printed).not.toContain(leak);
    }
  }, 60_000);

  it("skips docker run when the image is not local, and never pulls it", () => {
    const missing = "giraffe-test-no-such-image:never";
    const p = project({ ".env": "A=1\n" });
    const { results, notes } = runParityReport(p, ".env", { image: missing });
    expect(results[0]!.dockerRun).toBe("unavailable");
    expect(notes).toContain(PARITY_NOTES.imageNotLocal);
    let present = true;
    try {
      execFileSync("docker", ["image", "inspect", "--", missing], { stdio: "ignore" });
    } catch {
      present = false;
    }
    expect(present).toBe(false);
  }, 60_000);
});
