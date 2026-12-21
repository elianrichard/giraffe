import { describe, expect, it } from "vitest";
import { parseEnvSpecDotEnvFile } from "@env-spec/parser";
import {
  AmbiguousKeyError,
  KeyNotFoundError,
  appendBlock,
  definedKeys,
  itemBlock,
  replaceLines,
} from "../../src/core/line-editor.js";

const B = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
const S = (b: Uint8Array) => Buffer.from(b).toString("utf8");

describe("definedKeys", () => {
  it("lists every definition, bare and exported ones too, never lines inside a multiline value", () => {
    expect(definedKeys(B('A=1\nexport B=\n# C=3\nD="x\nE=2"\nF=\n'))).toEqual(["A", "B", "D", "F"]);
  });
});

describe("itemBlock", () => {
  it("is the contiguous comment lines directly above the definition, plus its lines", () => {
    const f = B("# hdr\n\n# one\n# @sensitive\nA=1\nB=2\n# b\nC=\"x\ny\"\nD=\n");
    expect(itemBlock(f, "A")).toEqual({ start: 2, defStart: 4, end: 4 });
    expect(itemBlock(f, "B")).toEqual({ start: 5, defStart: 5, end: 5 });
    expect(itemBlock(f, "C")).toEqual({ start: 6, defStart: 7, end: 8 });
  });

  it("works after a BOM and with CRLF", () => {
    const f = B("\ufeff# a\r\nA=1\r\n");
    expect(itemBlock(f, "A")).toEqual({ start: 0, defStart: 1, end: 1 });
  });

  it("throws for a missing or duplicated key", () => {
    expect(() => itemBlock(B("A=1\n"), "B")).toThrow(KeyNotFoundError);
    expect(() => itemBlock(B("A=1\nA=2\n"), "A")).toThrow(AmbiguousKeyError);
  });
});

describe("replaceLines", () => {
  it("replaces whole lines with the file's own terminator and reports the span", () => {
    const r = replaceLines(B("a\r\nb\r\nc\r\n"), 1, 1, ["x", "y"]);
    expect(S(r.bytes)).toBe("a\r\nx\r\ny\r\nc\r\n");
    expect(r.span).toEqual({ start: 1, oldLines: 1, newLines: 2 });
  });

  it("deletes lines", () => {
    const r = replaceLines(B("a\nb\nc\n"), 0, 2, []);
    expect(S(r.bytes)).toBe("c\n");
    expect(r.span).toEqual({ start: 0, oldLines: 2, newLines: 0 });
  });

  it("keeps a BOM and handles a last line without terminator", () => {
    const r = replaceLines(B("\ufeffa\nb"), 1, 1, ["x"]);
    expect(S(r.bytes)).toBe("\ufeffa\nx\n");
  });

  it("refuses an out-of-range span", () => {
    expect(() => replaceLines(B("a\n"), 1, 1, [])).toThrow();
  });
});

describe("appendBlock", () => {
  it("separates the block from a non-blank last line with a blank line", () => {
    expect(S(appendBlock(B("A=1\n"), ["# d", "B="]).bytes)).toBe("A=1\n\n# d\nB=\n");
    expect(S(appendBlock(B("A=1"), ["B="]).bytes)).toBe("A=1\n\nB=\n");
    expect(S(appendBlock(B("A=1\n\n"), ["B="]).bytes)).toBe("A=1\n\nB=\n");
    expect(S(appendBlock(B(""), ["B="]).bytes)).toBe("B=\n");
  });

  it("never lets a trailing comment or a header attach to the new item", () => {
    const after = S(appendBlock(B("A=1\n# @sensitive=false\n"), ["# @sensitive", "B="]).bytes);
    const items = parseEnvSpecDotEnvFile(after).configItems;
    expect(items.find((i) => i.key === "B")!.decoratorsArray.map((d) => d.name)).toEqual(["sensitive"]);
    const hdr = S(appendBlock(B("# @defaultSensitive=false\n"), ["# @sensitive", "K="]).bytes);
    const file = parseEnvSpecDotEnvFile(hdr);
    expect(file.decoratorsArray.map((d) => d.name)).toEqual(["defaultSensitive"]);
    expect(file.configItems[0]!.decoratorsArray.map((d) => d.name)).toEqual(["sensitive"]);
  });

  it("reports an honest span (CRLF, missing final newline)", () => {
    const r = appendBlock(B("A=1\r\nB=2"), ["C="]);
    expect(S(r.bytes)).toBe("A=1\r\nB=2\r\n\r\nC=\r\n");
    expect(r.span).toEqual({ start: 1, oldLines: 1, newLines: 3 });
  });

  it("refuses to append after an unterminated quote", () => {
    expect(() => appendBlock(B('A="open\n'), ["B="])).toThrow();
  });
});
