import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AmbiguousKeyError,
  InvalidKeyError,
  InvalidValueError,
  KeyExistsError,
  KeyNotFoundError,
  UnsupportedValueFormError,
  UnterminatedQuoteError,
  appendKey,
  findKeyLines,
  renameKey,
  setLiteralValue,
  type EditResult,
} from "../../src/core/line-editor.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): Buffer => fs.readFileSync(path.join(here, "..", "fixtures", name));
const L = (s: string): Buffer => Buffer.from(s, "latin1");
const str = (b: Uint8Array): string => Buffer.from(b).toString("latin1");

/** Split into lines (terminators kept), after setting a leading BOM aside. */
function lineList(b: Uint8Array): string[] {
  let s = str(b);
  if (s.startsWith("\xef\xbb\xbf")) s = s.slice(3);
  return s.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

/** Every byte outside the reported span is identical; span line counts are truthful. */
function expectSpanHonest(before: Uint8Array, res: EditResult): void {
  const a = lineList(before);
  const b = lineList(res.bytes);
  const { start, oldLines, newLines } = res.span;
  expect(b.length - a.length).toBe(newLines - oldLines);
  expect(b.slice(0, start)).toEqual(a.slice(0, start));
  expect(b.slice(start + newLines)).toEqual(a.slice(start + oldLines));
  const hasBom = (x: Uint8Array) => x[0] === 0xef && x[1] === 0xbb && x[2] === 0xbf;
  expect(hasBom(res.bytes)).toBe(hasBom(before));
}

describe("setLiteralValue on fixtures", () => {
  for (const name of ["plain.env", "crlf.env", "bom.env"]) {
    it(`changes only the matched line (${name})`, () => {
      const before = fixture(name);
      const res = setLiteralValue(before, "API_KEY", "new");
      expect(res.span).toEqual({ start: 1, oldLines: 1, newLines: 1 });
      expectSpanHonest(before, res);
      const a = lineList(before);
      const b = lineList(res.bytes);
      expect(b.length).toBe(a.length);
      expect(b[1]).toBe(a[1]!.replace("old", "new"));
      expect(str(res.bytes).split("\r").length).toBe(str(before).split("\r").length);
    });
  }
});

describe("risk cases", () => {
  it("keeps spacing around =", () => {
    expect(str(setLiteralValue(L("API_KEY = old\n"), "API_KEY", "new").bytes)).toBe("API_KEY = new\n");
  });
  it("keeps an existing export prefix", () => {
    expect(str(setLiteralValue(L("export A=old\n"), "A", "new").bytes)).toBe("export A=new\n");
  });
  it("keeps an inline comment after the value", () => {
    expect(str(setLiteralValue(L("A=old # keep\n"), "A", "new").bytes)).toBe("A=new # keep\n");
  });
  it("keeps a comment after an empty value", () => {
    expect(str(setLiteralValue(L("A= # keep\n"), "A", "new").bytes)).toBe("A=new # keep\n");
  });
  it("replaces a quoted value including a # inside it", () => {
    expect(str(setLiteralValue(L('A="old # x"\n'), "A", '"new"').bytes)).toBe('A="new"\n');
  });
  it("keeps the comment after a quoted value", () => {
    expect(str(setLiteralValue(L('A="old" # c\n'), "A", '"new"').bytes)).toBe('A="new" # c\n');
  });
  it("replaces a multiline quoted value as a whole span", () => {
    const before = L('X=1\nA="l1\nl2\nl3"\nY=2\n');
    const res = setLiteralValue(before, "A", '"new"');
    expect(str(res.bytes)).toBe('X=1\nA="new"\nY=2\n');
    expect(res.span).toEqual({ start: 1, oldLines: 3, newLines: 1 });
    expectSpanHonest(before, res);
  });
  it("handles escaped quotes", () => {
    expect(str(setLiteralValue(L('A="say \\"hi\\""\n'), "A", '"say \\"bye\\""').bytes)).toBe(
      'A="say \\"bye\\""\n',
    );
  });
  it("writes the encoded value verbatim", () => {
    expect(str(setLiteralValue(L("A=old\n"), "A", '"a#b"').bytes)).toBe('A="a#b"\n');
  });
  it("raises AmbiguousKeyError on duplicates and does not modify the input", () => {
    const input = L("A=1\nB=x\nA=2\n");
    const copy = Buffer.from(input);
    let err: unknown;
    try {
      setLiteralValue(input, "A", "new");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AmbiguousKeyError);
    expect((err as AmbiguousKeyError).lines).toEqual([1, 3]);
    expect(input.equals(copy)).toBe(true);
  });
  it("matches the exact key only", () => {
    const res = setLiteralValue(L("A.B-C=keep\nA=old\n"), "A", "new");
    expect(str(res.bytes)).toBe("A.B-C=keep\nA=new\n");
    expect(findKeyLines(L("A.B-C=1\nAB=2\n"), "A")).toEqual([]);
  });
  it("leaves $(cmd) and exec(...) on other lines byte-identical", () => {
    const before = L('A=old\nB=$(date)\nC=exec("x")\n');
    expect(str(setLiteralValue(before, "A", "new").bytes)).toBe('A=new\nB=$(date)\nC=exec("x")\n');
  });
  it("never expands $VAR, ${VAR} or $(cmd) in the old or new value", () => {
    expect(str(setLiteralValue(L("A=$OTHER\nOTHER=zzz\n"), "A", "new").bytes)).toBe("A=new\nOTHER=zzz\n");
    expect(str(setLiteralValue(L("A=old\nOTHER=zzz\n"), "A", "${OTHER}$(date)").bytes)).toBe(
      "A=${OTHER}$(date)\nOTHER=zzz\n",
    );
  });
  it("keeps no-trailing-newline absent", () => {
    expect(str(setLiteralValue(L("A=old"), "A", "new").bytes)).toBe("A=new");
    expect(str(setLiteralValue(L("A=old\r\nB=1"), "B", "2").bytes)).toBe("A=old\r\nB=2");
  });
  it("never edits a commented-out line", () => {
    const res = setLiteralValue(L("# A=old\nA=real\n"), "A", "new");
    expect(str(res.bytes)).toBe("# A=old\nA=new\n");
    expect(findKeyLines(L("# A=old\n"), "A")).toEqual([]);
    expect(() => setLiteralValue(L("# A=old\n"), "A", "new")).toThrow(KeyNotFoundError);
  });
  it("keeps an empty KEY= empty when asked for the same, and fills it otherwise", () => {
    expect(str(setLiteralValue(L("A=\nB=1\n"), "A", "").bytes)).toBe("A=\nB=1\n");
    expect(str(setLiteralValue(L("A=\r\nB=1\r\n"), "A", "v").bytes)).toBe("A=v\r\nB=1\r\n");
  });
  it("preserves NUL, non-UTF-8 bytes and a 1 MB line untouched", () => {
    const big = Buffer.alloc(1024 * 1024, 0x61);
    const head = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x0a]);
    const before = Buffer.concat([head, L("A=old\n"), L("BIG="), big, L("\r\nBIN=\x00\xff\n")]);
    const res = setLiteralValue(before, "A", "new");
    const expected = Buffer.concat([head, L("A=new\n"), L("BIG="), big, L("\r\nBIN=\x00\xff\n")]);
    expect(Buffer.from(res.bytes).equals(expected)).toBe(true);
    expect(res.span).toEqual({ start: 1, oldLines: 1, newLines: 1 });
  });
  it("preserves a BOM at offset 0", () => {
    const res = setLiteralValue(Buffer.concat([L("\xef\xbb\xbf"), L("A=old\n")]), "A", "new");
    expect(Array.from(res.bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(str(res.bytes).slice(3)).toBe("A=new\n");
    expect(res.span.start).toBe(0);
  });
  it("preserves a CRLF terminator on a replaced multiline value", () => {
    const res = setLiteralValue(L('A="x\r\ny"\r\nB=1\r\n'), "A", '"z"');
    expect(str(res.bytes)).toBe('A="z"\r\nB=1\r\n');
  });
});

describe("errors", () => {
  it("throws KeyNotFoundError when absent", () => {
    expect(() => setLiteralValue(L("A=1\n"), "B", "x")).toThrow(KeyNotFoundError);
    expect(() => renameKey(L("A=1\n"), "B", "C")).toThrow(KeyNotFoundError);
  });
  it("error messages never contain the value", () => {
    const secret = "s3cr3t-VALUE-xyz";
    const messages: string[] = [];
    const grab = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        messages.push(String((e as Error).message));
      }
    };
    grab(() => setLiteralValue(L(`A=${secret}\nA=${secret}2\n`), "A", "n"));
    grab(() => setLiteralValue(L(`A=${secret}\n`), "B", "n"));
    grab(() => setLiteralValue(L(`A="${secret}\n`), "A", "n"));
    grab(() => renameKey(L(`A=${secret}\nB=1\n`), "A", "B"));
    grab(() => appendKey(L(`A=${secret}\n`), "A", "n"));
    expect(messages.length).toBe(5);
    for (const m of messages) expect(m).not.toContain(secret);
  });
  it("does not crash on an unterminated quote; later lines are not definitions", () => {
    const input = L('A="never closed\nB=fake\nC=1\n');
    expect(findKeyLines(input, "B")).toEqual([]);
    expect(findKeyLines(input, "C")).toEqual([]);
    expect(() => setLiteralValue(input, "B", "x")).toThrow(KeyNotFoundError);
    expect(() => setLiteralValue(input, "A", "x")).toThrow(UnterminatedQuoteError);
  });
});

