// Fix round 1 for Task 11: reviewer probes reproduced as tests (C1, I1-I5, rulings R1/R2, minors a-d).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseEnvSpecDotEnvFile } from "@env-spec/parser";
import { findProject, type Project } from "../../src/core/project.js";
import { listEnv } from "../../src/core/status.js";
import { isUnsafeText } from "../../src/core/text-safety.js";
import {
  SchemaChangeError,
  approvePending,
  listPendingChanges,
  classifyCandidate,
  readChangeLog,
  submitAiChange,
  type SchemaChange,
} from "../../src/core/schema-edit.js";

/** Task 13: approvePending requires the hash the UI showed; this is what GET /api/changes would return. */
const hashOf = (pr: Project, id: string): string => listPendingChanges(pr).find((e) => e.id === id)?.hash ?? "0".repeat(64);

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
const failBefore = () => {
  throw Object.assign(new Error("EIO: injected /secret/path"), { code: "EIO" });
};

const SECRET = "sk_live_PLANTED_SECRET_123";
let dir: string;
let project: Project;
const p = (name: string) => path.join(dir, name);
const write = (name: string, s: string) => fs.writeFileSync(p(name), s);
const read = (name: string) => fs.readFileSync(p(name), "utf8");
const refresh = () => (project = findProject(dir));
const submit = (c: unknown, proj: Project = project) => submitAiChange(proj, c as SchemaChange);
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(SchemaChangeError);
    return (e as SchemaChangeError).code;
  }
  throw new Error("expected a throw");
};
/** The outcome of a submit: its status, or the error code. Never "applied" in the hold cases. */
const outcome = (c: unknown, proj: Project = project): string => {
  try {
    return submit(c, proj).status;
  } catch (e) {
    return (e as SchemaChangeError).code;
  }
};
const entry = (key: string) => listEnv(findProject(dir)).find((e) => e.key === key);

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-schema-fix-")));
  hook.next = [];
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("C1: the project is re-discovered under the lock; rename targets inherit nothing", () => {
  const SCHEMA = "# @sensitive=false\nBASE_URL=https://example.com\n\n# Stripe key\n# @sensitive\nSTRIPE_KEY=\n";

  it("a value file created after findProject still counts (remove held; rename onto the secret name never applied)", () => {
    write(".env.schema", SCHEMA);
    const serverProject = findProject(dir); // snapshot: no value files yet
    write(".env.local", `STRIPE_KEY=${SECRET}\nSTRIPE_KEY_2=${SECRET}2\n`);
    expect(outcome({ kind: "remove", key: "STRIPE_KEY" }, serverProject)).toBe("pending");
    // STRIPE_KEY is still in the schema (its removal is only pending): visible, so KEY_EXISTS is not an oracle
    expect(outcome({ kind: "rename", from: "BASE_URL", to: "STRIPE_KEY" }, serverProject)).toBe("KEY_EXISTS");
    // a name that exists only in the value file created after the snapshot: held
    expect(outcome({ kind: "rename", from: "BASE_URL", to: "STRIPE_KEY_2" }, serverProject)).toBe("pending");
    expect(entry("STRIPE_KEY")!.sensitive).toBe(true);
    expect(entry("STRIPE_KEY_2")!.sensitive).toBe(true);
  });

  it("after the user removes the secret key, the AI renaming a public key onto its name is held", () => {
    write(".env.schema", SCHEMA);
    const serverProject = findProject(dir);
    write(".env.local", `STRIPE_KEY=${SECRET}\n`);
    const r = submit({ kind: "remove", key: "STRIPE_KEY" }, serverProject);
    approvePending(serverProject, r.id, hashOf(serverProject, r.id));
    expect(outcome({ kind: "rename", from: "BASE_URL", to: "STRIPE_KEY" }, serverProject)).toBe("pending");
    expect(entry("STRIPE_KEY")!.sensitive).toBe(true);
    expect(read(".env.schema")).not.toContain("STRIPE_KEY=");
  });

  it("classifyCandidate: a target with a value is widening, with or without the rename hint", () => {
    const before = new Uint8Array(Buffer.from("# @sensitive=false\nLOG=\n"));
    const after = new Uint8Array(Buffer.from("# @sensitive=false\nNEW_SECRET=\n"));
    expect(classifyCandidate(before, after, new Set(["NEW_SECRET"]))).toBe("widening");
    expect(classifyCandidate(before, after, new Set(["NEW_SECRET"]), ["LOG", "NEW_SECRET"])).toBe("widening");
    // with no value anywhere: the new name still gains a non-sensitive classification (no inheritance from the source)
    expect(classifyCandidate(before, after, new Set(), ["LOG", "NEW_SECRET"])).toBe("widening");
  });

  it("approval renames the key in a value file created after the caller's Project snapshot", () => {
    write(".env.schema", "# @sensitive\nA=\n");
    write(".env", "A=1\n");
    const serverProject = findProject(dir); // knows only .env
    const r = submit({ kind: "rename", from: "A", to: "B" }, serverProject);
    expect(r.status).toBe("pending");
    write(".env.local", "A=2\n");
    approvePending(serverProject, r.id, hashOf(serverProject, r.id));
    expect(read(".env")).toBe("B=1\n");
    expect(read(".env.local")).toBe("B=2\n");
  });
});

