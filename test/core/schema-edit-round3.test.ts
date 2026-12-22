// Fix round 3 for Task 11: positive-allowlist classification. Reviewer probes 1-6 and the stock-schema behaviour matrix.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProject, type Project } from "../../src/core/project.js";
import { listEnv } from "../../src/core/status.js";
import { SchemaChangeError, approvePending, listPendingChanges, classifyChange, submitAiChange, type SchemaChange } from "../../src/core/schema-edit.js";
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
/** Held, nothing written. */
const held = (c: unknown) => {
  const before = read(".env.schema");
  expect(outcome(c), JSON.stringify(c)).toBe("pending");
  expect(read(".env.schema")).toBe(before);
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-schema-r3-")));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("1 (critical): @public items are never 'plain sensitive'", () => {
  const cases = [
    "# @public\nPUBLIC_NAME=\n",
    "# @public=true\nPUBLIC_NAME=\n",
    "# @defaultSensitive=false\n\n# @public\nPUBLIC_NAME=\n",
    "# @public\n# @public=false\nPUBLIC_NAME=\n",
    "# @sensitive=false\nPUBLIC_NAME=\n",
  ];
  for (const s of cases) {
    it(`rename/remove/describe/constrain on ${JSON.stringify(s)} are held`, () => {
      write(".env.schema", s);
      refresh();
      held({ kind: "rename", from: "PUBLIC_NAME", to: "STRIPE_SECRET_KEY" });
      held({ kind: "remove", key: "PUBLIC_NAME" });
      held({ kind: "set-description", key: "PUBLIC_NAME", description: "d" });
      held({ kind: "set-constraint", key: "PUBLIC_NAME", decorator: "@required" });
    });
  }
  it("renaming a plain secret onto a name a non-sensitive item references is held", () => {
    write(".env.schema", "# @sensitive=false\nZ=${T}\n\n# @sensitive\nA=\n");
    refresh();
    held({ kind: "rename", from: "A", to: "T" });
  });
});

describe("2: with hidden value-file names, every add / rename onto an unlisted name is held", () => {
  it("present and absent names give the same verdict (no type)", () => {
    write(".env.schema", "# @sensitive\nDB_PASS=\n");
    write(".env", "OK=1\nc2VjcmV0==\n");
    refresh();
    held({ kind: "add", key: "c2VjcmV0", description: "" });
    held({ kind: "add", key: "c2VjcmV1", description: "" });
    held({ kind: "rename", from: "DB_PASS", to: "c2VjcmV0" });
    held({ kind: "rename", from: "DB_PASS", to: "c2VjcmV1" });
    expect(listEnv(project).some((e) => e.key === "c2VjcmV0")).toBe(false);
  });
});

describe("3: a value file with a root header holds everything that touches items", () => {
  for (const file of [".env", ".env.local"]) {
    for (const header of ["# @defaultSensitive=inferFromPrefix(PUBLIC_)", "# @defaultSensitive=false"]) {
      it(`${file} with ${header}`, () => {
        write(".env.schema", "TOKEN=\n\n# @sensitive\nSECRET=\n");
        write(file, `${header}\n\nOK=1\n`);
        refresh();
        held({ kind: "rename", from: "TOKEN", to: "PUBLIC_TOKEN" });
        held({ kind: "rename", from: "SECRET", to: "PUBLIC_SECRET" });
        held({ kind: "remove", key: "SECRET" });
        held({ kind: "add", key: "PUBLIC_NEW", description: "" });
      });
    }
  }
});

describe("4: a value file with any item decorator holds everything; its references are frozen", () => {
  it("@sensitive=$FLAG in .env", () => {
    write(".env.schema", "# @sensitive=false\nFLAG=true\n\n# @sensitive\nS=\n");
    write(".env", "# @sensitive=$FLAG\nOTHER=supersecretvalue\n");
    refresh();
    held({ kind: "remove", key: "FLAG" });
    held({ kind: "set-constraint", key: "FLAG", decorator: "@type=boolean" });
    held({ kind: "remove", key: "S" });
    held({ kind: "set-description", key: "S", description: "s" });
  });
});

