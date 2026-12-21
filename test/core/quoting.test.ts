import { describe, expect, it } from "vitest";
import { ParsedEnvSpecStaticValue, parseEnvSpecDotEnvFile } from "@env-spec/parser";
import { appendKey, findKeyLines, setLiteralValue } from "../../src/core/line-editor.js";
import { encodeValue } from "../../src/core/quoting.js";

const bytes = (s: string): Uint8Array => Buffer.from(s, "utf8");
const str = (b: Uint8Array): string => Buffer.from(b).toString("utf8");

/** Read-only round trip: what the real parser reads back for K, or null when the file is mangled. */
function parsedValue(text: string): string | null {
  try {
    const items = parseEnvSpecDotEnvFile(`K=${text}\nZ=1\n`).configItems;
    if (items.map((i) => i.key).join() !== "K,Z") return null;
    const v = items[0]!.value;
    if (v === undefined) return "";
    return v instanceof ParsedEnvSpecStaticValue ? String(v.value) : null;
  } catch {
    return null;
  }
}

const TRICKY = [
  "plain",
  "has space",
  "a#b",
  "#",
  'say "hi"',
  "it's",
  "$HOME",
  "a\\b",
  "abc\\",
  "`tick`",
  "héllo ✓ 日本",
  "",
  "pa ss # $HOME \"q\"",
  " lead",
  "trail ",
  "a'b c",
  "a b\\",
  "x=y",
];

describe("encodeValue", () => {
  it("plain value is written as is, misreadBy []", () => {
    expect(encodeValue("abc123")).toEqual({ text: "abc123", misreadBy: [], representable: true });
  });

  it("'pa ss # $HOME \"q\"' is single-quoted and docker-run misreads it", () => {
    expect(encodeValue('pa ss # $HOME "q"')).toEqual({
      text: `'pa ss # $HOME "q"'`,
      misreadBy: ["docker-run"],
      representable: true,
    });
  });

  it("value with only # is single-quoted", () => {
    expect(encodeValue("#").text).toBe("'#'");
  });

  it("value with a single quote and another special is representable false and misreadBy lists all three", () => {
    const r = encodeValue(`it's a "test"`);
    expect(r.representable).toBe(false);
    expect([...r.misreadBy].sort()).toEqual(["compose", "docker-run", "varlock"]);
    expect(r.text.startsWith('"')).toBe(true);
  });

  it.each(["Bob's Shop", "p@ss'w0rd#1"])("apostrophe value %s is double-quoted and docker-run misreads it", (v) => {
    const r = encodeValue(v);
    expect(r).toEqual({ text: `"${v}"`, misreadBy: ["docker-run"], representable: true });
    expect(parsedValue(r.text)).toBe(v);
    const set = setLiteralValue(bytes("K=old\nZ=1\n"), "K", r.text);
    expect(str(set.bytes)).toBe(`K="${v}"\nZ=1\n`);
    expect(findKeyLines(set.bytes, "Z")).toEqual([2]);
  });

  it("it's $5 stays representable false", () => {
    const r = encodeValue("it's $5");
    expect(r.representable).toBe(false);
    expect([...r.misreadBy].sort()).toEqual(["compose", "docker-run", "varlock"]);
  });

  it("the empty string is plain and representable", () => {
    expect(encodeValue("")).toEqual({ text: "", misreadBy: [], representable: true });
  });

  it("value with a newline is representable false", () => {
    const r = encodeValue("a\nb");
    expect(r.representable).toBe(false);
    expect([...r.misreadBy].sort()).toEqual(["compose", "docker-run", "varlock"]);
  });

  it("a value containing # is always quoted", () => {
    for (const v of ["a#b", "#a", "a#", "a #b"]) {
      expect(encodeValue(v).text).not.toBe(v);
      expect(encodeValue(v).text).toMatch(/^['"`].*['"`]$/s);
    }
  });

  it("a value ending in a backslash (for example abc\\) is representable:false unless parsing K=<text> with @env-spec/parser returns exactly the input", () => {
    expect(encodeValue("abc\\")).toEqual({ text: "abc\\", misreadBy: [], representable: true });
    for (const v of ["a b\\", "a#\\"]) {
      const r = encodeValue(v);
      expect(r.representable, v).toBe(false);
      expect([...r.misreadBy].sort()).toEqual(["compose", "docker-run", "varlock"]);
    }
  });

  it.each(["$", "$$", "a$", "\\$a", "${", "$1"])("dollar value %s is single-quoted, round-trips and is accepted by the editor", (v) => {
    const r = encodeValue(v);
    expect(r).toEqual({ text: `'${v}'`, misreadBy: ["docker-run"], representable: true });
    expect(parsedValue(r.text)).toBe(v);
    const set = setLiteralValue(bytes("K=old\nZ=1\n"), "K", r.text);
    expect(str(set.bytes)).toBe(`K='${v}'\nZ=1\n`);
    expect(findKeyLines(set.bytes, "Z")).toEqual([2]);
  });

  it("the unrepresentable fallback never throws, and a quote plus two backslashes is unrepresentable", () => {
    for (const v of ['"\\\\', "a\nb", "a b\\", `it's a "test"`]) {
      expect(() => encodeValue(v)).not.toThrow();
    }
    const r = encodeValue('"\\\\');
    expect(r.representable).toBe(false);
    expect([...r.misreadBy].sort()).toEqual(["compose", "docker-run", "varlock"]);
  });

  it("representable is true only when a round trip through @env-spec/parser (read-only) returns exactly the input value", () => {
    for (const v of TRICKY) {
      const r = encodeValue(v);
      if (r.representable) expect(parsedValue(r.text)).toBe(v);
    }
    expect(TRICKY.some((v) => encodeValue(v).representable)).toBe(true);
  });

  it("never returns a text that differs from the input once unquoted", () => {
    for (const v of TRICKY) {
      const r = encodeValue(v);
      if (r.representable) expect(parsedValue(r.text)).toBe(v);
      else expect([...r.misreadBy].sort()).toEqual(["compose", "docker-run", "varlock"]);
    }
  });

  it("encoded output is accepted by the line editor and round-trips through the parser", () => {
    for (const v of TRICKY) {
      const r = encodeValue(v);
      if (!r.representable) continue;
      const set = setLiteralValue(bytes("K=old\nZ=1\n"), "K", r.text);
      expect(str(set.bytes)).toBe(`K=${r.text}\nZ=1\n`);
      expect(findKeyLines(set.bytes, "Z")).toEqual([2]);
      const added = appendKey(bytes("Z=1\n"), "K", r.text);
      expect(str(added.bytes)).toBe(`Z=1\nK=${r.text}\n`);
      expect(parsedValue(r.text)).toBe(v);
    }
  });

  it("tricky values that have a safe form are representable", () => {
    for (const v of ["has space", "a#b", 'say "hi"', "it's", "$HOME", "a\\b", "abc\\", "`tick`", "héllo ✓ 日本", ""]) {
      expect(encodeValue(v).representable, JSON.stringify(v)).toBe(true);
    }
  });
});
