// Task 16: the CLI surface for docker parity is `giraffe check --docker [--file <value file>] [--image <local image>]`.
// The end-to-end test runs the BUILT CLI in a child process with a fake docker/varlock that print a seeded sentinel on
// stdout and stderr and fail: the sentinel must appear nowhere in what the CLI prints (this also catches a child whose
// stderr is inherited instead of captured, which an in-process console spy cannot see).
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runCheckCommand } from "../../src/cli/check.js";
import { PARITY_NOTES } from "../../src/core/docker-parity.js";
import { Shim } from "../core/docker-shim.js";

const SENTINEL = "s3ntinel_cli_Kp4Wd7_DO_NOT_LEAK";
let dir: string;
let shim: Shim | undefined;
const savedPath = process.env.PATH;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-checkdocker-")));
  fs.writeFileSync(path.join(dir, ".env.schema"), "# @defaultSensitive=false\n# ---\nA=\n");
  fs.writeFileSync(path.join(dir, ".env"), `A=${SENTINEL}\n`);
  fs.writeFileSync(path.join(dir, "a.ts"), "process.env.A\n");
});
afterEach(() => {
  process.env.PATH = savedPath;
  shim?.cleanup();
  shim = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = async (args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCheckCommand(dir, args, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

describe("giraffe check --docker (in process)", () => {
  it("bad arguments are a usage error (exit 2)", async () => {
    for (const args of [["--image", "x"], ["--file", ".env"], ["--docker", "--image"], ["--docker", "--file"], ["--docker", "--bogus"], ["extra"]]) {
      const r = await run(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err).toContain("Usage: giraffe check [--docker [--file <value file>] [--image <local image>]]");
    }
  });

  it("with no docker installed, prints the skip notes", async () => {
    shim = new Shim({ docker: false, varlock: false });
    process.env.PATH = shim.dir;
    const r = await run(["--docker", "--image", "local/img:1"]);
    expect(r.out).toContain(`docker parity note: ${PARITY_NOTES.noDocker}`);
    expect(r.out).toContain(`docker parity note: ${PARITY_NOTES.noVarlock}`);
    expect(r.out + r.err).not.toContain(SENTINEL);
  });

  it("a refused value file prints fixed text and exits 1", async () => {
    shim = new Shim();
    process.env.PATH = shim.dir;
    const r = await run(["--docker", "--file", "notes.txt"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^giraffe check --docker: /);
    expect(shim.log()).toEqual([]);
  });

  it("reports a docker run misread of a non-sensitive key", async () => {
    shim = new Shim();
    process.env.PATH = shim.dir;
    fs.writeFileSync(path.join(dir, ".env"), "A='a b'\n");
    shim.configure({ composeConfig: { values: { A: "a b" } }, run: { env: { A: "'a b'" } }, varlock: { json: { A: "a b" } } });
    const r = await run(["--docker", "--image", "local/img:1"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("docker parity: A: docker run differs");
  });
});

describe("giraffe check --docker (built CLI, child process)", () => {
  let build: string;
  beforeAll(() => {
    build = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-dockerbuild-"));
    execFileSync("npx", ["tsc", "-p", "tsconfig.build.json", "--outDir", path.join(build, "dist")], { stdio: "ignore" });
    fs.symlinkSync(path.resolve("node_modules"), path.join(build, "node_modules"));
    fs.writeFileSync(path.join(build, "package.json"), fs.readFileSync(path.resolve("package.json")));
  }, 120_000);
  afterAll(() => fs.rmSync(build, { recursive: true, force: true }));

  it("a sentinel printed by every failing consumer never reaches the CLI's stdout or stderr", () => {
    shim = new Shim();
    const noisy = { exit: 1, stdout: `A=${SENTINEL}\n`, stderr: `line 1: A=${SENTINEL}\n` };
    shim.configure({ composeConfig: noisy, run: noisy, varlock: noisy, inspect: { stderr: `${SENTINEL}\n` }, composeVersion: { stderr: `${SENTINEL}\n` } });
    const r = spawnSync(process.execPath, [path.join(build, "dist/cli/main.js"), "check", "--docker", "--image", "local/img:1"], {
      cwd: dir,
      env: { PATH: `${shim.dir}:/usr/bin:/bin`, HOME: os.homedir() },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`docker parity note: ${PARITY_NOTES.composeFailed}`);
    expect(r.stdout + r.stderr).not.toContain(SENTINEL);
    expect(shim.log().some((e) => e.argv[0] === "run")).toBe(true); // the consumers really ran
  }, 60_000);
});
