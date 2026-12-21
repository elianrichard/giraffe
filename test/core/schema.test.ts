import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as parser from "@env-spec/parser";
import { SUPPORTED_VARLOCK, loadSchema, stripBom, type SchemaItem } from "../../src/core/schema.js";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "sample.env.schema");

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "giraffe-schema-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Write inline schema text to a temp file and load it. */
function load(text: string | Uint8Array, name = "inline.env.schema"): SchemaItem[] {
  const p = join(dir, name);
  writeFileSync(p, text);
  return loadSchema(p);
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
    const items = loadSchema(FIXTURE);
    expect(byKey(items, "PORT").description).toBe("TCP port the server listens on");
    // multiple lines are joined with a newline; decorator lines are excluded
    expect(byKey(items, "API_KEY").description).toBe(
      "API key for the billing service\nsecond line of the description",
    );
    expect(byKey(items, "BASE_URL").description).toBe("");
  });

  it("skips a header block separated from the first item by a blank line", () => {
    const items = loadSchema(FIXTURE);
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
    const items = loadSchema(FIXTURE);
    const port = byKey(items, "PORT");
    expect(port.sensitive).toBe(false);
    expect(port.required).toBe(true);
    expect(byKey(items, "DB_PASS").sensitive).toBe(true);
    expect(byKey(items, "FLAG").required).toBe(false);
    expect(load("# @required=false\nA=\n")[0]?.required).toBe(false);
  });

  it("reads @type and @example", () => {
    const items = loadSchema(FIXTURE);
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
    const items = loadSchema(FIXTURE);
    expect(byKey(items, "PORT").managed).toBe(false);
    expect(byKey(items, "DB_PASS").managed).toBe(false);
    expect(load("A='${NOT_A_REF}'\n")[0]?.managed).toBe(false);
  });

  describe("item computed by a function or reference is managed and sensitive when its sources are sensitive or unknown", () => {
    const items = loadSchema(FIXTURE);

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
      expect(byKey(items, "FROM_UNMARKED").managed).toBe(true);
      expect(byKey(items, "FROM_UNMARKED").sensitive).toBe(true);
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
      expect(byKey(items, "DERIVED_UNMARKED").managed).toBe(true);
      expect(byKey(items, "DERIVED_UNMARKED").sensitive).toBe(true);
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
    const expected = loadSchema(FIXTURE);
    expect(expected[0]).toEqual({
      key: "PORT",
      description: "TCP port the server listens on",
      sensitive: false,
      required: true,
      type: "number",
      example: "3000",
      managed: false,
      unknownDecorators: [],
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
    const items = loadSchema(FIXTURE);
    expect(byKey(items, "FLAG").unknownDecorators).toEqual(["flavor", "mystery"]);
    expect(byKey(items, "PORT").unknownDecorators).toEqual([]);
  });

  it("reports unknown decorators by name only", () => {
    const items = load("# @secretish=hunter2\nA=\n");
    expect(items[0]?.unknownDecorators).toEqual(["secretish"]);
    expect(JSON.stringify(items)).not.toContain("hunter2");
  });

  it("returns items in file order", () => {
    expect(loadSchema(FIXTURE).map((i) => i.key).slice(0, 4)).toEqual(["PORT", "API_KEY", "FLAG", "BASE_URL"]);
  });

  it("never calls the parser's toString", () => {
    type Ctor = { prototype: { toString(): string } };
    const spies = Object.entries(parser as Record<string, unknown>)
      .filter(([, v]) => typeof v === "function" && Object.hasOwn((v as Ctor).prototype ?? {}, "toString"))
      .map(([name, v]) => ({ name, spy: vi.spyOn((v as Ctor).prototype, "toString") }));
    // guard against the spy list silently being empty
    expect(spies.length).toBeGreaterThan(5);

    loadSchema(FIXTURE);

    const called = spies.filter((s) => s.spy.mock.calls.length > 0).map((s) => s.name);
    expect(called).toEqual([]);
  });

  describe("unreadable paths", () => {
    it("missing path throws an error naming the path", () => {
      const p = join(dir, "does-not-exist.env.schema");
      expect(() => loadSchema(p)).toThrowError(p);
    });
    it("directory path throws an error naming the path", () => {
      const p = join(dir, "a-directory");
      mkdirSync(p);
      writeFileSync(join(dir, "a-directory", "secret.txt"), "sup3r-s3cret");
      expect(() => loadSchema(p)).toThrowError(p);
      expect(() => loadSchema(p)).not.toThrowError(/sup3r-s3cret/);
    });
  });

  describe("parse failures", () => {
    function thrown(path: string): Error {
      try {
        loadSchema(path);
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
      expect(err.message).toBe(`Failed to parse schema file: ${p}`);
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
