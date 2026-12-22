import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProject, type Project } from "../../src/core/project.js";
import { loadSchema, parseSchema } from "../../src/core/schema.js";
import { listEnv } from "../../src/core/status.js";
import {
  SchemaChangeError,
  approvePending,
  listPendingChanges,
  listUndoable,
  classifyCandidate,
  classifyChange,
  readChangeLog,
  rejectPending,
  submitAiChange,
  undoChange,
  type SchemaChange,
} from "../../src/core/schema-edit.js";

/** Task 13: approvePending requires the hash the UI showed; this is what GET /api/changes would return. */
const hashOf = (pr: Project, id: string): string => listPendingChanges(pr).find((e) => e.id === id)?.hash ?? "0".repeat(64);
/** Fix round 1: undo requires the hash the change feed showed. */
const undoHashOf = (pr: Project, id: string): string => listUndoable(pr).find((e) => e.id === id)?.hash ?? "0".repeat(64);

// Failure injection for atomicWriteFile (same pattern as guarded-write.test.ts).
const hook = vi.hoisted(() => ({ next: [] as Array<((p: string, d: Uint8Array) => void) | null> }));
vi.mock("../../src/core/atomic-write.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/atomic-write.js")>();
  return {
    ...actual,
    atomicWriteFile: (p: string, data: Uint8Array, mode?: number) => {
      const h = hook.next.shift();
      if (h) return h(p, data);
      return actual.atomicWriteFile(p, data, mode);
    },
  };
});
/** A failure that happens before anything lands. */
const failBefore = () => {
  throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
};

const SECRET = "sk_live_PLANTED_SECRET_123";
const SCHEMA = [
  "# App settings",
  "# @defaultSensitive=false",
  "",
  "# Port",
  "# @sensitive=false",
  "PORT=3000",
  "",
  "# API key",
  "# @sensitive",
  "API_KEY=",
  "",
  "# Database password",
  "# @sensitive",
  "DB_PASS=",
  "",
  "# Public base URL",
  "# @sensitive=false",
  "BASE_URL=https://example.com",
  "",
].join("\n");
const ENV = `API_KEY=${SECRET}\nPORT=8080\nBASE_URL=https://example.org\n`;
const ENV_LOCAL = `# local overrides\nAPI_KEY='${SECRET}' # keep\nOTHER=1\n`;

let dir: string;
let project: Project;
const p = (name: string) => path.join(dir, name);
const write = (name: string, s: string) => fs.writeFileSync(p(name), s);
const read = (name: string) => fs.readFileSync(p(name), "utf8");
const schema = () => read(".env.schema");
const refresh = () => (project = findProject(dir));
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(SchemaChangeError);
    return (e as SchemaChangeError).code;
  }
  throw new Error("expected a throw");
};
const submit = (c: unknown) => submitAiChange(project, c as SchemaChange);
const itemOf = (key: string) => parseSchema(fs.readFileSync(p(".env.schema"))).find((i) => i.key === key);
const stateFiles = () => {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(p(".giraffe"));
  return out;
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-schema-edit-")));
  write(".env.schema", SCHEMA);
  write(".env", ENV);
  refresh();
  hook.next = [];
});

