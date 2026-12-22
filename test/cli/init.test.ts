// `giraffe init`: prompts before writing, --yes skips the prompt (never the sandbox enable), --verify reports.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runInitCommand, type InitTerminal } from "../../src/cli/init.js";
import { runCheckCommand } from "../../src/cli/check.js";
import { LIMITS_STATEMENT } from "../../src/agent/limits.js";
import type { SetupEnv } from "../../src/agent/claude-setup.js";

let dir: string;
let home: string;
let env: SetupEnv;
const p = (...n: string[]) => path.join(dir, ...n);
const settings = () => JSON.parse(fs.readFileSync(p(".claude", "settings.json"), "utf8")) as Record<string, any>;
const local = () => JSON.parse(fs.readFileSync(p(".claude", "settings.local.json"), "utf8")) as Record<string, any>;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-init-")));
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-init-home-")));
  env = { userSettingsPath: path.join(home, "settings.json"), platform: "darwin", tmpDir: home };
  fs.writeFileSync(p(".env.schema"), "# @currentEnv=$APP_ENV\nAPP_ENV=production\nA=\n");
  fs.writeFileSync(p(".env"), "A=SENTINEL_init_value\n", { mode: 0o600 });
  fs.writeFileSync(p(".env.production"), "A=SENTINEL_prod_value\n", { mode: 0o600 });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

function term(answers: Array<string | null>, isTTY = true): InitTerminal & { prompts: string[] } {
  const prompts: string[] = [];
  return { isTTY, prompts, ask: async (q) => (prompts.push(q), answers.length ? answers.shift()! : null) };
}
async function run(args: string[], t: InitTerminal = term([], false)) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runInitCommand(dir, args, { out: (s) => void out.push(s), err: (s) => void err.push(s) }, t, env);
  return { code, out: out.join("\n"), err: err.join("\n"), all: [...out, ...err].join("\n") };
}

describe("giraffe init", () => {
  it("init output ends with the limits statement", async () => {
    const r = await run(["--yes"]);
    expect(r.code).toBe(0);
    expect(r.out.trimEnd().endsWith(LIMITS_STATEMENT)).toBe(true);
    expect(r.all).not.toContain("SENTINEL");
    expect(r.all).not.toContain(".env.production");
  });

  it("refuses without a terminal unless --yes is given, with fixed text, and writes nothing", async () => {
    const r = await run([]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--yes/);
    expect(fs.existsSync(p(".claude"))).toBe(false);
    expect(fs.existsSync(p(".mcp.json"))).toBe(false);
  });

  it("--yes alone never turns the sandbox on; --yes --sandbox does", async () => {
    let r = await run(["--yes"], term(["y", "y"], true));
    expect(r.code).toBe(0);
    expect(settings().sandbox.enabled).toBeUndefined();
    expect(fs.existsSync(p(".claude", "settings.local.json"))).toBe(false);
    expect(r.out).toMatch(/--sandbox/);
    r = await run(["--yes", "--sandbox"]);
    expect(r.code).toBe(0);
    expect(settings().sandbox.enabled).toBeUndefined();
    expect(local().sandbox.enabled).toBe(true);
    expect(local().sandbox.allowUnsandboxedCommands).toBe(false);
    expect(r.out).toMatch(/[Rr]estart Claude Code/);
  });

  it("prompts before writing: no writes nothing; yes writes; the sandbox needs a second, separate yes", async () => {
    let t = term(["n"]);
    let r = await run([], t);
    expect(r.code).toBe(1);
    expect(fs.existsSync(p(".claude"))).toBe(false);
    expect(t.prompts.length).toBe(1);
    t = term(["y", "n"]);
    r = await run([], t);
    expect(r.code).toBe(0);
    expect(t.prompts.length).toBe(2);
    expect(t.prompts[1]).toMatch(/sandbox/i);
    expect(fs.existsSync(p(".claude", "settings.local.json"))).toBe(false);
    t = term(["y"]);
    r = await run([], t);
    expect(local().sandbox.enabled).toBe(true);
    expect(r.out.trimEnd().endsWith(LIMITS_STATEMENT)).toBe(true);
  });

  it("--verify exits non-zero while a value file lacks a deny rule, zero once init has run", async () => {
    let r = await run(["--verify"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("an environment-specific value file");
    expect(r.out).not.toContain(".env.production");
    expect(r.out.trimEnd().endsWith(LIMITS_STATEMENT)).toBe(true);
    await run(["--yes"]);
    r = await run(["--verify"]);
    expect(r.code).toBe(0);
    fs.writeFileSync(p(".env.local"), "A=1\n");
    r = await run(["--verify"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/\.env\.local/);
    expect(r.out).toMatch(/giraffe init/);
  });

  it("refuses a settings file it cannot parse with a fixed message", async () => {
    fs.mkdirSync(p(".claude"));
    fs.writeFileSync(p(".claude", "settings.json"), '{ "a": 1, // x\n}');
    const r = await run(["--yes"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/settings\.json/);
    expect(fs.readFileSync(p(".claude", "settings.json"), "utf8")).toBe('{ "a": 1, // x\n}');
  });

  it("rejects unknown arguments and --verify combined with other flags", async () => {
    expect((await run(["--force"])).code).toBe(2);
    expect((await run(["--verify", "--yes"])).code).toBe(2);
  });

  it("giraffe check also prints the limits statement", async () => {
    const out: string[] = [];
    await runCheckCommand(dir, [], { out: (s) => void out.push(s), err: () => {} });
    expect(out.join("\n").trimEnd().endsWith(LIMITS_STATEMENT)).toBe(true);
  });

  it("main.ts registers the init command lazily", () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/cli/main.ts"), "utf8");
    expect(src).toMatch(/registerCommand\('init', lazy\(\(\) => import\('\.\/init\.js'\), 'initCommand'\)\)/);
  });
});