describe("4b: a detached (orphan) decorator block in a value file also holds everything", () => {
  it("orphan block between items in .env", () => {
    write(".env.schema", "# @sensitive\nS=\n");
    write(".env", "A=1\n\n# @defaultSensitive=false\n\nB=2\n");
    refresh();
    held({ kind: "set-description", key: "S", description: "s" });
    held({ kind: "add", key: "NEW_SECRET", description: "" });
  });
});

describe("classifyChange alone (the pure half of the allowlist)", () => {
  const items = (s: string) => parseSchema(Buffer.from(s));
  const none = new Set<string>();
  it("an unmodelled header makes every change widening, even add and on plain items", () => {
    const it = items("# @defaultSensitive=inferFromPrefix(PUBLIC_)\n\n# @sensitive\nS=\n");
    expect(classifyChange(it, none, { kind: "add", key: "N", description: "" })).toBe("widening");
    expect(classifyChange(it, none, { kind: "set-description", key: "S", description: "d" })).toBe("widening");
    expect(classifyChange(items("# @sensitive\nS=\n"), none, { kind: "add", key: "N", description: "" })).toBe("safe");
  });
  it("a referenced plain item is not plain; a referenced rename target is widening", () => {
    const it = items("# @sensitive\nS=\n\n# @sensitive\nZ=${S}\n");
    expect(classifyChange(it, none, { kind: "set-description", key: "S", description: "d" })).toBe("widening");
    expect(classifyChange(it, none, { kind: "set-description", key: "Z", description: "d" })).toBe("safe");
    expect(classifyChange(it, none, { kind: "rename", from: "Z", to: "T" })).toBe("safe");
    const it2 = items("# @sensitive\nZ=${T}\n\n# @sensitive\nS=\n");
    expect(classifyChange(it2, none, { kind: "rename", from: "S", to: "T" })).toBe("widening");
    expect(classifyChange(it2, none, { kind: "add", key: "T", description: "" })).toBe("widening");
  });
  it("@public next to @sensitive is never a plain form", () => {
    for (const s of ["# @sensitive\n# @public\nA=\n", "# @public\n# @sensitive\nA=\n", "# @public\nA=\n"]) {
      expect(items(s)[0]!.sensitivityForm, s).toBeUndefined();
    }
    expect(items("# @sensitive\nA=\n")[0]!.sensitivityForm).toBe("plain");
    expect(items("# @sensitive=false\nA=\n")[0]!.sensitivityForm).toBe("fixable");
  });
});

describe("5: duplicate or conflicting @sensitive is not plain", () => {
  for (const s of [
    "# @sensitive=false\n# @sensitive\nK=\n",
    "# @sensitive\n# @sensitive=false\nK=\n",
    "# @sensitive\nK= # @sensitive=false\n",
    "# @sensitive @sensitive=false\nK=\n",
    "# @sensitive\n# @sensitive\nK=\n",
  ]) {
    it(JSON.stringify(s), () => {
      write(".env.schema", s);
      refresh();
      held({ kind: "rename", from: "K", to: "K2" });
      held({ kind: "remove", key: "K" });
    });
  }
});

describe("6: root decorators outside the small allowlist leave the header unmodelled", () => {
  for (const h of ["# @import(./.env.shared)\n# @defaultSensitive=false", "# @plugin(@varlock/x)", "# @redactLogs=false"]) {
    it(h, () => {
      write(".env.schema", `${h}\n\n# @sensitive\nTOKEN=\n`);
      refresh();
      held({ kind: "remove", key: "TOKEN" });
      held({ kind: "add", key: "NEW", description: "" });
      held({ kind: "set-description", key: "TOKEN", description: "t" });
    });
  }
});