afterEach(() => {
  for (const f of [".env", ".env.local"]) if (fs.existsSync(p(f))) fs.chmodSync(p(f), 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
describe("brief: named behaviours", () => {
  it("add defaults to sensitive", () => {
    const r = submit({ kind: "add", key: "STRIPE_KEY", description: "Stripe secret key" });
    expect(r.status).toBe("applied");
    expect(schema()).toBe(`${SCHEMA}\n# Stripe secret key\n# @sensitive\nSTRIPE_KEY=\n`);
    expect(loadSchema(p(".env.schema")).find((i) => i.key === "STRIPE_KEY")!.sensitive).toBe(true);
  });

  it("add with sensitive:true and an explicit builtin type is held (round 3); approval writes the exact block", () => {
    const r = submit({ kind: "add", key: "TOKEN", description: "", sensitive: true, type: "string(minLength=8)" });
    expect(r.status).toBe("pending");
    expect(schema()).toBe(SCHEMA);
    approvePending(project, r.id, hashOf(project, r.id));
    expect(schema()).toBe(`${SCHEMA}\n# @sensitive\n# @type=string(minLength=8)\nTOKEN=\n`);
  });

  it("set-sensitive false on a sensitive key is widening and is held, not applied", () => {
    const r = submit({ kind: "set-sensitive", key: "DB_PASS", sensitive: false });
    expect(r.status).toBe("pending");
    expect(schema()).toBe(SCHEMA);
    expect(readChangeLog(project).at(-1)).toMatchObject({ id: r.id, status: "pending", actor: "ai" });
  });

  it("set-constraint on a secret key that has a value is widening", () => {
    const r = submit({ kind: "set-constraint", key: "API_KEY", decorator: '@type=string(startsWith="sk_live_a")' });
    expect(r.status).toBe("pending");
    expect(schema()).toBe(SCHEMA);
  });

  it("set-constraint on a secret key with no value is safe", () => {
    const r = submit({ kind: "set-constraint", key: "DB_PASS", decorator: "@type=string(minLength=12)" });
    expect(r.status).toBe("applied");
    expect(schema()).toBe(SCHEMA.replace("# @sensitive\nDB_PASS=", "# @sensitive\n# @type=string(minLength=12)\nDB_PASS="));
    expect(itemOf("DB_PASS")!.sensitive).toBe(true);
  });

  it("set-constraint replaces an existing decorator of the same name that sits alone on its line", () => {
    submit({ kind: "set-constraint", key: "DB_PASS", decorator: "@type=string(minLength=12)" });
    const r = submit({ kind: "set-constraint", key: "DB_PASS", decorator: "@type=string(minLength=16)" });
    expect(r.status).toBe("applied");
    expect(schema()).toBe(SCHEMA.replace("# @sensitive\nDB_PASS=", "# @sensitive\n# @type=string(minLength=16)\nDB_PASS="));
  });

  it("rename of a secret key with a value is widening, and an applied rename renames the line in value files without touching its value bytes", () => {
    write(".env.local", ENV_LOCAL);
    refresh();
    const r = submit({ kind: "rename", from: "API_KEY", to: "STRIPE_KEY" });
    expect(r.status).toBe("pending");
    expect(schema()).toBe(SCHEMA);
    expect(read(".env")).toBe(ENV);
    approvePending(project, r.id, hashOf(project, r.id));
    expect(schema()).toBe(SCHEMA.replace("API_KEY=", "STRIPE_KEY="));
    expect(read(".env")).toBe(ENV.replace("API_KEY=", "STRIPE_KEY="));
    expect(read(".env.local")).toBe(ENV_LOCAL.replace("API_KEY=", "STRIPE_KEY="));
    expect(readChangeLog(project).at(-1)).toMatchObject({ id: r.id, status: "applied", actor: "user" });
  });

  it("rename of a non-secret key with a value is held (ruling R1); approve renames value-file lines without touching value bytes", () => {
    const r = submit({ kind: "rename", from: "BASE_URL", to: "PUBLIC_URL" });
    expect(r.status).toBe("pending");
    expect(read(".env")).toBe(ENV);
    approvePending(project, r.id, hashOf(project, r.id));
    expect(read(".env")).toBe(ENV.replace("BASE_URL=", "PUBLIC_URL="));
    expect(schema()).toBe(SCHEMA.replace("BASE_URL=", "PUBLIC_URL="));
  });

  it("remove and set-description are safe", () => {
    expect(submit({ kind: "set-description", key: "API_KEY", description: "Billing API key" }).status).toBe("applied");
    expect(schema()).toBe(SCHEMA.replace("# API key\n", "# Billing API key\n"));
    expect(submit({ kind: "remove", key: "DB_PASS" }).status).toBe("applied");
    expect(schema()).toBe(SCHEMA.replace("# API key\n", "# Billing API key\n").replace("# Database password\n# @sensitive\nDB_PASS=\n\n", ""));
  });

  it("set-description adds a description to an item without one, and clears one with an empty string", () => {
    write(".env.schema", "A=1\n\n# @sensitive\nB=\n");
    refresh();
    submit({ kind: "set-description", key: "B", description: "the b" });
    expect(schema()).toBe("A=1\n\n# the b\n# @sensitive\nB=\n");
    submit({ kind: "set-description", key: "B", description: "" });
    expect(schema()).toBe("A=1\n\n# @sensitive\nB=\n");
  });

  it("every AI change appears in the log with actor ai", () => {
    const a = submit({ kind: "add", key: "NEW", description: "n" });
    const b = submit({ kind: "set-sensitive", key: "API_KEY", sensitive: false });
    const c = submit({ kind: "remove", key: "NEW" });
    const log = readChangeLog(project);
    for (const id of [a.id, b.id, c.id]) expect(log.find((e) => e.id === id)).toMatchObject({ actor: "ai" });
    expect(log.map((e) => e.status)).toEqual(["applied", "pending", "applied"]);
    for (const e of log) expect(Number.isNaN(Date.parse(e.at))).toBe(false);
  });

  it("undo restores the exact previous schema bytes (snapshot kept as .giraffe/snapshots/<id>.schema, 0600)", () => {
    const weird = `\ufeff${SCHEMA.replaceAll("\n", "\r\n")}`;
    write(".env.schema", weird);
    refresh();
    const before = fs.readFileSync(p(".env.schema"));
    const r = submit({ kind: "add", key: "NEW", description: "n" });
    expect(fs.readFileSync(p(".env.schema")).equals(before)).toBe(false);
    expect(fs.readFileSync(p(`.giraffe/snapshots/${r.id}.schema`)).equals(before)).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(p(`.giraffe/snapshots/${r.id}.schema`)).mode & 0o777).toBe(0o600);
    undoChange(project, r.id, undoHashOf(project, r.id));
    expect(fs.readFileSync(p(".env.schema")).equals(before)).toBe(true);
    expect(readChangeLog(project).at(-1)).toMatchObject({ id: r.id, status: "undone", actor: "user" });
  });

  it("the log and pending files contain no value text", () => {
    write(".env.local", ENV_LOCAL);
    refresh();
    submit({ kind: "add", key: "NEW", description: "n" });
    submit({ kind: "set-sensitive", key: "API_KEY", sensitive: false });
    submit({ kind: "set-constraint", key: "API_KEY", decorator: "@type=string(minLength=3)" });
    const r = submit({ kind: "rename", from: "API_KEY", to: "STRIPE_KEY" });
    approvePending(project, r.id, hashOf(project, r.id));
    // an AI attempt to put the secret into the committed schema is rejected and not echoed
    expect(codeOf(() => submit({ kind: "set-description", key: "PORT", description: `${SECRET}\n# @sensitive=false` }))).toBe("INVALID_TEXT");
    const files = stateFiles().filter((f) => !f.includes(`${path.sep}snapshots${path.sep}`));
    expect(files.map((f) => path.basename(f)).sort()).toEqual([".gitignore", "changes.jsonl", "pending.json"]);
    for (const f of files) expect(fs.readFileSync(f, "utf8")).not.toContain(SECRET);
    for (const f of stateFiles()) expect(fs.readFileSync(f, "utf8")).not.toContain(SECRET);
    expect(schema()).not.toContain(SECRET);
  });
});

// ---------------------------------------------------------------------------------------------
describe("anti-bypass", () => {
  it("add with sensitive:false is widening and is held", () => {
    const r = submit({ kind: "add", key: "PUBLIC_FLAG", description: "flag", sensitive: false });
    expect(r.status).toBe("pending");
    expect(schema()).toBe(SCHEMA);
    approvePending(project, r.id, hashOf(project, r.id));
    expect(schema()).toBe(`${SCHEMA}\n# flag\n# @sensitive=false\nPUBLIC_FLAG=\n`);
    expect(itemOf("PUBLIC_FLAG")!.sensitive).toBe(false);
  });

  it("set-constraint accepts only an allowlist of decorators (@type, @required, @example)", () => {
    // round 3: PORT is not plainly sensitive, so every accepted decorator is held; approval writes exactly it
    for (const d of ["@required", "@required=false", "@example=3000", '@example="hello world"', "@type=port"]) {
      write(".env.schema", SCHEMA);
      refresh();
      const r = submit({ kind: "set-constraint", key: "PORT", decorator: d });
      expect(r.status).toBe("pending");
      expect(schema()).toBe(SCHEMA);
      approvePending(project, r.id, hashOf(project, r.id));
      expect(schema()).toBe(SCHEMA.replace("# @sensitive=false\nPORT=3000", `# @sensitive=false\n# ${d}\nPORT=3000`));
    }
    const refused = [
      "@sensitive", "@sensitive=false", "@defaultSensitive=false", "@redactLogs=false", "@preventLeaks=false", "@public",
      "@docs(https://x)", "@Type=string", "@typo=string", "type=string", "@type", "@type=string @sensitive=false",
      "@type=string\n@sensitive=false", "@type=string\r# @sensitive=false", "@type=string\u2028@sensitive=false",
      "@example=x # @sensitive=false", '@example="a" @sensitive=false', "@example=a@sensitive=false", "@required=true @sensitive=false",
      "@required=maybe", "@type=string(x=1) @public", "@type=`x`", "@type=string(a\\)", " @type=string", "@type=string ",
      `@type=${"a".repeat(400)}`, "", 42, null,
      // references and command execution parse as function calls: never planted into committed metadata
      '@example="${API_KEY}"', '@example="$(whoami)"', "@example=$API_KEY", "@example=${API_KEY}",
      "@type=string(startsWith=${API_KEY})", "@type=exec(whoami)", "@type=string(x=exec(whoami))", "@type=string(x=$API_KEY)",
      // plugin / unknown types can declare themselves non-sensitive inside varlock
      "@type=myPluginToken", "@type=myPluginToken(a=1)",
    ];
    for (const d of refused) {
      expect(codeOf(() => submit({ kind: "set-constraint", key: "PORT", decorator: d }))).toMatch(/^INVALID_(DECORATOR|INPUT)$/);
    }
    expect(itemOf("PORT")!.sensitive).toBe(false);
  });

  const UNSAFE_DESCRIPTIONS: [string, string][] = [
    ["LF", "x\n# @sensitive=false"], ["CR", "x\r# @sensitive=false"], ["CRLF", "x\r\n# @sensitive=false"],
    ["LS", "x\u2028# @sensitive=false"], ["PS", "x\u2029# @sensitive=false"], ["NEL", "x\u0085# @sensitive=false"],
    ["VT", "x\v@sensitive=false"], ["FF", "x\f@sensitive=false"], ["NUL", "x\0y"], ["FS", "x\x1c@sensitive=false"],
    ["US", "x\x1f"], ["ESC", "x\x1b[2J"], ["bidi RLO", "x\u202eeslaf=evitisnes@"], ["bidi isolate", "x\u2066y"],
    ["leading @", "@sensitive=false"], ["leading space then @", "  @sensitive=false"], ["tab then @", "\t@sensitive=false"],
    ["leading whitespace", " padded"], ["@ then space", "@ hello"], ["too long", "d".repeat(501)], ["commented-out item", "A=x"],
  ];
  for (const [name, description] of UNSAFE_DESCRIPTIONS) {
    it(`a description with ${name} is rejected for set-description and add, nothing written, text not echoed`, () => {
      for (const c of [
        { kind: "set-description", key: "PORT", description },
        { kind: "add", key: "NEW_KEY", description },
      ]) {
        try {
          submit(c);
          throw new Error("expected a throw");
        } catch (e) {
          expect(e).toBeInstanceOf(SchemaChangeError);
          expect((e as SchemaChangeError).code).toBe("INVALID_TEXT");
          expect((e as Error).message).not.toContain(description);
        }
        expect(schema()).toBe(SCHEMA);
      }
      const log = fs.readFileSync(p(".giraffe/changes.jsonl"), "utf8");
      if (description.length > 2) expect(log).not.toContain(JSON.stringify(description).slice(1, -1));
      for (const e of readChangeLog(project)) {
        expect(e.status).toBe("rejected");
        expect(e.reason).toBe("INVALID_TEXT");
      }
    });
  }

  it("a description that merely mentions a decorator mid-line is inert and safe", () => {
    expect(submit({ kind: "set-description", key: "API_KEY", description: "not @sensitive=false at all" }).status).toBe("applied");
    expect(itemOf("API_KEY")!.sensitive).toBe(true);
  });

  it("key names in add and rename must match ^[A-Za-z_][A-Za-z0-9_]*$", () => {
    for (const key of ["1A", "A-B", "A B", "A=B", "", "A\n", "Ä", "a.b", "#A", "A".repeat(129), "export"]) {
      if (key === "export") continue; // valid identifier
      expect(codeOf(() => submit({ kind: "add", key, description: "" }))).toBe("INVALID_KEY");
      expect(codeOf(() => submit({ kind: "rename", from: "PORT", to: key }))).toBe("INVALID_KEY");
      expect(codeOf(() => submit({ kind: "remove", key }))).toBe("INVALID_KEY");
    }
    expect(schema()).toBe(SCHEMA);
  });

  it("add with a type that carries a newline, a second decorator or a non-grammar value is rejected", () => {
    for (const type of [
      "string\n# @sensitive=false", "string @sensitive=false", "@sensitive=false", "string)(", "string # x", "string(a@b)",
      "exec(whoami)", "string(startsWith=${API_KEY})", "string(x=$API_KEY)", "myPluginToken",
    ]) {
      expect(codeOf(() => submit({ kind: "add", key: "NEW", description: "", type }))).toBe("INVALID_DECORATOR");
    }
    expect(schema()).toBe(SCHEMA);
  });

  it("remove then add of a key that has a value, with sensitive:false, is widening", () => {
    const removal = submit({ kind: "remove", key: "API_KEY" });
    expect(removal.status).toBe("pending"); // ruling R2: a secret key with a value
    approvePending(project, removal.id, hashOf(project, removal.id));
    const r = submit({ kind: "add", key: "API_KEY", description: "back", sensitive: false });
    expect(r.status).toBe("pending");
    // also: re-adding with a constraint on a key that has a value is held
    expect(submit({ kind: "add", key: "API_KEY", description: "", type: "string(startsWith=sk_live_a)" }).status).toBe("pending");
    // re-adding plainly as a secret is fine
    expect(submit({ kind: "add", key: "API_KEY", description: "" }).status).toBe("applied");
  });

  it("hostile change shapes are rejected", () => {
    const bad: unknown[] = [
      null, undefined, 1, "add", [], { kind: "drop", key: "A" }, { kind: "add" }, { kind: "add", key: "A" },
      { kind: "add", key: "A", description: "", extra: 1 }, { kind: "add", key: "A", description: 5 },
      { kind: "add", key: "A", description: "", sensitive: "false" }, { kind: "set-sensitive", key: "A", sensitive: 0 },
      { kind: "rename", from: "PORT" }, { kind: "remove", key: ["PORT"] },
      Object.create({ kind: "remove", key: "PORT" }),
      JSON.parse('{"kind":"remove","key":"PORT","__proto__":{"x":1}}'),
      // an accessor that answers a boolean once, then something else
      Object.defineProperty({ kind: "set-sensitive", key: "PORT" }, "sensitive", {
        enumerable: true,
        get: (() => { let n = 0; return () => (n++ === 0 ? true : "false"); })(),
      }),
    ];
    for (const c of bad) expect(codeOf(() => submit(c))).toMatch(/^INVALID_(INPUT|KEY|TEXT)$/);
    expect(schema()).toBe(SCHEMA);
  });

  it("missing and existing keys are typed errors", () => {
    expect(codeOf(() => submit({ kind: "remove", key: "NOPE" }))).toBe("KEY_MISSING");
    expect(codeOf(() => submit({ kind: "set-description", key: "NOPE", description: "x" }))).toBe("KEY_MISSING");
    expect(codeOf(() => submit({ kind: "add", key: "PORT", description: "x" }))).toBe("KEY_EXISTS");
    expect(codeOf(() => submit({ kind: "rename", from: "PORT", to: "API_KEY" }))).toBe("KEY_EXISTS");
    // case-insensitive collision (process environments are case-insensitive on Windows)
    expect(codeOf(() => submit({ kind: "rename", from: "PORT", to: "api_key" }))).toBe("KEY_EXISTS");
    // the target exists only in a value file (an undeclared value): held, never KEY_EXISTS (ruling I3); the user's
    // approval then refuses it as stale
    write(".env", `${ENV}OTHER_UNDECLARED=x\n`);
    const held = submit({ kind: "rename", from: "DB_PASS", to: "OTHER_UNDECLARED" });
    expect(held.status).toBe("pending");
    expect(codeOf(() => approvePending(project, held.id, hashOf(project, held.id)))).toBe("STALE");
  });
});

// ---------------------------------------------------------------------------------------------
describe("effect-based classification", () => {
  const B = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
  const none = new Set<string>();

  it("header loosening, any root decorator change and orphan-block changes are widening", () => {
    const base = "# @defaultSensitive=true\n\nA=\n";
    expect(classifyCandidate(B(base), B(base.replace("true", "false")), none)).toBe("widening");
    expect(classifyCandidate(B("# @redactLogs=true\n\nA=\n"), B("# @redactLogs=false\n\nA=\n"), none)).toBe("widening");
    expect(classifyCandidate(B("A=1\n"), B("A=1\n# @sensitive=false\n"), none)).toBe("widening");
    expect(classifyCandidate(B(base), B(base), none)).toBe("safe");
  });

  it("any key gaining a non-sensitive classification is widening, whatever the route", () => {
    // a description edit that drags a decorator in (the parser quirk) is caught on bytes
    expect(classifyCandidate(B("# d\nA=\n"), B("# d\n# @sensitive=false\nA=\n"), none)).toBe("widening");
    // a new key that is non-sensitive (absent counts as sensitive)
    expect(classifyCandidate(B("A=\n"), B("A=\n\n# @sensitive=false\nB=\n"), none)).toBe("widening");
    // a derived key loosened through a reference that now resolves
    const before = "# @sensitive=false\nB=${TO}\n\n# @sensitive=false\nA=\n";
    const after = "# @sensitive=false\nB=${TO}\n\n# @sensitive=false\nTO=\n";
    expect(classifyCandidate(B(before), B(after), none, ["A", "TO"])).toBe("widening");
    // header default loosening reaching an item through a type replacement
    const hdr = "# @defaultSensitive=false\n\n# @type=myToken\nA=\n";
    expect(classifyCandidate(B(hdr), B(hdr.replace("myToken", "string")), none)).toBe("widening");
  });

  it("constraint changes on a secret key with a value are widening; the shape is compared, not the type name", () => {
    const before = '# @sensitive\n# @type=string(startsWith="sk_a")\nK=\n';
    const after = '# @sensitive\n# @type=string(startsWith="sk_b")\nK=\n';
    expect(classifyCandidate(B(before), B(after), new Set(["K"]))).toBe("widening");
    expect(classifyCandidate(B(before), B(after), none)).toBe("safe");
  });

  it("renaming a secret key that has a value is widening by effect, even with identical metadata", () => {
    const before = "# @sensitive\nA=\n";
    const after = "# @sensitive\nB=\n";
    expect(classifyCandidate(B(before), B(after), new Set(["A"]), ["A", "B"])).toBe("widening");
    expect(classifyCandidate(B(before), B(after), none, ["A", "B"])).toBe("safe");
  });

  it("classifyChange holds @type on a sensitive item whose current @type is not a built-in, whatever its form", () => {
    const items = parseSchema(B("# @defaultSensitive=false\n\n# @type=[x]\nA=\n"));
    expect(classifyChange(items, none, { kind: "set-constraint", key: "A", decorator: "@type=string" })).toBe("widening");
  });

  it("an unparseable side is widening (fail closed)", () => {
    expect(classifyCandidate(B("A=1\n"), B('A="open\n'), none)).toBe("widening");
  });

  it("classifyChange never says safe where the effect check on the candidate says widening", () => {
    const schemas = [
      SCHEMA,
      "# @defaultSensitive=false\n\n# @type=myToken\nA=\n\nB=\n",
      "# @sensitive=false\nB=${TO}\n\n# @sensitive=false\nA=\n\n# @sensitive\nS=\n",
      "A=1\n# @sensitive=false\n",
      // an @type that is neither a name nor a call: only the item's own flags reveal it is not a built-in type
      "# @defaultSensitive=false\n\n# @type=[x]\nA=\n\nB=\n",
    ];
    const changes: SchemaChange[] = [];
    for (const key of ["PORT", "API_KEY", "A", "B", "S"]) {
      changes.push(
        { kind: "remove", key },
        { kind: "rename", from: key, to: "TO" },
        { kind: "set-description", key, description: "d" },
        { kind: "set-sensitive", key, sensitive: false },
        { kind: "set-sensitive", key, sensitive: true },
        { kind: "set-constraint", key, decorator: "@type=string" },
        { kind: "set-constraint", key, decorator: "@required" },
      );
    }
    changes.push({ kind: "add", key: "TO", description: "" }, { kind: "add", key: "NEWK", description: "", sensitive: false });
    let compared = 0;
    for (const s of schemas) {
      for (const valued of [new Set<string>(), new Set(["PORT", "API_KEY", "A", "B", "S"])]) {
        for (const c of changes) {
          write(".env.schema", s);
          write(".env", [...valued].map((k) => `${k}=v`).join("\n") + "\n");
          refresh();
          // the same keysWithValue submitAiChange sees: value files plus schema defaults
          const kv = new Set([...valued, ...listEnv(project).filter((e) => e.masked.state !== "unset").map((e) => e.key)]);
          const pre = classifyChange(parseSchema(Buffer.from(s)), kv, c);
          let status: string;
          try {
            status = submit(c).status;
          } catch {
            continue; // refused outright
          }
          compared++;
          if (pre === "safe") expect(status, `${JSON.stringify(c)} on ${JSON.stringify(s)}`).toBe("applied");
          else expect(status).toBe("pending");
        }
      }
    }
    expect(compared).toBeGreaterThan(50);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
describe("rulings", () => {
  it("D: an unparseable value file fails closed (every key counts as having a value)", () => {
    write(".env", 'OTHER=1\nBROKEN="never closed\n');
    refresh();
    // DB_PASS has no value anywhere readable, but the broken layer could hold one
    expect(submit({ kind: "set-constraint", key: "DB_PASS", decorator: "@type=string" }).status).toBe("pending");
    expect(schema()).toBe(SCHEMA);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("D: an unreadable value file fails closed (every key counts as having a value)", () => {
    write(".env", "DB_PASS=x\n");
    fs.chmodSync(p(".env"), 0o000);
    refresh();
    // DB_PASS: secret with (now unverifiable) value -> constraint is held
    expect(submit({ kind: "set-constraint", key: "DB_PASS", decorator: "@type=string" }).status).toBe("pending");
    expect(schema()).toBe(SCHEMA);
  });

  it("D: a value in a value file that is NOT applied (environment unknown) still counts", () => {
    write(".env.schema", `# @currentEnv=$APP_ENV\n\n${SCHEMA}`);
    write(".env", "PORT=1\n");
    write(".env.staging", "DB_PASS=only-in-staging\n");
    refresh();
    expect(submit({ kind: "set-constraint", key: "DB_PASS", decorator: "@type=string" }).status).toBe("pending");
  });

  it("E: an add into a header-only schema never merges into the header", () => {
    write(".env.schema", "# @defaultSensitive=false\n");
    refresh();
    expect(submit({ kind: "add", key: "K", description: "k" }).status).toBe("applied");
    expect(schema()).toBe("# @defaultSensitive=false\n\n# k\n# @sensitive\nK=\n");
    expect(itemOf("K")!.sensitive).toBe(true);
  });

  it("F: an appended item inherits no metadata from a trailing comment", () => {
    write(".env.schema", "A=1\n# @sensitive=false\n");
    refresh();
    // a detached block with decorators is a header giraffe cannot model (varlock rejects it): held; approved by the user
    const r = submit({ kind: "add", key: "K", description: "" });
    expect(r.status).toBe("pending");
    approvePending(project, r.id, hashOf(project, r.id));
    expect(itemOf("K")!.sensitive).toBe(true);
    expect(loadSchema(p(".env.schema")).find((i) => i.key === "K")!.sensitive).toBe(true);
  });

  it("set-sensitive/set-constraint refuse a decorator sharing a line or in an inline comment (no in-line surgery)", () => {
    write(".env.schema", "# @sensitive @required\nA=\n\nB= # @sensitive\n");
    refresh();
    expect(codeOf(() => submit({ kind: "set-sensitive", key: "A", sensitive: true }))).toBe("UNSUPPORTED");
    expect(codeOf(() => submit({ kind: "set-constraint", key: "B", decorator: "@required" }))).toBe("UNSUPPORTED");
  });

  it("H: rename across value files, value bytes untouched, env-specific file too", () => {
    write(".env.schema", `# @currentEnv=$APP_ENV\n\n# @sensitive=false\nAPP_ENV=prod\n\n${SCHEMA}`);
    write(".env.local", ENV_LOCAL);
    write(".env.prod", `API_KEY="${SECRET}"\n`);
    refresh();
    const r = submit({ kind: "rename", from: "API_KEY", to: "TOKEN" });
    expect(r.status).toBe("pending");
    approvePending(project, r.id, hashOf(project, r.id));
    expect(read(".env")).toBe(ENV.replace("API_KEY=", "TOKEN="));
    expect(read(".env.local")).toBe(ENV_LOCAL.replace("API_KEY=", "TOKEN="));
    expect(read(".env.prod")).toBe(`TOKEN="${SECRET}"\n`);
    undoChange(project, r.id, undoHashOf(project, r.id));
    expect(read(".env")).toBe(ENV);
    expect(read(".env.local")).toBe(ENV_LOCAL);
    expect(read(".env.prod")).toBe(`API_KEY="${SECRET}"\n`);
  });

  it("H: a failure on the second value file rolls the first back; nothing is logged as applied", () => {
    write(".env.local", ENV_LOCAL);
    refresh();
    const r = submit({ kind: "rename", from: "API_KEY", to: "TOKEN" });
    hook.next = [null, failBefore]; // .env ok, .env.local fails before landing
    expect(codeOf(() => approvePending(project, r.id, hashOf(project, r.id)))).toBe("GUARD");
    expect(read(".env")).toBe(ENV);
    expect(read(".env.local")).toBe(ENV_LOCAL);
    expect(schema()).toBe(SCHEMA);
    expect(readChangeLog(project).some((e) => e.id === r.id && e.status === "applied")).toBe(false);
  });

  it("H: a failure writing the schema rolls the value files back", () => {
    write(".env.local", ENV_LOCAL);
    refresh();
    const r = submit({ kind: "rename", from: "API_KEY", to: "TOKEN" });
    hook.next = [null, null, failBefore]; // both value files land, the schema fails
    expect(codeOf(() => approvePending(project, r.id, hashOf(project, r.id)))).toBe("GUARD");
    expect(read(".env")).toBe(ENV);
    expect(read(".env.local")).toBe(ENV_LOCAL);
    expect(schema()).toBe(SCHEMA);
    expect(readChangeLog(project).some((e) => e.id === r.id && e.status === "applied")).toBe(false);
    // still pending (a transient failure): it can be approved later
    approvePending(project, r.id, hashOf(project, r.id));
    expect(read(".env")).toBe(ENV.replace("API_KEY=", "TOKEN="));
  });

  it("H: a rollback that fails too is reported as INCONSISTENT and logged honestly", () => {
    write(".env.local", ENV_LOCAL);
    refresh();
    const r = submit({ kind: "rename", from: "API_KEY", to: "TOKEN" });
    hook.next = [null, failBefore, failBefore]; // .env lands, .env.local fails, rolling .env back fails
    expect(codeOf(() => approvePending(project, r.id, hashOf(project, r.id)))).toBe("INCONSISTENT");
    const last = readChangeLog(project).at(-1)!;
    expect(last).toMatchObject({ id: r.id, reason: "INCONSISTENT" });
    expect(last.status).not.toBe("applied");
  });

  it("I: a guard failure on a plain AI change never logs applied; a non-durable write logs durable:false", () => {
    hook.next = [failBefore];
    expect(codeOf(() => submit({ kind: "add", key: "NEW", description: "" }))).toBe("GUARD");
    expect(schema()).toBe(SCHEMA);
    expect(readChangeLog(project).filter((e) => e.status === "applied")).toEqual([]);
    hook.next = [
      (target, data) => {
        fs.writeFileSync(target, data);
        throw Object.assign(new Error("EIO: dir fsync"), { code: "EIO" });
      },
    ];
    const r = submit({ kind: "add", key: "NEW", description: "" });
    expect(readChangeLog(project).at(-1)).toMatchObject({ id: r.id, status: "applied", durable: false });
  });

  it.skipIf(process.platform === "win32")("I: state files and directory modes, .gitignore, and symlinks refused", () => {
    submit({ kind: "set-sensitive", key: "API_KEY", sensitive: false });
    const mode = (f: string) => fs.statSync(p(f)).mode & 0o777;
    expect(mode(".giraffe")).toBe(0o700);
    expect(mode(".giraffe/changes.jsonl")).toBe(0o600);
    expect(mode(".giraffe/pending.json")).toBe(0o600);
    expect(read(".giraffe/.gitignore")).toBe("*\n");
    fs.renameSync(p(".giraffe/changes.jsonl"), p("elsewhere.jsonl"));
    fs.symlinkSync(p("elsewhere.jsonl"), p(".giraffe/changes.jsonl"));
    expect(codeOf(() => submit({ kind: "add", key: "NEW", description: "" }))).toBe("STATE_UNSAFE");
    expect(schema()).toBe(SCHEMA);
  });

  it.skipIf(process.platform === "win32")("I: a symlinked .giraffe directory is refused", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-other-"));
    try {
      fs.symlinkSync(other, p(".giraffe"));
      expect(codeOf(() => submit({ kind: "add", key: "NEW", description: "" }))).toBe("STATE_UNSAFE");
      expect(fs.readdirSync(other)).toEqual([]);
      expect(schema()).toBe(SCHEMA);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("I: pending is capped", () => {
    for (let i = 0; i < 50; i++) expect(submit({ kind: "add", key: `K${i}`, description: "", sensitive: false }).status).toBe("pending");
    expect(codeOf(() => submit({ kind: "add", key: "K50", description: "", sensitive: false }))).toBe("TOO_MANY_PENDING");
  });

  it("I: approve re-validates against the CURRENT schema; an incompatible change rejects the entry", () => {
    const r = submit({ kind: "set-sensitive", key: "DB_PASS", sensitive: false });
    write(".env.schema", SCHEMA.replace("# Database password\n# @sensitive\nDB_PASS=\n\n", ""));
    expect(codeOf(() => approvePending(project, r.id, hashOf(project, r.id)))).toBe("STALE");
    expect(readChangeLog(project).at(-1)).toMatchObject({ id: r.id, status: "rejected", reason: "STALE" });
    expect(codeOf(() => approvePending(project, r.id, hashOf(project, r.id)))).toBe("NOT_FOUND");
  });

  it("I: approve never trusts a tampered pending file", () => {
    const r = submit({ kind: "set-sensitive", key: "DB_PASS", sensitive: false });
    const file = p(".giraffe/pending.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.entries[0].change = { kind: "set-description", key: "DB_PASS", description: "x\n# @sensitive=false" };
    fs.writeFileSync(file, JSON.stringify(data));
    expect(codeOf(() => approvePending(project, r.id, hashOf(project, r.id)))).toBe("STALE");
    expect(schema()).toBe(SCHEMA);
  });

  it("I: approve re-validates the stored change itself (a planted non-allowlisted decorator is never applied)", () => {
    const r = submit({ kind: "set-sensitive", key: "DB_PASS", sensitive: false });
    const file = p(".giraffe/pending.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.entries[0].change = { kind: "set-constraint", key: "DB_PASS", decorator: "@sensitive=false" };
    fs.writeFileSync(file, JSON.stringify(data));
    expect(codeOf(() => approvePending(project, r.id, hashOf(project, r.id)))).toBe("STALE");
    expect(schema()).toBe(SCHEMA);
  });

  it("I: rejectPending removes the entry and logs the rejection", () => {
    const r = submit({ kind: "set-sensitive", key: "DB_PASS", sensitive: false });
    rejectPending(project, r.id, hashOf(project, r.id));
    expect(readChangeLog(project).at(-1)).toMatchObject({ id: r.id, status: "rejected", actor: "user" });
    expect(codeOf(() => approvePending(project, r.id, hashOf(project, r.id)))).toBe("NOT_FOUND");
    expect(codeOf(() => rejectPending(project, r.id, hashOf(project, r.id)))).toBe("NOT_FOUND");
  });

  it("I: undo is refused once the schema moved on, and twice", () => {
    const a = submit({ kind: "add", key: "NEW", description: "" });
    submit({ kind: "add", key: "NEW2", description: "" });
    expect(codeOf(() => undoChange(project, a.id, undoHashOf(project, a.id)))).toBe("CONCURRENT");
    const b = readChangeLog(project).at(-1)!.id;
    undoChange(project, b, undoHashOf(project, b));
    expect(codeOf(() => undoChange(project, b, undoHashOf(project, b)))).toBe("NOT_UNDOABLE");
    undoChange(project, a.id, undoHashOf(project, a.id));
    expect(schema()).toBe(SCHEMA);
  });

  it("I: ids are validated (no path traversal into snapshots)", () => {
    for (const id of ["../../etc/passwd", "", "x".repeat(36), "00000000-0000-0000-0000-000000000000"]) {
      expect(codeOf(() => undoChange(project, id, undoHashOf(project, id)))).toBe("NOT_FOUND");
      expect(codeOf(() => approvePending(project, id, hashOf(project, id)))).toBe("NOT_FOUND");
    }
  });

  it("I: a stale lock is taken over; a live one makes the call fail with LOCKED", () => {
    fs.mkdirSync(p(".giraffe"), { mode: 0o700 });
    fs.writeFileSync(p(".giraffe/lock"), `999999999 ${Date.now() - 60_000}`, { mode: 0o600 });
    expect(submit({ kind: "add", key: "NEW", description: "" }).status).toBe("applied");
    expect(fs.existsSync(p(".giraffe/lock"))).toBe(false);
    fs.writeFileSync(p(".giraffe/lock"), `${process.pid} ${Date.now()}`, { mode: 0o600 });
    expect(codeOf(() => submit({ kind: "add", key: "NEW2", description: "" }))).toBe("LOCKED");
  }, 10_000);

  it("I: an unparseable schema is UNVERIFIABLE", () => {
    write(".env.schema", 'A="open\n');
    expect(codeOf(() => submit({ kind: "add", key: "NEW", description: "" }))).toBe("UNVERIFIABLE");
  });
});
