import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as parser from "@env-spec/parser";
import { NoSchemaError, type Project } from "../../src/core/project.js";
import { SUPPORTED_VARLOCK, loadSchema, parseSchema, readSchemaDefaults, stripBom, type SchemaItem } from "../../src/core/schema.js";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "sample.env.schema");

let dir: string;
const collectDir = tmpdir();
const roots: string[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "giraffe-schema-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Task 14 fix round 4 (deliberate change): loadSchema takes a PROJECT and reads `<root>/.env.schema` only. This puts
 * `file` (copied; a directory is moved) at `.env.schema` in a fresh project root; a missing `file` leaves it absent.
 */
function projectOf(file: string): Project {
  const root = mkdtempSync(join(dir ?? collectDir, "p-")); // describe-level calls run before beforeAll
  if (!dir) roots.push(root);
  const schemaPath = join(root, ".env.schema");
  let st: ReturnType<typeof statSync> | undefined;
  try {
    st = statSync(file);
  } catch {
    st = undefined;
  }
  if (st?.isDirectory()) renameSync(file, schemaPath);
  else if (st) copyFileSync(file, schemaPath);
  return { root, schemaPath, valueFiles: [] };
}

/** Write inline schema text to a temp file and load it. */
function load(text: string | Uint8Array, name = "inline.env.schema"): SchemaItem[] {
  const p = join(dir, name);
  writeFileSync(p, text);
  return loadSchema(projectOf(p));
}

function byKey(items: SchemaItem[], key: string): SchemaItem {
  const found = items.find((i) => i.key === key);
  if (!found) throw new Error(`no item ${key}`);
  return found;
}

describe("SUPPORTED_VARLOCK", () => {
  it("is the supported range", () => {
    expect(SUPPORTED_VARLOCK).toBe(">=1.26.0 <2");
  });
});

describe("stripBom", () => {
  it("removes a UTF-8 BOM and reports it", () => {
    const r = stripBom(Buffer.from([0xef, 0xbb, 0xbf, 0x41, 0x3d, 0x31]));
    expect(r).toEqual({ text: "A=1", hadBom: true });
  });
  it("leaves BOM-less input alone", () => {
    expect(stripBom(Buffer.from("A=1", "utf8"))).toEqual({ text: "A=1", hadBom: false });
  });
  it("decodes multi-byte UTF-8", () => {
    expect(stripBom(Buffer.from("é=✓", "utf8")).text).toBe("é=✓");
  });
});

describe("loadSchema", () => {
  it("reads description from the comment above an item", () => {
    const items = loadSchema(projectOf(FIXTURE));
    expect(byKey(items, "PORT").description).toBe("TCP port the server listens on");
    // multiple lines are joined with a newline; decorator lines are excluded
    expect(byKey(items, "API_KEY").description).toBe(
      "API key for the billing service\nsecond line of the description",
    );
    expect(byKey(items, "BASE_URL").description).toBe("");
  });

  it("skips a header block separated from the first item by a blank line", () => {
    const items = loadSchema(projectOf(FIXTURE));
    expect(items[0]?.key).toBe("PORT");
    expect(items[0]?.description).not.toContain("Sample schema");
    expect(items[0]?.description).not.toContain("header");
  });

  it("keeps comment lines directly above the first item as its description", () => {
    const items = load("# Directly above\nA=1\n");
    expect(items[0]?.description).toBe("Directly above");
  });

  it("does not leak a commented-out item into the description", () => {
    const items = load("# note\n# OLD_SECRET=hunter2-prod-value\nA=1\n");
    expect(items[0]?.description).toBe("note");
  });

  it("reads @sensitive and @required", () => {
    const items = loadSchema(projectOf(FIXTURE));
    const port = byKey(items, "PORT");
    expect(port.sensitive).toBe(false);
    expect(port.required).toBe(true);
    expect(byKey(items, "DB_PASS").sensitive).toBe(true);
    expect(byKey(items, "FLAG").required).toBe(false);
    expect(load("# @required=false\nA=\n")[0]?.required).toBe(false);
  });

  it("reads @type and @example", () => {
    const items = loadSchema(projectOf(FIXTURE));
    expect(byKey(items, "PORT").type).toBe("number");
    expect(byKey(items, "PORT").example).toBe("3000");
    expect(byKey(items, "API_KEY").type).toBe("string");
    expect(byKey(items, "API_KEY").example).toBeUndefined();
    expect(byKey(items, "FLAG").type).toBeUndefined();
    expect(load('# @example="quoted value"\nA=\n')[0]?.example).toBe("quoted value");
  });

  it("item without @sensitive=false is treated as sensitive", () => {
    const items = load("PLAIN=x\n\n# @required\nREQ=\n\n# @sensitive=true\nT=\n\n# @sensitive=false\nF=\n");
    expect(byKey(items, "PLAIN").sensitive).toBe(true);
    expect(byKey(items, "REQ").sensitive).toBe(true);
    expect(byKey(items, "T").sensitive).toBe(true);
    expect(byKey(items, "F").sensitive).toBe(false);
  });

  it("treats anything but a literal @sensitive=false as sensitive", () => {
    const items = load(
      [
        '# @sensitive="false"',
        "Q=",
        "",
        "# @sensitive=forEnv(prod)",
        "FN=",
        "",
        "# @sensitive=false @sensitive",
        "CONFLICT=",
        "",
      ].join("\n"),
    );
    expect(byKey(items, "Q").sensitive).toBe(true);
    expect(byKey(items, "FN").sensitive).toBe(true);
    expect(byKey(items, "CONFLICT").sensitive).toBe(true);
  });

  it("duplicate keys all share sensitivity (any sensitive copy wins), in either order", () => {
    for (const text of [
      "# @sensitive=false\nA=x\n\n# @sensitive\nA=y\n",
      "# @sensitive\nA=y\n\n# @sensitive=false\nA=x\n",
    ]) {
      const items = load(text);
      expect(items.map((i) => i.key)).toEqual(["A", "A"]);
      expect(items.map((i) => i.sensitive)).toEqual([true, true]);
    }
    const nn = load("# @sensitive=false\nA=x\n\n# @sensitive=false\nA=y\n");
    expect(nn.map((i) => i.sensitive)).toEqual([false, false]);
  });

  it("duplicate-key managed copies share sensitivity too", () => {
    const items = load(
      "# @sensitive=false\nB=${GONE}\n\n# @sensitive=false\nB=lit\n",
    );
    expect(items.map((i) => i.sensitive)).toEqual([true, true]);
  });

  it("treats near-miss false spellings as sensitive", () => {
    const items = load(
      ["# @sensitive=False", "A=", "", "# @sensitive=0", "B=", "", "# @sensitive=no", "C=", "", "# @sensitive(false)", "D=", ""].join("\n"),
    );
    for (const k of ["A", "B", "C", "D"]) expect(byKey(items, k).sensitive).toBe(true);
  });

  it("template interpolation, mixed concat and nested opaque calls are sensitive", () => {
    const items = load(
      [
        "# @sensitive",
        "S=",
        "",
        "# @sensitive=false",
        "N=n",
        "",
        "# @sensitive=false",
        'T="pre-${S}"',
        "",
        "# @sensitive=false",
        "M=concat(ref(N), ref(S))",
        "",
        "# @sensitive=false",
        'O=concat(ref(N), exec("echo hi"))',
        "",
        "# @sensitive=false",
        "OK=concat(ref(N), \"x\")",
        "",
      ].join("\n"),
    );
    expect(byKey(items, "T").sensitive).toBe(true);
    expect(byKey(items, "M").sensitive).toBe(true);
    expect(byKey(items, "O").sensitive).toBe(true);
    expect(byKey(items, "OK").sensitive).toBe(false);
  });

  it("static items are not managed", () => {
    const items = loadSchema(projectOf(FIXTURE));
    expect(byKey(items, "PORT").managed).toBe(false);
    expect(byKey(items, "DB_PASS").managed).toBe(false);
    expect(load("A='${NOT_A_REF}'\n")[0]?.managed).toBe(false);
  });

  describe("item computed by a function or reference is managed and sensitive when its sources are sensitive or unknown", () => {
    const items = loadSchema(projectOf(FIXTURE));
    // The fixture header says @defaultSensitive=false; these checks are about the sensitive-by-default
    // rule, so they run on the same fixture with that header line removed.
    const noHeader = readFileSync(FIXTURE, "utf8").replace("# @defaultSensitive=false\n", "");
    expect(noHeader).not.toContain("defaultSensitive");
    let cached: SchemaItem[] | undefined;
    const lazyNoHeader = () => (cached ??= load(noHeader, "no-header.env.schema"));

    it("is non-sensitive only when explicitly non-sensitive with only explicitly non-sensitive sources", () => {
      const api = byKey(items, "API_URL");
      expect(api.managed).toBe(true);
      expect(api.sensitive).toBe(false);
    });

    it("is sensitive when a source is sensitive, even if the item says @sensitive=false", () => {
      const db = byKey(items, "DB_URL");
      expect(db.managed).toBe(true);
      expect(db.sensitive).toBe(true);
    });

    it("is sensitive when a source is unmarked", () => {
      expect(byKey(lazyNoHeader(), "FROM_UNMARKED").managed).toBe(true);
      expect(byKey(lazyNoHeader(), "FROM_UNMARKED").sensitive).toBe(true);
      // with the fixture's header false, an undecorated source is non-sensitive, so the item is too
      expect(byKey(items, "FROM_UNMARKED").sensitive).toBe(false);
    });

    it("is sensitive when a source is not in the schema", () => {
      expect(byKey(items, "FROM_UNKNOWN").managed).toBe(true);
      expect(byKey(items, "FROM_UNKNOWN").sensitive).toBe(true);
    });

    it("is sensitive for an opaque function call such as exec()", () => {
      expect(byKey(items, "FROM_EXEC").managed).toBe(true);
      expect(byKey(items, "FROM_EXEC").sensitive).toBe(true);
    });

    it("is sensitive when it has no explicit @sensitive=false of its own", () => {
      expect(byKey(lazyNoHeader(), "DERIVED_UNMARKED").managed).toBe(true);
      expect(byKey(lazyNoHeader(), "DERIVED_UNMARKED").sensitive).toBe(true);
      expect(byKey(items, "DERIVED_UNMARKED").sensitive).toBe(false); // header false, source BASE_URL non-sensitive
    });

    it("follows chains of references", () => {
      const chain = load(
        [
          "# @sensitive",
          "S=",
          "",
          "# @sensitive=false",
          "MID=${S}",
          "",
          "# @sensitive=false",
          "TOP=ref(MID)",
          "",
        ].join("\n"),
      );
      expect(byKey(chain, "TOP").sensitive).toBe(true);
    });

    it("treats reference cycles as sensitive", () => {
      const cyc = load("# @sensitive=false\nA=${B}\n\n# @sensitive=false\nB=${A}\n\n# @sensitive=false\nC=${C}\n");
      expect(byKey(cyc, "A").sensitive).toBe(true);
      expect(byKey(cyc, "B").sensitive).toBe(true);
      expect(byKey(cyc, "C").sensitive).toBe(true);
    });

    it("finds references inside array and object values", () => {
      const nested = load("# @sensitive=false\nA=[${GONE}]\n\n# @sensitive=false\nB={k=ref(GONE)}\n");
      expect(byKey(nested, "A").managed).toBe(true);
      expect(byKey(nested, "A").sensitive).toBe(true);
      expect(byKey(nested, "B").sensitive).toBe(true);
    });
  });

  it("BOM and CRLF files load", () => {
    const base = readFileSync(FIXTURE);
    const expected = loadSchema(projectOf(FIXTURE));
    expect(expected[0]).toEqual({
      key: "PORT",
      description: "TCP port the server listens on",
      sensitive: false,
      required: true,
      type: "number",
      example: "3000",
      managed: false,
      unknownDecorators: [],
      sensitivityForm: "fixable",
      sensitiveRefused: true, // @type=number: varlock refuses it sensitive
    });
    expect(expected.map((i) => i.key)).toContain("DB_URL");

    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), base]);
    expect(load(withBom, "bom.env.schema")).toEqual(expected);

    const crlf = Buffer.from(base.toString("utf8").replace(/\n/g, "\r\n"), "utf8");
    expect(load(crlf, "crlf.env.schema")).toEqual(expected);

    const both = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), crlf]);
    const items = load(both, "both.env.schema");
    expect(items).toEqual(expected);
    expect(items[0]?.key).toBe("PORT");
    expect(items[0]?.description).toBe("TCP port the server listens on");
    expect(byKey(items, "DB_URL")).toMatchObject({ sensitive: true, managed: true });
    expect(byKey(items, "API_URL")).toMatchObject({ sensitive: false, managed: true });
  });

  it("unknown decorators are reported, not dropped", () => {
    const items = loadSchema(projectOf(FIXTURE));
    expect(byKey(items, "FLAG").unknownDecorators).toEqual(["flavor", "mystery"]);
    expect(byKey(items, "PORT").unknownDecorators).toEqual([]);
  });

  it("reports unknown decorators by name only", () => {
    const items = load("# @secretish=hunter2\nA=\n");
    expect(items[0]?.unknownDecorators).toEqual(["secretish"]);
    expect(JSON.stringify(items)).not.toContain("hunter2");
  });

  it("returns items in file order", () => {
    expect(loadSchema(projectOf(FIXTURE)).map((i) => i.key).slice(0, 4)).toEqual(["PORT", "API_KEY", "FLAG", "BASE_URL"]);
  });

  it("never calls the parser's toString", () => {
    type Ctor = { prototype: { toString(): string } };
    const spies = Object.entries(parser as Record<string, unknown>)
      .filter(([, v]) => typeof v === "function" && Object.hasOwn((v as Ctor).prototype ?? {}, "toString"))
      .map(([name, v]) => ({ name, spy: vi.spyOn((v as Ctor).prototype, "toString") }));
    // guard against the spy list silently being empty
    expect(spies.length).toBeGreaterThan(5);

    loadSchema(projectOf(FIXTURE));

    const called = spies.filter((s) => s.spy.mock.calls.length > 0).map((s) => s.name);
    expect(called).toEqual([]);
  });

  describe("unreadable paths", () => {
    // Task 14 fix round 4 (deliberate change): a missing schema is NoSchemaError (readSchemaFile's mapping), not a
    // path-naming read error; loadSchema no longer takes a path.
    it("a missing .env.schema throws NoSchemaError (absent, not refused)", () => {
      let err: unknown;
      try {
        loadSchema(projectOf(join(dir, "does-not-exist.env.schema")));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(NoSchemaError);
      expect((err as NoSchemaError).refused).toBe(false);
    });
    // Task 14 fix round 2 (deliberate change): the schema is read through one O_NOFOLLOW open + fstat; anything that is
    // not a single-link regular file (a directory included) is refused with the fixed NoSchemaError(true) text.
    it("directory path is refused with the fixed text (not a regular file)", () => {
      const p = join(dir, "a-directory");
      mkdirSync(p);
      writeFileSync(join(dir, "a-directory", "secret.txt"), "sup3r-s3cret");
      const project = projectOf(p);
      expect(() => loadSchema(project)).toThrowError(new NoSchemaError(true).message);
      expect(() => loadSchema(project)).not.toThrowError(/sup3r-s3cret/);
    });
  });

  describe("parse failures", () => {
    function thrown(path: string): Error {
      try {
        loadSchema(projectOf(path));
      } catch (e) {
        return e as Error;
      }
      throw new Error("expected loadSchema to throw");
    }

    it("throw an error with only the path and a fixed phrase", () => {
      const secret = "sup3r-s3cret-value";
      const p = join(dir, "broken.env.schema");
      writeFileSync(p, `# @sensitive=\n=${secret}\nOK=ok\nBAD KEY=${secret}\n@@@ "${secret}\n`);
      const err = thrown(p);
      expect(err.message).toMatch(/^Failed to parse schema file: \S+\/\.env\.schema$/); // round 4: the joined <root>/.env.schema
      expect(err.message).not.toContain(secret);
    });

    it("does not chain the parser's error as a cause", () => {
      const p = join(dir, "broken2.env.schema");
      writeFileSync(p, 'A="unterminated sup3r-s3cret\n');
      const err = thrown(p);
      expect(err.message).toMatch(/^Failed to parse schema file: /);
      expect(err.cause).toBeUndefined();
    });
  });
});