describe("I1: 'secret' includes the layered (value-file) sensitivity", () => {
  const SCHEMA = "# @sensitive=false\nPORT=\n\n# @sensitive=false\nOTHER=\n";

  it("a value file marking the key @sensitive holds set-constraint and rename (round 3: and every other edit)", () => {
    write(".env.schema", SCHEMA);
    write(".env.local", "# @sensitive\nPORT=hunter2hunter2\n");
    refresh();
    // round 3: a value file carrying any decorator holds everything; approving applies the exact intended bytes
    const r = submit({ kind: "set-description", key: "OTHER", description: "other" });
    expect(r.status).toBe("pending");
    expect(outcome({ kind: "set-description", key: "PORT", description: "port" })).toBe("pending");
    expect(read(".env.schema")).toBe(SCHEMA);
    approvePending(findProject(dir), r.id, hashOf(findProject(dir), r.id));
    expect(read(".env.schema")).toBe("# @sensitive=false\nPORT=\n\n# other\n# @sensitive=false\nOTHER=\n");
    write(".env.schema", SCHEMA);
    expect(entry("PORT")!.sensitive).toBe(true);
    expect(outcome({ kind: "set-constraint", key: "PORT", decorator: "@type=port" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "PORT", to: "PORT2" })).toBe("pending");
    expect(read(".env.schema")).toBe(SCHEMA);
  });

  it("a value file's own @defaultSensitive=true header holds set-constraint", () => {
    write(".env.schema", SCHEMA);
    write(".env.local", "# @defaultSensitive=true\n\nPORT=hunter2hunter2\n");
    refresh();
    expect(entry("PORT")!.sensitive).toBe(true);
    expect(outcome({ kind: "set-constraint", key: "PORT", decorator: "@type=port" })).toBe("pending");
  });

  it("a custom @type in a value file holds set-constraint", () => {
    write(".env.schema", SCHEMA);
    write(".env.local", "# @type=myToken\nPORT=hunter2hunter2\n");
    refresh();
    expect(entry("PORT")!.sensitive).toBe(true);
    expect(outcome({ kind: "set-constraint", key: "PORT", decorator: "@type=port" })).toBe("pending");
  });

  it("removing the @currentEnv key (which would un-apply a file that marks K sensitive) is held", () => {
    write(".env.schema", "# @currentEnv=$APP_ENV\n\n# @sensitive=false\nAPP_ENV=prod\n\n# @sensitive=false\nK=\n");
    write(".env", "K=dev-value-1234567890\n");
    write(".env.prod", "# @sensitive\nK=prod-secret-1234567890\n");
    refresh();
    expect(entry("K")!.sensitive).toBe(true);
    expect(outcome({ kind: "remove", key: "APP_ENV" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "APP_ENV", to: "APP_ENV2" })).toBe("pending");
    expect(outcome({ kind: "set-description", key: "APP_ENV", description: "env" })).toBe("pending");
    expect(entry("K")!.sensitive).toBe(true);
  });
});

