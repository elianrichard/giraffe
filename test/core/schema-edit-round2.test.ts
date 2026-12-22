// Fix round 2 for Task 11: reviewer probes (I2a, I3a, I3b, I4, N1, N2, general can't-model rule, text-safety extras).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProject, isValueFileName, type Project } from "../../src/core/project.js";
import { listEnvWithNotes } from "../../src/core/status.js";
import { isUnsafeText } from "../../src/core/text-safety.js";
import { SchemaChangeError, approvePending, listPendingChanges, classifyCandidate, exposureIsModelled, submitAiChange, type SchemaChange } from "../../src/core/schema-edit.js";

/** Task 13: approvePending requires the hash the UI showed; this is what GET /api/changes would return. */
const hashOf = (pr: Project, id: string): string => listPendingChanges(pr).find((e) => e.id === id)?.hash ?? "0".repeat(64);

let dir: string;
let project: Project;
const p = (name: string) => path.join(dir, name);
const write = (name: string, s: string) => fs.writeFileSync(p(name), s);
const read = (name: string) => fs.readFileSync(p(name), "utf8");
const refresh = () => (project = findProject(dir));
const B = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
const outcome = (c: unknown): string => {
  try {
    return submitAiChange(project, c as SchemaChange).status;
  } catch (e) {
    expect(e).toBeInstanceOf(SchemaChangeError);
    return (e as SchemaChangeError).code;
  }
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-schema-r2-")));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("general rule: a can't-model fallback on either side holds the change", () => {
  it("exposureIsModelled flags non-literal header defaults, @public with @sensitive, dynamic markers, plugin types", () => {
    expect(exposureIsModelled(B("# @defaultSensitive=false\n\nA=\n"))).toBe(true);
    expect(exposureIsModelled(B("# @defaultSensitive=inferFromPrefix(PUBLIC_)\n\nA=\n"))).toBe(false);
    // round 3: an unmodelled header leaves EVERY item unmodelled, even one with its own marker
    expect(exposureIsModelled(B("# @defaultSensitive=inferFromPrefix(PUBLIC_)\n\n# @sensitive\nA=\n"), "A")).toBe(false);
    expect(exposureIsModelled(B("# @defaultSensitive=inferFromPrefix(PUBLIC_)\n\nA=\n"), "A")).toBe(false);
    expect(exposureIsModelled(B("# @public\n# @sensitive\nA=\n"), "A")).toBe(false);
    expect(exposureIsModelled(B("# @sensitive\n# @public\nA=\n"), "A")).toBe(false);
    expect(exposureIsModelled(B("# @sensitive=$FLAG\nA=\n"), "A")).toBe(false);
    expect(exposureIsModelled(B("# @sensitive\n# @type=myToken\nA=\n"), "A")).toBe(false);
    expect(exposureIsModelled(B("# @sensitive\n# @type=string\nA=\n"), "A")).toBe(true);
    // a derived item drawing from an unmodelled one
    expect(exposureIsModelled(B("# @public\n# @sensitive\nA=\n\n# @sensitive=false\nB=${A}\n"), "B")).toBe(false);
  });

  it("classifyCandidate: any change to an unmodelled key is widening", () => {
    const before = "# @sensitive\n# @public\nA=\n";
    expect(classifyCandidate(B(before), B("# @sensitive\n# @public\n# @required\nA=\n"), new Set())).toBe("widening");
    expect(classifyCandidate(B(before), B(""), new Set())).toBe("widening");
    expect(classifyCandidate(B(before), B(before), new Set())).toBe("safe");
  });

  it("classifyCandidate: under a non-literal header default, any change to the key set is widening (even for marked items)", () => {
    const h = "# @defaultSensitive=inferFromPrefix(PUBLIC_)\n\n";
    expect(classifyCandidate(B(`${h}# @sensitive\nTOKEN=\n`), B(`${h}# @sensitive\nPUBLIC_TOKEN=\n`), new Set())).toBe("widening");
    expect(classifyCandidate(B(`${h}# @sensitive\nTOKEN=\n`), B(`${h}# @sensitive\nTOKEN=\n\n# @sensitive\nNEW=\n`), new Set())).toBe("widening");
  });

  it("classifyCandidate: a key referenced by another item's decorator is frozen", () => {
    const before = "# @sensitive=false\nFLAG=true\n\n# @sensitive=$FLAG\nK=\n";
    expect(classifyCandidate(B(before), B("# @sensitive=$FLAG\nK=\n"), new Set(["K"]))).toBe("widening");
    expect(classifyCandidate(B(before), B(before.replace("FLAG=true", "# @required\nFLAG=true")), new Set())).toBe("widening");
  });
});

describe("I2a: @sensitive edits never touch an item that has @public, in either order", () => {
  for (const s of ["# @public\n# @sensitive=false\nK=\n", "# @sensitive=false\n# @public\nK=\n"]) {
    it(`set-sensitive true on ${JSON.stringify(s)} is refused`, () => {
      write(".env.schema", s);
      refresh();
      expect(outcome({ kind: "set-sensitive", key: "K", sensitive: true })).toBe("UNSUPPORTED");
      expect(read(".env.schema")).toBe(s);
    });
  }
  it("set-constraint on an item carrying both is held", () => {
    write(".env.schema", "# @public\n# @sensitive\nK=\n");
    refresh();
    expect(outcome({ kind: "set-constraint", key: "K", decorator: "@required" })).toBe("pending");
  });
});

