// Fix round 4 for Task 11: undeclared references (N-1, N-2) and implausible sensitivity (N-3).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProject, type Project } from "../../src/core/project.js";
import {
  SchemaChangeError,
  approvePending,
  listPendingChanges,
  classifyChange,
  submitAiChange,
  undeclaredReferencesExist,
  type SchemaChange,
} from "../../src/core/schema-edit.js";
import { parseSchema } from "../../src/core/schema.js";

/** Task 13: approvePending requires the hash the UI showed; this is what GET /api/changes would return. */
const hashOf = (pr: Project, id: string): string => listPendingChanges(pr).find((e) => e.id === id)?.hash ?? "0".repeat(64);

let dir: string;
let project: Project;
const p = (name: string) => path.join(dir, name);
const write = (name: string, s: string) => fs.writeFileSync(p(name), s);
const read = (name: string) => fs.readFileSync(p(name), "utf8");
const refresh = () => (project = findProject(dir));
const outcome = (c: unknown): string => {
  try {
    return submitAiChange(project, c as SchemaChange).status;
  } catch (e) {
    expect(e).toBeInstanceOf(SchemaChangeError);
    return (e as SchemaChangeError).code;
  }
};
/** Held, nothing written; approving it as the user then writes exactly `approved`. */
const heldThenApproved = (c: SchemaChange, approved: string) => {
  const before = read(".env.schema");
  const r = submitAiChange(project, c);
  expect(r.status, JSON.stringify(c)).toBe("pending");
  expect(read(".env.schema")).toBe(before);
  approvePending(project, r.id, hashOf(project, r.id));
  expect(read(".env.schema")).toBe(approved);
};
const applied = (c: SchemaChange) => {
  const before = read(".env.schema");
  expect(outcome(c), JSON.stringify(c)).toBe("applied");
  expect(read(".env.schema")).not.toBe(before);
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-schema-r4-")));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("N-1: a value-file reference to an undeclared name holds every add and rename", () => {
  const SCHEMA = "# @defaultSensitive=false\n\nPORT=\n\n# @sensitive\n# @optional\nA=\n";
  const FORMS = ["${T_TOKEN}", "$T_TOKEN", "ref(T_TOKEN)", '"pre-${T_TOKEN}"', "`pre${T_TOKEN}`", '"""\npre${T_TOKEN}\n"""'];
  for (const file of [".env", ".env.local", ".env.production"]) {
    for (const form of FORMS) {
      it(`${file}: PORT=${JSON.stringify(form)}: add T_TOKEN and rename A->T_TOKEN are held`, () => {
        write(".env.schema", SCHEMA);
        write(file, `PORT=${form}\n`);
        refresh();
        heldThenApproved({ kind: "add", key: "T_TOKEN", description: "" }, `${SCHEMA}\n# @sensitive\nT_TOKEN=\n`);
        write(".env.schema", SCHEMA);
        refresh();
        heldThenApproved({ kind: "rename", from: "A", to: "T_TOKEN" }, SCHEMA.replace("\nA=\n", "\nT_TOKEN=\n"));
      });
    }
  }
  it("an unrelated name is held too (the rule does not depend on the proposed name)", () => {
    write(".env.schema", SCHEMA);
    write(".env", "PORT=${T_TOKEN}\n");
    refresh();
    heldThenApproved({ kind: "add", key: "SOMETHING_ELSE", description: "" }, `${SCHEMA}\n# @sensitive\nSOMETHING_ELSE=\n`);
  });
  it("a reference to a DECLARED key does not hold adds", () => {
    write(".env.schema", `${SCHEMA}\n# @sensitive\nT_TOKEN=\n`);
    write(".env", "PORT=${T_TOKEN}\n");
    refresh();
    applied({ kind: "add", key: "NEW_SECRET", description: "" });
  });
});