describe("I2: decorators are replaced in place; @sensitive/@public order never changes", () => {
  const order = (s: string) => parseEnvSpecDotEnvFile(s).configItems[0]!.decoratorsArray.map((d) => d.name);

  it("a decorator is replaced in place (order kept)", () => {
    write(".env.schema", "# token\n# @sensitive\n# @type=string\n# @required\nK=\n");
    refresh();
    expect(submit({ kind: "set-constraint", key: "K", decorator: "@type=url" }).status).toBe("applied");
    expect(read(".env.schema")).toBe("# token\n# @sensitive\n# @type=url\n# @required\nK=\n");
    expect(order(read(".env.schema"))).toEqual(["sensitive", "type", "required"]);
    // round 3: without its own @sensitive the item is not plain: held, bytes kept, approval writes it in place
    write(".env.schema", "# token\n# @type=string\n# @required\nK=\n");
    refresh();
    const r = submit({ kind: "set-constraint", key: "K", decorator: "@type=url" });
    expect(r.status).toBe("pending");
    expect(read(".env.schema")).toBe("# token\n# @type=string\n# @required\nK=\n");
    approvePending(findProject(dir), r.id, hashOf(findProject(dir), r.id));
    expect(read(".env.schema")).toBe("# token\n# @type=url\n# @required\nK=\n");
    expect(order(read(".env.schema"))).toEqual(["type", "required"]);
  });

  it("round 2: any @sensitive edit next to @public is refused, in either order, bytes untouched", () => {
    for (const s of ["# token\n# @sensitive=false\n# @public\nK=\n", "# token\n# @sensitive\n# @public\nK=\n"]) {
      write(".env.schema", s);
      refresh();
      expect(codeOf(() => submit({ kind: "set-sensitive", key: "K", sensitive: true }))).toBe("UNSUPPORTED");
      expect(read(".env.schema")).toBe(s);
    }
  });

  it("adding @sensitive after an existing @public (public would win) is refused", () => {
    write(".env.schema", "# @public\nK=\n");
    refresh();
    expect(codeOf(() => submit({ kind: "set-sensitive", key: "K", sensitive: true }))).toBe("UNSUPPORTED");
  });

  it("two lines with the same decorator are refused (no reordering)", () => {
    write(".env.schema", "# @type=string\n# @required\n# @type=url\nK=\n");
    refresh();
    expect(codeOf(() => submit({ kind: "set-constraint", key: "K", decorator: "@type=email" }))).toBe("UNSUPPORTED");
  });
});

describe("I3: withheld names are refused uniformly; hidden names never answer KEY_EXISTS", () => {
  const SCHEMA = "# @sensitive\nDB_PASS=\n";
  const HIDDEN = "Zq9xLmP2vR7tY4wK8nB3cH6jD1fG5sA0";

  it("a withheld-looking target is INVALID_KEY whether or not it exists", () => {
    write(".env.schema", SCHEMA);
    write(".env", `${HIDDEN}=x\n`);
    refresh();
    for (const to of [HIDDEN, `${HIDDEN.slice(0, -1)}1`]) {
      expect(codeOf(() => submit({ kind: "rename", from: "DB_PASS", to }))).toBe("INVALID_KEY");
      expect(codeOf(() => submit({ kind: "add", key: to, description: "" }))).toBe("INVALID_KEY");
    }
  });

  it("with a value file that is not applied, every rename is held (present or absent target alike)", () => {
    write(".env.schema", SCHEMA);
    write(".env.prod", "PROD_ONLY=x\n");
    refresh();
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "PROD_ONLY" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "NOWHERE" })).toBe("pending");
    expect(outcome({ kind: "add", key: "PROD_ONLY", description: "", type: "string" })).toBe("pending");
    expect(outcome({ kind: "add", key: "NOWHERE2", description: "", type: "string" })).toBe("pending");
  });

  it("a rename onto a name that exists only in a value file is held, not KEY_EXISTS", () => {
    write(".env.schema", SCHEMA);
    write(".env", "ONLY_IN_VALUES=x\n");
    refresh();
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "ONLY_IN_VALUES" })).toBe("pending");
  });

  it("R1: a rename of a key with no value anywhere (all layers readable) is still applied", () => {
    write(".env.schema", SCHEMA);
    write(".env", "OTHER=1\n");
    refresh();
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "DATABASE_PASSWORD" })).toBe("applied");
  });
});

describe("I4: value-file entries dropped by the allowlist fail closed", () => {
  it.skipIf(process.platform === "win32")("a .env.local symlinked outside the project", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "vals"), "DB_PASS=hunter2hunter2\n");
      write(".env.schema", "# @sensitive\nDB_PASS=\n");
      fs.symlinkSync(path.join(outside, "vals"), p(".env.local"));
      refresh();
      expect(project.valueFiles).not.toContain(".env.local");
      expect(outcome({ kind: "set-constraint", key: "DB_PASS", decorator: "@type=string" })).toBe("pending");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a .env.local that is a directory", () => {
    write(".env.schema", "# @sensitive\nDB_PASS=\n");
    fs.mkdirSync(p(".env.local"));
    refresh();
    expect(outcome({ kind: "set-constraint", key: "DB_PASS", decorator: "@type=string" })).toBe("pending");
  });
});

