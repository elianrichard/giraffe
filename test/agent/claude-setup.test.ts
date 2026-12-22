// Task 15: `giraffe init` generates Claude Code configuration (deny rules, sandbox filesystem entries, MCP registration)
// and reports what is in place. These tests cover config generation and merge behaviour only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ClaudeSetupError,
  MCP_SERVER_ENTRY,
  formatSetupStatus,
  planClaudeSetup,
  verifyClaudeSetup,
  type SetupEnv,
} from "../../src/agent/claude-setup.js";
import { LIMITS_DETAILS, LIMITS_STATEMENT } from "../../src/agent/limits.js";
import { findProject } from "../../src/core/project.js";
import { launchParentName } from "../../src/ui/launch-file.js";

let dir: string;
let home: string;
let tmp: string;
let env: SetupEnv;
const p = (...n: string[]) => path.join(dir, ...n);
const settingsPath = () => p(".claude", "settings.json");
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, any>;
const settings = () => readJson(settingsPath());
const local = () => readJson(p(".claude", "settings.local.json"));
const deny = () => settings().permissions.deny as string[];

function project(files: Record<string, string>) {
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(p(name)), { recursive: true });
    fs.writeFileSync(p(name), body, { mode: 0o600 });
  }
  return findProject(dir);
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-setup-")));
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-setup-home-")));
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-setup-tmp-")));
  // never the real ~/.claude/settings.json: an absent user settings file in a temp home
  env = { userSettingsPath: path.join(home, "settings.json"), platform: "darwin", tmpDir: tmp };
});
afterEach(() => {
  for (const d of [dir, home, tmp]) fs.rmSync(d, { recursive: true, force: true });
});