describe("quote state across lines", () => {
  const forms: Array<[string, string, string]> = [
    ["double-quoted", '"', '"'],
    ["single-quoted", "'", "'"],
    ["backtick", "`", "`"],
    ["triple double quote", '"""', '"""'],
    ["triple backtick", "```", "```"],
  ];
  for (const [name, open, close] of forms) {
    it(`a line inside a ${name} multiline value is not a definition`, () => {
      const input = L(`A=${open}line1\nB=fake\nB=fake2\nend${close}\nB=real\n`);
      expect(findKeyLines(input, "B")).toEqual([5]);
      const res = setLiteralValue(input, "B", "new");
      expect(str(res.bytes)).toBe(`A=${open}line1\nB=fake\nB=fake2\nend${close}\nB=new\n`);
      expect(res.span).toEqual({ start: 4, oldLines: 1, newLines: 1 });
      expect(() => setLiteralValue(L(`A=${open}x\nB=fake\n${close}\n`), "B", "n")).toThrow(KeyNotFoundError);
    });
  }
  it("a duplicate key only inside a quoted value never raises AmbiguousKeyError", () => {
    const input = L('A="x\nB=fake\n"\nB=real\n');
    expect(() => setLiteralValue(input, "B", "n")).not.toThrow();
  });
  it("same-line triple-quoted value closes on its own line", () => {
    const res = setLiteralValue(L('A="""x"""\nB=1\n'), "B", "2");
    expect(str(res.bytes)).toBe('A="""x"""\nB=2\n');
  });
  it("an escaped quote does not close a double-quoted value", () => {
    const input = L('A="x \\"\nB=fake\n"\nB=real\n');
    expect(findKeyLines(input, "B")).toEqual([4]);
  });
  it("replaces a multiline triple-quoted value as a whole", () => {
    const res = setLiteralValue(L('A="""\na\nb\n"""\nZ=1\n'), "A", '"n"');
    expect(str(res.bytes)).toBe('A="n"\nZ=1\n');
    expect(res.span).toEqual({ start: 0, oldLines: 4, newLines: 1 });
  });
});