describe("header @defaultSensitive", () => {
  const H = (dec: string) => `# header\n# ${dec}\n\n`;
  const sens = (text: string, key = "K") => byKey(load(text), key).sensitive;

  it("header @defaultSensitive=false makes undecorated items non-sensitive", () => {
    const items = load(H("@defaultSensitive=false") + "A=1\n\n# plain comment\nB=2\n\n# @required\nC=\n\n# @type=port\nD=3\n");
    for (const k of ["A", "B", "C", "D"]) expect(byKey(items, k).sensitive, k).toBe(false);
    expect(readSchemaDefaults(new TextEncoder().encode(H("@defaultSensitive=false") + "A=1\n"))).toEqual({ defaultSensitive: false });
    expect(parseSchema(new TextEncoder().encode(H("@defaultSensitive=false") + "A=1\n"))[0]?.sensitive).toBe(false);
  });

  it("header @defaultSensitive=true, bare, missing: items stay sensitive", () => {
    expect(sens(H("@defaultSensitive=true") + "K=1\n")).toBe(true);
    expect(sens(H("@defaultSensitive") + "K=1\n")).toBe(true);
    expect(sens("# header\n\nK=1\n")).toBe(true);
    expect(sens("K=1\n")).toBe(true);
    expect(readSchemaDefaults(new TextEncoder().encode("K=1\n"))).toEqual({ defaultSensitive: true });
  });

  it("non-literal forms stay sensitive: =0, =no, =False, =\"false\", =forEnv(dev), =inferFromPrefix(PUBLIC_), =exec(x)", () => {
    for (const form of ["0", "no", "False", "FALSE", '"false"', "'false'", "forEnv(dev)", "inferFromPrefix(PUBLIC_)", "exec(x)", "false-ish"]) {
      expect(sens(H(`@defaultSensitive=${form}`) + "K=1\n"), form).toBe(true);
    }
  });

  it("duplicate or conflicting root @defaultSensitive decorators stay sensitive", () => {
    expect(sens("# @defaultSensitive=false\n# @defaultSensitive=false\n\nK=1\n")).toBe(true);
    expect(sens("# @defaultSensitive=false @defaultSensitive=true\n\nK=1\n")).toBe(true);
    expect(sens("# @defaultSensitive=true\n# @defaultSensitive=false\n\nK=1\n")).toBe(true);
    expect(sens("# @defaultSensitive=false\n\n# more header\n# @defaultSensitive=true\n\nK=1\n")).toBe(true);
  });

  it("a @defaultSensitive above an item (no blank line) is that item's decorator and is not honored", () => {
    expect(sens("# @defaultSensitive=false\nK=1\n\nL=2\n")).toBe(true);
    expect(sens("# @defaultSensitive=false\nK=1\n\nL=2\n", "L")).toBe(true);
    // after the first item, a detached block is not the header
    expect(sens("A=1\n\n# @defaultSensitive=false\n\nK=1\n")).toBe(true);
    expect(sens("A=1\n\n# @defaultSensitive=false\nK=1\n")).toBe(true);
    // inline comment after a value
    expect(sens("A=1 # @defaultSensitive=false\n\nK=1\n")).toBe(true);
  });

  it("explicit @sensitive wins over header false", () => {
    const items = load(H("@defaultSensitive=false") + "# @sensitive\nA=\n\n# @sensitive=true\nB=\n\n# @sensitive=false\nC=\n\n# @sensitive=forEnv(prod)\nD=\n\n# @sensitive=\"false\"\nE=\n\nF=\n");
    expect(["A", "B", "C", "D", "E", "F"].map((k) => byKey(items, k).sensitive)).toEqual([true, true, false, true, true, false]);
  });

  it("@public handling unchanged", () => {
    const withHeader = load(H("@defaultSensitive=false") + "# @public\nP=1\n\n# @public=false\nQ=1\n");
    const without = load("# @public\nP=1\n\n# @public=false\nQ=1\n");
    expect(withHeader.map((i) => i.sensitive)).toEqual(without.map((i) => i.sensitive));
    expect(without.map((i) => i.sensitive)).toEqual([true, true]);
  });

  it("managed item referencing only default-non-sensitive sources is non-sensitive; referencing any sensitive or unknown source stays sensitive", () => {
    const items = load(
      H("@defaultSensitive=false") +
        [
          "BASE=https://x",
          "",
          "# @sensitive",
          "PASS=",
          "",
          "OK=${BASE}/v1",
          "",
          "MIXED=${BASE}${PASS}",
          "",
          "UNKNOWN=${NOPE}",
          "",
          'EXEC=exec("echo hi")',
          "",
          "CHAIN=${OK}",
          "",
          "CYCLE_A=${CYCLE_B}",
          "",
          "CYCLE_B=${CYCLE_A}",
          "",
        ].join("\n"),
    );
    const s = (k: string) => byKey(items, k).sensitive;
    expect(s("BASE")).toBe(false);
    expect(s("OK")).toBe(false);
    expect(s("CHAIN")).toBe(false);
    expect(s("PASS")).toBe(true);
    expect(s("MIXED")).toBe(true);
    expect(s("UNKNOWN")).toBe(true);
    expect(s("EXEC")).toBe(true);
    expect(s("CYCLE_A")).toBe(true);
    expect(s("CYCLE_B")).toBe(true);
  });

  it("duplicate keys still share sensitivity under header false", () => {
    const items = load(H("@defaultSensitive=false") + "K=1\n\n# @sensitive\nK=2\n");
    expect(items.map((i) => i.sensitive)).toEqual([true, true]);
  });

  it("parseSchema errors carry no content", () => {
    const secret = "sup3r-s3cret-fragment";
    let msg = "";
    try {
      parseSchema(new TextEncoder().encode(`A="unterminated ${secret}\n`));
    } catch (e) {
      msg = (e as Error).message;
      expect((e as Error).cause).toBeUndefined();
    }
    expect(msg).toBe("Failed to parse schema file");
    expect(msg).not.toContain(secret);
  });

  describe("data types", () => {
    const BUILTIN = ["string", "number", "boolean", "simpleObject", "simple-object", "enum", "email", "url", "domain", "ip", "port", "semver", "isoDate", "timeZone", "uuid", "md5", "duration", "array", "record"];
    it("built-in types, bare or with arguments, get the header default", () => {
      for (const t of BUILTIN) {
        expect(sens(H("@defaultSensitive=false") + `# @type=${t}\nK=\n`), t).toBe(false);
        if (t !== "simple-object") expect(sens(H("@defaultSensitive=false") + `# @type=${t}(x)\nK=\n`), `${t}(x)`).toBe(false);
      }
      expect(sens(H("@defaultSensitive=false") + "# @type=string(startsWith=sk_)\nK=\n")).toBe(false);
      expect(sens(H("@defaultSensitive=false") + "# @type=enum(a, b)\nK=\n")).toBe(false);
    });
    it("any other @type stays sensitive: plugin, unknown, near-miss, non-static forms", () => {
      for (const t of ["opServiceAccountToken", "opToken", "unknownType", "String", "ipAddress", "ref(OTHER)", '"nope"', "forEnv(dev)"]) {
        expect(sens(H("@defaultSensitive=false") + `# @type=${t}\nK=\n`), t).toBe(true);
      }
      const stock = "# @defaultSensitive=false\n# @plugin(@varlock/1password-plugin)\n\n# @type=opServiceAccountToken\nOP_TOKEN=\n";
      expect(byKey(load(stock), "OP_TOKEN").sensitive).toBe(true);
      // an explicit @sensitive=false still wins
      expect(sens(H("@defaultSensitive=false") + "# @sensitive=false @type=opToken\nK=\n")).toBe(false);
    });
    it("a managed item whose source has a custom type is sensitive", () => {
      const items = load(H("@defaultSensitive=false") + "# @type=opToken\nT=\n\nM=${T}\n");
      expect(byKey(items, "M").sensitive).toBe(true);
    });
  });

  describe("misplaced markers", () => {
    it("a decorator in the header block, or in a detached block, disables the header default", () => {
      expect(sens("# @defaultSensitive=false\n# @sensitive\n\nK=x\n")).toBe(true);
      expect(sens("# @defaultSensitive=false @required\n\nK=x\n")).toBe(true);
      expect(sens("# @defaultSensitive=false\n\n# @sensitive\n\nK=x\n")).toBe(true);
      expect(sens("# @defaultSensitive=false\n\nK=x\n\n# @sensitive\n\nL=y\n", "K")).toBe(true);
      for (const d of ["sensitive", "public", "proxy", "required", "optional", "type=string", "example=1", "docs=x", "icon=x", "internal", "dynamic", "static", "tag=x", "placeholder=x", "deprecated"]) {
        expect(sens(`# @defaultSensitive=false\n# @${d}\n\nK=x\n`), d).toBe(true);
      }
    });
    it("a full stock varlock init header is still honored", () => {
      const header = [
        "# This env file uses @env-spec - see https://varlock.dev/env-spec for more info",
        "#",
        "# @defaultRequired=infer @defaultSensitive=false",
        "# @currentEnv=$APP_ENV",
        "# @generateTypes(lang=ts, path=env.d.ts)",
        "# @redactLogs @preventLeaks",
        "# ----------",
        "",
      ].join("\n");
      expect(sens(header + "K=1\n")).toBe(false);
      expect(readSchemaDefaults(new TextEncoder().encode(header + "K=1\n"))).toEqual({ defaultSensitive: false });
    });
  });

  describe("unrecognised decorators", () => {
    const hf = H("@defaultSensitive=false");
    it("an item with a misspelled, wrong-case or invented decorator stays sensitive", () => {
      for (const d of ["@Sensitive", "@SENSITIVE", "@senstive", "@secret", "@sensitve=true", "@Public"]) {
        expect(sens(hf + `# ${d}\nK=x\n`), d).toBe(true);
      }
      expect(sens(hf + "# @required @secret\nK=x\n")).toBe(true);
      expect(sens(hf + "K=x # @Sensitive\n")).toBe(true);
    });
    it("every valid varlock item decorator keeps the default (optional, icon, internal, auditIgnore ...)", () => {
      for (const d of ["@optional", "@icon=mdi:key", "@required", "@internal", "@dynamic", "@static", "@docsUrl=https://x.y", "@docs(https://x.y)", "@tag=a", "@deprecated", "@auditIgnore", "@placeholder=x", "@example=1", "@type=port"]) {
        expect(sens(hf + `# ${d}\nK=x\n`), d).toBe(false);
      }
    });
    it("a header decorator is matched case-insensitively", () => {
      expect(sens("# @defaultSensitive=false\n# @Sensitive\n\nK=x\n")).toBe(true);
      expect(sens("# @defaultSensitive=false\n# @REQUIRED\n\nK=x\n")).toBe(true);
      expect(sens("# @defaultSensitive=false\n# @auditIgnore\n\nK=x\n")).toBe(true);
    });
    it("the exact simulated varlock init header is honored", () => {
      const header = "# This env file uses @env-spec - see https://varlock.dev/env-spec for more info\n#\n# @defaultRequired=infer @defaultSensitive=false\n# @generateTsTypes(path=env.d.ts)\n# ----------\n\n";
      expect(sens(header + "K=1\n")).toBe(false);
    });
  });

  it("@proxy items are sensitive under header false; non-bare @public too", () => {
    const items = load(H("@defaultSensitive=false") + "# @proxy\nI=x\n\n# @sensitive=false @proxy\nJ=x\n\n# @public=false\nP=x\n\nOK=1\n");
    expect(["I", "J", "P", "OK"].map((k) => byKey(items, k).sensitive)).toEqual([true, true, true, false]);
  });
});