/** A minimal gitignore-like matcher for one-segment patterns (the only shape a rule for a root file can take). */
function ruleMatches(rule: string, tool: "Read" | "Edit", name: string): boolean {
  const m = new RegExp(`^${tool}\\((.*)\\)$`).exec(rule);
  if (!m) return false;
  let pat = m[1]!;
  if (pat.startsWith("!")) return false;
  pat = pat.replace(/^\.\//, "").replace(/^\/(?!\/)/, "").replace(/^\*\*\//, "");
  if (pat.includes("/")) return false;
  const re = new RegExp(`^${pat.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
  return re.test(name);
}

const BASIC = { ".env.schema": "# @currentEnv=$APP_ENV\nAPP_ENV=production\nA=\n", ".env": "A=1\n", ".env.local": "A=2\n", ".env.production": "A=3\n", ".env.example": "A=\n" };

describe("deny rules", () => {
  it("deny rules enumerate each actual value file (Read(./.env), Read(./.env.local), …) and never match .env.schema or .env.example", () => {
    const proj = project(BASIC);
    planClaudeSetup(proj, { env }).apply();
    const d = deny();
    for (const r of ["Read(./.env)", "Read(./.env.local)", "Read(./.env.production)", "Read(./..env*)", "Read(./.giraffe/**)"]) expect(d).toContain(r);
    for (const r of d) {
      expect(ruleMatches(r, "Read", ".env.schema"), r).toBe(false);
      expect(ruleMatches(r, "Read", ".env.example"), r).toBe(false);
    }
    // the atomic-write temp files of a value file are covered
    expect(d.some((r) => ruleMatches(r, "Read", "..env.local.0123456789abcdef.tmp"))).toBe(true);
  });

  it("the generated settings contain every write deny as an Edit rule (Edit covers Write, NotebookEdit, MultiEdit); no Write/MultiEdit/NotebookEdit rules", () => {
    const proj = project(BASIC);
    planClaudeSetup(proj, { env }).apply();
    const d = deny();
    for (const t of [".env.schema", ".giraffe/pending.json", ".giraffe/changes.jsonl", ".giraffe/snapshots/**", ".env", ".env.local", ".env.production"]) {
      expect(d, t).toContain(`Edit(./${t})`);
    }
    expect(d.filter((r) => /^(Write|MultiEdit|NotebookEdit)\(/.test(r))).toEqual([]);
    // creating a new .env.<name> through the file tools is denied by a wildcard that carves out .env.example only
    expect(d).toContain("Edit(./.env.*)");
    expect(d.indexOf("Edit(!.env.example)")).toBeGreaterThan(d.indexOf("Edit(./.env.*)"));
  });

  describe("Claude Code config files that hold this setup (controller ruling)", () => {
    const CONFIG = [".claude/settings.json", ".claude/settings.local.json", ".mcp.json"];

    it("the generated settings deny the file tools (Edit) and sandboxed writes (denyWrite) on them", () => {
      const proj = project(BASIC);
      planClaudeSetup(proj, { env }).apply();
      for (const t of CONFIG) {
        expect(deny(), t).toContain(`Edit(./${t})`);
        expect(settings().sandbox.filesystem.denyWrite, t).toContain(`./${t}`);
      }
      expect(verifyClaudeSetup(findProject(dir), env).writeDenyMissing).toEqual([]);
    });

    it("merge keeps existing entries and does not duplicate them on a re-run", () => {
      const proj = project({ ...BASIC, ".claude/settings.json": JSON.stringify({ permissions: { deny: ["Edit(./.mcp.json)"] }, sandbox: { filesystem: { denyWrite: ["./.mcp.json"] } } }) });
      planClaudeSetup(proj, { env }).apply();
      planClaudeSetup(findProject(dir), { env }).apply();
      const d = deny();
      const fw = settings().sandbox.filesystem.denyWrite as string[];
      expect(d[0]).toBe("Edit(./.mcp.json)");
      expect(fw[0]).toBe("./.mcp.json");
      for (const t of CONFIG) {
        expect(d.filter((r) => r === `Edit(./${t})`), t).toHaveLength(1);
        expect(fw.filter((e) => e === `./${t}`), t).toHaveLength(1);
      }
      expect(d.length).toBe(new Set(d).size);
    });

    it("verify reports them missing (writeDenyMissing) and the sandbox write deny as not configured", () => {
      const proj = project(BASIC);
      planClaudeSetup(proj, { env, enableSandbox: true }).apply();
      expect(verifyClaudeSetup(findProject(dir), env).sandboxWriteDeny).toBe("configured");
      const s = settings();
      s.permissions.deny = s.permissions.deny.filter((r: string) => !CONFIG.some((t) => r === `Edit(./${t})`));
      s.sandbox.filesystem.denyWrite = s.sandbox.filesystem.denyWrite.filter((e: string) => e !== "./.claude/settings.local.json");
      fs.writeFileSync(settingsPath(), JSON.stringify(s));
      const st = verifyClaudeSetup(findProject(dir), env);
      expect(st.writeDenyMissing).toEqual(CONFIG);
      expect(st.sandboxWriteDeny).toBe("not-configured");
      expect(formatSetupStatus(st)).toContain(".claude/settings.local.json");
    });
  });

  it("covers a .env* name giraffe refuses to use (a link leaving the project)", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-setup-out-"));
    try {
      fs.writeFileSync(path.join(outside, "x"), "A=1\n");
      const proj = project({ ".env.schema": "A=\n" });
      fs.symlinkSync(path.join(outside, "x"), p(".env.local"));
      planClaudeSetup(proj, { env }).apply();
      expect(deny()).toContain("Read(./.env.local)");
      expect(deny()).toContain("Edit(./.env.local)");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a value file whose name is not a safe literal gets no rule and is reported as not covered", () => {
    const proj = project({ ".env.schema": "A=\n", ".env": "A=1\n", ".env.[a]": "A=2\n" });
    planClaudeSetup(proj, { env }).apply();
    const all = JSON.stringify(settings());
    expect(all).not.toContain("[a]");
    const s = verifyClaudeSetup(proj, env);
    expect(s.readDenyMissing).toEqual([".env.[a]"]);
    expect(s.writeDenyMissing).toContain(".env.[a]");
    const text = formatSetupStatus(s);
    expect(text).not.toContain(".env.[a]");
    expect(text).toContain("an environment-specific value file");
  });
});

describe("merge", () => {
  it("existing settings keys are preserved", () => {
    const before = {
      $schema: "https://json.schemastore.org/claude-code-settings.json",
      model: "keep-me",
      permissions: { allow: ["Bash(npm test)"], deny: ["Read(./secrets/**)"], defaultMode: "default" },
      sandbox: { network: { allowedDomains: ["example.com"] }, filesystem: { denyRead: ["~/.pgpass"] } },
      hooks: { PreToolUse: [] },
      unknownKey: { nested: [1, 2, 3] },
    };
    const proj = project({ ...BASIC, ".claude/settings.json": JSON.stringify(before, null, 2) });
    planClaudeSetup(proj, { env }).apply();
    const s = settings();
    expect(Object.keys(s).slice(0, 6)).toEqual(["$schema", "model", "permissions", "sandbox", "hooks", "unknownKey"]);
    expect(s.model).toBe("keep-me");
    expect(s.unknownKey).toEqual({ nested: [1, 2, 3] });
    expect(s.hooks).toEqual({ PreToolUse: [] });
    expect(s.permissions.allow).toEqual(["Bash(npm test)"]);
    expect(s.permissions.defaultMode).toBe("default");
    expect(s.permissions.deny[0]).toBe("Read(./secrets/**)");
    expect(s.sandbox.network).toEqual({ allowedDomains: ["example.com"] });
    expect(s.sandbox.filesystem.denyRead[0]).toBe("~/.pgpass");
    expect(s.sandbox.filesystem.denyRead).toContain("./.env");
  });

  it("never adds the .env.example carve-out when an existing Edit rule already denies .env.example (it would undo that rule)", () => {
    // the last matching Edit rule decides: a `!` rule reopens what earlier rules in the same file denied
    const lastEditFor = (d: string[], name: string) =>
      d.filter((r) => r.startsWith("Edit(") && (ruleMatches(r, "Edit", name) || (r.startsWith("Edit(!") && ruleMatches(`Edit(${r.slice(6)}`, "Edit", name)))).at(-1);
    for (const existing of ["Edit(./.env.example)", "Edit(.env*)"]) {
      fs.rmSync(p(".claude"), { recursive: true, force: true });
      const proj = project({ ...BASIC, ".claude/settings.json": JSON.stringify({ permissions: { deny: [existing] } }) });
      planClaudeSetup(proj, { env }).apply();
      const d = deny();
      expect(d[0]).toBe(existing);
      expect(d).toContain("Edit(./.env.*)");
      expect(d, existing).not.toContain("Edit(!.env.example)");
      expect(lastEditFor(d, ".env.example")!.startsWith("Edit(!"), existing).toBe(false);
    }
  });

  it("plan shows a diff and writes nothing until apply is called", () => {
    const proj = project(BASIC);
    const plan = planClaudeSetup(proj, { env });
    expect(plan.changed).toBe(true);
    expect(plan.diff).toContain("Read(./.env)");
    expect(plan.diff).toContain(".mcp.json");
    expect(fs.existsSync(p(".claude"))).toBe(false);
    expect(fs.existsSync(p(".mcp.json"))).toBe(false);
    plan.apply();
    expect(fs.existsSync(settingsPath())).toBe(true);
    expect(fs.existsSync(p(".mcp.json"))).toBe(true);
  });

  it("the printed diff names an environment-specific file through label(); the settings file holds the literal name", () => {
    const proj = project(BASIC);
    const plan = planClaudeSetup(proj, { env });
    expect(plan.diff).not.toContain("production");
    expect(plan.diff).toContain("an environment-specific value file");
    plan.apply();
    expect(deny()).toContain("Read(./.env.production)");
  });

  it("apply refuses when a file changed after the plan was shown", () => {
    const proj = project({ ...BASIC, ".claude/settings.json": "{}\n" });
    const plan = planClaudeSetup(proj, { env });
    fs.writeFileSync(settingsPath(), '{"model":"changed"}\n');
    expect(() => plan.apply()).toThrow(ClaudeSetupError);
    expect(fs.readFileSync(settingsPath(), "utf8")).toBe('{"model":"changed"}\n');
  });

  it("a settings file that is not strict JSON (comments) or has the wrong shape is refused, never overwritten", () => {
    for (const body of ['{\n  // a comment\n  "model": "x"\n}\n', '{"permissions": {"deny": "Read(./.env)"}}', "[]", '{"sandbox": {"filesystem": {"denyRead": [1]}}}']) {
      const proj = project({ ...BASIC, ".claude/settings.json": body });
      expect(() => planClaudeSetup(proj, { env }), body).toThrow(ClaudeSetupError);
      expect(fs.readFileSync(settingsPath(), "utf8")).toBe(body);
    }
  });

  it("refuses a settings file or .claude directory that is a link", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-setup-other-"));
    try {
      fs.writeFileSync(path.join(other, "settings.json"), "{}\n");
      let proj = project(BASIC);
      fs.mkdirSync(p(".claude"));
      fs.symlinkSync(path.join(other, "settings.json"), settingsPath());
      expect(() => planClaudeSetup(proj, { env }).apply()).toThrow(ClaudeSetupError);
      expect(fs.readFileSync(path.join(other, "settings.json"), "utf8")).toBe("{}\n");
      fs.rmSync(p(".claude"), { recursive: true });
      fs.symlinkSync(other, p(".claude"));
      proj = findProject(dir);
      expect(() => planClaudeSetup(proj, { env }).apply()).toThrow(ClaudeSetupError);
      expect(fs.readdirSync(other)).toEqual(["settings.json"]);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("is idempotent: a second plan has nothing to change and apply leaves the bytes alone", () => {
    const proj = project(BASIC);
    planClaudeSetup(proj, { env }).apply();
    const bytes = fs.readFileSync(settingsPath(), "utf8");
    const again = planClaudeSetup(findProject(dir), { env });
    expect(again.changed).toBe(false);
    again.apply();
    expect(fs.readFileSync(settingsPath(), "utf8")).toBe(bytes);
  });
});

describe("sandbox", () => {
  const launch = () => path.join(fs.realpathSync(tmp), launchParentName());

  it("writes sandbox filesystem entries but never sandbox.enabled without its own consent; status is not-configured", () => {
    const proj = project(BASIC);
    const plan = planClaudeSetup(proj, { env });
    expect(plan.sandboxProposal).toContain("sandbox.enabled");
    plan.apply();
    const s = settings();
    expect(s.sandbox.enabled).toBeUndefined();
    expect(s.sandbox.allowUnsandboxedCommands).toBeUndefined();
    const fsys = s.sandbox.filesystem;
    for (const e of ["./.env", "./.env.local", "./.env.production", "./..env*", "./.giraffe/**"]) expect(fsys.denyRead, e).toContain(e);
    expect(fsys.denyRead).not.toContain(launch()); // per-user path: never in the shared file (fix round 1, I1)
    expect(fs.existsSync(p(".claude", "settings.local.json"))).toBe(false);
    for (const e of ["./.env.schema", "./.giraffe/**", "./.env", "./.env.local", "./.env.production", "./.env.*"]) expect(fsys.denyWrite, e).toContain(e);
    expect(fsys.denyRead.some((e: string) => /^\.\/\.env\*?$/.test(e) && e.endsWith("*"))).toBe(false); // no read glob hiding the schema
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.sandboxReadDeny).toBe("not-configured");
    expect(st.sandboxWriteDeny).toBe("not-configured");
    expect(st.strictMode).toBe(false);
  });

  it("with explicit consent sets sandbox.enabled and strict mode; verify reports configured (never 'active')", () => {
    const proj = project(BASIC);
    planClaudeSetup(proj, { env }).apply();
    const plan = planClaudeSetup(findProject(dir), { env, enableSandbox: true });
    expect(plan.diff).toContain("sandbox.enabled");
    plan.apply();
    expect(settings().sandbox.enabled).toBeUndefined();
    expect(local().sandbox.enabled).toBe(true);
    expect(local().sandbox.allowUnsandboxedCommands).toBe(false);
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.sandboxReadDeny).toBe("configured");
    expect(st.sandboxWriteDeny).toBe("configured");
    expect(st.strictMode).toBe(true);
    expect(formatSetupStatus(st)).not.toMatch(/\bactive\b/i);
  });

  it("an existing sandbox.enabled: false is left alone even with consent", () => {
    const proj = project({ ...BASIC, ".claude/settings.json": '{"sandbox": {"enabled": false}}' });
    const plan = planClaudeSetup(proj, { env, enableSandbox: true });
    plan.apply();
    expect(settings().sandbox.enabled).toBe(false);
    expect(local().sandbox.enabled).toBeUndefined();
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("not-configured");
  });

  it("reads .claude/settings.local.json too (the /sandbox command writes there); local wins over project", () => {
    const proj = project(BASIC);
    planClaudeSetup(proj, { env }).apply();
    fs.writeFileSync(p(".claude", "settings.local.json"), JSON.stringify({ sandbox: { enabled: true, filesystem: { denyRead: [launch()] } } }));
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("configured");
    fs.writeFileSync(p(".claude", "settings.local.json"), JSON.stringify({ sandbox: { enabled: false, filesystem: { denyRead: [launch()] } } }));
    const s = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
    s.sandbox.enabled = true;
    fs.writeFileSync(settingsPath(), JSON.stringify(s));
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("not-configured");
  });

  it("is unverified on a platform without Bash sandboxing, or when user settings cannot be read safely and decide it", () => {
    const proj = project(BASIC);
    planClaudeSetup(proj, { env }).apply();
    expect(verifyClaudeSetup(findProject(dir), { ...env, platform: "win32" }).sandboxReadDeny).toBe("unverified");
    fs.writeFileSync(path.join(home, "real.json"), '{"sandbox": {"enabled": true}}');
    fs.symlinkSync(path.join(home, "real.json"), path.join(home, "settings.json"));
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("unverified");
    fs.rmSync(path.join(home, "settings.json"));
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ sandbox: { enabled: true, filesystem: { denyRead: [launch()] } } }));
    expect(verifyClaudeSetup(findProject(dir), env).sandboxReadDeny).toBe("configured");
  });

  it("a project settings file that cannot be parsed makes verify unverified and not covered", () => {
    const proj = project({ ...BASIC, ".claude/settings.json": "{ // no\n}" });
    const st = verifyClaudeSetup(proj, env);
    expect(st.sandboxReadDeny).toBe("unverified");
    expect(st.readDenyMissing.length).toBe(5); // 3 value files + the fixed .giraffe/** and ..env* entries
    expect(st.problems.length).toBeGreaterThan(0);
  });
});

describe("verify", () => {
  it("verify reports a value file not covered by a deny rule (readDenyMissing)", () => {
    const proj = project(BASIC);
    planClaudeSetup(proj, { env }).apply();
    expect(verifyClaudeSetup(findProject(dir), env).readDenyMissing).toEqual([]);
    fs.writeFileSync(p(".env.staging"), "A=4\n");
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.readDenyMissing).toEqual([".env.staging"]);
    expect(st.writeDenyMissing).toEqual([".env.staging"]);
    expect(st.readDeny).toContain("Read(./.env)");
  });

  it("verifyClaudeSetup reports missing write denies (writeDenyMissing)", () => {
    const proj = project(BASIC);
    planClaudeSetup(proj, { env }).apply();
    const s = settings();
    s.permissions.deny = s.permissions.deny.filter((r: string) => r !== "Edit(./.env.schema)" && r !== "Edit(./.giraffe/snapshots/**)");
    fs.writeFileSync(settingsPath(), JSON.stringify(s));
    expect(verifyClaudeSetup(findProject(dir), env).writeDenyMissing).toEqual([".env.schema", ".giraffe/snapshots/**"]);
  });

  it("accepts equivalent rules the user wrote (bare name, project-anchored, a one-segment glob)", () => {
    const proj = project({ ".env.schema": "A=\n", ".env": "A=1\n", ".env.local": "A=2\n", ".claude/settings.json": JSON.stringify({ permissions: { deny: ["Read(.env)", "Read(/.env.local)", "Read(/.giraffe/**)", "Read(..env*)"] } }) });
    expect(verifyClaudeSetup(proj, env).readDenyMissing).toEqual([]);
  });

  it("formatSetupStatus names env-specific files through label() and states the documented gaps", () => {
    const proj = project(BASIC);
    const text = formatSetupStatus(verifyClaudeSetup(proj, env));
    expect(text).not.toContain("production");
    expect(text).toContain("an environment-specific value file");
    expect(text).toMatch(/case/i);
  });
});

describe("MCP registration", () => {
  it("registers giraffe in .mcp.json without touching other servers", () => {
    const other = { mcpServers: { memory: { type: "stdio", command: "npx", args: ["-y", "mem"] } }, extra: 1 };
    const proj = project({ ...BASIC, ".mcp.json": JSON.stringify(other) });
    expect(verifyClaudeSetup(proj, env).mcpRegistered).toBe(false);
    planClaudeSetup(proj, { env }).apply();
    const m = readJson(p(".mcp.json"));
    expect(m.mcpServers.memory).toEqual(other.mcpServers.memory);
    expect(m.extra).toBe(1);
    expect(m.mcpServers.giraffe).toEqual({ type: "stdio", command: "giraffe", args: ["mcp"] });
    expect(MCP_SERVER_ENTRY).toEqual({ type: "stdio", command: "giraffe", args: ["mcp"] });
    expect(verifyClaudeSetup(findProject(dir), env).mcpRegistered).toBe(true);
    // never writes a pre-approval key
    const all = fs.readFileSync(settingsPath(), "utf8");
    expect(all).not.toMatch(/enableAllProjectMcpServers|enabledMcpjsonServers/);
  });

  it("an existing giraffe entry with a different command is left alone and reported", () => {
    const mine = { mcpServers: { giraffe: { command: "node", args: ["/x/dist/cli/main.js", "mcp"] } } };
    const proj = project({ ...BASIC, ".mcp.json": JSON.stringify(mine) });
    planClaudeSetup(proj, { env }).apply();
    expect(readJson(p(".mcp.json"))).toEqual(mine);
    const st = verifyClaudeSetup(findProject(dir), env);
    expect(st.mcpRegistered).toBe(false);
    expect(st.mcpDifferentCommand).toBe(true);
  });
});

describe("limits text", () => {
  it("LIMITS_STATEMENT is the exact text from the brief", () => {
    expect(LIMITS_STATEMENT).toBe(
      "Claude can still read .env with a shell command or a script if your sandbox allows it. A Read deny rule and sandbox settings narrow this; they are not a security boundary. Run `giraffe init --verify` to see what is in place.",
    );
  });

  it("LIMITS_DETAILS states the documented gaps and claims nothing more", () => {
    const all = LIMITS_DETAILS.join("\n");
    for (const m of [/file tools edits to \.claude\/settings\.json, \.claude\/settings\.local\.json and \.mcp\.json/, /case/i, /rename|move/i, /script/i, /MCP server/i, /outside the sandbox/i, /re-run `giraffe init`/i, /Linux/]) expect(all).toMatch(m);
    expect(all).not.toMatch(/\bguarantee|\bblind\b|\bcannot read\b/i);
  });
});
