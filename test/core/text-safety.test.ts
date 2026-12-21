import { describe, expect, it } from "vitest";
import { hasLineBreak, isUnsafeText, splitLines, toCommentLine } from "../../src/core/text-safety.js";

const BREAKS: [string, string][] = [
  ["CR", "\r"], ["LF", "\n"], ["NEL", "\u0085"], ["LS", "\u2028"], ["PS", "\u2029"], ["VT", "\v"], ["FF", "\f"],
  ["NUL", "\0"], ["FS", "\x1c"], ["GS", "\x1d"], ["RS", "\x1e"], ["US", "\x1f"],
];

describe("text-safety", () => {
  for (const [name, ch] of BREAKS) {
    it(`${name} is a line break and unsafe`, () => {
      expect(hasLineBreak(`a${ch}b`)).toBe(true);
      expect(isUnsafeText(`a${ch}b`)).toBe(true);
    });
  }

  it("other C0 controls, DEL, C1 controls and bidi controls are unsafe", () => {
    for (const ch of ["\x01", "\x08", "\x1b", "\x7f", "\x80", "\x9f", "\u202a", "\u202e", "\u2066", "\u2069"]) {
      expect(isUnsafeText(`a${ch}b`)).toBe(true);
    }
  });

  it("tab and ordinary text (including non-ASCII) are safe", () => {
    expect(isUnsafeText("a\tb")).toBe(false);
    expect(isUnsafeText("Port for the café API — 日本")).toBe(false);
    expect(hasLineBreak("a\tb")).toBe(false);
  });

  it("splitLines splits on every terminator a reader may honour (CRLF once)", () => {
    expect(splitLines("a\r\nb\rc\nd\u2028e\u2029f\u0085g\x1ch\x1di\x1ej")).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]);
  });

  it("toCommentLine neutralises separators that are not split points", () => {
    expect(toCommentLine("a\vb\fc\x1fd\0e")).toBe("# a b c de");
  });
});