describe("I5: every invisible / format / private-use character is unsafe", () => {
  const CHARS: [string, string][] = [
    ["ALM U+061C", "\u061c"], ["LRM U+200E", "\u200e"], ["RLM U+200F", "\u200f"], ["ZWSP U+200B", "\u200b"],
    ["ZWJ U+200D", "\u200d"], ["WJ U+2060", "\u2060"], ["BOM mid-string", "\ufeff"], ["TAG U+E0001", "\u{e0001}"],
    ["TAG U+E0041", "\u{e0041}"], ["private use U+E000", "\ue000"], ["private use plane 15", "\u{f0000}"],
    ["lone high surrogate", "\ud800"], ["lone low surrogate", "\udc00"], ["DEL", "\x7f"], ["soft hyphen U+00AD", "\u00ad"],
  ];
  for (const [name, ch] of CHARS) {
    it(`${name} is rejected as a description`, () => {
      expect(isUnsafeText(`a${ch}b`)).toBe(true);
      write(".env.schema", "# @sensitive\nK=\n");
      refresh();
      expect(codeOf(() => submit({ kind: "set-description", key: "K", description: `a${ch}b` }))).toBe("INVALID_TEXT");
    });
  }
  it("tab, accents, CJK and emoji (a valid surrogate pair) stay allowed", () => {
    expect(isUnsafeText("a\tb café 日本 🦒")).toBe(false);
  });
});

describe("R2: remove of a secret key that has a value is held", () => {
  it("held with a value, applied without", () => {
    write(".env.schema", "# @sensitive\nA=\n\n# @sensitive\nB=\n");
    write(".env", "A=hunter2hunter2\n");
    refresh();
    expect(outcome({ kind: "remove", key: "A" })).toBe("pending");
    expect(outcome({ kind: "remove", key: "B" })).toBe("applied");
  });
});

describe("minors", () => {
  const SCHEMA = "# @sensitive\nA=\n\n# @sensitive=false\nB=\n";

  it("(a) a hard-linked state file is refused", () => {
    write(".env.schema", SCHEMA);
    refresh();
    submit({ kind: "add", key: "N1", description: "" });
    fs.linkSync(p(".giraffe/changes.jsonl"), p("linked.jsonl"));
    expect(codeOf(() => submit({ kind: "add", key: "N2", description: "" }))).toBe("STATE_UNSAFE");
    expect(read(".env.schema")).not.toContain("N2=");
  });

  it("(b) a failed restore is RESTORE_FAILED and never claims nothing changed", () => {
    write(".env.schema", SCHEMA);
    refresh();
    hook.next = [
      (target) => {
        fs.writeFileSync(target, "garbage");
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      },
      failBefore,
    ];
    try {
      submit({ kind: "add", key: "N", description: "" });
      throw new Error("expected a throw");
    } catch (e) {
      expect((e as SchemaChangeError).code).toBe("RESTORE_FAILED");
      expect((e as Error).message).not.toMatch(/nothing was changed/i);
      expect((e as Error).message).not.toContain(dir);
    }
  });

  it("(b) a rollback keeps going after one file fails, and reports how many failed", () => {
    write(".env.schema", "# @sensitive=false\nA=\n");
    write(".env", "A=1\n");
    write(".env.local", "A=2\n");
    refresh();
    const r = submit({ kind: "rename", from: "A", to: "Z" });
    expect(r.status).toBe("pending");
    // .env ok, .env.local ok, schema fails, rollback of .env.local fails, rollback of .env must still run
    hook.next = [null, null, failBefore, failBefore];
    try {
      approvePending(project, r.id, hashOf(project, r.id));
      throw new Error("expected a throw");
    } catch (e) {
      expect((e as SchemaChangeError).code).toBe("INCONSISTENT");
      expect((e as SchemaChangeError & { failedRollbacks?: number }).failedRollbacks).toBe(1);
    }
    expect(read(".env")).toBe("A=1\n");
  });

  it("(b) hostile input objects never surface a raw error", () => {
    write(".env.schema", SCHEMA);
    refresh();
    const throwing = Object.defineProperty({}, "kind", { enumerable: true, get: () => { throw new Error("raw /secret"); } });
    const proxy = new Proxy({}, { ownKeys: () => { throw new Error("raw"); }, getPrototypeOf: () => Object.prototype });
    expect(codeOf(() => submit(throwing))).toBe("INVALID_INPUT");
    expect(codeOf(() => submit(proxy))).toBe("INVALID_INPUT");
  });

  it("(c) rejected-proposal logging is capped", () => {
    write(".env.schema", SCHEMA);
    refresh();
    for (let i = 0; i < 130; i++) codeOf(() => submit({ kind: "remove", key: "1bad" }));
    const rejected = readChangeLog(project).filter((e) => e.status === "rejected");
    expect(rejected.length).toBeLessThanOrEqual(101);
    expect(rejected.at(-1)!.reason).toBe("REJECTED_LOG_CAP");
  });

  it("(d) a `# ---` divider bounds an item's block: set-description is accurate", () => {
    write(".env.schema", "# header note\n# ---\n# @sensitive\nK=\n");
    refresh();
    expect(submit({ kind: "set-description", key: "K", description: "the key" }).status).toBe("applied");
    expect(read(".env.schema")).toBe("# header note\n# ---\n# the key\n# @sensitive\nK=\n");
  });
});