describe("N-2: the verdict is uniform (no oracle on secret fragments)", () => {
  const cases: Array<[string, string, string | undefined]> = [
    ["schema value", "# @sensitive\nDB_PASS=hunter$tw0rd\n\n# @sensitive\nA=\n", undefined],
    ["schema value $$", "# @sensitive\nDB_PASS=p4$$tw0rd\n\n# @sensitive\nA=\n", undefined],
    ['schema value "${}"', '# @sensitive\nDB_PASS="hunter${tw0rd}"\n\n# @sensitive\nA=\n', undefined],
    [".env value", "# @sensitive\nDB_PASS=\n\n# @sensitive\nA=\n", "DB_PASS=hunter$tw0rd\n"],
    [".env value $$", "# @sensitive\nDB_PASS=\n\n# @sensitive\nA=\n", "DB_PASS=p4$$tw0rd\n"],
    ["schema decorator", "# @sensitive\n# @required=$tw0rd\nDB_PASS=\n\n# @sensitive\nA=\n", undefined],
  ];
  for (const [label, schema, env] of cases) {
    it(`${label}: add tw0rd / tw0rx and rename A->tw0rd / tw0rx are all held`, () => {
      for (const c of [
        { kind: "add", key: "tw0rd", description: "" },
        { kind: "add", key: "tw0rx", description: "" },
        { kind: "rename", from: "A", to: "tw0rd" },
        { kind: "rename", from: "A", to: "tw0rx" },
      ] as SchemaChange[]) {
        write(".env.schema", schema);
        if (env !== undefined) write(".env", env);
        refresh();
        expect(outcome(c), `${label} ${JSON.stringify(c)}`).toBe("pending");
        expect(read(".env.schema")).toBe(schema);
      }
    });
  }
  it("with no references anywhere, both names apply", () => {
    for (const c of [
      { kind: "add", key: "tw0rd", description: "" },
      { kind: "add", key: "tw0rx", description: "" },
      { kind: "rename", from: "A", to: "tw0rd" },
      { kind: "rename", from: "A", to: "tw0rx" },
    ] as SchemaChange[]) {
      write(".env.schema", "# @sensitive\nDB_PASS=\n\n# @sensitive\nA=\n");
      write(".env", "DB_PASS=hunter2\n");
      refresh();
      expect(outcome(c), JSON.stringify(c)).toBe("applied");
    }
  });
  it("a single-quoted '${T}' is not a reference (the parser does not expand it)", () => {
    write(".env.schema", "# @sensitive\nDB_PASS=\n\n# @sensitive\nA=\n");
    write(".env", "DB_PASS='x${T}'\n");
    refresh();
    applied({ kind: "add", key: "T", description: "" });
  });
  it("a root-header reference to an undeclared name holds adds", () => {
    write(".env.schema", "# @currentEnv=$APP_ENV\n\n# @sensitive\nA=\n");
    refresh();
    expect(outcome({ kind: "add", key: "X", description: "" })).toBe("pending");
  });
});

