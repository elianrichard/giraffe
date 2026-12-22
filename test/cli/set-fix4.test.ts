// Task 13 fix round 4: the saved value is EXACTLY the bytes entered, or the command refuses.
//  - an escape cut short (a lone ESC, a partial CSI, ESC followed by a control byte or another ESC) is never dropped:
//    it is `control`, inside a paste and outside one, also across chunk boundaries and when still open at the end;
//    Ctrl-C after ESC still cancels;
//  - a leading U+FEFF (BOM) is kept (the decoder must not strip it), also split across chunks and in the y/N answer.
import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { readHidden } from "../../src/cli/set.js";

class FakeTty extends EventEmitter {
  isTTY = true;
  raw: boolean[] = [];
  setRawMode(v: boolean) {
    this.raw.push(v);
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
}

const run = async (chunks: Array<string | number | Buffer>, opts: { echo?: boolean; refusePaste?: boolean } = {}) => {
  const input = new FakeTty();
  const written: string[] = [];
  const pending = readHidden(input as never, { write: (s: string) => (written.push(s), true) }, "P: ", { quietMs: 20, pasteWaitMs: 150, ...opts });
  for (const c of chunks) {
    if (typeof c === "number") await new Promise((r) => setTimeout(r, c));
    else input.emit("data", c);
  }
  return { result: await pending, written: written.join(""), raw: input.raw };
};

const P = "\x1b[200~";
const E = "\x1b[201~";

describe("an escape cut short inside a paste is refused, never dropped", () => {
  const rows: Array<[string, Array<string | number | Buffer>]> = [
    ["ESC then 201~", [`${P}abc\x1b${E}\r`]],
    ["partial CSI then 201~", [`${P}abc\x1b[1${E}\r`]],
    ["ESC then LF", [`${P}abc\x1b\n${E}`]],
    ["partial CSI then LF", [`${P}abc\x1b[1\n${E}`]],
    ["ESC then CR", [`${P}abc\x1b\r${E}`]],
    ["ESC then TAB", [`${P}abc\x1b\tdef${E}\r`]],
    ["ESC right after the paste start", [`${P}\x1b${E}\r`]],
    ["ESC right after the paste start, then CR", [`${P}\x1b\r${E}`]],
    ["ESC at the end of a chunk, 201~ in the next", [`${P}abc\x1b`, 30, `${E}\r`]],
    ["partial CSI split across chunks, then LF", [`${P}abc\x1b[`, "1", `\n${E}`]],
    ["ESC inside a long CSI (under the 31-parameter cap)", [`${P}abc\x1b[${"1".repeat(20)}\x1b${E}\r`]],
    ["ESC as a Buffer, split from the 201~", [Buffer.from(`${P}abc\x1b`), Buffer.from(`${E}\r`)]],
  ];
  for (const [name, chunks] of rows) {
    it(name, async () => {
      expect((await run(chunks)).result).toEqual({ status: "control" });
    });
  }

  it("ESC then LF then more text inside a paste: refused (multi-line takes precedence over control; both save nothing)", async () => {
    expect((await run([`${P}\x1b\ndef${E}`])).result).toEqual({ status: "multiline" });
  });
});

describe("an escape cut short outside a paste is refused, never dropped (decision: refuse, like every other escape)", () => {
  const rows: Array<[string, Array<string | number | Buffer>]> = [
    ["ESC then CR", ["abc\x1b\r"]],
    ["ESC then LF", ["abc\x1b\n"]],
    ["partial CSI then CR", ["abc\x1b[\r"]],
    ["ESC then Backspace (would delete a character)", ["abcd\x1b\x7f\r"]],
    ["ESC then Ctrl-H", ["abcd\x1b\b\r"]],
    ["ESC then Ctrl-U (would clear the line)", ["abcd\x1b\x15xyz\r"]],
    ["ESC then Ctrl-D", ["abc\x1b\x04"]],
    ["ESC ESC", ["abc\x1b\x1bdef\r"]],
    ["ESC before a paste", [`\x1b${P}abc${E}\r`]],
    ["ESC at the end of a chunk, CR in the next", ["abc\x1b", 10, "\r"]],
    ["an ESC arriving after Enter, then quiet (still open at the end)", ["abc\r", "\x1b"]],
    ["a partial CSI arriving after Enter, then quiet", ["abc\r", "\x1b[1"]],
  ];
  for (const [name, chunks] of rows) {
    it(name, async () => {
      expect((await run(chunks)).result).toEqual({ status: "control" });
    });
  }

  it("Ctrl-C after ESC (or mid-CSI) still cancels", async () => {
    expect((await run(["abc\x1b\x03"])).result).toEqual({ status: "cancelled" });
    expect((await run([`${P}abc\x1b[1\x03`])).result).toEqual({ status: "cancelled" });
  });

  it("a complete paste and plain typing are still saved exactly", async () => {
    expect((await run([`${P}abc${E}\r`])).result).toEqual({ status: "value", value: "abc" });
    expect((await run(["abc\r"])).result).toEqual({ status: "value", value: "abc" });
  });
});

describe("a leading U+FEFF (BOM) is kept, never stripped", () => {
  const BOM = [0xef, 0xbb, 0xbf];
  it("typed, in one chunk", async () => {
    expect((await run([Buffer.from([...BOM, 0x61, 0x0d])])).result).toEqual({ status: "value", value: "\ufeffa" });
  });

  it("split across chunks (EF BB | BF 61 0D)", async () => {
    expect((await run([Buffer.from([0xef, 0xbb]), Buffer.from([0xbf, 0x61, 0x0d])])).result).toEqual({ status: "value", value: "\ufeffa" });
  });

  it("each byte in its own chunk", async () => {
    expect((await run([Buffer.from([0xef]), Buffer.from([0xbb]), Buffer.from([0xbf]), Buffer.from("PTYbom\r")])).result).toEqual({
      status: "value",
      value: "\ufeffPTYbom",
    });
  });

  it("pasted (right after the paste start marker)", async () => {
    expect((await run([Buffer.concat([Buffer.from(P), Buffer.from(BOM), Buffer.from(`PTYbom${E}\r`)])])).result).toEqual({
      status: "value",
      value: "\ufeffPTYbom",
    });
  });

  it("two BOMs are both kept", async () => {
    expect((await run([Buffer.from([...BOM, ...BOM, 0x61, 0x0d])])).result).toEqual({ status: "value", value: "\ufeff\ufeffa" });
  });

  it("the y/N answer stream keeps it too (a fresh decoder per prompt)", async () => {
    const r = await run([Buffer.from([...BOM, 0x79, 0x0d])], { echo: true, refusePaste: true });
    expect(r.result).toEqual({ status: "value", value: "\ufeffy" });
  });
});