describe("span reporting", () => {
  it("replacing a 3-line value with a 1-line value gives {3,1}", () => {
    const before = L('A="1\n2\n3"\nB=x\n');
    const res = setLiteralValue(before, "A", '"v"');
    expect(res.span).toEqual({ start: 0, oldLines: 3, newLines: 1 });
    expectSpanHonest(before, res);
  });
  it("replacing a 1-line value with a multi-line value reports newLines", () => {
    const before = L('B=x\nA=old\nC=y\n');
    const res = setLiteralValue(before, "A", '"a\nb"');
    expect(res.span).toEqual({ start: 1, oldLines: 1, newLines: 2 });
    expectSpanHonest(before, res);
  });
  it("last line without terminator counts as a line", () => {
    const before = L("A=1\nB=old");
    const res = setLiteralValue(before, "B", "new");
    expect(res.span).toEqual({ start: 1, oldLines: 1, newLines: 1 });
    expectSpanHonest(before, res);
  });
});

describe("appendKey", () => {
  it("appends with oldLines 0 at the end of file", () => {
    const before = fixture("plain.env");
    const res = appendKey(before, "NEW_KEY", '"v"');
    expect(str(res.bytes)).toBe(str(before) + 'NEW_KEY="v"\n');
    expect(res.span).toEqual({ start: 4, oldLines: 0, newLines: 1 });
    expectSpanHonest(before, res);
  });
  it("adds a newline first when the file lacks a trailing one (previous line joins the span)", () => {
    const before = L("A=1");
    const res = appendKey(before, "B", "2");
    expect(str(res.bytes)).toBe("A=1\nB=2\n");
    expect(res.span).toEqual({ start: 0, oldLines: 1, newLines: 2 });
    expectSpanHonest(before, res);
  });
  it("uses CRLF when the file uses CRLF", () => {
    const before = fixture("crlf.env");
    const res = appendKey(before, "N", "1");
    expect(str(res.bytes)).toBe(str(before) + "N=1\r\n");
    expect(appendKey(L("A=1\r\nB=2"), "C", "3").bytes).toEqual(new Uint8Array(L("A=1\r\nB=2\r\nC=3\r\n")));
  });
  it("keeps the BOM and works on an empty or BOM-only file", () => {
    const res = appendKey(fixture("bom.env"), "N", "1");
    expect(Array.from(res.bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(res.span).toEqual({ start: 4, oldLines: 0, newLines: 1 });
    expect(str(appendKey(L(""), "A", "1").bytes)).toBe("A=1\n");
    expect(appendKey(L(""), "A", "1").span).toEqual({ start: 0, oldLines: 0, newLines: 1 });
    expect(str(appendKey(L("\xef\xbb\xbf"), "A", "1").bytes)).toBe("\xef\xbb\xbfA=1\n");
  });
  it("refuses a key that already exists, an unsafe key, or an unterminated quote", () => {
    expect(() => appendKey(L("A=1\n"), "A", "2")).toThrow(/already/);
    expect(() => appendKey(L("A=1\n"), "B\nC", "2")).toThrow(/invalid/);
    expect(() => appendKey(L("A=1\n"), "B C", "2")).toThrow(/invalid/);
    expect(() => appendKey(L('A="open\n'), "B", "2")).toThrow(UnterminatedQuoteError);
  });
});

describe("renameKey", () => {
  it("leaves the value bytes identical", () => {
    const before = L('# c\nexport OLD = "v # 1"  # note\nZ=1\n');
    const res = renameKey(before, "OLD", "NEW");
    expect(str(res.bytes)).toBe('# c\nexport NEW = "v # 1"  # note\nZ=1\n');
    expect(res.span).toEqual({ start: 1, oldLines: 1, newLines: 1 });
    expectSpanHonest(before, res);
  });
  it("covers every line of a multiline definition", () => {
    const before = L('A="x\ny"\nB=1\n');
    const res = renameKey(before, "A", "C");
    expect(str(res.bytes)).toBe('C="x\ny"\nB=1\n');
    expect(res.span).toEqual({ start: 0, oldLines: 2, newLines: 2 });
    expectSpanHonest(before, res);
  });
  it("refuses ambiguous sources, existing targets and unsafe names", () => {
    expect(() => renameKey(L("A=1\nA=2\n"), "A", "B")).toThrow(AmbiguousKeyError);
    expect(() => renameKey(L("A=1\nB=2\n"), "A", "B")).toThrow(KeyExistsError);
    expect(() => renameKey(L("A=1\n"), "A", "B\nC=x")).toThrow(InvalidKeyError);
    expect(() => renameKey(L("A.B-C=1\n"), "A.B-C", "OK")).not.toThrow();
  });
  it("preserves CRLF and BOM", () => {
    const before = fixture("bom.env");
    const res = renameKey(before, "API_KEY", "TOKEN");
    expectSpanHonest(before, res);
    expect(str(res.bytes)).toContain("\nTOKEN=old\n");
  });
});

describe("appendKey after a trailing comment", () => {
  it("separates the new key from a trailing comment with a blank line, span honest", () => {
    const before = L("A=1\n# @sensitive=false\n");
    const res = appendKey(before, "N", "2");
    expect(str(res.bytes)).toBe("A=1\n# @sensitive=false\n\nN=2\n");
    expect(res.span).toEqual({ start: 2, oldLines: 0, newLines: 2 });
  });
  it("uses CRLF for the separator in a CRLF file", () => {
    const res = appendKey(L("A=1\r\n# c\r\n"), "N", "2");
    expect(str(res.bytes)).toBe("A=1\r\n# c\r\n\r\nN=2\r\n");
    expect(res.span).toEqual({ start: 2, oldLines: 0, newLines: 2 });
  });
  it("handles a trailing comment with no final newline (the comment line is in the span)", () => {
    const res = appendKey(L("A=1\n# c"), "N", "2");
    expect(str(res.bytes)).toBe("A=1\n# c\n\nN=2\n");
    expect(res.span).toEqual({ start: 1, oldLines: 1, newLines: 3 });
  });
  it("adds no blank line after a blank line, a key line, or a multiline value ending in '#'", () => {
    expect(str(appendKey(L("A=1\n# c\n\n"), "N", "2").bytes)).toBe("A=1\n# c\n\nN=2\n");
    expect(str(appendKey(L("# c\nA=1\n"), "N", "2").bytes)).toBe("# c\nA=1\nN=2\n");
    expect(str(appendKey(L('A="x\n# y"\n'), "N", "2").bytes)).toBe('A="x\n# y"\nN=2\n');
    const inner = appendKey(L('A="x\n# y\n"\n'), "N", "2");
    expect(str(inner.bytes)).toBe('A="x\n# y\n"\nN=2\n');
  });
  it("a file that is only a comment gets the blank line too", () => {
    const res = appendKey(L("# header\n"), "N", "2");
    expect(str(res.bytes)).toBe("# header\n\nN=2\n");
    expect(res.span).toEqual({ start: 1, oldLines: 0, newLines: 2 });
  });
});

describe("appendKey span for multiline values", () => {
  it("reports every appended line", () => {
    const before = L("A=1\n");
    const res = appendKey(before, "K", '"a\nb\nc"');
    expect(str(res.bytes)).toBe('A=1\nK="a\nb\nc"\n');
    expect(res.span).toEqual({ start: 1, oldLines: 0, newLines: 3 });
    expectSpanHonest(before, res);
  });
  it("counts the re-terminated previous line too", () => {
    const before = L("A=1");
    const res = appendKey(before, "K", '"x\ny"');
    expect(res.span).toEqual({ start: 0, oldLines: 1, newLines: 3 });
    expectSpanHonest(before, res);
  });
  it("uses CRLF for the appended terminator in CRLF files", () => {
    const before = L("A=1\r\nB=2");
    const res = appendKey(before, "K", '"x\r\ny"');
    expect(str(res.bytes)).toBe('A=1\r\nB=2\r\nK="x\r\ny"\r\n');
    expect(res.span).toEqual({ start: 1, oldLines: 1, newLines: 3 });
    expectSpanHonest(before, res);
  });
});

describe("encoded value validation", () => {
  const hostile: Array<[string, string]> = [
    ["newline injecting a definition", "x\nEVIL=1"],
    ["bare CR", "x\rEVIL=1"],
    ["unbalanced quote", '"oops'],
    ["comment truncating the value", "a #b"],
    ["junk after a closing quote", '"a"junk'],
    ["trailing newline", "x\n"],
    ["trailing blank", "x "],
    ["quoted value followed by newline definition", '"a"\nEVIL=1'],
  ];
  for (const [name, value] of hostile) {
    it(`setLiteralValue rejects ${name} and leaves input unchanged`, () => {
      const input = L("A=old\nZ=1\nY=2\n");
      const copy = Buffer.from(input);
      expect(() => setLiteralValue(input, "A", value)).toThrow(InvalidValueError);
      expect(input.equals(copy)).toBe(true);
    });
    it(`appendKey rejects ${name}`, () => {
      const input = L("A=1\n");
      expect(() => appendKey(input, "K", value)).toThrow(InvalidValueError);
    });
  }
  it("accepts properly closed multiline quoted values", () => {
    expect(str(setLiteralValue(L("A=old\nZ=1\n"), "A", '"a\nb\nc"').bytes)).toBe('A="a\nb\nc"\nZ=1\n');
    expect(str(setLiteralValue(L("A=old\n"), "A", '"""a\nb"""').bytes)).toBe('A="""a\nb"""\n');
    expect(str(setLiteralValue(L("A=old\n"), "A", "`a\nb`").bytes)).toBe("A=`a\nb`\n");
    expect(str(setLiteralValue(L("A=old\n"), "A", '"a" # note').bytes)).toBe('A="a" # note\n');
    expect(str(setLiteralValue(L("A=old\n"), "A", "").bytes)).toBe("A=\n");
  });
  it("error messages never contain the value", () => {
    const secret = "s3cr3t-xyz";
    for (const v of [`"${secret}`, `${secret} #c`, `"${secret}"junk`, `${secret}\nEVIL=1`]) {
      try {
        setLiteralValue(L("A=old\n"), "A", v);
        throw new Error("expected throw");
      } catch (e) {
        expect((e as Error).message).not.toContain(secret);
      }
    }
  });
});

describe("trailing junk after a closing quote", () => {
  const cases = ["A='it''s'\nB=1\n", 'A="a""b"\nB=1\n', "A='it\\'s'\nB=1\n", 'A="x"junk\nB=1\n', 'A="x"#c\nB=1\n'];
  for (const input of cases) {
    it(`setLiteralValue refuses ${JSON.stringify(input)}`, () => {
      const buf = L(input);
      expect(() => setLiteralValue(buf, "A", "'new'")).toThrow(UnsupportedValueFormError);
      expect(str(buf)).toBe(input);
    });
  }
  it("still allows blanks and a blank-preceded comment after the closing quote", () => {
    expect(str(setLiteralValue(L("A='x'  \n"), "A", "'n'").bytes)).toBe("A='n'  \n");
    expect(str(setLiteralValue(L('A="x"\t# c\n'), "A", '"n"').bytes)).toBe('A="n"\t# c\n');
  });
  it("renameKey is unaffected by value junk", () => {
    expect(str(renameKey(L('A="x"junk\n'), "A", "B").bytes)).toBe('B="x"junk\n');
  });
});

describe("unquoted #", () => {
  it("a # not preceded by a blank is part of the value", () => {
    expect(str(setLiteralValue(L("A=a#b\nZ=1\n"), "A", "new").bytes)).toBe("A=new\nZ=1\n");
    expect(str(setLiteralValue(L("A=#foo\nZ=1\n"), "A", "new").bytes)).toBe("A=new\nZ=1\n");
    expect(findKeyLines(L("A=#foo\n"), "A")).toEqual([1]);
  });
});

describe("scan performance", () => {
  it("is linear on a large # -free file", () => {
    const n = 100_000;
    const parts: string[] = [];
    for (let i = 0; i < n; i++) parts.push(`KEY_${i}=value_value_value_val\n`);
    const input = L(parts.join(""));
    const t0 = Date.now();
    const res = setLiteralValue(input, "KEY_50000", "new");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(res.span).toEqual({ start: 50000, oldLines: 1, newLines: 1 });
    expectSpanHonest(input, res);
    expect(lineList(res.bytes)[50000]).toBe("KEY_50000=new\n");
  });
});