describe("behaviour matrix on a stock `varlock init` schema (pinned: the AI feature must stay useful)", () => {
  const STOCK = [
    "# This env file uses @env-spec - see https://varlock.dev/env-spec for more info",
    "#",
    "# @defaultSensitive=false @defaultRequired=infer @currentEnv=$APP_ENV",
    "# @generateTypes(lang=ts, path=env.d.ts)",
    "# ----------",
    "",
    "# @type=enum(development, preview, production, test)",
    "APP_ENV=development",
    "",
    "# Port",
    "# @required",
    "PORT=3000",
    "",
    "# API key",
    "# @sensitive",
    "API_KEY=",
    "",
    "# Unused secret",
    "# @sensitive",
    "UNUSED_SECRET=",
    "",
  ].join("\n");
  const fresh = () => {
    write(".env.schema", STOCK);
    write(".env", "API_KEY=sk_live_1234567890\n");
    refresh();
  };
  const MATRIX: Array<[SchemaChange, "applied" | "pending"]> = [
    [{ kind: "add", key: "NEW_SECRET", description: "new" }, "applied"],
    [{ kind: "add", key: "NEW_TYPED", description: "", type: "string" }, "pending"],
    [{ kind: "set-description", key: "API_KEY", description: "billing key" }, "applied"],
    [{ kind: "set-description", key: "UNUSED_SECRET", description: "x" }, "applied"],
    [{ kind: "set-description", key: "PORT", description: "p" }, "pending"],
    [{ kind: "set-description", key: "APP_ENV", description: "env" }, "pending"],
    [{ kind: "remove", key: "UNUSED_SECRET" }, "applied"],
    [{ kind: "remove", key: "API_KEY" }, "pending"],
    [{ kind: "remove", key: "PORT" }, "pending"],
    // round 4 (N-3): PORT=3000 infers a number, which varlock refuses to load as sensitive: held, no longer applied
    [{ kind: "set-sensitive", key: "PORT", sensitive: true }, "pending"],
    [{ kind: "set-sensitive", key: "API_KEY", sensitive: false }, "pending"],
    [{ kind: "set-constraint", key: "UNUSED_SECRET", decorator: "@required" }, "applied"],
    [{ kind: "set-constraint", key: "UNUSED_SECRET", decorator: "@type=string" }, "applied"],
    [{ kind: "set-constraint", key: "UNUSED_SECRET", decorator: "@example=x" }, "pending"],
    // round 4 (N-3): a sensitive number is refused by varlock
    [{ kind: "set-constraint", key: "UNUSED_SECRET", decorator: "@type=number" }, "pending"],
    [{ kind: "set-constraint", key: "API_KEY", decorator: "@required" }, "pending"],
    [{ kind: "set-constraint", key: "PORT", decorator: "@required=false" }, "pending"],
    [{ kind: "rename", from: "UNUSED_SECRET", to: "OTHER_SECRET" }, "applied"],
    [{ kind: "rename", from: "API_KEY", to: "BILLING_KEY" }, "pending"],
    [{ kind: "rename", from: "PORT", to: "HTTP_PORT" }, "pending"],
  ];
  for (const [c, want] of MATRIX) {
    it(`${JSON.stringify(c)} -> ${want}`, () => {
      fresh();
      const r = submitAiChange(project, c);
      expect(r.status).toBe(want);
      if (want === "pending") expect(read(".env.schema")).toBe(STOCK);
      else expect(read(".env.schema")).not.toBe(STOCK);
    });
  }
  it("set-sensitive true on PORT is held (round 4, N-3); approving it writes exactly the expected bytes", () => {
    fresh();
    const held = submitAiChange(project, { kind: "set-sensitive", key: "PORT", sensitive: true });
    expect(held.status).toBe("pending");
    expect(read(".env.schema")).toBe(STOCK);
    approvePending(project, held.id, hashOf(project, held.id));
    expect(read(".env.schema")).toBe(STOCK.replace("# @required\nPORT=", "# @required\n# @sensitive\nPORT="));
    // approving a held change applies the exact intended bytes
    const r = submitAiChange(project, { kind: "remove", key: "API_KEY" });
    approvePending(project, r.id, hashOf(project, r.id));
    expect(read(".env.schema")).not.toContain("API_KEY=");
  });
});