describe("I3a: for the AI, value-file planning never changes the answer", () => {
  it("an ambiguous key in an unapplied file: present and absent targets give the same answer", () => {
    write(".env.schema", "# @sensitive\nDB_PASS=\n");
    write(".env.prod", "DB_PASS=a\nDB_PASS=b\nHIDDEN_NAME=x\n");
    refresh();
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "HIDDEN_NAME" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "NOT_THERE" })).toBe("pending");
  });
  it("an ambiguous key in an APPLIED file is held too (the user sees the real error on approval)", () => {
    write(".env.schema", "# @sensitive\nDB_PASS=\n");
    write(".env", "DB_PASS=a\nDB_PASS=b\n");
    refresh();
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "NOT_THERE" })).toBe("pending");
  });
});

describe("I3b: names listEnv withholds for their VALUE or as bare keys never change the answer", () => {
  it("a base64-looking key (value `=`) present or not: add with a type and rename are both held", () => {
    write(".env.schema", "# @sensitive\nDB_PASS=\n");
    write(".env", "OK=1\nc2VjcmV0==\n");
    refresh();
    expect(listEnvWithNotes(project).notes.join(" ")).toMatch(/hidden/);
    expect(outcome({ kind: "add", key: "c2VjcmV0", description: "", type: "string" })).toBe("pending");
    expect(outcome({ kind: "add", key: "c2VjcmV1", description: "", type: "string" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "c2VjcmV0" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "c2VjcmV1" })).toBe("pending");
  });
  it("a bare `GUESSME=` that listEnv does not list: same", () => {
    write(".env.schema", "# @sensitive\nDB_PASS=\n");
    write(".env", "OK=1\nGUESSME=\n");
    refresh();
    expect(outcome({ kind: "add", key: "GUESSME", description: "", type: "string" })).toBe("pending");
    expect(outcome({ kind: "add", key: "GUESSMF", description: "", type: "string" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "GUESSME" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "GUESSMF" })).toBe("pending");
  });
  it("with nothing hidden, a rename of an unvalued secret still applies (round 3: an add with a type is held)", () => {
    write(".env.schema", "# @sensitive\nDB_PASS=\n");
    write(".env", "OK=1\n");
    refresh();
    const r = submitAiChange(project, { kind: "add", key: "NEWK", description: "", type: "string" });
    expect(r.status).toBe("pending");
    expect(read(".env.schema")).toBe("# @sensitive\nDB_PASS=\n");
    approvePending(findProject(dir), r.id, hashOf(findProject(dir), r.id));
    expect(read(".env.schema")).toBe("# @sensitive\nDB_PASS=\n\n# @sensitive\n# @type=string\nNEWK=\n");
    expect(outcome({ kind: "rename", from: "DB_PASS", to: "DATABASE_PASSWORD" })).toBe("applied");
  });
});

describe("I4: value-file names are matched case-insensitively", () => {
  it("the predicate", () => {
    for (const n of [".env", ".ENV", ".env.local", ".ENV.LOCAL", ".Env.Production"]) expect(isValueFileName(n)).toBe(true);
    for (const n of [".env.schema", ".ENV.SCHEMA", ".env.example", ".Env.Example", "env", ".envrc", "x.env"]) expect(isValueFileName(n)).toBe(false);
  });
  it("a `.ENV.LOCAL` file is listed (as an unapplied layer) and fails closed", () => {
    write(".env.schema", "# @sensitive\nDB_PASS=\n");
    write(".ENV.LOCAL", "DB_PASS=hunter2hunter2\n");
    refresh();
    expect(project.valueFiles).toContain(".ENV.LOCAL");
    expect(outcome({ kind: "set-constraint", key: "DB_PASS", decorator: "@type=string" })).toBe("pending");
  });
});

describe("N1: a non-literal header default holds add/rename/remove", () => {
  const S = "# @defaultSensitive=inferFromPrefix(PUBLIC_)\n\nDATABASE_URL=\n\n# @sensitive\nTOKEN=\n";
  it("rename into a public prefix, remove, and add-with-type are held", () => {
    write(".env.schema", S);
    refresh();
    expect(outcome({ kind: "rename", from: "DATABASE_URL", to: "PUBLIC_DATABASE_URL" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "TOKEN", to: "PUBLIC_TOKEN" })).toBe("pending");
    expect(outcome({ kind: "remove", key: "DATABASE_URL" })).toBe("pending");
    expect(outcome({ kind: "add", key: "PUBLIC_X", description: "", type: "string" })).toBe("pending");
    expect(outcome({ kind: "add", key: "PUBLIC_Y", description: "" })).toBe("pending");
    expect(read(".env.schema")).toBe(S);
  });
});

describe("N2: keys referenced from any item's decorators are frozen", () => {
  it("remove / rename / set of a key referenced by @sensitive=$FLAG are held", () => {
    write(".env.schema", "# @sensitive=false\nFLAG=true\n\n# @sensitive=$FLAG\nK=\n");
    write(".env", "K=hunter2hunter2\n");
    refresh();
    expect(outcome({ kind: "remove", key: "FLAG" })).toBe("pending");
    expect(outcome({ kind: "rename", from: "FLAG", to: "FLAG2" })).toBe("pending");
    expect(outcome({ kind: "set-constraint", key: "FLAG", decorator: "@required" })).toBe("pending");
  });
});

describe("text-safety extras", () => {
  for (const [name, ch] of [["U+3164 hangul filler", "\u3164"], ["U+2800 braille blank", "\u2800"], ["U+034F CGJ", "\u034f"], ["U+FE0F VS16", "\ufe0f"], ["U+FFFF noncharacter", "\uffff"], ["U+FDD0 noncharacter", "\ufdd0"], ["unassigned U+0378", "\u0378"]] as const) {
    it(`${name} is unsafe`, () => expect(isUnsafeText(`a${ch}b`)).toBe(true));
  }
});