describe("undeclaredReferencesExist: booleans only", () => {
  it("returns a boolean, prints nothing, and fails closed", () => {
    const spies = (["log", "error", "warn", "info", "debug"] as const).map((m) => vi.spyOn(console, m));
    try {
      write(".env.schema", "# @sensitive\nA=\n");
      write(".env", "A=p4$$s3cr3tfragment\n");
      refresh();
      const yes = undeclaredReferencesExist(project, fs.readFileSync(p(".env.schema")));
      expect(yes).toBe(true);
      write(".env", "A='p4$$s3cr3tfragment'\n");
      const no = undeclaredReferencesExist(project, fs.readFileSync(p(".env.schema")));
      expect(no).toBe(false);
      // unparseable value file: fails closed
      write(".env", 'A="unterminated\n');
      expect(undeclaredReferencesExist(project, fs.readFileSync(p(".env.schema")))).toBe(true);
      // unparseable schema: fails closed
      expect(undeclaredReferencesExist(project, Buffer.from('A="unterminated\n'))).toBe(true);
      // a ref whose name is not static: fails closed
      write(".env", "A=ok\n");
      expect(undeclaredReferencesExist(project, Buffer.from("# @sensitive\nA=ref(concat(a, b))\n"))).toBe(true);
      // decorators: item, root header, detached block (the helper alone, without classifyChange / allowlistHolds)
      expect(undeclaredReferencesExist(project, Buffer.from("# @sensitive\n# @required=$X\nA=\n"))).toBe(true);
      expect(undeclaredReferencesExist(project, Buffer.from("# @currentEnv=$X\n\n# @sensitive\nA=\n"))).toBe(true);
      expect(undeclaredReferencesExist(project, Buffer.from("# @sensitive\nA=\n\n# @x=$X\n\n# @sensitive\nB=\n"))).toBe(true);
      expect(undeclaredReferencesExist(project, Buffer.from("# @sensitive\n# @required=$A\nA=\n"))).toBe(false);
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
  it("a value-file entry the project does not list (refused, or created after the snapshot) fails closed", () => {
    write(".env.schema", "# @sensitive\nA=\n");
    write(".env", "A=1\n");
    refresh();
    expect(undeclaredReferencesExist(project, fs.readFileSync(p(".env.schema")))).toBe(false);
    write(".env.local", "A=1\n"); // not in project.valueFiles: its contents were never scanned
    expect(undeclaredReferencesExist(project, fs.readFileSync(p(".env.schema")))).toBe(true);
  });
  it("a value file that cannot be read fails closed", () => {
    write(".env.schema", "# @sensitive\nA=\n");
    write(".env", "A=1\n");
    refresh();
    fs.rmSync(p(".env"));
    fs.mkdirSync(p(".env"));
    expect(undeclaredReferencesExist(project, fs.readFileSync(p(".env.schema")))).toBe(true);
  });
});

describe("classifyChange alone: the uniform bit from schema items", () => {
  const items = (s: string) => parseSchema(Buffer.from(s));
  const none = new Set<string>();
  it("any undeclared item reference makes every add and rename widening", () => {
    const it = items("# @sensitive\nZ=${T}\n\n# @sensitive\nS=\n");
    expect(classifyChange(it, none, { kind: "add", key: "U", description: "" })).toBe("widening");
    expect(classifyChange(it, none, { kind: "rename", from: "S", to: "U" })).toBe("widening");
    expect(classifyChange(it, none, { kind: "set-description", key: "S", description: "d" })).toBe("safe");
    const ok = items("# @sensitive\nZ=${S}\n\n# @sensitive\nS=\n");
    expect(classifyChange(ok, none, { kind: "add", key: "U", description: "" })).toBe("safe");
  });
});

describe("N-3: edits that would make varlock refuse to load are held", () => {
  const TRUE: SchemaChange = { kind: "set-sensitive", key: "K", sensitive: true };
  const heldSchemas = [
    "# @sensitive=false\nK=3000\n",
    "# @sensitive=false\nK=-5\n",
    "# @sensitive=false\nK=true\n",
    "# @sensitive=false\n# @type=boolean\nK=\n",
    "# @sensitive=false\n# @type=number\nK=\n",
    "# @sensitive=false\n# @type=number(min=1)\nK=\n",
    "# @sensitive=false\n# @type=port\nK=\n",
    "# @sensitive=false\n# @type=duration\nK=\n",
    "# @sensitive=false\n# @type=string\n# @type=number\nK=\n",
    "# @defaultSensitive=false\n\nK=8080\n",
  ];
  for (const s of heldSchemas) {
    it(`set-sensitive true on ${JSON.stringify(s)} is held; approval writes the exact bytes`, () => {
      write(".env.schema", s);
      refresh();
      const want = s.includes("@sensitive=false") ? s.replace("@sensitive=false", "@sensitive") : s.replace("\nK=", "\n# @sensitive\nK=");
      heldThenApproved(TRUE, want);
    });
  }
  for (const s of [
    "# @sensitive=false\nK=foo\n",
    '# @sensitive=false\nK="3000"\n',
    "# @sensitive=false\n# @type=string\nK=3000\n",
    "# @sensitive=false\nK=\n",
    "# @sensitive=false\n# @type=email\nK=\n",
  ]) {
    it(`set-sensitive true on ${JSON.stringify(s)} still applies`, () => {
      write(".env.schema", s);
      refresh();
      applied(TRUE);
      expect(read(".env.schema")).toBe(s.replace("@sensitive=false", "@sensitive"));
    });
  }
  for (const t of ["number", "number(min=1)", "port", "boolean", "duration"]) {
    it(`set-constraint @type=${t} on a plain secret is held; approval writes the exact bytes`, () => {
      write(".env.schema", "# @sensitive\nS=\n");
      refresh();
      heldThenApproved({ kind: "set-constraint", key: "S", decorator: `@type=${t}` }, `# @sensitive\n# @type=${t}\nS=\n`);
    });
  }
  for (const t of ["string", "email", "url"]) {
    it(`set-constraint @type=${t} on a plain secret still applies`, () => {
      write(".env.schema", "# @sensitive\nS=\n");
      refresh();
      applied({ kind: "set-constraint", key: "S", decorator: `@type=${t}` });
      expect(read(".env.schema")).toBe(`# @sensitive\n# @type=${t}\nS=\n`);
    });
  }
});
